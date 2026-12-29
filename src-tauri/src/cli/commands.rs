use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{self, Read};
use std::path::PathBuf;
use uuid::Uuid;

use crate::assets::get_workspace_info;
use crate::cli::format::{
    format_db_query_text, format_db_schema_text, format_info_text, format_page_text,
    format_search_text, format_trash_text, format_tree_text,
};
use crate::cli::prop_codec::{
    coerce_property_op, hydrate_props_human, normalize_filter_node, parse_key_value_arg,
    parse_sort_expr, parse_where_expr, resolve_property_def, CliError, CliResult,
};
use crate::db::CliState;
use crate::markdown_io::{
    export_markdown_directory, parse_markdown_to_block_ops, render_page_to_markdown,
};
use crate::models::{
    BlockRow, DatabaseView, FilterNode, HydratedCellValue, LogicalOp, MutationOp, PropertyDef,
    PropertyValueInput, RelationChip, SortRule, ViewQuerySpec,
};
use crate::mutation_engine::{apply_ops, undo_tx};
use crate::query_compiler::{execute_two_stage_view_query, parse_block_row};
use crate::query_engine::{
    export_workspace_json, get_nav_tree, get_trash, load_page, search_fts,
};
use crate::rank::{generate_key_after, generate_n_keys_after};

const MAX_MARKDOWN_BYTES: usize = 2 * 1024 * 1024; // 2 MiB
const MAX_SEARCH_LIMIT: usize = 200;
const MAX_QUERY_LIMIT: usize = 1000;

fn db_hint(state: &CliState) -> String {
    format!("(db: {})", state.db_path.display())
}

fn require_writable(state: &mut CliState) -> CliResult<()> {
    if state.read_only || state.clock.is_none() {
        return Err(CliError::usage(
            "Operation refused: CLI is running in --read-only mode.",
        ));
    }
    Ok(())
}

fn block_title(b: &BlockRow) -> String {
    b.content
        .get("title")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| if !b.plain_text.is_empty() { Some(b.plain_text.as_str()) } else { None })
        .unwrap_or("无标题")
        .to_string()
}

fn block_icon(b: &BlockRow, default_icon: &str) -> String {
    b.content
        .get("icon")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(default_icon)
        .to_string()
}

pub fn read_markdown_input(
    body: Option<String>,
    file: Option<PathBuf>,
    use_stdin: bool,
) -> CliResult<Option<String>> {
    let sources = usize::from(body.is_some()) + usize::from(file.is_some()) + usize::from(use_stdin);
    if sources > 1 {
        return Err(CliError::usage(
            "Specify at most one of --body, --file, or --stdin.",
        ));
    }
    let content = if let Some(b) = body {
        Some(b)
    } else if let Some(path) = file {
        let meta = fs::metadata(&path)
            .map_err(|e| CliError::usage(format!("Cannot read file '{}': {}", path.display(), e)))?;
        if meta.len() as usize > MAX_MARKDOWN_BYTES {
            return Err(CliError::usage(format!(
                "Markdown file exceeds {} byte limit.",
                MAX_MARKDOWN_BYTES
            )));
        }
        let s = fs::read_to_string(&path)
            .map_err(|e| CliError::usage(format!("Failed reading '{}': {}", path.display(), e)))?;
        Some(s)
    } else if use_stdin {
        let mut buf = Vec::new();
        let mut handle = io::stdin().take((MAX_MARKDOWN_BYTES + 1) as u64);
        handle
            .read_to_end(&mut buf)
            .map_err(|e| CliError::runtime(format!("Failed reading stdin: {}", e)))?;
        if buf.len() > MAX_MARKDOWN_BYTES {
            return Err(CliError::usage(format!(
                "Stdin markdown exceeds {} byte limit.",
                MAX_MARKDOWN_BYTES
            )));
        }
        let s = String::from_utf8(buf)
            .map_err(|e| CliError::usage(format!("Stdin is not valid UTF-8: {}", e)))?;
        Some(s)
    } else {
        None
    };

    if let Some(ref s) = content {
        if s.len() > MAX_MARKDOWN_BYTES {
            return Err(CliError::usage(format!(
                "Markdown body exceeds {} byte limit.",
                MAX_MARKDOWN_BYTES
            )));
        }
    }
    Ok(content)
}

fn load_live_block(state: &CliState, id: &str, label: &str) -> CliResult<BlockRow> {
    state
        .conn
        .query_row(
            "SELECT * FROM blocks WHERE id = ?1 AND deleted_at IS NULL",
            params![id],
            parse_block_row,
        )
        .optional()?
        .ok_or_else(|| CliError::not_found(format!("{} not found: {} {}", label, id, db_hint(state))))
}

fn load_db_schema_rows(conn: &Connection, db_id: &str) -> CliResult<(Vec<PropertyDef>, Vec<DatabaseView>)> {
    let prop_defs: Vec<PropertyDef> = {
        let mut stmt = conn.prepare(
            "SELECT id, db_id, name, prop_type, config, rank, updated_at, hlc
             FROM property_defs WHERE db_id = ?1 ORDER BY rank ASC",
        )?;
        let rows = stmt.query_map(params![db_id], |r| {
            let cfg_str: String = r.get(4)?;
            Ok(PropertyDef {
                id: r.get(0)?,
                db_id: r.get(1)?,
                name: r.get(2)?,
                prop_type: r.get(3)?,
                config: serde_json::from_str(&cfg_str).unwrap_or(json!({})),
                rank: r.get(5)?,
                updated_at: r.get(6)?,
                hlc: r.get(7)?,
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()?
    };

    let views: Vec<DatabaseView> = {
        let mut stmt = conn.prepare(
            "SELECT id, db_id, name, view_type, config, rank, updated_at, hlc
             FROM database_views WHERE db_id = ?1 ORDER BY rank ASC",
        )?;
        let rows = stmt.query_map(params![db_id], |r| {
            let cfg_str: String = r.get(4)?;
            Ok(DatabaseView {
                id: r.get(0)?,
                db_id: r.get(1)?,
                name: r.get(2)?,
                view_type: r.get(3)?,
                config: serde_json::from_str(&cfg_str).unwrap_or(json!({})),
                rank: r.get(5)?,
                updated_at: r.get(6)?,
                hlc: r.get(7)?,
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()?
    };

    Ok((prop_defs, views))
}

fn hydrate_single_row_props(
    conn: &Connection,
    row_id: &str,
    defs: &[PropertyDef],
) -> CliResult<Map<String, Value>> {
    let mut cells: HashMap<String, HydratedCellValue> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT prop_id, item_key, val_text, val_num, val_date_end
             FROM property_values WHERE block_id = ?1",
        )?;
        let mapped = stmt.query_map(params![row_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<f64>>(3)?,
                r.get::<_, Option<f64>>(4)?,
            ))
        })?;
        for r in mapped {
            let (pid, item_key, val_text, val_num, val_date_end) = r?;
            let cell = cells.entry(pid.clone()).or_insert_with(|| HydratedCellValue {
                prop_id: pid,
                text: None,
                num: None,
                date_end: None,
                multi: vec![],
                relations: vec![],
            });
            if !item_key.is_empty() {
                if let Some(t) = val_text {
                    cell.multi.push(t);
                }
            } else {
                cell.text = val_text;
                cell.num = val_num;
                cell.date_end = val_date_end;
            }
        }
    }

    if defs.iter().any(|p| p.prop_type == "relation") {
        let mut stmt = conn.prepare(
            "SELECT l.prop_id, l.target_id, t.plain_text
             FROM block_links l
             JOIN blocks t ON t.id = l.target_id AND t.deleted_at IS NULL
             WHERE l.source_id = ?1 AND l.link_type = 'relation'
             ORDER BY l.rank ASC",
        )?;
        let mapped = stmt.query_map(params![row_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
        })?;
        for r in mapped {
            let (pid, target_id, target_title) = r?;
            let cell = cells.entry(pid.clone()).or_insert_with(|| HydratedCellValue {
                prop_id: pid,
                text: None,
                num: None,
                date_end: None,
                multi: vec![],
                relations: vec![],
            });
            cell.relations.push(RelationChip {
                target_id,
                target_title,
            });
        }
    }

    Ok(hydrate_props_human(defs, &cells))
}

fn last_child_rank(conn: &Connection, parent_id: Option<&str>) -> CliResult<Option<String>> {
    let rank = match parent_id {
        Some(pid) => conn
            .query_row(
                "SELECT rank FROM blocks WHERE parent_id = ?1 AND deleted_at IS NULL ORDER BY rank DESC LIMIT 1",
                params![pid],
                |r| r.get::<_, String>(0),
            )
            .optional()?,
        None => conn
            .query_row(
                "SELECT rank FROM blocks WHERE parent_id IS NULL AND deleted_at IS NULL ORDER BY rank DESC LIMIT 1",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()?,
    };
    Ok(rank)
}

fn to_json_pretty(v: &Value) -> CliResult<String> {
    serde_json::to_string_pretty(v).map_err(|e| CliError::runtime(e.to_string()))
}

// ============================================================
// Commands
// ============================================================

pub fn cmd_info(state: &CliState, as_json: bool) -> CliResult<String> {
    let info = get_workspace_info(&state.conn, &state.db_path, &state.assets_dir, &state.device_id)?;
    if as_json {
        let mut val = serde_json::to_value(&info)?;
        if let Some(obj) = val.as_object_mut() {
            obj.insert("runtime".into(), Value::String("cli".to_string()));
            obj.insert("read_only".into(), Value::Bool(state.read_only));
        }
        to_json_pretty(&val)
    } else {
        Ok(format_info_text(&info, state.read_only))
    }
}

pub fn cmd_tree(state: &CliState, include_databases: bool, as_json: bool) -> CliResult<String> {
    let items = get_nav_tree(&state.conn)?;
    let filtered: Vec<_> = items
        .into_iter()
        .filter(|it| include_databases || it.item_type != "database")
        .collect();
    if as_json {
        to_json_pretty(&json!({ "items": filtered }))
    } else {
        Ok(format_tree_text(&filtered, include_databases))
    }
}

pub fn cmd_search(
    state: &CliState,
    query: &str,
    limit: usize,
    filter_type: &str,
    as_json: bool,
) -> CliResult<String> {
    let capped = limit.clamp(1, MAX_SEARCH_LIMIT);
    let mut hits = search_fts(&state.conn, query, capped)?;
    match filter_type {
        "all" => {}
        "page" => hits.retain(|h| h.block_type == "page"),
        "database" => hits.retain(|h| h.block_type == "database"),
        "block" => hits.retain(|h| h.block_type != "page" && h.block_type != "database"),
        other => {
            return Err(CliError::usage(format!(
                "Invalid --type '{}'. Expected: all, page, database, or block.",
                other
            )))
        }
    }
    if as_json {
        to_json_pretty(&json!({ "query": query, "count": hits.len(), "hits": hits }))
    } else {
        Ok(format_search_text(&hits))
    }
}

pub fn cmd_page_get(
    state: &CliState,
    page_id: &str,
    raw_blocks: bool,
    as_json: bool,
) -> CliResult<String> {
    let bundle = load_page(&state.conn, page_id).map_err(|_| {
        CliError::not_found(format!("Page not found: {} {}", page_id, db_hint(state)))
    })?;
    let markdown = render_page_to_markdown(&state.conn, &bundle)?;

    let row_props = if let Some(ref pdb) = bundle.parent_db {
        let (defs, _) = load_db_schema_rows(&state.conn, &pdb.id)?;
        Some(hydrate_single_row_props(&state.conn, &bundle.page.id, &defs)?)
    } else {
        None
    };

    if as_json {
        let children: Vec<Value> = bundle
            .blocks
            .iter()
            .filter(|b| b.block_type == "page" || b.block_type == "database")
            .map(|b| {
                json!({
                    "id": b.id,
                    "type": b.block_type,
                    "title": block_title(b),
                    "icon": block_icon(b, if b.block_type == "database" { "🗂️" } else { "📄" }),
                })
            })
            .collect();

        let mut payload = json!({
            "id": bundle.page.id,
            "type": bundle.page.block_type,
            "title": block_title(&bundle.page),
            "icon": block_icon(&bundle.page, "📄"),
            "parent_id": bundle.page.parent_id,
            "created_at": bundle.page.created_at,
            "updated_at": bundle.page.updated_at,
            "markdown": markdown,
            "children": children,
            "backlinks": bundle.backlinks,
            "parent_db": bundle.parent_db,
            "properties": row_props,
        });
        if raw_blocks {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("blocks".into(), serde_json::to_value(&bundle.blocks)?);
            }
        }
        to_json_pretty(&payload)
    } else {
        Ok(format_page_text(&bundle, &markdown, row_props.as_ref()))
    }
}

pub fn cmd_page_create(
    state: &mut CliState,
    title: &str,
    parent_id: Option<&str>,
    icon: Option<&str>,
    markdown: Option<&str>,
    as_json: bool,
) -> CliResult<String> {
    require_writable(state)?;
    let trimmed_title = title.trim();
    if trimmed_title.is_empty() {
        return Err(CliError::usage("Page --title cannot be empty."));
    }

    if let Some(pid) = parent_id {
        let parent = load_live_block(state, pid, "Parent page")?;
        if parent.block_type != "page" {
            return Err(CliError::usage(format!(
                "Parent '{}' is a '{}', not a 'page'. Use `kerno db add` to insert database rows.",
                pid, parent.block_type
            )));
        }
    }

    let page_id = Uuid::now_v7().to_string();
    let last_rk = last_child_rank(&state.conn, parent_id)?;
    let page_rank = generate_key_after(last_rk.as_deref());
    let icon_str = icon.unwrap_or("📄");

    let mut ops = vec![MutationOp::UpsertBlock {
        id: page_id.clone(),
        parent_id: parent_id.map(|s| s.to_string()),
        page_id: parent_id.map(|s| s.to_string()).unwrap_or_else(|| page_id.clone()),
        block_type: "page".to_string(),
        rank: page_rank,
        content: json!({ "title": trimmed_title, "icon": icon_str }),
        plain_text: trimmed_title.to_string(),
        mentions: vec![],
    }];

    let body_ops = if let Some(md) = markdown {
        parse_markdown_to_block_ops(&state.conn, &page_id, &page_id, md, None)?
    } else {
        vec![]
    };
    let block_count = body_ops.len();
    ops.extend(body_ops);

    let clock = state.clock.as_mut().unwrap();
    let res = apply_ops(&mut state.conn, clock, &ops, true)?;

    if as_json {
        to_json_pretty(&json!({
            "page_id": page_id,
            "title": trimmed_title,
            "parent_id": parent_id,
            "block_count": block_count,
            "tx_id": res.tx_id,
        }))
    } else {
        Ok(format!(
            "Created page '{}' ({}) with {} blocks.\ntx_id: {}",
            trimmed_title, page_id, block_count, res.tx_id
        ))
    }
}

pub fn cmd_page_append(
    state: &mut CliState,
    page_id: &str,
    markdown: &str,
    as_json: bool,
) -> CliResult<String> {
    require_writable(state)?;
    let page = load_live_block(state, page_id, "Page")?;
    if page.block_type != "page" {
        return Err(CliError::usage(format!(
            "Target '{}' is a '{}', not a 'page'.",
            page_id, page.block_type
        )));
    }
    if markdown.trim().is_empty() {
        return Err(CliError::usage("Markdown content to append cannot be empty."));
    }

    let last_rk = last_child_rank(&state.conn, Some(page_id))?;
    let body_ops =
        parse_markdown_to_block_ops(&state.conn, page_id, page_id, markdown, last_rk.as_deref())?;
    let appended_ids: Vec<String> = body_ops
        .iter()
        .filter_map(|op| match op {
            MutationOp::UpsertBlock { id, .. } => Some(id.clone()),
            _ => None,
        })
        .collect();

    let clock = state.clock.as_mut().unwrap();
    let res = apply_ops(&mut state.conn, clock, &body_ops, true)?;

    if as_json {
        to_json_pretty(&json!({
            "page_id": page_id,
            "appended_block_ids": appended_ids,
            "count": appended_ids.len(),
            "tx_id": res.tx_id,
        }))
    } else {
        Ok(format!(
            "Appended {} blocks to page {}.\ntx_id: {}",
            appended_ids.len(),
            page_id,
            res.tx_id
        ))
    }
}

/// 更新页面标题/图标，或安全替换正文 Markdown（P0-1 拓扑保护：先提升嵌套子页面/数据库，再软删旧内容块，再写新块）
pub fn cmd_page_update(
    state: &mut CliState,
    page_id: &str,
    title: Option<&str>,
    icon: Option<&str>,
    markdown: Option<&str>,
    as_json: bool,
) -> CliResult<String> {
    require_writable(state)?;
    if title.is_none() && icon.is_none() && markdown.is_none() {
        return Err(CliError::usage(
            "Provide at least one of --title, --icon, or --body/--file/--stdin.",
        ));
    }

    let page = load_live_block(state, page_id, "Page")?;
    if page.block_type != "page" {
        return Err(CliError::usage(format!(
            "Target '{}' is a '{}', not a 'page'.",
            page_id, page.block_type
        )));
    }

    let mut ops: Vec<MutationOp> = Vec::new();
    let mut preserved_children: Vec<Value> = Vec::new();
    let mut new_block_count = 0usize;

    // 1. 标题/图标更新
    if title.is_some() || icon.is_some() {
        let mut content = page.content.clone();
        if !content.is_object() {
            content = json!({});
        }
        let next_title = title
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| block_title(&page));
        let next_icon = icon
            .map(|i| i.to_string())
            .unwrap_or_else(|| block_icon(&page, "📄"));
        if let Some(obj) = content.as_object_mut() {
            obj.insert("title".into(), Value::String(next_title.clone()));
            obj.insert("icon".into(), Value::String(next_icon));
        }
        ops.push(MutationOp::UpsertBlock {
            id: page.id.clone(),
            parent_id: page.parent_id.clone(),
            page_id: page.page_id.clone(),
            block_type: page.block_type.clone(),
            rank: page.rank.clone(),
            content,
            plain_text: next_title,
            mentions: vec![],
        });
    }

    // 2. 正文替换（带严格拓扑保护，绝不级联误删子页面 / 内嵌数据库 / 关联视图）
    if let Some(md) = markdown {
        let existing_blocks: Vec<BlockRow> = {
            let mut stmt = state.conn.prepare(
                "SELECT * FROM blocks
                 WHERE page_id = ?1 AND id != ?1 AND deleted_at IS NULL
                 ORDER BY rank ASC",
            )?;
            let mapped = stmt.query_map(params![page_id], parse_block_row)?;
            mapped.collect::<std::result::Result<Vec<_>, _>>()?
        };

        let is_protected = |b: &BlockRow| {
            matches!(b.block_type.as_str(), "page" | "database" | "linked_view")
        };

        // 2a. 先找出所有被保护节点（含缩进在容器块内的子页面），按需先提升到 page_id 顶层
        let mut max_top_rank: Option<String> = existing_blocks
            .iter()
            .filter(|b| b.parent_id.as_deref() == Some(page_id))
            .map(|b| b.rank.clone())
            .max();

        let mut hoisted_ids: Vec<&BlockRow> = Vec::new();
        for b in &existing_blocks {
            if is_protected(b) {
                preserved_children.push(json!({
                    "id": b.id,
                    "type": b.block_type,
                    "title": block_title(b),
                    "hoisted": b.parent_id.as_deref() != Some(page_id),
                }));
                if b.parent_id.as_deref() != Some(page_id) {
                    hoisted_ids.push(b);
                }
            }
        }

        if !hoisted_ids.is_empty() {
            let hoist_ranks = generate_n_keys_after(max_top_rank.as_deref(), hoisted_ids.len());
            if let Some(last) = hoist_ranks.last() {
                max_top_rank = Some(last.clone());
            }
            for (b, rk) in hoisted_ids.into_iter().zip(hoist_ranks.into_iter()) {
                ops.push(MutationOp::MoveBlock {
                    id: b.id.clone(),
                    new_parent_id: Some(page_id.to_string()),
                    new_page_id: page_id.to_string(),
                    new_rank: rk,
                });
            }
        }

        // 2b. 先解析新 Markdown 块：若传入了非空内容但解析出 0 个块，拒绝覆盖并保留原正文
        let new_body_ops =
            parse_markdown_to_block_ops(&state.conn, page_id, page_id, md, max_top_rank.as_deref())?;
        if !md.trim().is_empty() && new_body_ops.is_empty() {
            return Err(CliError::usage(
                "Provided Markdown content is non-empty but could not be converted into any blocks; existing page content was preserved.",
            ));
        }

        // 2c. 再软删除所有旧的顶层非保护内容块（其下普通子块会被安全递归软删，但已提升的子页不受影响）
        for b in &existing_blocks {
            if b.parent_id.as_deref() == Some(page_id) && !is_protected(b) {
                ops.push(MutationOp::SoftDeleteBlock { id: b.id.clone() });
            }
        }

        // 2d. 写入新 Markdown 块（排在保留子实体之后，rank 严格递增）
        new_block_count = new_body_ops.len();
        ops.extend(new_body_ops);
    }

    let clock = state.clock.as_mut().unwrap();
    let res = apply_ops(&mut state.conn, clock, &ops, true)?;

    if as_json {
        to_json_pretty(&json!({
            "page_id": page_id,
            "new_block_count": new_block_count,
            "preserved_children": preserved_children,
            "tx_id": res.tx_id,
        }))
    } else {
        Ok(format!(
            "Updated page {} (new_blocks={}, preserved_children={}).\ntx_id: {}",
            page_id,
            new_block_count,
            preserved_children.len(),
            res.tx_id
        ))
    }
}

pub fn cmd_db_create(
    state: &mut CliState,
    title: &str,
    icon: Option<&str>,
    parent_id: Option<&str>,
    schema_json: Option<&str>,
    as_json: bool,
) -> CliResult<String> {
    require_writable(state)?;
    let trimmed_title = title.trim();
    if trimmed_title.is_empty() {
        return Err(CliError::usage("Database --title cannot be empty."));
    }

    let page_id = if let Some(pid) = parent_id {
        let exists: bool = state
            .conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM blocks WHERE id = ?1 AND deleted_at IS NULL)",
                params![pid],
                |r| r.get(0),
            )?;
        if !exists {
            return Err(CliError::not_found(format!(
                "Parent block not found: {} {}",
                pid,
                db_hint(state)
            )));
        }
        pid.to_string()
    } else {
        String::new()
    };

    let last_rank: Option<String> = match parent_id {
        Some(pid) => state
            .conn
            .query_row(
                "SELECT rank FROM blocks WHERE parent_id = ?1 AND deleted_at IS NULL ORDER BY rank DESC LIMIT 1",
                params![pid],
                |r| r.get(0),
            )
            .optional()?,
        None => state
            .conn
            .query_row(
                "SELECT rank FROM blocks WHERE parent_id IS NULL AND deleted_at IS NULL ORDER BY rank DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .optional()?,
    };
    let db_rank = generate_key_after(last_rank.as_deref());
    let db_id = Uuid::now_v7().to_string();
    let db_icon = icon.unwrap_or("🗂️").to_string();
    let effective_page_id = if page_id.is_empty() {
        db_id.clone()
    } else {
        page_id
    };

    let mut ops: Vec<MutationOp> = vec![MutationOp::UpsertBlock {
        id: db_id.clone(),
        parent_id: parent_id.map(|s| s.to_string()),
        page_id: effective_page_id,
        block_type: "database".to_string(),
        rank: db_rank,
        content: json!({ "title": trimmed_title, "icon": db_icon }),
        plain_text: trimmed_title.to_string(),
        mentions: vec![],
    }];

    let default_colors = [
        "#dbeafe", "#dcfce7", "#ede9fe", "#ffedd5", "#fce7f3", "#e5e7eb", "#fef3c7", "#cffafe",
    ];
    let mut created_props: Vec<Value> = Vec::new();
    let mut first_select_prop_id: Option<String> = None;

    if let Some(raw_schema) = schema_json {
        let items: Vec<Value> = serde_json::from_str(raw_schema)
            .map_err(|e| CliError::usage(format!("Invalid --schema-json array: {}", e)))?;
        let ranks = generate_n_keys_after(None, items.len());
        for (idx, item) in items.into_iter().enumerate() {
            let name = item
                .get("name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| CliError::usage("Each schema column must have a non-empty 'name'."))?
                .to_string();
            let prop_type = item
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or("text")
                .to_string();
            if !matches!(
                prop_type.as_str(),
                "text" | "url" | "number" | "checkbox" | "select" | "multi_select" | "date" | "relation"
            ) {
                return Err(CliError::usage(format!(
                    "Unsupported column type '{}' for '{}'.",
                    prop_type, name
                )));
            }
            let prop_id = format!("p_{}", Uuid::now_v7());
            let mut config = item
                .get("config")
                .cloned()
                .unwrap_or_else(|| json!({}));
            if let Some(opts) = item.get("options").and_then(|v| v.as_array()) {
                let mut normalized = Vec::new();
                for (oi, opt) in opts.iter().enumerate() {
                    let color = default_colors[oi % default_colors.len()];
                    if let Some(lbl) = opt.as_str() {
                        normalized.push(json!({
                            "id": format!("opt_{}", Uuid::now_v7()),
                            "label": lbl,
                            "color": color,
                        }));
                    } else if let Some(obj) = opt.as_object() {
                        let lbl = obj
                            .get("label")
                            .and_then(|v| v.as_str())
                            .ok_or_else(|| CliError::usage("Option object requires 'label'."))?;
                        let oid = obj
                            .get("id")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string())
                            .unwrap_or_else(|| format!("opt_{}", Uuid::now_v7()));
                        let c = obj
                            .get("color")
                            .and_then(|v| v.as_str())
                            .unwrap_or(color);
                        normalized.push(json!({ "id": oid, "label": lbl, "color": c }));
                    }
                }
                config = json!({ "options": normalized });
            }
            if prop_type == "select" && first_select_prop_id.is_none() {
                first_select_prop_id = Some(prop_id.clone());
            }
            created_props.push(json!({ "id": prop_id, "name": name, "type": prop_type }));
            ops.push(MutationOp::UpsertPropertyDef {
                id: prop_id,
                db_id: db_id.clone(),
                name,
                prop_type,
                config,
                rank: ranks[idx].clone(),
            });
        }
    } else {
        let ranks = generate_n_keys_after(None, 3);
        let p_status = format!("p_{}", Uuid::now_v7());
        first_select_prop_id = Some(p_status.clone());
        ops.push(MutationOp::UpsertPropertyDef {
            id: p_status.clone(),
            db_id: db_id.clone(),
            name: "状态".to_string(),
            prop_type: "select".to_string(),
            config: json!({
                "options": [
                    { "id": "opt_todo", "label": "待办", "color": "#e5e7eb" },
                    { "id": "opt_doing", "label": "进行中", "color": "#dbeafe" },
                    { "id": "opt_done", "label": "已完成", "color": "#dcfce7" }
                ]
            }),
            rank: ranks[0].clone(),
        });
        ops.push(MutationOp::UpsertPropertyDef {
            id: format!("p_{}", Uuid::now_v7()),
            db_id: db_id.clone(),
            name: "标签".to_string(),
            prop_type: "multi_select".to_string(),
            config: json!({ "options": [] }),
            rank: ranks[1].clone(),
        });
        ops.push(MutationOp::UpsertPropertyDef {
            id: format!("p_{}", Uuid::now_v7()),
            db_id: db_id.clone(),
            name: "更新日期".to_string(),
            prop_type: "date".to_string(),
            config: json!({}),
            rank: ranks[2].clone(),
        });
        created_props.push(json!({ "id": p_status, "name": "状态", "type": "select" }));
    }

    let view_count = if first_select_prop_id.is_some() { 2 } else { 1 };
    let view_ranks = generate_n_keys_after(None, view_count);
    ops.push(MutationOp::UpsertView {
        id: Uuid::now_v7().to_string(),
        db_id: db_id.clone(),
        name: "全部文档".to_string(),
        view_type: "table".to_string(),
        config: json!({ "sorts": [] }),
        rank: view_ranks[0].clone(),
    });
    if let Some(group_prop) = first_select_prop_id {
        ops.push(MutationOp::UpsertView {
            id: Uuid::now_v7().to_string(),
            db_id: db_id.clone(),
            name: "分类看板".to_string(),
            view_type: "board".to_string(),
            config: json!({ "group_by": group_prop }),
            rank: view_ranks[1].clone(),
        });
    }

    let clock = state.clock.as_mut().unwrap();
    let res = apply_ops(&mut state.conn, clock, &ops, true)?;

    if as_json {
        to_json_pretty(&json!({
            "db_id": db_id,
            "title": trimmed_title,
            "icon": db_icon,
            "properties": created_props,
            "tx_id": res.tx_id,
        }))
    } else {
        Ok(format!(
            "Created database {} {} ({})\ntx_id: {}",
            db_icon, trimmed_title, db_id, res.tx_id
        ))
    }
}

pub fn cmd_db_schema(state: &CliState, db_id: &str, as_json: bool) -> CliResult<String> {
    let db = load_live_block(state, db_id, "Database")?;
    if db.block_type != "database" {
        return Err(CliError::usage(format!(
            "Block '{}' is a '{}', not a 'database'.",
            db_id, db.block_type
        )));
    }
    let (defs, views) = load_db_schema_rows(&state.conn, db_id)?;
    let row_count: i64 = state.conn.query_row(
        "SELECT COUNT(*) FROM blocks WHERE parent_id = ?1 AND type = 'page' AND deleted_at IS NULL",
        params![db_id],
        |r| r.get(0),
    )?;
    let title = block_title(&db);
    let icon = block_icon(&db, "🗂️");

    if as_json {
        to_json_pretty(&json!({
            "id": db_id,
            "title": title,
            "icon": icon,
            "row_count": row_count,
            "property_defs": defs,
            "views": views,
        }))
    } else {
        Ok(format_db_schema_text(db_id, &title, &icon, &defs, &views, row_count))
    }
}

#[allow(clippy::too_many_arguments)]
pub fn cmd_db_query(
    state: &CliState,
    db_id: &str,
    view_ref: Option<&str>,
    where_exprs: &[String],
    filter_json: Option<&str>,
    sort_exprs: &[String],
    limit: usize,
    offset: usize,
    as_json: bool,
) -> CliResult<String> {
    let db = load_live_block(state, db_id, "Database")?;
    if db.block_type != "database" {
        return Err(CliError::usage(format!(
            "Block '{}' is a '{}', not a 'database'.",
            db_id, db.block_type
        )));
    }
    let (defs, views) = load_db_schema_rows(&state.conn, db_id)?;

    let mut filter_parts: Vec<FilterNode> = Vec::new();
    let mut sorts: Vec<SortRule> = Vec::new();

    // 1. 若指定 --view，先继承该视图保存的过滤与排序
    if let Some(vref) = view_ref {
        let matched = views
            .iter()
            .find(|v| v.id == vref)
            .or_else(|| views.iter().find(|v| v.name == vref))
            .or_else(|| views.iter().find(|v| v.name.to_lowercase() == vref.to_lowercase()))
            .ok_or_else(|| {
                let avail: Vec<String> = views
                    .iter()
                    .map(|v| format!("{} ({})", v.name, v.id))
                    .collect();
                CliError::not_found(format!(
                    "View '{}' not found in database {}. Available views: [{}] {}",
                    vref,
                    db_id,
                    avail.join(", "),
                    db_hint(state)
                ))
            })?;

        if let Some(f_val) = matched.config.get("filter") {
            if !f_val.is_null() {
                if let Ok(node) = serde_json::from_value::<FilterNode>(f_val.clone()) {
                    filter_parts.push(node);
                }
            }
        }
        if let Some(s_val) = matched.config.get("sorts") {
            if let Ok(vs) = serde_json::from_value::<Vec<SortRule>>(s_val.clone()) {
                sorts = vs;
            }
        }
    }

    // 2. 叠加 --where（AND 合并）
    for expr in where_exprs {
        filter_parts.push(parse_where_expr(&state.conn, expr, &defs)?);
    }

    // 3. 叠加 --filter-json（AND 合并）
    if let Some(fj) = filter_json {
        let parsed: FilterNode = serde_json::from_str(fj)?;
        filter_parts.push(normalize_filter_node(parsed, &defs)?);
    }

    let combined_filter = match filter_parts.len() {
        0 => None,
        1 => Some(filter_parts.remove(0)),
        _ => Some(FilterNode::Group {
            op: LogicalOp::And,
            children: filter_parts,
        }),
    };

    // 4. 若用户显式传 --sort，覆盖视图默认排序
    if !sort_exprs.is_empty() {
        sorts.clear();
        for s in sort_exprs {
            sorts.push(parse_sort_expr(s, &defs)?);
        }
    }

    let capped_limit = limit.clamp(1, MAX_QUERY_LIMIT);
    let res = execute_two_stage_view_query(
        &state.conn,
        &ViewQuerySpec {
            db_id: db_id.to_string(),
            filter: combined_filter,
            sorts,
            limit: capped_limit,
            offset,
        },
    )?;

    let mut table_rows: Vec<(String, String, Map<String, Value>)> = Vec::with_capacity(res.rows.len());
    let mut json_rows: Vec<Value> = Vec::with_capacity(res.rows.len());

    for row in &res.rows {
        let title = block_title(&row.block);
        let human = hydrate_props_human(&res.property_defs, &row.properties);
        json_rows.push(json!({
            "id": row.block.id,
            "title": title,
            "icon": block_icon(&row.block, "📄"),
            "created_at": row.block.created_at,
            "updated_at": row.block.updated_at,
            "properties": human,
        }));
        table_rows.push((row.block.id.clone(), title, human));
    }

    if as_json {
        to_json_pretty(&json!({
            "db_id": db_id,
            "db_title": block_title(&res.db),
            "total": res.total,
            "count": json_rows.len(),
            "limit": capped_limit,
            "offset": offset,
            "query_ms": res.query_ms,
            "rows": json_rows,
        }))
    } else {
        Ok(format_db_query_text(
            &block_title(&res.db),
            &res.property_defs,
            &table_rows,
            res.total,
            res.query_ms,
        ))
    }
}

#[allow(clippy::too_many_arguments)]
pub fn cmd_db_add(
    state: &mut CliState,
    db_id: &str,
    title: &str,
    icon: Option<&str>,
    sets: &[String],
    props_json: Option<&str>,
    markdown: Option<&str>,
    as_json: bool,
) -> CliResult<String> {
    require_writable(state)?;
    let trimmed_title = title.trim();
    if trimmed_title.is_empty() {
        return Err(CliError::usage("Row --title cannot be empty."));
    }

    let db = load_live_block(state, db_id, "Database")?;
    if db.block_type != "database" {
        return Err(CliError::usage(format!(
            "Target '{}' is a '{}', not a 'database'.",
            db_id, db.block_type
        )));
    }
    let (defs, _) = load_db_schema_rows(&state.conn, db_id)?;

    let row_id = Uuid::now_v7().to_string();
    let last_rk = last_child_rank(&state.conn, Some(db_id))?;
    let row_rank = generate_key_after(last_rk.as_deref());
    let icon_str = icon.unwrap_or("📄");

    let mut ops: Vec<MutationOp> = vec![MutationOp::UpsertBlock {
        id: row_id.clone(),
        parent_id: Some(db_id.to_string()),
        page_id: row_id.clone(),
        block_type: "page".to_string(),
        rank: row_rank,
        content: json!({ "title": trimmed_title, "icon": icon_str }),
        plain_text: trimmed_title.to_string(),
        mentions: vec![],
    }];

    // 合并 --props-json 与 --set（--set 后置覆盖）
    let mut prop_entries: Vec<(String, Value)> = Vec::new();
    if let Some(pj) = props_json {
        let parsed: Value = serde_json::from_str(pj)?;
        let obj = parsed.as_object().ok_or_else(|| {
            CliError::usage("--props-json must be a JSON object mapping property names to values.")
        })?;
        for (k, v) in obj {
            prop_entries.push((k.clone(), v.clone()));
        }
    }
    for s in sets {
        let (k, v) = parse_key_value_arg(s)?;
        prop_entries.push((k, Value::String(v)));
    }

    for (k, v) in prop_entries {
        let prop = resolve_property_def(&defs, &k)?;
        let op = coerce_property_op(&state.conn, &row_id, db_id, prop, &v)?;
        ops.push(op);
    }

    let body_ops = if let Some(md) = markdown {
        parse_markdown_to_block_ops(&state.conn, &row_id, &row_id, md, None)?
    } else {
        vec![]
    };
    let body_count = body_ops.len();
    ops.extend(body_ops);

    let clock = state.clock.as_mut().unwrap();
    let res = apply_ops(&mut state.conn, clock, &ops, true)?;

    if as_json {
        to_json_pretty(&json!({
            "row_id": row_id,
            "db_id": db_id,
            "title": trimmed_title,
            "body_blocks": body_count,
            "tx_id": res.tx_id,
        }))
    } else {
        Ok(format!(
            "Added row '{}' ({}) to database {}.\ntx_id: {}",
            trimmed_title, row_id, db_id, res.tx_id
        ))
    }
}

#[allow(clippy::too_many_arguments)]
pub fn cmd_db_update(
    state: &mut CliState,
    row_id: &str,
    title: Option<&str>,
    icon: Option<&str>,
    sets: &[String],
    unsets: &[String],
    props_json: Option<&str>,
    as_json: bool,
) -> CliResult<String> {
    require_writable(state)?;
    if title.is_none() && icon.is_none() && sets.is_empty() && unsets.is_empty() && props_json.is_none() {
        return Err(CliError::usage(
            "Provide at least one of --title, --icon, --set, --unset, or --props-json.",
        ));
    }

    let row = load_live_block(state, row_id, "Database row")?;
    let db_id = row.parent_id.clone().ok_or_else(|| {
        CliError::usage(format!("Block '{}' does not belong to any database.", row_id))
    })?;
    let parent_db = load_live_block(state, &db_id, "Parent database")?;
    if parent_db.block_type != "database" {
        return Err(CliError::usage(format!(
            "Block '{}' parent '{}' is a '{}', not a 'database'. Use `kerno page update` instead.",
            row_id, db_id, parent_db.block_type
        )));
    }
    let (defs, _) = load_db_schema_rows(&state.conn, &db_id)?;

    let mut ops: Vec<MutationOp> = Vec::new();
    if title.is_some() || icon.is_some() {
        let mut content = row.content.clone();
        if !content.is_object() {
            content = json!({});
        }
        let next_title = title
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| block_title(&row));
        let next_icon = icon
            .map(|i| i.to_string())
            .unwrap_or_else(|| block_icon(&row, "📄"));
        if let Some(obj) = content.as_object_mut() {
            obj.insert("title".into(), Value::String(next_title.clone()));
            obj.insert("icon".into(), Value::String(next_icon));
        }
        ops.push(MutationOp::UpsertBlock {
            id: row.id.clone(),
            parent_id: row.parent_id.clone(),
            page_id: row.page_id.clone(),
            block_type: row.block_type.clone(),
            rank: row.rank.clone(),
            content,
            plain_text: next_title,
            mentions: vec![],
        });
    }

    let mut prop_entries: Vec<(String, Value)> = Vec::new();
    if let Some(pj) = props_json {
        let parsed: Value = serde_json::from_str(pj)?;
        let obj = parsed.as_object().ok_or_else(|| {
            CliError::usage("--props-json must be a JSON object mapping property names to values.")
        })?;
        for (k, v) in obj {
            prop_entries.push((k.clone(), v.clone()));
        }
    }
    for s in sets {
        let (k, v) = parse_key_value_arg(s)?;
        prop_entries.push((k, Value::String(v)));
    }
    for u in unsets {
        let prop = resolve_property_def(&defs, u)?;
        if prop.prop_type == "relation" {
            ops.push(MutationOp::SetRelationLinks {
                source_id: row_id.to_string(),
                prop_id: prop.id.clone(),
                targets: vec![],
            });
        } else {
            ops.push(MutationOp::SetPropertyValue {
                block_id: row_id.to_string(),
                db_id: db_id.clone(),
                prop_id: prop.id.clone(),
                value: PropertyValueInput::Empty,
            });
        }
    }

    for (k, v) in prop_entries {
        let prop = resolve_property_def(&defs, &k)?;
        let op = coerce_property_op(&state.conn, row_id, &db_id, prop, &v)?;
        ops.push(op);
    }

    let clock = state.clock.as_mut().unwrap();
    let res = apply_ops(&mut state.conn, clock, &ops, true)?;

    if as_json {
        to_json_pretty(&json!({
            "row_id": row_id,
            "db_id": db_id,
            "tx_id": res.tx_id,
        }))
    } else {
        Ok(format!("Updated database row {}.\ntx_id: {}", row_id, res.tx_id))
    }
}

pub fn cmd_delete(state: &mut CliState, id: &str, as_json: bool) -> CliResult<String> {
    require_writable(state)?;
    let blk = load_live_block(state, id, "Block")?;
    let clock = state.clock.as_mut().unwrap();
    let res = apply_ops(
        &mut state.conn,
        clock,
        &[MutationOp::SoftDeleteBlock { id: id.to_string() }],
        true,
    )?;
    if as_json {
        to_json_pretty(&json!({
            "deleted_id": id,
            "type": blk.block_type,
            "title": block_title(&blk),
            "tx_id": res.tx_id,
        }))
    } else {
        Ok(format!(
            "Moved '{}' ({}) to trash.\ntx_id: {}",
            block_title(&blk),
            id,
            res.tx_id
        ))
    }
}

pub fn cmd_trash_list(state: &CliState, as_json: bool) -> CliResult<String> {
    let items = get_trash(&state.conn)?;
    if as_json {
        to_json_pretty(&json!({ "count": items.len(), "items": items }))
    } else {
        Ok(format_trash_text(&items))
    }
}

pub fn cmd_trash_restore(state: &mut CliState, id: &str, as_json: bool) -> CliResult<String> {
    require_writable(state)?;
    let exists: Option<i64> = state
        .conn
        .query_row(
            "SELECT 1 FROM blocks WHERE id = ?1 AND trashed_by = ?1 AND deleted_at IS NOT NULL",
            params![id],
            |r| r.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(CliError::not_found(format!(
            "Trash item not found: {} {}",
            id,
            db_hint(state)
        )));
    }

    let clock = state.clock.as_mut().unwrap();
    let res = apply_ops(
        &mut state.conn,
        clock,
        &[MutationOp::RestoreBlock { id: id.to_string() }],
        true,
    )?;
    if as_json {
        to_json_pretty(&json!({
            "restored_id": id,
            "tx_id": res.tx_id,
        }))
    } else {
        Ok(format!("Restored {} from trash.\ntx_id: {}", id, res.tx_id))
    }
}

pub fn cmd_undo(state: &mut CliState, tx_id: &str, as_json: bool) -> CliResult<String> {
    require_writable(state)?;
    let (total_ops, undoable_ops): (i64, i64) = state.conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(CASE WHEN inverse_payload IS NOT NULL THEN 1 ELSE 0 END), 0)
         FROM op_log WHERE tx_id = ?1",
        params![tx_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if total_ops == 0 {
        return Err(CliError::not_found(format!(
            "Transaction not found: {} {}",
            tx_id,
            db_hint(state)
        )));
    }
    if undoable_ops == 0 {
        return Err(CliError::usage(format!(
            "Transaction {} has no undoable inverse operations.",
            tx_id
        )));
    }

    let clock = state.clock.as_mut().unwrap();
    let res = undo_tx(&mut state.conn, clock, tx_id)?;
    if as_json {
        to_json_pretty(&json!({
            "undone_tx_id": tx_id,
            "new_tx_id": res.tx_id,
            "affected_block_ids": res.affected_block_ids,
        }))
    } else {
        Ok(format!(
            "Undid transaction {} (affected {} blocks).",
            tx_id,
            res.affected_block_ids.len()
        ))
    }
}

pub fn cmd_export_md(state: &CliState, out_dir: Option<PathBuf>, as_json: bool) -> CliResult<String> {
    let base = out_dir.unwrap_or_else(|| state.exports_dir.clone());
    let res = export_markdown_directory(&state.conn, &state.assets_dir, &base)?;
    if as_json {
        to_json_pretty(&serde_json::to_value(&res)?)
    } else {
        Ok(format!(
            "Exported {} pages, {} databases, {} assets to:\n{}",
            res.page_count, res.database_count, res.asset_count, res.export_dir
        ))
    }
}

pub fn cmd_export_json(state: &CliState) -> CliResult<String> {
    let payload = export_workspace_json(&state.conn, Some(&state.assets_dir))?;
    to_json_pretty(&payload)
}
