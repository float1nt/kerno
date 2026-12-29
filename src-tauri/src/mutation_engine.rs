use anyhow::{anyhow, Result};
use chrono::{DateTime, NaiveDate, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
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
    apply_ops_with_device(conn, clock, ops, record_undo, None)
}

/// 支持覆盖单次事务的 `op_log.device_id`（例如桌面端插入 AI 草稿时标记 `<host>.agent_<run_id>`），
/// 同时继续使用同一单调 `HlcClock`。
pub fn apply_ops_with_device(
    conn: &mut Connection,
    clock: &mut HlcClock,
    ops: &[MutationOp],
    record_undo: bool,
    device_id_override: Option<&str>,
) -> Result<ApplyOpsResult> {
    if ops.is_empty() {
        let dev = device_id_override.unwrap_or(&clock.device_id).to_string();
        return Ok(ApplyOpsResult {
            tx_id: Uuid::now_v7().to_string(),
            hlc: clock.next_with_device(None, &dev),
            affected_block_ids: vec![],
        });
    }

    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let res = apply_ops_in_tx(&tx, clock, ops, record_undo, device_id_override)?;
    tx.commit()?;
    Ok(res)
}

/// 在调用方已开启的 SQLite 写事务内原子执行一组操作（用于多事务批量校验与撤销的单一事务闭环）。
pub fn apply_ops_in_tx(
    tx: &Transaction,
    clock: &mut HlcClock,
    ops: &[MutationOp],
    record_undo: bool,
    device_id_override: Option<&str>,
) -> Result<ApplyOpsResult> {
    let effective_device_id = device_id_override.unwrap_or(&clock.device_id).to_string();
    if ops.is_empty() {
        return Ok(ApplyOpsResult {
            tx_id: Uuid::now_v7().to_string(),
            hlc: clock.next_with_device(None, &effective_device_id),
            affected_block_ids: vec![],
        });
    }

    let tx_id = Uuid::now_v7().to_string();
    let now_ms = Utc::now().timestamp_millis();
    let mut affected = HashSet::new();
    let mut last_hlc = String::new();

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
            let hlc = clock.next_with_device(Some(now_ms), &effective_device_id);
            last_hlc = hlc.clone();

            let (entity_type, entity_id, op_type, inverse) =
                exec_single_op(tx, op, now_ms, &hlc, record_undo)?;

            if entity_type == "block" {
                affected.insert(entity_id.clone());
            }

            let payload_json = serde_json::to_string(op)?;
            let inverse_json = inverse.as_ref().map(serde_json::to_string).transpose()?;

            ins_log.execute(params![
                Uuid::now_v7().to_string(),
                tx_id,
                hlc,
                effective_device_id,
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

    Ok(ApplyOpsResult {
        tx_id,
        hlc: last_hlc,
        affected_block_ids: affected.into_iter().collect(),
    })
}

pub fn undo_tx(conn: &mut Connection, clock: &mut HlcClock, tx_id: &str) -> Result<ApplyOpsResult> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

    // 1. 禁止重复撤销同一事务
    let already_undone: Option<String> = tx
        .query_row(
            "SELECT value FROM local_meta WHERE key = ?1",
            params![format!("undone_tx:{}", tx_id)],
            |r| r.get(0),
        )
        .optional()?;
    if already_undone.is_some() {
        return Err(anyhow!(
            "事务 {} 已被撤销过，禁止重复撤销以免覆盖后续编辑",
            tx_id
        ));
    }

    // 2. 在同一写事务内读取原事务全部操作，收集各实体首次 seq 与拟软删块集合
    let mut min_seq_by_entity: std::collections::HashMap<(String, String), i64> =
        std::collections::HashMap::new();
    let mut blocks_to_soft_delete: HashSet<String> = HashSet::new();
    let mut inverse_ops: Vec<MutationOp> = Vec::new();
    let mut total_rows = 0usize;

    {
        let mut stmt = tx.prepare(
            "SELECT seq, entity_type, entity_id, inverse_payload
             FROM op_log
             WHERE tx_id = ?1
             ORDER BY seq ASC",
        )?;
        let rows = stmt.query_map(params![tx_id], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        })?;
        for row in rows {
            let (seq, entity_type, entity_id, inv_json) = row?;
            total_rows += 1;
            let entry = min_seq_by_entity
                .entry((entity_type, entity_id))
                .or_insert(seq);
            if seq < *entry {
                *entry = seq;
            }
            if let Some(inv_str) = inv_json {
                let op: MutationOp = serde_json::from_str(&inv_str)?;
                if let MutationOp::SoftDeleteBlock { ref id } = op {
                    blocks_to_soft_delete.insert(id.clone());
                }
                inverse_ops.push(op);
            }
        }
    }

    if total_rows == 0 {
        return Err(anyhow!("未找到事务 {}，无法撤销", tx_id));
    }
    if inverse_ops.is_empty() {
        return Err(anyhow!("事务 {} 不包含可撤销的逆操作", tx_id));
    }
    inverse_ops.reverse();

    // 辅助函数：判断后续事务 later_tx 是否已被正常撤销或属于撤销回放事务（支持合法的连续后退撤销）
    let is_unwound_or_undo_tx = |later_tx: &str| -> Result<bool> {
        let count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM local_meta WHERE key = ?1 OR key = ?2",
            params![
                format!("undone_tx:{}", later_tx),
                format!("undo_result_tx:{}", later_tx)
            ],
            |r| r.get(0),
        )?;
        Ok(count > 0)
    };

    // 3. 冲突检测 A：目标实体在本次首次写入之后，是否存在尚未撤销的后续写入
    {
        let mut conflict_stmt = tx.prepare(
            "SELECT tx_id FROM op_log
             WHERE seq > ?1 AND entity_type = ?2 AND entity_id = ?3
             ORDER BY seq ASC",
        )?;
        for ((entity_type, entity_id), min_seq) in &min_seq_by_entity {
            let rows = conflict_stmt.query_map(params![min_seq, entity_type, entity_id], |r| {
                r.get::<_, String>(0)
            })?;
            for row in rows {
                let later_tx = row?;
                if later_tx != tx_id && !is_unwound_or_undo_tx(&later_tx)? {
                    return Err(anyhow!(
                        "检测到 {}（{}）在事务 {} 之后存在更新的编辑（{}），已拒绝撤销以保护新内容",
                        entity_type,
                        entity_id,
                        tx_id,
                        later_tx
                    ));
                }
            }
        }
    }

    // 4. 冲突检测 B：拟软删块的完整影响范围（子块、属性、出向/入向关联、库结构）
    if !blocks_to_soft_delete.is_empty() {
        let mut desc_stmt = tx.prepare(
            "WITH RECURSIVE sub(id) AS (
                 SELECT id FROM blocks WHERE parent_id = ?1 AND deleted_at IS NULL
                 UNION ALL
                 SELECT b.id FROM blocks b JOIN sub s ON b.parent_id = s.id WHERE b.deleted_at IS NULL
             )
             SELECT id FROM sub",
        )?;
        let mut attached_op_stmt = tx.prepare(
            "SELECT tx_id, entity_type, entity_id FROM op_log
             WHERE seq > ?1
               AND entity_type IN ('prop_val', 'link')
               AND substr(entity_id, 1, length(?2) + 1) = ?2 || ':'
             ORDER BY seq ASC",
        )?;
        let mut inbound_link_stmt = tx.prepare(
            "SELECT l.source_id, l.prop_id
             FROM block_links l
             JOIN blocks sb ON sb.id = l.source_id AND sb.deleted_at IS NULL
             WHERE l.target_id = ?1 AND l.link_type = 'relation'",
        )?;
        let mut db_schema_op_stmt = tx.prepare(
            "SELECT o.tx_id, o.entity_type, o.entity_id
             FROM op_log o
             WHERE o.seq > ?1
               AND (
                 (o.entity_type = 'prop_def' AND o.entity_id IN (SELECT id FROM property_defs WHERE db_id = ?2))
                 OR
                 (o.entity_type = 'view' AND o.entity_id IN (SELECT id FROM database_views WHERE db_id = ?2))
               )
             ORDER BY o.seq ASC",
        )?;

        for del_id in &blocks_to_soft_delete {
            let del_min_seq = min_seq_by_entity
                .get(&("block".to_string(), del_id.clone()))
                .copied()
                .unwrap_or(0);

            for row in desc_stmt.query_map(params![del_id], |r| r.get::<_, String>(0))? {
                let desc_id = row?;
                if !blocks_to_soft_delete.contains(&desc_id) {
                    return Err(anyhow!(
                        "块（{}）下存在后续新增子块（{}），已拒绝撤销",
                        del_id,
                        desc_id
                    ));
                }
            }

            for row in attached_op_stmt.query_map(params![del_min_seq, del_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })? {
                let (later_tx, ent_type, ent_id) = row?;
                if later_tx != tx_id && !is_unwound_or_undo_tx(&later_tx)? {
                    return Err(anyhow!(
                        "块（{}）关联的 {}（{}）在创建后已被修改，已拒绝撤销",
                        del_id,
                        ent_type,
                        ent_id
                    ));
                }
            }

            for row in inbound_link_stmt.query_map(params![del_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })? {
                let (src_id, prop_id) = row?;
                if !blocks_to_soft_delete.contains(&src_id)
                    && !min_seq_by_entity
                        .contains_key(&("link".to_string(), format!("{}:{}", src_id, prop_id)))
                {
                    return Err(anyhow!(
                        "其他存活记录（{}）已通过关联字段指向块（{}），已拒绝撤销以保护引用",
                        src_id,
                        del_id
                    ));
                }
            }

            for row in db_schema_op_stmt.query_map(params![del_min_seq, del_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })? {
                let (later_tx, ent_type, ent_id) = row?;
                if later_tx != tx_id && !is_unwound_or_undo_tx(&later_tx)? {
                    return Err(anyhow!(
                        "数据库（{}）下的 {}（{}）在创建后已被修改，已拒绝撤销",
                        del_id,
                        ent_type,
                        ent_id
                    ));
                }
            }
        }
    }

    // 5. 在同一事务内执行逆操作并记录已撤销标记
    let res = apply_ops_in_tx(&tx, clock, &inverse_ops, false, None)?;
    tx.execute(
        "INSERT INTO local_meta (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![format!("undone_tx:{}", tx_id), res.tx_id],
    )?;
    tx.execute(
        "INSERT INTO local_meta (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![format!("undo_result_tx:{}", res.tx_id), tx_id],
    )?;
    tx.commit()?;
    Ok(res)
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
            let prev_def: Option<(String, String)> = tx
                .query_row(
                    "SELECT prop_type, config FROM property_defs WHERE id = ?1",
                    params![id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;

            let mut final_config = config.clone();
            if let Some((old_type, old_config_str)) = prev_def {
                let old_config: Value =
                    serde_json::from_str(&old_config_str).unwrap_or_else(|_| json!({}));
                if old_type != *prop_type {
                    migrate_property_values_on_type_change(
                        tx,
                        id,
                        db_id,
                        &old_type,
                        &old_config,
                        prop_type,
                        &mut final_config,
                        hlc,
                    )?;
                } else if old_type == "relation" {
                    let old_target = old_config
                        .get("target_db_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let new_target = final_config
                        .get("target_db_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if !old_target.is_empty() && old_target != new_target {
                        tx.execute(
                            "DELETE FROM block_links WHERE link_type = 'relation' AND prop_id = ?1",
                            params![id],
                        )?;
                    }
                }
            }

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
                    serde_json::to_string(&final_config)?,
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

const OPTION_PALETTE: &[&str] = &[
    "#e5e7eb", "#dbeafe", "#dcfce7", "#fef3c7", "#fee2e2", "#ede9fe", "#ffedd5", "#cffafe",
];

struct OldPropRow {
    item_key: String,
    val_text: Option<String>,
    val_num: Option<f64>,
    val_date_end: Option<f64>,
}

fn format_num_for_text(n: f64) -> String {
    if n.is_finite() && n.fract() == 0.0 && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        format!("{}", n)
    }
}

fn format_ms_to_utc_date(ms: f64) -> Option<String> {
    if !ms.is_finite() {
        return None;
    }
    DateTime::<Utc>::from_timestamp_millis(ms as i64).map(|dt| dt.format("%Y-%m-%d").to_string())
}

fn parse_single_date_to_utc_ms(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    let date_part = trimmed.split(&['T', ' '][..]).next()?.replace('/', "-");
    let mut parts = date_part.split('-');
    let y: i32 = parts.next()?.parse().ok()?;
    let m: u32 = parts.next()?.parse().ok()?;
    let d: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    let nd = NaiveDate::from_ymd_opt(y, m, d)?;
    let dt = nd.and_hms_opt(0, 0, 0)?.and_utc();
    Some(dt.timestamp_millis() as f64)
}

fn parse_date_range_to_utc_ms(raw: &str) -> Option<(f64, f64)> {
    let trimmed = raw.trim();
    for sep in ["→", "~"] {
        if let Some((a, b)) = trimmed.split_once(sep) {
            if let (Some(start), Some(end)) =
                (parse_single_date_to_utc_ms(a), parse_single_date_to_utc_ms(b))
            {
                return Some((start, end.max(start)));
            }
        }
    }
    let start = parse_single_date_to_utc_ms(trimmed)?;
    Some((start, start))
}

fn parse_checkbox_str(raw: &str) -> Option<f64> {
    match raw.trim().to_lowercase().as_str() {
        "true" | "1" | "yes" | "y" | "是" | "✓" | "✔" | "checked" | "done" | "完成" | "已完成" => {
            Some(1.0)
        }
        "false" | "0" | "no" | "n" | "否" | "unchecked" => Some(0.0),
        _ => None,
    }
}

fn extract_option_label_map(config: &Value) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(arr) = config.get("options").and_then(|v| v.as_array()) {
        for opt in arr {
            if let (Some(id), Some(label)) = (
                opt.get("id").and_then(|v| v.as_str()),
                opt.get("label").and_then(|v| v.as_str()),
            ) {
                map.insert(id.to_string(), label.to_string());
            }
        }
    }
    map
}

fn find_option_id(config: &Value, id_or_label: &str) -> Option<String> {
    let arr = config.get("options").and_then(|v| v.as_array())?;
    let needle = id_or_label.trim();
    // 优先精确匹配 id
    for opt in arr {
        if opt.get("id").and_then(|v| v.as_str()) == Some(needle) {
            return Some(needle.to_string());
        }
    }
    // 其次按 label 大小写不敏感匹配
    let needle_lower = needle.to_lowercase();
    for opt in arr {
        if let (Some(id), Some(label)) = (
            opt.get("id").and_then(|v| v.as_str()),
            opt.get("label").and_then(|v| v.as_str()),
        ) {
            if label.trim().to_lowercase() == needle_lower {
                return Some(id.to_string());
            }
        }
    }
    None
}

fn ensure_select_option(config: &mut Value, label: &str) -> Option<String> {
    let trimmed = label.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(existing_id) = find_option_id(config, trimmed) {
        return Some(existing_id);
    }
    if !config.is_object() {
        *config = json!({});
    }
    let obj = config.as_object_mut().unwrap();
    let opts = obj
        .entry("options")
        .or_insert_with(|| Value::Array(Vec::new()));
    if !opts.is_array() {
        *opts = Value::Array(Vec::new());
    }
    let arr = opts.as_array_mut().unwrap();
    let uuid_str = Uuid::now_v7().to_string();
    let suffix = &uuid_str[uuid_str.len().saturating_sub(8)..];
    let new_id = format!("opt_{}", suffix);
    let color = OPTION_PALETTE[arr.len() % OPTION_PALETTE.len()];
    arr.push(json!({
        "id": new_id,
        "label": trimmed,
        "color": color,
    }));
    Some(new_id)
}

#[allow(clippy::too_many_arguments)]
fn migrate_property_values_on_type_change(
    tx: &Transaction<'_>,
    prop_id: &str,
    db_id: &str,
    old_type: &str,
    old_config: &Value,
    new_type: &str,
    new_config: &mut Value,
    hlc: &str,
) -> Result<()> {
    let old_opt_labels = extract_option_label_map(old_config);

    // 1. 读取旧值并清空旧存储，保障索引与稀疏存储一致性
    let mut old_rel_titles: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut old_pv_rows: BTreeMap<String, Vec<OldPropRow>> = BTreeMap::new();

    if old_type == "relation" {
        let mut stmt = tx.prepare(
            "SELECT l.source_id, b.plain_text
             FROM block_links l
             JOIN blocks b ON b.id = l.target_id AND b.deleted_at IS NULL
             WHERE l.link_type = 'relation' AND l.prop_id = ?1
             ORDER BY l.source_id ASC, l.rank ASC",
        )?;
        let rows = stmt.query_map(params![prop_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (source_id, title) = row?;
            let trimmed = title.trim().to_string();
            if !trimmed.is_empty() {
                old_rel_titles.entry(source_id).or_default().push(trimmed);
            }
        }
        tx.execute(
            "DELETE FROM block_links WHERE link_type = 'relation' AND prop_id = ?1",
            params![prop_id],
        )?;
        tx.execute(
            "DELETE FROM property_values WHERE prop_id = ?1",
            params![prop_id],
        )?;
    } else {
        let mut stmt = tx.prepare(
            "SELECT block_id, item_key, val_text, val_num, val_date_end
             FROM property_values
             WHERE prop_id = ?1
             ORDER BY block_id ASC, item_key ASC",
        )?;
        let rows = stmt.query_map(params![prop_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                OldPropRow {
                    item_key: r.get(1)?,
                    val_text: r.get(2)?,
                    val_num: r.get(3)?,
                    val_date_end: r.get(4)?,
                },
            ))
        })?;
        for row in rows {
            let (block_id, entry) = row?;
            old_pv_rows.entry(block_id).or_default().push(entry);
        }
        tx.execute(
            "DELETE FROM property_values WHERE prop_id = ?1",
            params![prop_id],
        )?;
    }

    if new_type == "relation" {
        // 其他类型切到 relation 时无法可靠反推目标行 ID，清空旧值即可
        return Ok(());
    }

    // 统一将每行的旧值提炼为 (raw_num, raw_opt_ids, text_tokens)
    let mut block_ids: Vec<String> = if old_type == "relation" {
        old_rel_titles.keys().cloned().collect()
    } else {
        old_pv_rows.keys().cloned().collect()
    };
    block_ids.sort();

    let mut ins_text = tx.prepare_cached(
        "INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_text, hlc)
         VALUES (?1, ?2, ?3, '', ?4, ?5)",
    )?;
    let mut ins_num = tx.prepare_cached(
        "INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_num, hlc)
         VALUES (?1, ?2, ?3, '', ?4, ?5)",
    )?;
    let mut ins_date = tx.prepare_cached(
        "INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_num, val_date_end, hlc)
         VALUES (?1, ?2, ?3, '', ?4, ?5, ?6)",
    )?;
    let mut ins_multi = tx.prepare_cached(
        "INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_text, hlc)
         VALUES (?1, ?2, ?3, ?4, ?4, ?5)",
    )?;

    for block_id in block_ids {
        let mut raw_num: Option<f64> = None;
        let mut raw_opt_ids: Vec<String> = Vec::new();
        let mut tokens: Vec<String> = Vec::new();

        if old_type == "relation" {
            if let Some(titles) = old_rel_titles.get(&block_id) {
                tokens.extend(titles.iter().cloned());
            }
        } else if let Some(rows) = old_pv_rows.get(&block_id) {
            match old_type {
                "text" | "url" => {
                    if let Some(t) = rows.first().and_then(|r| r.val_text.as_deref()) {
                        let s = t.trim();
                        if !s.is_empty() {
                            tokens.push(s.to_string());
                        }
                    }
                }
                "number" => {
                    if let Some(n) = rows.first().and_then(|r| r.val_num) {
                        raw_num = Some(n);
                        tokens.push(format_num_for_text(n));
                    }
                }
                "checkbox" => {
                    if let Some(n) = rows.first().and_then(|r| r.val_num) {
                        raw_num = Some(if n != 0.0 { 1.0 } else { 0.0 });
                        tokens.push(if n != 0.0 { "true" } else { "false" }.to_string());
                    }
                }
                "date" => {
                    if let Some(r) = rows.first() {
                        if let Some(start) = r.val_num {
                            if let Some(start_str) = format_ms_to_utc_date(start) {
                                let formatted = match r.val_date_end {
                                    Some(end) if (end - start).abs() > f64::EPSILON => {
                                        if let Some(end_str) = format_ms_to_utc_date(end) {
                                            format!("{} → {}", start_str, end_str)
                                        } else {
                                            start_str
                                        }
                                    }
                                    _ => start_str,
                                };
                                tokens.push(formatted);
                            }
                        }
                    }
                }
                "select" => {
                    if let Some(opt_id) = rows.first().and_then(|r| r.val_text.as_deref()) {
                        if !opt_id.is_empty() {
                            raw_opt_ids.push(opt_id.to_string());
                            let label = old_opt_labels
                                .get(opt_id)
                                .cloned()
                                .unwrap_or_else(|| opt_id.to_string());
                            tokens.push(label);
                        }
                    }
                }
                "multi_select" => {
                    for r in rows {
                        let key = if !r.item_key.is_empty() {
                            r.item_key.as_str()
                        } else if let Some(t) = r.val_text.as_deref() {
                            t
                        } else {
                            continue;
                        };
                        if !key.is_empty() {
                            raw_opt_ids.push(key.to_string());
                            let label = old_opt_labels
                                .get(key)
                                .cloned()
                                .unwrap_or_else(|| key.to_string());
                            tokens.push(label);
                        }
                    }
                }
                _ => {}
            }
        }

        if tokens.is_empty() && raw_num.is_none() && raw_opt_ids.is_empty() {
            continue;
        }

        match new_type {
            "text" | "url" => {
                let joined = tokens.join(", ");
                if !joined.is_empty() {
                    ins_text.execute(params![block_id, db_id, prop_id, joined, hlc])?;
                }
            }
            "number" => {
                let parsed = if old_type == "checkbox" {
                    raw_num
                } else if matches!(old_type, "text" | "url" | "select") {
                    tokens
                        .first()
                        .and_then(|s| s.trim().parse::<f64>().ok())
                        .filter(|n| n.is_finite())
                } else {
                    None
                };
                if let Some(n) = parsed {
                    ins_num.execute(params![block_id, db_id, prop_id, n, hlc])?;
                }
            }
            "checkbox" => {
                let checked = if old_type == "number" {
                    raw_num.map(|n| if n != 0.0 { 1.0 } else { 0.0 })
                } else if matches!(old_type, "text" | "url" | "select") {
                    tokens.first().and_then(|s| parse_checkbox_str(s))
                } else {
                    None
                };
                if let Some(v) = checked {
                    ins_num.execute(params![block_id, db_id, prop_id, v, hlc])?;
                }
            }
            "date" => {
                if matches!(old_type, "text" | "url" | "select") {
                    if let Some((start, end)) =
                        tokens.first().and_then(|s| parse_date_range_to_utc_ms(s))
                    {
                        ins_date.execute(params![block_id, db_id, prop_id, start, end, hlc])?;
                    }
                }
            }
            "select" => {
                let target_opt_id = if old_type == "multi_select" {
                    if let Some(first_id) = raw_opt_ids.first() {
                        if find_option_id(new_config, first_id).is_some() {
                            Some(first_id.clone())
                        } else {
                            tokens
                                .first()
                                .and_then(|lbl| ensure_select_option(new_config, lbl))
                        }
                    } else {
                        None
                    }
                } else {
                    let joined = tokens.join(", ");
                    ensure_select_option(new_config, &joined)
                };
                if let Some(opt_id) = target_opt_id {
                    ins_text.execute(params![block_id, db_id, prop_id, opt_id, hlc])?;
                }
            }
            "multi_select" => {
                let mut resolved_ids: Vec<String> = Vec::new();
                if old_type == "select" {
                    if let Some(first_id) = raw_opt_ids.first() {
                        if find_option_id(new_config, first_id).is_some() {
                            resolved_ids.push(first_id.clone());
                        } else if let Some(lbl) = tokens.first() {
                            if let Some(id) = ensure_select_option(new_config, lbl) {
                                resolved_ids.push(id);
                            }
                        }
                    }
                } else {
                    let raw_tags: Vec<String> = if matches!(old_type, "text" | "url") {
                        tokens
                            .iter()
                            .flat_map(|s| s.split(&[',', '，', ';', '；'][..]))
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .collect()
                    } else {
                        tokens
                    };
                    for tag in raw_tags {
                        if let Some(id) = ensure_select_option(new_config, &tag) {
                            resolved_ids.push(id);
                        }
                    }
                }
                let mut seen = HashSet::new();
                for opt_id in resolved_ids {
                    if seen.insert(opt_id.clone()) {
                        ins_multi.execute(params![block_id, db_id, prop_id, opt_id, hlc])?;
                    }
                }
            }
            _ => {}
        }
    }

    Ok(())
}
