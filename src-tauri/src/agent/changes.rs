use std::collections::{HashMap, HashSet};

use anyhow::{anyhow, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use crate::db::{query_max_op_seq, AppState};
use crate::hlc::format_agent_device_id;
use crate::markdown_io::parse_markdown_to_block_ops;
use crate::models::{
    AgentAffectedItem, AgentChangeDiff, AgentRunChanges, InsertDraftResult, UndoAgentRunResult,
};
use crate::mutation_engine::{apply_ops_in_tx, apply_ops_with_device};

fn truncate_diff_text(raw: &str, max_chars: usize) -> String {
    let compact = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = compact.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", head)
    } else {
        head
    }
}

fn extract_block_summary_from_op(val: &Value) -> Option<String> {
    let title = val
        .get("content")
        .and_then(|c| c.get("title"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let plain = val
        .get("plain_text")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    title
        .or(plain)
        .map(|s| truncate_diff_text(s, 120))
}

fn format_prop_value_for_diff(val: &Value, opt_labels: &HashMap<String, String>) -> String {
    let Some(kind) = val.get("kind").and_then(|v| v.as_str()) else {
        return "（空）".to_string();
    };
    match kind {
        "empty" => "（空）".to_string(),
        "text" => {
            let raw = val.get("val").and_then(|v| v.as_str()).unwrap_or("");
            if raw.is_empty() {
                "（空）".to_string()
            } else {
                truncate_diff_text(opt_labels.get(raw).map(|s| s.as_str()).unwrap_or(raw), 80)
            }
        }
        "number" => val
            .get("val")
            .map(|v| v.to_string())
            .unwrap_or_else(|| "（空）".to_string()),
        "checkbox" => {
            if val.get("val").and_then(|v| v.as_bool()).unwrap_or(false) {
                "已勾选".to_string()
            } else {
                "未勾选".to_string()
            }
        }
        "multi_select" => {
            let items: Vec<String> = val
                .get("val")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str())
                        .map(|id| opt_labels.get(id).cloned().unwrap_or_else(|| id.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            if items.is_empty() {
                "（空）".to_string()
            } else {
                truncate_diff_text(&items.join(", "), 80)
            }
        }
        "date" => {
            let start = val
                .get("val")
                .and_then(|v| v.get("start_ms"))
                .and_then(|v| v.as_i64())
                .and_then(chrono::DateTime::from_timestamp_millis)
                .map(|dt| dt.format("%Y-%m-%d").to_string())
                .unwrap_or_default();
            let end = val
                .get("val")
                .and_then(|v| v.get("end_ms"))
                .and_then(|v| v.as_i64())
                .and_then(chrono::DateTime::from_timestamp_millis)
                .map(|dt| dt.format("%Y-%m-%d").to_string());
            match (start.is_empty(), end) {
                (true, _) => "（空）".to_string(),
                (false, Some(e)) if e != start => format!("{} ~ {}", start, e),
                (false, _) => start,
            }
        }
        _ => truncate_diff_text(&val.to_string(), 80),
    }
}

pub fn collect_run_changes(
    conn: &Connection,
    before_seq: i64,
    expected_device_id: Option<&str>,
) -> Result<(i64, AgentRunChanges)> {
    let after_seq = query_max_op_seq(conn)?;
    let Some(target_device) = expected_device_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok((
            after_seq,
            AgentRunChanges {
                tx_ids: vec![],
                op_count: 0,
                affected_items: vec![],
                diffs: vec![],
            },
        ));
    };
    if after_seq <= before_seq {
        return Ok((
            after_seq,
            AgentRunChanges {
                tx_ids: vec![],
                op_count: 0,
                affected_items: vec![],
                diffs: vec![],
            },
        ));
    }

    let mut tx_ids: Vec<String> = Vec::new();
    let mut seen_tx: HashSet<String> = HashSet::new();
    let mut op_count: usize = 0;
    let mut container_ids: HashSet<String> = HashSet::new();
    struct RawOpRecord {
        entity_type: String,
        entity_id: String,
        op_type: String,
        payload: Value,
        inverse: Option<Value>,
        container_id: String,
    }
    let mut raw_ops: Vec<RawOpRecord> = Vec::new();

    {
        let mut stmt = conn.prepare(
            "SELECT o.tx_id, o.entity_type, o.entity_id, o.op_type, o.payload, o.inverse_payload,
                    b.page_id, b.type, b.parent_id, p.type
             FROM op_log o
             LEFT JOIN blocks b ON b.id = o.entity_id
             LEFT JOIN blocks p ON p.id = b.parent_id
             WHERE o.seq > ?1 AND o.seq <= ?2 AND o.device_id = ?3
             ORDER BY o.seq ASC",
        )?;
        let rows = stmt.query_map(params![before_seq, after_seq, target_device], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, Option<String>>(7)?,
                r.get::<_, Option<String>>(8)?,
                r.get::<_, Option<String>>(9)?,
            ))
        })?;

        for row in rows {
            let (
                tx_id,
                entity_type,
                entity_id,
                op_type,
                payload_str,
                inverse_str,
                b_page_id,
                b_type,
                b_parent_id,
                p_type,
            ) = row?;
            op_count += 1;
            if seen_tx.insert(tx_id.clone()) {
                tx_ids.push(tx_id);
            }
            let payload_val = serde_json::from_str::<Value>(&payload_str).unwrap_or(Value::Null);
            let inverse_val = inverse_str
                .as_deref()
                .and_then(|s| serde_json::from_str::<Value>(s).ok());

            let mut resolved_container = String::new();
            if let Some(pid) = b_page_id {
                container_ids.insert(pid.clone());
                resolved_container = pid;
            }
            if b_type.as_deref() == Some("database") || b_type.as_deref() == Some("page") {
                container_ids.insert(entity_id.clone());
                resolved_container = entity_id.clone();
            }
            if p_type.as_deref() == Some("database") {
                if let Some(dbid) = b_parent_id {
                    container_ids.insert(dbid.clone());
                    resolved_container = dbid;
                }
            }
            for key in ["db_id", "page_id"] {
                if let Some(id) = payload_val.get(key).and_then(|v| v.as_str()) {
                    container_ids.insert(id.to_string());
                    if resolved_container.is_empty() {
                        resolved_container = id.to_string();
                    }
                }
            }

            if raw_ops.len() < 120 {
                raw_ops.push(RawOpRecord {
                    entity_type,
                    entity_id,
                    op_type,
                    payload: payload_val,
                    inverse: inverse_val,
                    container_id: resolved_container,
                });
            }
        }
    }

    let mut affected_items: Vec<AgentAffectedItem> = Vec::new();
    let mut container_titles: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT id, type, content, plain_text FROM blocks
             WHERE id = ?1 AND type IN ('page', 'database')",
        )?;
        for cid in container_ids {
            if let Ok((id, btype, content_str, plain_text)) = stmt.query_row(params![cid], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            }) {
                let c: Value = serde_json::from_str(&content_str).unwrap_or(Value::Null);
                let title = c
                    .get("title")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&plain_text)
                    .to_string();
                let final_title = if title.is_empty() {
                    "无标题".to_string()
                } else {
                    title
                };
                let icon = c
                    .get("icon")
                    .and_then(|v| v.as_str())
                    .unwrap_or(if btype == "database" {
                        "icon:database"
                    } else {
                        "icon:file-text"
                    })
                    .to_string();
                container_titles.insert(id.clone(), final_title.clone());
                affected_items.push(AgentAffectedItem {
                    id,
                    title: final_title,
                    icon,
                    item_type: btype,
                });
            }
        }
    }
    affected_items.sort_by(|a, b| a.title.cmp(&b.title));

    // 生成人类可读的修改前后 Diff 摘要（最多保留 48 条，避免超大批量操作撑爆 UI）
    let mut prop_meta_cache: HashMap<String, (String, HashMap<String, String>)> = HashMap::new();
    let mut block_title_cache: HashMap<String, String> = HashMap::new();
    let mut diffs: Vec<AgentChangeDiff> = Vec::new();

    for rec in &raw_ops {
        if diffs.len() >= 48 {
            break;
        }
        let cid = rec.container_id.clone();
        let ctitle = container_titles
            .get(&cid)
            .cloned()
            .unwrap_or_else(|| "工作区".to_string());

        if rec.entity_type == "block"
            && (rec.op_type == "upsert" || rec.op_type == "upsert_block")
        {
            let after_txt = extract_block_summary_from_op(&rec.payload);
            let btype = rec
                .payload
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or("paragraph");
            let inv_op = rec
                .inverse
                .as_ref()
                .and_then(|v| v.get("op"))
                .and_then(|v| v.as_str());
            if inv_op == Some("upsert_block") {
                let before_txt = rec.inverse.as_ref().and_then(extract_block_summary_from_op);
                if before_txt != after_txt && (before_txt.is_some() || after_txt.is_some()) {
                    diffs.push(AgentChangeDiff {
                        container_id: cid,
                        container_title: ctitle,
                        kind: "updated".to_string(),
                        label: if btype == "page" || btype == "database" {
                            "标题".to_string()
                        } else {
                            "内容".to_string()
                        },
                        before: before_txt,
                        after: after_txt,
                    });
                }
            } else if after_txt.is_some() {
                diffs.push(AgentChangeDiff {
                    container_id: cid,
                    container_title: ctitle,
                    kind: "added".to_string(),
                    label: match btype {
                        "page" => "新建页面".to_string(),
                        "database" => "新建数据库".to_string(),
                        "heading" => "新增标题".to_string(),
                        "table" => "新增表格".to_string(),
                        _ => "新增内容".to_string(),
                    },
                    before: None,
                    after: after_txt,
                });
            }
        } else if rec.entity_type == "block"
            && (rec.op_type == "soft_delete" || rec.op_type == "soft_delete_block")
        {
            let before_txt = rec
                .inverse
                .as_ref()
                .and_then(extract_block_summary_from_op)
                .or_else(|| {
                    conn.query_row(
                        "SELECT plain_text FROM blocks WHERE id = ?1",
                        params![rec.entity_id],
                        |r| r.get::<_, String>(0),
                    )
                    .ok()
                    .map(|s| truncate_diff_text(&s, 120))
                    .filter(|s| !s.is_empty())
                });
            if before_txt.is_some() {
                diffs.push(AgentChangeDiff {
                    container_id: cid,
                    container_title: ctitle,
                    kind: "deleted".to_string(),
                    label: "删除块".to_string(),
                    before: before_txt,
                    after: None,
                });
            }
        } else if rec.entity_type == "prop_val"
            && (rec.op_type == "upsert" || rec.op_type == "set_property_value")
        {
            let block_id = rec
                .payload
                .get("block_id")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let prop_id = rec
                .payload
                .get("prop_id")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if block_id.is_empty() || prop_id.is_empty() {
                continue;
            }
            let (prop_name, opt_labels) = prop_meta_cache
                .entry(prop_id.to_string())
                .or_insert_with(|| {
                    let row = conn
                        .query_row(
                            "SELECT name, config FROM property_defs WHERE id = ?1",
                            params![prop_id],
                            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                        )
                        .ok();
                    if let Some((name, cfg_str)) = row {
                        let mut opts = HashMap::new();
                        if let Ok(cfg) = serde_json::from_str::<Value>(&cfg_str) {
                            if let Some(arr) = cfg.get("options").and_then(|v| v.as_array()) {
                                for o in arr {
                                    if let (Some(oid), Some(lbl)) = (
                                        o.get("id").and_then(|v| v.as_str()),
                                        o.get("label").and_then(|v| v.as_str()),
                                    ) {
                                        opts.insert(oid.to_string(), lbl.to_string());
                                    }
                                }
                            }
                        }
                        (name, opts)
                    } else {
                        ("属性".to_string(), HashMap::new())
                    }
                })
                .clone();

            let row_title = block_title_cache
                .entry(block_id.to_string())
                .or_insert_with(|| {
                    conn.query_row(
                        "SELECT plain_text FROM blocks WHERE id = ?1",
                        params![block_id],
                        |r| r.get::<_, String>(0),
                    )
                    .ok()
                    .map(|s| truncate_diff_text(&s, 40))
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "记录".to_string())
                })
                .clone();

            let before_val = rec
                .inverse
                .as_ref()
                .and_then(|v| v.get("value"))
                .map(|v| format_prop_value_for_diff(v, &opt_labels));
            let after_val = rec
                .payload
                .get("value")
                .map(|v| format_prop_value_for_diff(v, &opt_labels));
            if before_val != after_val {
                diffs.push(AgentChangeDiff {
                    container_id: cid,
                    container_title: ctitle,
                    kind: "property".to_string(),
                    label: format!("{} · {}", row_title, prop_name),
                    before: before_val,
                    after: after_val,
                });
            }
        }
    }

    Ok((
        after_seq,
        AgentRunChanges {
            tx_ids,
            op_count,
            affected_items,
            diffs,
        },
    ))
}

/// 在单一 SQLite 写事务内完成：
/// 1) 逐笔核验事务归属（必须全部来自 `<host>.agent_<run_id>`，拒绝旧版无法核实或混入其他来源的事务）；
/// 2) 冲突保护（检查目标在 AI 写入后是否被后续修改，以及拟删除父块下是否存在用户新增子块）；
/// 3) 校验全通过后按逆序原子执行全部逆操作，绝不出现部分回滚。
pub fn undo_agent_run_txs(
    state: &AppState,
    run_id: &str,
    tx_ids: &[String],
) -> Result<UndoAgentRunResult> {
    let expected_device_id = format_agent_device_id(&state.device_id, run_id)
        .ok_or_else(|| anyhow!("缺少合法的 AI 运行标识，无法核实事务来源，已拒绝批量撤销"))?;

    let mut ordered_tx_ids: Vec<String> = Vec::new();
    let mut tx_id_set: HashSet<String> = HashSet::new();
    for tid in tx_ids {
        let clean = tid.trim();
        if !clean.is_empty() && tx_id_set.insert(clean.to_string()) {
            ordered_tx_ids.push(clean.to_string());
        }
    }
    if ordered_tx_ids.is_empty() {
        return Err(anyhow!("未提供可撤销的事务列表"));
    }

    let mut conn = state
        .write_conn
        .lock()
        .map_err(|e| anyhow!(e.to_string()))?;
    let mut clk = state.clock.lock().map_err(|e| anyhow!(e.to_string()))?;

    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;

    // 0. 防止重复撤销已撤销过的 AI 事务
    for tid in &ordered_tx_ids {
        let already: Option<String> = tx
            .query_row(
                "SELECT value FROM local_meta WHERE key = ?1",
                params![format!("undone_tx:{}", tid)],
                |r| r.get(0),
            )
            .optional()?;
        if already.is_some() {
            return Err(anyhow!("事务 {} 已被撤销过，无法重复批量撤销", tid));
        }
    }

    // 记录每个 (entity_type, entity_id) 在本次 AI 运行中的首次 seq（而非末次），
    // 以同时拦截「夹在同轮多次 AI 写入之间」以及「最后一次 AI 写入之后」的非本次事务修改。
    let mut min_seq_by_entity: HashMap<(String, String), i64> = HashMap::new();
    let mut per_tx_inverse_ops: Vec<(String, Vec<crate::models::MutationOp>)> = Vec::new();
    let mut blocks_to_soft_delete: HashSet<String> = HashSet::new();

    {
        let mut stmt = tx.prepare(
            "SELECT seq, device_id, entity_type, entity_id, inverse_payload
             FROM op_log
             WHERE tx_id = ?1
             ORDER BY seq ASC",
        )?;

        for tid in &ordered_tx_ids {
            let rows = stmt.query_map(params![tid], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            })?;

            let mut row_count = 0usize;
            let mut tx_inverses: Vec<crate::models::MutationOp> = Vec::new();

            for row in rows {
                let (seq, dev_id, entity_type, entity_id, inv_json) = row?;
                row_count += 1;
                if dev_id != expected_device_id {
                    return Err(anyhow!(
                        "无法核实事务 {} 的 AI 来源（来源标记为 {}，非本次运行），已拒绝批量撤销",
                        tid,
                        dev_id
                    ));
                }
                let entry = min_seq_by_entity
                    .entry((entity_type, entity_id))
                    .or_insert(seq);
                if seq < *entry {
                    *entry = seq;
                }
                if let Some(inv_str) = inv_json {
                    let op: crate::models::MutationOp = serde_json::from_str(&inv_str)?;
                    if let crate::models::MutationOp::SoftDeleteBlock { ref id } = op {
                        blocks_to_soft_delete.insert(id.clone());
                    }
                    tx_inverses.push(op);
                }
            }

            if row_count == 0 {
                return Err(anyhow!("事务 {} 不存在或无法核实来源，已拒绝批量撤销", tid));
            }
            tx_inverses.reverse();
            per_tx_inverse_ops.push((tid.clone(), tx_inverses));
        }
    }

    // 冲突检测 A：任意被本次 AI 修改过的实体，从本次首次写入之后起，
    // 只要出现不在本次撤销列表内的 op_log 写入（包括夹在同轮两次 AI 写入之间的用户编辑），则整批拒绝撤销
    {
        let mut conflict_stmt = tx.prepare(
            "SELECT tx_id, device_id FROM op_log
             WHERE seq > ?1 AND entity_type = ?2 AND entity_id = ?3
             ORDER BY seq ASC",
        )?;
        for ((entity_type, entity_id), min_seq) in &min_seq_by_entity {
            let rows = conflict_stmt.query_map(params![min_seq, entity_type, entity_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            for row in rows {
                let (later_tx, _later_dev) = row?;
                if !tx_id_set.contains(&later_tx) {
                    return Err(anyhow!(
                        "检测到 {}（{}）在 AI 修改期间或之后存在其他编辑，为保护你的新内容已中止本次批量撤销",
                        entity_type,
                        entity_id
                    ));
                }
            }
        }
    }

    // 冲突检测 B：若撤销会软删除 AI 新建的块，必须覆盖逆操作的完整影响范围：
    //   B1) 其下是否存在并非由本次 AI 创建的新增存活子块；
    //   B2) 关联的属性值（prop_val: row_id:prop_id）或关系（link: row_id:prop_id）是否有非本次事务写入；
    //   B3) 若为数据库块，其下属性定义（prop_def）或视图（view）是否有非本次事务写入。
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

            let rows = desc_stmt.query_map(params![del_id], |r| r.get::<_, String>(0))?;
            for row in rows {
                let desc_id = row?;
                if !blocks_to_soft_delete.contains(&desc_id) {
                    return Err(anyhow!(
                        "检测到你在 AI 新建的块（{}）下新增了子内容（{}），为防止连带误删已中止撤销",
                        del_id,
                        desc_id
                    ));
                }
            }

            let attached_rows = attached_op_stmt.query_map(params![del_min_seq, del_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?;
            for row in attached_rows {
                let (later_tx, ent_type, ent_id) = row?;
                if !tx_id_set.contains(&later_tx) {
                    return Err(anyhow!(
                        "检测到块（{}）关联的 {}（{}）在 AI 创建后已被编辑，为保护你的数据已中止本次批量撤销",
                        del_id,
                        ent_type,
                        ent_id
                    ));
                }
            }

            // B2b：检查其他存活记录指向该拟删块的反向关联（target_id = del_id）
            let inbound_rows = inbound_link_stmt.query_map(params![del_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            for row in inbound_rows {
                let (src_id, prop_id) = row?;
                if !blocks_to_soft_delete.contains(&src_id)
                    && !min_seq_by_entity
                        .contains_key(&("link".to_string(), format!("{}:{}", src_id, prop_id)))
                {
                    return Err(anyhow!(
                        "检测到其他存活记录（{}）已通过关联字段指向块（{}），为防止破坏引用已中止本次批量撤销",
                        src_id,
                        del_id
                    ));
                }
            }

            let schema_rows = db_schema_op_stmt.query_map(params![del_min_seq, del_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?;
            for row in schema_rows {
                let (later_tx, ent_type, ent_id) = row?;
                if !tx_id_set.contains(&later_tx) {
                    return Err(anyhow!(
                        "检测到数据库（{}）下的 {}（{}）在 AI 创建后已被修改，为保护你的表结构已中止本次批量撤销",
                        del_id,
                        ent_type,
                        ent_id
                    ));
                }
            }
        }
    }

    // 全部校验通过：在同一写事务内按逆序执行全部逆操作
    let mut all_inverse_ops: Vec<crate::models::MutationOp> = Vec::new();
    let mut undone_tx_count: usize = 0;
    for (_tid, ops) in per_tx_inverse_ops.into_iter().rev() {
        if !ops.is_empty() {
            undone_tx_count += 1;
            all_inverse_ops.extend(ops);
        }
    }

    let reverted_ops = all_inverse_ops.len();
    if !all_inverse_ops.is_empty() {
        let undo_res = apply_ops_in_tx(&tx, &mut clk, &all_inverse_ops, false, None)?;
        for tid in &ordered_tx_ids {
            tx.execute(
                "INSERT INTO local_meta (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![format!("undone_tx:{}", tid), undo_res.tx_id],
            )?;
        }
        tx.execute(
            "INSERT INTO local_meta (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![format!("undo_result_tx:{}", undo_res.tx_id), run_id],
        )?;
    }

    tx.commit()?;
    state.record_local_op_seq(&conn);
    Ok(UndoAgentRunResult {
        undone_tx_count,
        reverted_ops,
    })
}

/// 将 AI 产出的 Markdown 草稿追加到目标页面末尾，并使用 `<host>.agent_<run_id>` 标记来源，
/// 使草稿可独立核验并随本次运行安全撤销，同时不改变后续普通桌面写入的设备标识。
pub fn append_markdown_draft(
    state: &AppState,
    page_id: &str,
    markdown: &str,
    run_id: &str,
) -> Result<InsertDraftResult> {
    let agent_device_id = format_agent_device_id(&state.device_id, run_id)
        .ok_or_else(|| anyhow!("无效的 AI 运行标识，无法写入草稿"))?;

    let mut conn = state
        .write_conn
        .lock()
        .map_err(|e| anyhow!(e.to_string()))?;
    let mut clk = state.clock.lock().map_err(|e| anyhow!(e.to_string()))?;

    let last_rank: Option<String> = conn
        .query_row(
            "SELECT rank FROM blocks
             WHERE parent_id = ?1 AND deleted_at IS NULL
             ORDER BY rank DESC LIMIT 1",
            params![page_id],
            |r| r.get(0),
        )
        .ok();

    let ops = parse_markdown_to_block_ops(
        &conn,
        page_id,
        page_id,
        markdown,
        last_rank.as_deref(),
    )?;
    if ops.is_empty() {
        return Err(anyhow!("草稿内容为空，未生成可插入块"));
    }
    let block_count = ops.len();
    let res = apply_ops_with_device(&mut conn, &mut clk, &ops, true, Some(&agent_device_id))?;
    state.record_local_op_seq(&conn);
    Ok(InsertDraftResult {
        tx_id: res.tx_id,
        block_count,
    })
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_app_state;
    use crate::models::MutationOp;
    use serde_json::json;
    use uuid::Uuid;

    #[test]
    fn collects_run_changes_and_undoes_entire_ai_session() {
        let tmp = std::env::temp_dir().join(format!("kerno-agent-test-{}", Uuid::now_v7()));
        let state = open_app_state(&tmp, true).expect("open state");

        let before_seq = {
            let conn = state.read_conn.lock().unwrap();
            query_max_op_seq(&conn).unwrap()
        };

        let run_id = "run_basic_01";
        let agent_dev = format_agent_device_id(&state.device_id, run_id).unwrap();
        let new_page_id = Uuid::now_v7().to_string();
        let para_id = Uuid::now_v7().to_string();
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[
                    MutationOp::UpsertBlock {
                        id: new_page_id.clone(),
                        parent_id: None,
                        page_id: new_page_id.clone(),
                        block_type: "page".to_string(),
                        rank: "z0".to_string(),
                        content: json!({ "title": "AI 生成架构页", "icon": "icon:sparkles" }),
                        plain_text: "AI 生成架构页".to_string(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: para_id.clone(),
                        parent_id: Some(new_page_id.clone()),
                        page_id: new_page_id.clone(),
                        block_type: "paragraph".to_string(),
                        rank: "a0".to_string(),
                        content: json!({ "inlineContent": [{ "type": "text", "text": "测试正文" }] }),
                        plain_text: "测试正文".to_string(),
                        mentions: vec![],
                    },
                ],
                true,
                Some(&agent_dev),
            )
            .unwrap();
        }

        let (after_seq, changes) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before_seq, Some(&agent_dev)).unwrap()
        };
        assert!(after_seq > before_seq);
        assert_eq!(changes.tx_ids.len(), 1);
        assert_eq!(changes.op_count, 2);
        assert_eq!(changes.diffs.len(), 2);
        assert!(changes
            .diffs
            .iter()
            .any(|d| d.kind == "added" && d.after.as_deref() == Some("测试正文")));

        let undone = undo_agent_run_txs(&state, run_id, &changes.tx_ids).unwrap();
        assert_eq!(undone.undone_tx_count, 1);
        assert!(undone.reverted_ops >= 2);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn isolates_three_way_concurrent_writes_and_protects_subsequent_edits() {
        use crate::hlc::host_of_device_id;
        use crate::models::MutationOp;
        use crate::query_engine::search_fts;

        let tmp = std::env::temp_dir().join(format!("kerno-undo-audit-{}", Uuid::now_v7()));
        let state = crate::db::open_app_state(&tmp, false).unwrap();

        // 1) 核对宿主机标识兼容性（与 beta host_of_device_id 一致）及 open_cli_state 环境变量读取
        let run1 = "run_alpha_001";
        let run2 = "run_alpha_002";
        let dev_run1 = format_agent_device_id(&state.device_id, run1).unwrap();
        let dev_run2 = format_agent_device_id(&state.device_id, run2).unwrap();
        assert_eq!(host_of_device_id(&dev_run1), host_of_device_id(&state.device_id));
        let other_host_dev = format_agent_device_id("otherhost9999", run1).unwrap();
        assert_ne!(host_of_device_id(&other_host_dev), host_of_device_id(&state.device_id));
        assert!(format_agent_device_id(&state.device_id, "bad.run.id").is_none());

        std::env::set_var("KERNO_AGENT_RUN_ID", run1);
        let cli_state = crate::db::open_cli_state(&tmp, false, false).unwrap();
        std::env::remove_var("KERNO_AGENT_RUN_ID");
        assert_eq!(cli_state.device_id, dev_run1);
        drop(cli_state);

        // 准备三张既有页面 A / B / C
        let page_a = Uuid::now_v7().to_string();
        let page_b = Uuid::now_v7().to_string();
        let page_c = Uuid::now_v7().to_string();
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[
                    MutationOp::UpsertBlock {
                        id: page_a.clone(),
                        parent_id: None,
                        page_id: page_a.clone(),
                        block_type: "page".into(),
                        rank: "a0".into(),
                        content: json!({ "title": "页面A" }),
                        plain_text: "页面A".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: page_b.clone(),
                        parent_id: None,
                        page_id: page_b.clone(),
                        block_type: "page".into(),
                        rank: "a1".into(),
                        content: json!({ "title": "页面B" }),
                        plain_text: "页面B".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: page_c.clone(),
                        parent_id: None,
                        page_id: page_c.clone(),
                        block_type: "page".into(),
                        rank: "a2".into(),
                        content: json!({ "title": "页面C" }),
                        plain_text: "页面C".into(),
                        mentions: vec![],
                    },
                ],
                true,
                None,
            )
            .unwrap();
        }

        // 场景 1 & 2：三方交错提交（AI run1 改 A、用户手改 B、另一 CLI 改 C、同宿主机 AI run2 改 C）
        let before_seq = {
            let conn = state.read_conn.lock().unwrap();
            query_max_op_seq(&conn).unwrap()
        };
        let blk_a = Uuid::now_v7().to_string();
        let blk_b = Uuid::now_v7().to_string();
        let blk_c_cli = Uuid::now_v7().to_string();
        let blk_c_run2 = Uuid::now_v7().to_string();
        let tx_user_b: String;
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();

            // AI run1 -> A
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: blk_a.clone(),
                    parent_id: Some(page_a.clone()),
                    page_id: page_a.clone(),
                    block_type: "paragraph".into(),
                    rank: "a0".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "AI独有写入A" }] }),
                    plain_text: "AI独有写入A".into(),
                    mentions: vec![],
                }],
                true,
                Some(&dev_run1),
            )
            .unwrap();

            // 用户桌面端 -> B
            tx_user_b = apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: blk_b.clone(),
                    parent_id: Some(page_b.clone()),
                    page_id: page_b.clone(),
                    block_type: "paragraph".into(),
                    rank: "a0".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "用户手写关键结论B" }] }),
                    plain_text: "用户手写关键结论B".into(),
                    mentions: vec![],
                }],
                true,
                None,
            )
            .unwrap()
            .tx_id;

            // 普通外部 CLI -> C
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: blk_c_cli.clone(),
                    parent_id: Some(page_c.clone()),
                    page_id: page_c.clone(),
                    block_type: "paragraph".into(),
                    rank: "a0".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "普通CLI同步日志C" }] }),
                    plain_text: "普通CLI同步日志C".into(),
                    mentions: vec![],
                }],
                true,
                Some("cli_deadbeef"),
            )
            .unwrap();

            // 同宿主机另一次 AI run2 -> C
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: blk_c_run2.clone(),
                    parent_id: Some(page_c.clone()),
                    page_id: page_c.clone(),
                    block_type: "paragraph".into(),
                    rank: "a1".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "第二次AI运行内容" }] }),
                    plain_text: "第二次AI运行内容".into(),
                    mentions: vec![],
                }],
                true,
                Some(&dev_run2),
            )
            .unwrap();
        }

        // 缺失标识时不扩大查询范围
        let (_, empty_changes) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before_seq, None).unwrap()
        };
        assert!(empty_changes.tx_ids.is_empty());

        // run1 只归集 A，run2 只归集 C
        let (_, ch1) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before_seq, Some(&dev_run1)).unwrap()
        };
        assert_eq!(ch1.tx_ids.len(), 1);
        assert_eq!(ch1.affected_items.len(), 1);
        assert_eq!(ch1.affected_items[0].id, page_a);

        let (_, ch2) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before_seq, Some(&dev_run2)).unwrap()
        };
        assert_eq!(ch2.tx_ids.len(), 1);
        assert_eq!(ch2.affected_items.len(), 1);
        assert_eq!(ch2.affected_items[0].id, page_c);

        // 场景 5：混入他人事务应直接拒绝整批撤销
        let mut tampered = ch1.tx_ids.clone();
        tampered.push(tx_user_b.clone());
        assert!(undo_agent_run_txs(&state, run1, &tampered).is_err());

        // 正常撤销 run1：仅 A 恢复，B、C 及 run2 和 FTS 检索全部完整保留
        let u1 = undo_agent_run_txs(&state, run1, &ch1.tx_ids).unwrap();
        assert_eq!(u1.undone_tx_count, 1);
        {
            let conn = state.read_conn.lock().unwrap();
            assert!(search_fts(&conn, "AI独有写入A", 10).unwrap().is_empty());
            assert_eq!(search_fts(&conn, "用户手写关键结论B", 10).unwrap().len(), 1);
            assert_eq!(search_fts(&conn, "普通CLI同步日志C", 10).unwrap().len(), 1);
            assert_eq!(search_fts(&conn, "第二次AI运行内容", 10).unwrap().len(), 1);
        }

        // 场景 3：AI 改多块，随后用户编辑其中一块 -> 整批拒绝撤销，其他块也不得被部分回滚
        let run3 = "run_conflict_003";
        let dev_run3 = format_agent_device_id(&state.device_id, run3).unwrap();
        let before3 = {
            let conn = state.read_conn.lock().unwrap();
            query_max_op_seq(&conn).unwrap()
        };
        let blk_k1 = Uuid::now_v7().to_string();
        let blk_k2 = Uuid::now_v7().to_string();
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[
                    MutationOp::UpsertBlock {
                        id: blk_k1.clone(),
                        parent_id: Some(page_a.clone()),
                        page_id: page_a.clone(),
                        block_type: "paragraph".into(),
                        rank: "b0".into(),
                        content: json!({ "inlineContent": [{ "type": "text", "text": "AI块1" }] }),
                        plain_text: "AI块1".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: blk_k2.clone(),
                        parent_id: Some(page_a.clone()),
                        page_id: page_a.clone(),
                        block_type: "paragraph".into(),
                        rank: "b1".into(),
                        content: json!({ "inlineContent": [{ "type": "text", "text": "AI块2" }] }),
                        plain_text: "AI块2".into(),
                        mentions: vec![],
                    },
                ],
                true,
                Some(&dev_run3),
            )
            .unwrap();
            // 用户随后修改 blk_k2
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: blk_k2.clone(),
                    parent_id: Some(page_a.clone()),
                    page_id: page_a.clone(),
                    block_type: "paragraph".into(),
                    rank: "b1".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "用户改写后的块2" }] }),
                    plain_text: "用户改写后的块2".into(),
                    mentions: vec![],
                }],
                true,
                None,
            )
            .unwrap();
        }
        let (_, ch3) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before3, Some(&dev_run3)).unwrap()
        };
        assert!(undo_agent_run_txs(&state, run3, &ch3.tx_ids).is_err());
        // 核验 blk_k1 与用户改写的 blk_k2 均未被部分回滚
        {
            let conn = state.read_conn.lock().unwrap();
            let alive_k1: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM blocks WHERE id = ?1 AND deleted_at IS NULL",
                    params![blk_k1],
                    |r| r.get(0),
                )
                .unwrap();
            let text_k2: String = conn
                .query_row(
                    "SELECT plain_text FROM blocks WHERE id = ?1 AND deleted_at IS NULL",
                    params![blk_k2],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(alive_k1, 1);
            assert_eq!(text_k2, "用户改写后的块2");
        }

        // 场景 3b：用户在 AI 新建父块下新增子块 -> 拒绝连带删除
        let run3b = "run_child_conflict";
        let dev_run3b = format_agent_device_id(&state.device_id, run3b).unwrap();
        let before3b = {
            let conn = state.read_conn.lock().unwrap();
            query_max_op_seq(&conn).unwrap()
        };
        let ai_parent = Uuid::now_v7().to_string();
        let user_child = Uuid::now_v7().to_string();
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: ai_parent.clone(),
                    parent_id: Some(page_a.clone()),
                    page_id: page_a.clone(),
                    block_type: "toggle".into(),
                    rank: "c0".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "AI折叠父块" }] }),
                    plain_text: "AI折叠父块".into(),
                    mentions: vec![],
                }],
                true,
                Some(&dev_run3b),
            )
            .unwrap();
            // 用户在其下新增子块
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: user_child.clone(),
                    parent_id: Some(ai_parent.clone()),
                    page_id: page_a.clone(),
                    block_type: "paragraph".into(),
                    rank: "a0".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "用户新增子块" }] }),
                    plain_text: "用户新增子块".into(),
                    mentions: vec![],
                }],
                true,
                None,
            )
            .unwrap();
        }
        let (_, ch3b) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before3b, Some(&dev_run3b)).unwrap()
        };
        assert!(undo_agent_run_txs(&state, run3b, &ch3b.tx_ids).is_err());

        // 场景 4：插入 AI 草稿后正常编辑其他页面 -> 草稿归属可核验并安全撤销，普通编辑保留
        let run4 = "run_draft_004";
        let draft = append_markdown_draft(&state, &page_a, "草稿段落内容XYZ", run4).unwrap();
        assert!(draft.block_count >= 1);
        // 随后普通桌面编辑页面 B
        let normal_b = Uuid::now_v7().to_string();
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: normal_b.clone(),
                    parent_id: Some(page_b.clone()),
                    page_id: page_b.clone(),
                    block_type: "paragraph".into(),
                    rank: "z9".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "草稿后的普通编辑" }] }),
                    plain_text: "草稿后的普通编辑".into(),
                    mentions: vec![],
                }],
                true,
                None,
            )
            .unwrap();
        }
        let u4 = undo_agent_run_txs(&state, run4, &[draft.tx_id]).unwrap();
        assert_eq!(u4.undone_tx_count, 1);
        {
            let conn = state.read_conn.lock().unwrap();
            assert!(search_fts(&conn, "草稿段落内容XYZ", 10).unwrap().is_empty());
            assert_eq!(search_fts(&conn, "草稿后的普通编辑", 10).unwrap().len(), 1);
        }

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn rejects_undo_on_interleaved_user_edit_and_db_row_property_or_relation_edits() {
        let tmp = std::env::temp_dir().join(format!("kerno-undo-edge-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&tmp).unwrap();
        let state = open_app_state(&tmp, false).unwrap();

        let page_id = Uuid::now_v7().to_string();
        let db_id = Uuid::now_v7().to_string();
        let ref_db_id = Uuid::now_v7().to_string();
        let ref_row_id = Uuid::now_v7().to_string();
        let prop_text_id = Uuid::now_v7().to_string();
        let prop_rel_id = Uuid::now_v7().to_string();

        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[
                    MutationOp::UpsertBlock {
                        id: page_id.clone(),
                        parent_id: None,
                        page_id: page_id.clone(),
                        block_type: "page".into(),
                        rank: "a0".into(),
                        content: json!({ "title": "Original", "icon": "icon:file-text" }),
                        plain_text: "Original".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: db_id.clone(),
                        parent_id: None,
                        page_id: db_id.clone(),
                        block_type: "database".into(),
                        rank: "a1".into(),
                        content: json!({ "title": "测试库", "icon": "icon:database" }),
                        plain_text: "测试库".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: ref_db_id.clone(),
                        parent_id: None,
                        page_id: ref_db_id.clone(),
                        block_type: "database".into(),
                        rank: "a2".into(),
                        content: json!({ "title": "关联目标库", "icon": "icon:database" }),
                        plain_text: "关联目标库".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: ref_row_id.clone(),
                        parent_id: Some(ref_db_id.clone()),
                        page_id: ref_row_id.clone(),
                        block_type: "page".into(),
                        rank: "a0".into(),
                        content: json!({ "title": "目标记录", "icon": "icon:file-text" }),
                        plain_text: "目标记录".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertPropertyDef {
                        id: prop_text_id.clone(),
                        db_id: db_id.clone(),
                        name: "备注".into(),
                        prop_type: "text".into(),
                        rank: "a0".into(),
                        config: json!({}),
                    },
                    MutationOp::UpsertPropertyDef {
                        id: prop_rel_id.clone(),
                        db_id: db_id.clone(),
                        name: "关联".into(),
                        prop_type: "relation".into(),
                        rank: "a1".into(),
                        config: json!({ "target_db_id": ref_db_id }),
                    },
                ],
                true,
                None,
            )
            .unwrap();
        }

        // 回归 1：交错写入（Original -> AI FirstAI -> 用户 USER -> 同轮 AI SecondAI -> 撤销必须被拒绝）
        let run_interleaved = "run_interleaved_001";
        let dev_interleaved = format_agent_device_id(&state.device_id, run_interleaved).unwrap();
        let before_interleaved = {
            let conn = state.read_conn.lock().unwrap();
            query_max_op_seq(&conn).unwrap()
        };
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: page_id.clone(),
                    parent_id: None,
                    page_id: page_id.clone(),
                    block_type: "page".into(),
                    rank: "a0".into(),
                    content: json!({ "title": "FirstAI", "icon": "icon:file-text" }),
                    plain_text: "FirstAI".into(),
                    mentions: vec![],
                }],
                true,
                Some(&dev_interleaved),
            )
            .unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: page_id.clone(),
                    parent_id: None,
                    page_id: page_id.clone(),
                    block_type: "page".into(),
                    rank: "a0".into(),
                    content: json!({ "title": "USER", "icon": "icon:file-text" }),
                    plain_text: "USER".into(),
                    mentions: vec![],
                }],
                true,
                None,
            )
            .unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: page_id.clone(),
                    parent_id: None,
                    page_id: page_id.clone(),
                    block_type: "page".into(),
                    rank: "a0".into(),
                    content: json!({ "title": "SecondAI", "icon": "icon:file-text" }),
                    plain_text: "SecondAI".into(),
                    mentions: vec![],
                }],
                true,
                Some(&dev_interleaved),
            )
            .unwrap();
        }
        let (_, ch_interleaved) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before_interleaved, Some(&dev_interleaved)).unwrap()
        };
        assert_eq!(ch_interleaved.tx_ids.len(), 2);
        assert!(undo_agent_run_txs(&state, run_interleaved, &ch_interleaved.tx_ids).is_err());
        {
            let conn = state.read_conn.lock().unwrap();
            let title: String = conn
                .query_row(
                    "SELECT plain_text FROM blocks WHERE id = ?1 AND deleted_at IS NULL",
                    params![page_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(title, "SecondAI");
        }

        // 回归 2a：AI 新建数据库行记录 -> 用户填写文本属性（prop_val）-> 撤销必须被拒绝且记录存活
        let run_prop = "run_db_prop_002";
        let dev_prop = format_agent_device_id(&state.device_id, run_prop).unwrap();
        let before_prop = {
            let conn = state.read_conn.lock().unwrap();
            query_max_op_seq(&conn).unwrap()
        };
        let row_prop_id = Uuid::now_v7().to_string();
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: row_prop_id.clone(),
                    parent_id: Some(db_id.clone()),
                    page_id: row_prop_id.clone(),
                    block_type: "page".into(),
                    rank: "a0".into(),
                    content: json!({ "title": "AI新建记录A", "icon": "icon:file-text" }),
                    plain_text: "AI新建记录A".into(),
                    mentions: vec![],
                }],
                true,
                Some(&dev_prop),
            )
            .unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::SetPropertyValue {
                    block_id: row_prop_id.clone(),
                    db_id: db_id.clone(),
                    prop_id: prop_text_id.clone(),
                    value: crate::models::PropertyValueInput::Text("用户填写的备注".into()),
                }],
                true,
                None,
            )
            .unwrap();
        }
        let (_, ch_prop) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before_prop, Some(&dev_prop)).unwrap()
        };
        assert!(undo_agent_run_txs(&state, run_prop, &ch_prop.tx_ids).is_err());
        {
            let conn = state.read_conn.lock().unwrap();
            let alive: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM blocks WHERE id = ?1 AND deleted_at IS NULL",
                    params![row_prop_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(alive, 1);
        }

        // 回归 2b：AI 新建数据库行记录 -> 用户设置关联关系（link）-> 撤销必须被拒绝且记录存活
        let run_link = "run_db_link_003";
        let dev_link = format_agent_device_id(&state.device_id, run_link).unwrap();
        let before_link = {
            let conn = state.read_conn.lock().unwrap();
            query_max_op_seq(&conn).unwrap()
        };
        let row_link_id = Uuid::now_v7().to_string();
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: row_link_id.clone(),
                    parent_id: Some(db_id.clone()),
                    page_id: row_link_id.clone(),
                    block_type: "page".into(),
                    rank: "a1".into(),
                    content: json!({ "title": "AI新建记录B", "icon": "icon:file-text" }),
                    plain_text: "AI新建记录B".into(),
                    mentions: vec![],
                }],
                true,
                Some(&dev_link),
            )
            .unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::SetRelationLinks {
                    source_id: row_link_id.clone(),
                    prop_id: prop_rel_id.clone(),
                    targets: vec![crate::models::RelationTargetInput {
                        target_id: ref_row_id.clone(),
                        rank: "a0".into(),
                    }],
                }],
                true,
                None,
            )
            .unwrap();
        }
        let (_, ch_link) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before_link, Some(&dev_link)).unwrap()
        };
        assert!(undo_agent_run_txs(&state, run_link, &ch_link.tx_ids).is_err());
        {
            let conn = state.read_conn.lock().unwrap();
            let alive: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM blocks WHERE id = ?1 AND deleted_at IS NULL",
                    params![row_link_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(alive, 1);
        }

        // 回归 2c：AI 新建数据库 -> 用户新增列定义（prop_def）-> 撤销必须被拒绝
        let run_db = "run_db_schema_004";
        let dev_db = format_agent_device_id(&state.device_id, run_db).unwrap();
        let before_db = {
            let conn = state.read_conn.lock().unwrap();
            query_max_op_seq(&conn).unwrap()
        };
        let ai_db_id = Uuid::now_v7().to_string();
        let user_prop_id = Uuid::now_v7().to_string();
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: ai_db_id.clone(),
                    parent_id: None,
                    page_id: ai_db_id.clone(),
                    block_type: "database".into(),
                    rank: "b0".into(),
                    content: json!({ "title": "AI新建库", "icon": "icon:database" }),
                    plain_text: "AI新建库".into(),
                    mentions: vec![],
                }],
                true,
                Some(&dev_db),
            )
            .unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertPropertyDef {
                    id: user_prop_id.clone(),
                    db_id: ai_db_id.clone(),
                    name: "用户自定义列".into(),
                    prop_type: "text".into(),
                    rank: "a0".into(),
                    config: json!({}),
                }],
                true,
                None,
            )
            .unwrap();
        }
        let (_, ch_db) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before_db, Some(&dev_db)).unwrap()
        };
        assert!(undo_agent_run_txs(&state, run_db, &ch_db.tx_ids).is_err());

        // 回归 3（07）：AI 在库 B 新建记录 -> 用户从库 A 的既有记录关联到它 -> AI 撤销必须拒绝；
        // 且当目标记录被手动软删后，关联筛选 IsNotEmpty / IsEmpty 必须与可见关联数完全一致
        let run_inbound = "run_inbound_rel_005";
        let dev_inbound = format_agent_device_id(&state.device_id, run_inbound).unwrap();
        let before_inbound = {
            let conn = state.read_conn.lock().unwrap();
            query_max_op_seq(&conn).unwrap()
        };
        let ai_target_in_b = Uuid::now_v7().to_string();
        let existing_src_in_a = Uuid::now_v7().to_string();
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            // 先创建库 A 的既有记录
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: existing_src_in_a.clone(),
                    parent_id: Some(db_id.clone()),
                    page_id: existing_src_in_a.clone(),
                    block_type: "page".into(),
                    rank: "z0".into(),
                    content: json!({ "title": "库A既有记录", "icon": "icon:file-text" }),
                    plain_text: "库A既有记录".into(),
                    mentions: vec![],
                }],
                true,
                None,
            )
            .unwrap();
            // AI 在关联目标库中新建记录
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: ai_target_in_b.clone(),
                    parent_id: Some(ref_db_id.clone()),
                    page_id: ai_target_in_b.clone(),
                    block_type: "page".into(),
                    rank: "z0".into(),
                    content: json!({ "title": "AI目标记录", "icon": "icon:file-text" }),
                    plain_text: "AI目标记录".into(),
                    mentions: vec![],
                }],
                true,
                Some(&dev_inbound),
            )
            .unwrap();
            // 用户从库 A 既有记录关联到 AI 新建的目标记录
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::SetRelationLinks {
                    source_id: existing_src_in_a.clone(),
                    prop_id: prop_rel_id.clone(),
                    targets: vec![crate::models::RelationTargetInput {
                        target_id: ai_target_in_b.clone(),
                        rank: "a0".into(),
                    }],
                }],
                true,
                None,
            )
            .unwrap();
        }
        let (_, ch_inbound) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before_inbound, Some(&dev_inbound)).unwrap()
        };
        assert!(undo_agent_run_txs(&state, run_inbound, &ch_inbound.tx_ids).is_err());

        // 手动软删目标记录后，校验 IsNotEmpty 不再误命中该记录，IsEmpty 能正确命中；恢复后关联重新可见
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::SoftDeleteBlock {
                    id: ai_target_in_b.clone(),
                }],
                true,
                None,
            )
            .unwrap();
            let non_empty = crate::query_compiler::execute_two_stage_view_query(
                &conn,
                &crate::models::ViewQuerySpec {
                    db_id: db_id.clone(),
                    filter: Some(crate::models::FilterNode::Rule {
                        rule: crate::models::FilterRule {
                            prop_id: prop_rel_id.clone(),
                            op: crate::models::FilterOp::IsNotEmpty,
                            value: None,
                        },
                    }),
                    sorts: vec![],
                    limit: 100,
                    offset: 0,
                },
            )
            .unwrap();
            assert!(!non_empty.rows.iter().any(|r| r.block.id == existing_src_in_a));

            let empty_res = crate::query_compiler::execute_two_stage_view_query(
                &conn,
                &crate::models::ViewQuerySpec {
                    db_id: db_id.clone(),
                    filter: Some(crate::models::FilterNode::Rule {
                        rule: crate::models::FilterRule {
                            prop_id: prop_rel_id.clone(),
                            op: crate::models::FilterOp::IsEmpty,
                            value: None,
                        },
                    }),
                    sorts: vec![],
                    limit: 100,
                    offset: 0,
                },
            )
            .unwrap();
            assert!(empty_res.rows.iter().any(|r| r.block.id == existing_src_in_a));

            // 恢复目标记录后，非空筛选与关联展示恢复一致
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::RestoreBlock {
                    id: ai_target_in_b.clone(),
                }],
                true,
                None,
            )
            .unwrap();
            let restored_non_empty = crate::query_compiler::execute_two_stage_view_query(
                &conn,
                &crate::models::ViewQuerySpec {
                    db_id: db_id.clone(),
                    filter: Some(crate::models::FilterNode::Rule {
                        rule: crate::models::FilterRule {
                            prop_id: prop_rel_id.clone(),
                            op: crate::models::FilterOp::IsNotEmpty,
                            value: None,
                        },
                    }),
                    sorts: vec![],
                    limit: 100,
                    offset: 0,
                },
            )
            .unwrap();
            let row = restored_non_empty
                .rows
                .iter()
                .find(|r| r.block.id == existing_src_in_a)
                .unwrap();
            assert_eq!(row.properties.get(&prop_rel_id).unwrap().relations.len(), 1);
        }

        let _ = std::fs::remove_dir_all(&tmp);
    }

}
