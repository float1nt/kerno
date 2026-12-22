use anyhow::Result;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::Value;
use std::collections::HashSet;
use uuid::Uuid;

use crate::fts::tokenize_for_fts;
use crate::hlc::HlcClock;
use crate::models::{
    ApplyOpsResult, DateInput, MutationOp, PropertyValueInput, RelationTargetInput,
};

pub fn apply_ops(
    conn: &mut Connection,
    clock: &mut HlcClock,
    ops: &[MutationOp],
    record_undo: bool,
) -> Result<ApplyOpsResult> {
    if ops.is_empty() {
        return Ok(ApplyOpsResult {
            tx_id: Uuid::now_v7().to_string(),
            hlc: clock.next(None),
            affected_block_ids: vec![],
        });
    }

    let tx_id = Uuid::now_v7().to_string();
    let now_ms = Utc::now().timestamp_millis();
    let mut affected = HashSet::new();
    let mut last_hlc = String::new();

    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    // 跨进程 HLC 单调性保证：在 BEGIN IMMEDIATE 写锁内同步最新落盘的 last_hlc
    if let Some(db_last_hlc) = tx
        .query_row("SELECT value FROM local_meta WHERE key = 'last_hlc'", [], |r| {
            r.get::<_, String>(0)
        })
        .optional()?
    {
        clock.observe(&db_last_hlc);
    }
    {
        let mut ins_log = tx.prepare(
            "INSERT INTO op_log
               (op_id, tx_id, hlc, device_id, entity_type, entity_id, op_type, payload, inverse_payload)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        )?;

        for op in ops {
            let hlc = clock.next(Some(now_ms));
            last_hlc = hlc.clone();

            let (entity_type, entity_id, op_type, inverse) =
                exec_single_op(&tx, op, now_ms, &hlc, record_undo)?;

            if entity_type == "block" {
                affected.insert(entity_id.clone());
            }

            let payload_json = serde_json::to_string(op)?;
            let inverse_json = inverse.as_ref().map(serde_json::to_string).transpose()?;

            ins_log.execute(params![
                Uuid::now_v7().to_string(),
                tx_id,
                hlc,
                clock.device_id,
                entity_type,
                entity_id,
                op_type,
                payload_json,
                inverse_json,
            ])?;
        }
    }

    tx.execute(
        "INSERT INTO local_meta(key, value) VALUES ('last_hlc', ?1)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![last_hlc],
    )?;

    tx.commit()?;

    Ok(ApplyOpsResult {
        tx_id,
        hlc: last_hlc,
        affected_block_ids: affected.into_iter().collect(),
    })
}

pub fn undo_tx(conn: &mut Connection, clock: &mut HlcClock, tx_id: &str) -> Result<ApplyOpsResult> {
    let inverse_ops: Vec<MutationOp> = {
        let mut stmt = conn.prepare(
            "SELECT inverse_payload FROM op_log
             WHERE tx_id = ?1 AND inverse_payload IS NOT NULL
             ORDER BY seq DESC",
        )?;
        let rows = stmt.query_map(params![tx_id], |r| r.get::<_, String>(0))?;
        let mut ops = Vec::new();
        for row in rows {
            ops.push(serde_json::from_str::<MutationOp>(&row?)?);
        }
        ops
    };

    apply_ops(conn, clock, &inverse_ops, false)
}

fn exec_single_op(
    tx: &Transaction,
    op: &MutationOp,
    now_ms: i64,
    hlc: &str,
    record_undo: bool,
) -> Result<(&'static str, String, &'static str, Option<MutationOp>)> {
    match op {
        MutationOp::UpsertBlock {
            id,
            parent_id,
            page_id,
            block_type,
            rank,
            content,
            plain_text,
            mentions,
        } => {
            let inverse = if record_undo {
                let prev = tx
                    .query_row(
                        "SELECT id, parent_id, page_id, type, rank, content, plain_text FROM blocks WHERE id = ?1",
                        params![id],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, Option<String>>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, String>(3)?,
                                r.get::<_, String>(4)?,
                                r.get::<_, String>(5)?,
                                r.get::<_, String>(6)?,
                            ))
                        },
                    )
                    .optional()?;
                if let Some((pid, par, pg, bt, rk, ct, pt)) = prev {
                    // 保留原块的 @mention 关系，避免撤销编辑时丢失反向链接
                    let prev_mentions: Vec<String> = {
                        let mut m_stmt = tx.prepare_cached(
                            "SELECT target_id FROM block_links WHERE source_id = ?1 AND link_type = 'mention'",
                        )?;
                        let mapped = m_stmt.query_map(params![id], |r| r.get::<_, String>(0))?;
                        mapped.collect::<std::result::Result<Vec<_>, _>>()?
                    };
                    Some(MutationOp::UpsertBlock {
                        id: pid,
                        parent_id: par,
                        page_id: pg,
                        block_type: bt,
                        rank: rk,
                        content: serde_json::from_str(&ct).unwrap_or(Value::Object(Default::default())),
                        plain_text: pt,
                        mentions: prev_mentions,
                    })
                } else {
                    Some(MutationOp::SoftDeleteBlock { id: id.clone() })
                }
            } else {
                None
            };

            let seq: i64 = tx.query_row(
                "INSERT INTO blocks
                   (id, parent_id, page_id, type, rank, content, plain_text, created_at, updated_at, hlc, deleted_at, trashed_by)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9, NULL, NULL)
                 ON CONFLICT(id) DO UPDATE SET
                   parent_id  = excluded.parent_id,
                   page_id    = excluded.page_id,
                   type       = excluded.type,
                   rank       = excluded.rank,
                   content    = excluded.content,
                   plain_text = excluded.plain_text,
                   updated_at = excluded.updated_at,
                   hlc        = excluded.hlc,
                   deleted_at = NULL,
                   trashed_by = NULL
                 RETURNING seq",
                params![
                    id,
                    parent_id,
                    page_id,
                    block_type,
                    rank,
                    serde_json::to_string(content)?,
                    plain_text,
                    now_ms,
                    hlc,
                ],
                |r| r.get(0),
            )?;

            tx.execute("DELETE FROM blocks_fts WHERE rowid = ?1", params![seq])?;
            let tokenized = tokenize_for_fts(plain_text);
            if !tokenized.is_empty() {
                tx.execute(
                    "INSERT INTO blocks_fts(rowid, tokenized_text) VALUES (?1, ?2)",
                    params![seq, tokenized],
                )?;
            }

            tx.execute(
                "DELETE FROM block_links WHERE source_id = ?1 AND link_type = 'mention'",
                params![id],
            )?;
            if !mentions.is_empty() {
                let mut check = tx.prepare_cached("SELECT 1 FROM blocks WHERE id = ?1")?;
                let mut ins = tx.prepare_cached(
                    "INSERT OR IGNORE INTO block_links(source_id, target_id, link_type, prop_id, rank)
                     VALUES (?1, ?2, 'mention', '', '')",
                )?;
                let uniq: HashSet<&String> = mentions.iter().collect();
                for target_id in uniq {
                    if !target_id.is_empty()
                        && target_id != id
                        && check.query_row(params![target_id], |_| Ok(1)).optional()?.is_some()
                    {
                        ins.execute(params![id, target_id])?;
                    }
                }
            }

            Ok(("block", id.clone(), "upsert", inverse))
        }

        MutationOp::MoveBlock {
            id,
            new_parent_id,
            new_page_id,
            new_rank,
        } => {
            let prev = tx
                .query_row(
                    "SELECT parent_id, page_id, rank FROM blocks WHERE id = ?1",
                    params![id],
                    |r| {
                        Ok((
                            r.get::<_, Option<String>>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                        ))
                    },
                )
                .optional()?;

            let Some((old_parent, old_page, old_rank)) = prev else {
                return Ok(("block", id.clone(), "move", None));
            };

            // 防环校验（Cycle Guard）
            if let Some(target_parent) = new_parent_id {
                if target_parent == id {
                    anyhow::bail!("Cycle detected: cannot move block {} into itself", id);
                }
                let hit: Option<i64> = tx
                    .query_row(
                        "WITH RECURSIVE descendants(id) AS (
                           SELECT id FROM blocks WHERE parent_id = ?1
                           UNION ALL
                           SELECT b.id FROM blocks b JOIN descendants d ON b.parent_id = d.id
                         )
                         SELECT 1 FROM descendants WHERE id = ?2 LIMIT 1",
                        params![id, target_parent],
                        |r| r.get(0),
                    )
                    .optional()?;
                if hit.is_some() {
                    anyhow::bail!(
                        "Cycle detected: cannot move block {} into its descendant {}",
                        id,
                        target_parent
                    );
                }
            }

            let inverse = if record_undo {
                Some(MutationOp::MoveBlock {
                    id: id.clone(),
                    new_parent_id: old_parent,
                    new_page_id: old_page.clone(),
                    new_rank: old_rank,
                })
            } else {
                None
            };

            tx.execute(
                "UPDATE blocks SET parent_id = ?1, rank = ?2, updated_at = ?3, hlc = ?4 WHERE id = ?5",
                params![new_parent_id, new_rank, now_ms, hlc, id],
            )?;

            // 跨页移动时更新子树 page_id，并在子页面/数据库边界止步
            if old_page != *new_page_id {
                tx.execute(
                    "WITH RECURSIVE subtree(id, type) AS (
                       SELECT id, type FROM blocks WHERE id = ?1
                       UNION ALL
                       SELECT b.id, b.type FROM blocks b
                       JOIN subtree s ON b.parent_id = s.id
                       WHERE s.type NOT IN ('page', 'database')
                     )
                     UPDATE blocks SET page_id = ?2, updated_at = ?3, hlc = ?4
                     WHERE id IN (SELECT id FROM subtree)",
                    params![id, new_page_id, now_ms, hlc],
                )?;
            }

            Ok(("block", id.clone(), "move", inverse))
        }

        MutationOp::SoftDeleteBlock { id } => {
            let rows: Vec<(String, i64)> = {
                let mut stmt = tx.prepare(
                    "WITH RECURSIVE subtree(id, seq) AS (
                       SELECT id, seq FROM blocks WHERE id = ?1 AND deleted_at IS NULL
                       UNION ALL
                       SELECT b.id, b.seq FROM blocks b
                       JOIN subtree s ON b.parent_id = s.id
                       WHERE b.deleted_at IS NULL
                     )
                     SELECT id, seq FROM subtree",
                )?;
                let mapped = stmt.query_map(params![id], |r| Ok((r.get(0)?, r.get(1)?)))?;
                mapped.collect::<std::result::Result<Vec<_>, _>>()?
            };

            let mut upd = tx.prepare_cached(
                "UPDATE blocks SET deleted_at = ?1, trashed_by = ?2, updated_at = ?1, hlc = ?3 WHERE id = ?4",
            )?;
            let mut del_fts = tx.prepare_cached("DELETE FROM blocks_fts WHERE rowid = ?1")?;

            for (bid, seq) in &rows {
                upd.execute(params![now_ms, id, hlc, bid])?;
                del_fts.execute(params![seq])?;
            }

            let inverse = if record_undo && !rows.is_empty() {
                Some(MutationOp::RestoreBlock { id: id.clone() })
            } else {
                None
            };
            Ok(("block", id.clone(), "soft_delete", inverse))
        }

        MutationOp::RestoreBlock { id } => {
            let rows: Vec<(i64, String)> = {
                let mut stmt = tx.prepare("SELECT seq, plain_text FROM blocks WHERE trashed_by = ?1")?;
                let mapped = stmt.query_map(params![id], |r| Ok((r.get(0)?, r.get(1)?)))?;
                mapped.collect::<std::result::Result<Vec<_>, _>>()?
            };

            tx.execute(
                "UPDATE blocks SET deleted_at = NULL, trashed_by = NULL, updated_at = ?1, hlc = ?2 WHERE trashed_by = ?3",
                params![now_ms, hlc, id],
            )?;

            let mut del_fts = tx.prepare_cached("DELETE FROM blocks_fts WHERE rowid = ?1")?;
            let mut ins_fts =
                tx.prepare_cached("INSERT INTO blocks_fts(rowid, tokenized_text) VALUES (?1, ?2)")?;
            for (seq, pt) in &rows {
                del_fts.execute(params![seq])?;
                let tokenized = tokenize_for_fts(pt);
                if !tokenized.is_empty() {
                    ins_fts.execute(params![seq, tokenized])?;
                }
            }

            let inverse = if record_undo && !rows.is_empty() {
                Some(MutationOp::SoftDeleteBlock { id: id.clone() })
            } else {
                None
            };
            Ok(("block", id.clone(), "restore", inverse))
        }

        MutationOp::SetPropertyValue {
            block_id,
            db_id,
            prop_id,
            value,
        } => {
            let inverse = if record_undo {
                let prev_rows: Vec<(String, Option<String>, Option<f64>, Option<f64>)> = {
                    let mut stmt = tx.prepare(
                        "SELECT item_key, val_text, val_num, val_date_end FROM property_values
                         WHERE block_id = ?1 AND prop_id = ?2",
                    )?;
                    let mapped = stmt.query_map(params![block_id, prop_id], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
                    })?;
                    mapped.collect::<std::result::Result<Vec<_>, _>>()?
                };
                Some(MutationOp::SetPropertyValue {
                    block_id: block_id.clone(),
                    db_id: db_id.clone(),
                    prop_id: prop_id.clone(),
                    value: reconstruct_property_input(&prev_rows),
                })
            } else {
                None
            };

            tx.execute(
                "DELETE FROM property_values WHERE block_id = ?1 AND prop_id = ?2",
                params![block_id, prop_id],
            )?;

            match value {
                PropertyValueInput::Empty => {}
                PropertyValueInput::Text(s) => {
                    if !s.is_empty() {
                        tx.execute(
                            "INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_text, hlc)
                             VALUES (?1, ?2, ?3, '', ?4, ?5)",
                            params![block_id, db_id, prop_id, s, hlc],
                        )?;
                    }
                }
                PropertyValueInput::Number(n) => {
                    tx.execute(
                        "INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_num, hlc)
                         VALUES (?1, ?2, ?3, '', ?4, ?5)",
                        params![block_id, db_id, prop_id, n, hlc],
                    )?;
                }
                PropertyValueInput::Checkbox(b) => {
                    let num = if *b { 1.0_f64 } else { 0.0_f64 };
                    tx.execute(
                        "INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_num, hlc)
                         VALUES (?1, ?2, ?3, '', ?4, ?5)",
                        params![block_id, db_id, prop_id, num, hlc],
                    )?;
                }
                PropertyValueInput::Date(d) => {
                    let end_ms = d.end_ms.unwrap_or(d.start_ms);
                    tx.execute(
                        "INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_num, val_date_end, hlc)
                         VALUES (?1, ?2, ?3, '', ?4, ?5, ?6)",
                        params![block_id, db_id, prop_id, d.start_ms, end_ms, hlc],
                    )?;
                }
                PropertyValueInput::MultiSelect(opts) => {
                    let mut ins = tx.prepare_cached(
                        "INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_text, hlc)
                         VALUES (?1, ?2, ?3, ?4, ?4, ?5)",
                    )?;
                    let uniq: HashSet<&String> = opts.iter().collect();
                    for opt_id in uniq {
                        if !opt_id.is_empty() {
                            ins.execute(params![block_id, db_id, prop_id, opt_id, hlc])?;
                        }
                    }
                }
            }

            tx.execute(
                "UPDATE blocks SET updated_at = ?1, hlc = ?2 WHERE id = ?3",
                params![now_ms, hlc, block_id],
            )?;

            Ok(("prop_val", format!("{}:{}", block_id, prop_id), "upsert", inverse))
        }

        MutationOp::SetRelationLinks {
            source_id,
            prop_id,
            targets,
        } => {
            let inverse = if record_undo {
                let prev_targets: Vec<RelationTargetInput> = {
                    let mut stmt = tx.prepare(
                        "SELECT target_id, rank FROM block_links
                         WHERE source_id = ?1 AND link_type = 'relation' AND prop_id = ?2
                         ORDER BY rank ASC",
                    )?;
                    let mapped = stmt.query_map(params![source_id, prop_id], |r| {
                        Ok(RelationTargetInput {
                            target_id: r.get(0)?,
                            rank: r.get(1)?,
                        })
                    })?;
                    mapped.collect::<std::result::Result<Vec<_>, _>>()?
                };
                Some(MutationOp::SetRelationLinks {
                    source_id: source_id.clone(),
                    prop_id: prop_id.clone(),
                    targets: prev_targets,
                })
            } else {
                None
            };

            tx.execute(
                "DELETE FROM block_links WHERE source_id = ?1 AND link_type = 'relation' AND prop_id = ?2",
                params![source_id, prop_id],
            )?;

            let mut ins = tx.prepare_cached(
                "INSERT OR IGNORE INTO block_links(source_id, target_id, link_type, prop_id, rank)
                 VALUES (?1, ?2, 'relation', ?3, ?4)",
            )?;
            for t in targets {
                ins.execute(params![source_id, t.target_id, prop_id, t.rank])?;
            }

            tx.execute(
                "UPDATE blocks SET updated_at = ?1, hlc = ?2 WHERE id = ?3",
                params![now_ms, hlc, source_id],
            )?;

            Ok(("link", format!("{}:{}", source_id, prop_id), "upsert", inverse))
        }

        MutationOp::UpsertPropertyDef {
            id,
            db_id,
            name,
            prop_type,
            config,
            rank,
        } => {
            tx.execute(
                "INSERT INTO property_defs(id, db_id, name, prop_type, config, rank, updated_at, hlc)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                   name       = excluded.name,
                   prop_type  = excluded.prop_type,
                   config     = excluded.config,
                   rank       = excluded.rank,
                   updated_at = excluded.updated_at,
                   hlc        = excluded.hlc",
                params![
                    id,
                    db_id,
                    name,
                    prop_type,
                    serde_json::to_string(config)?,
                    rank,
                    now_ms,
                    hlc,
                ],
            )?;
            Ok(("prop_def", id.clone(), "upsert", None))
        }

        MutationOp::DeletePropertyDef { id } => {
            tx.execute("DELETE FROM property_defs WHERE id = ?1", params![id])?;
            Ok(("prop_def", id.clone(), "delete", None))
        }

        MutationOp::UpsertView {
            id,
            db_id,
            name,
            view_type,
            config,
            rank,
        } => {
            tx.execute(
                "INSERT INTO database_views(id, db_id, name, view_type, config, rank, updated_at, hlc)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                   name       = excluded.name,
                   view_type  = excluded.view_type,
                   config     = excluded.config,
                   rank       = excluded.rank,
                   updated_at = excluded.updated_at,
                   hlc        = excluded.hlc",
                params![
                    id,
                    db_id,
                    name,
                    view_type,
                    serde_json::to_string(config)?,
                    rank,
                    now_ms,
                    hlc,
                ],
            )?;
            Ok(("view", id.clone(), "upsert", None))
        }

        MutationOp::DeleteView { id } => {
            tx.execute("DELETE FROM database_views WHERE id = ?1", params![id])?;
            Ok(("view", id.clone(), "delete", None))
        }
    }
}

fn reconstruct_property_input(
    rows: &[(String, Option<String>, Option<f64>, Option<f64>)],
) -> PropertyValueInput {
    if rows.is_empty() {
        return PropertyValueInput::Empty;
    }
    if rows.len() > 1 || !rows[0].0.is_empty() {
        return PropertyValueInput::MultiSelect(rows.iter().map(|r| r.0.clone()).collect());
    }
    let (_, val_text, val_num, val_date_end) = &rows[0];
    if let (Some(start), Some(end)) = (val_num, val_date_end) {
        return PropertyValueInput::Date(DateInput {
            start_ms: *start,
            end_ms: Some(*end),
        });
    }
    if let Some(n) = val_num {
        return PropertyValueInput::Number(*n);
    }
    if let Some(t) = val_text {
        return PropertyValueInput::Text(t.clone());
    }
    PropertyValueInput::Empty
}
