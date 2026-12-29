use anyhow::{anyhow, Result};
use base64::Engine as _;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use crate::fts::{build_fts_match_query, tokenize_for_fts};
use crate::models::{
    BacklinkItem, BlockRow, DatabaseRowOption, NavItem, PageBundle, ParentDbInfo, SearchHit,
    TrashItem,
};
use crate::query_compiler::parse_block_row;

fn extract_title_icon(content: &Value, plain_text: &str, default_icon: &str) -> (String, String) {
    let title = content
        .get("title")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| if !plain_text.is_empty() { Some(plain_text) } else { None })
        .unwrap_or("无标题")
        .to_string();
    let icon = content
        .get("icon")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(default_icon)
        .to_string();
    (title, icon)
}

pub fn get_nav_tree(conn: &Connection) -> Result<Vec<NavItem>> {
    let mut stmt = conn.prepare(
        "SELECT
           b.id,
           b.parent_id,
           b.page_id,
           CASE WHEN b.page_id = b.id THEN NULL ELSE b.page_id END AS nav_parent_id,
           b.type,
           b.rank,
           b.content,
           b.plain_text,
           b.updated_at
         FROM blocks b
         LEFT JOIN blocks p ON p.id = b.parent_id
         WHERE b.type IN ('page', 'database')
           AND b.deleted_at IS NULL
           AND (b.parent_id IS NULL OR p.type != 'database')
         ORDER BY b.rank ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let item_type: String = r.get(4)?;
        let content_str: String = r.get(6)?;
        let plain_text: String = r.get(7)?;
        let content: Value = serde_json::from_str(&content_str).unwrap_or(json!({}));
        let def_icon = if item_type == "database" { "🗂️" } else { "📄" };
        let (title, icon) = extract_title_icon(&content, &plain_text, def_icon);
        Ok(NavItem {
            id: r.get(0)?,
            parent_id: r.get(1)?,
            page_id: r.get(2)?,
            nav_parent_id: r.get(3)?,
            item_type,
            rank: r.get(5)?,
            title,
            icon,
            updated_at: r.get(8)?,
        })
    })?;
    Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
}

pub fn load_page(conn: &Connection, page_id: &str) -> Result<PageBundle> {
    let all: Vec<BlockRow> = {
        let mut stmt = conn.prepare(
            "SELECT * FROM blocks
             WHERE (id = ?1 OR page_id = ?1) AND deleted_at IS NULL
             ORDER BY rank ASC",
        )?;
        let mapped = stmt.query_map([page_id], parse_block_row)?;
        mapped.collect::<std::result::Result<Vec<_>, _>>()?
    };

    let page = all
        .iter()
        .find(|b| b.id == page_id)
        .cloned()
        .ok_or_else(|| anyhow!("Page not found: {}", page_id))?;

    let blocks: Vec<BlockRow> = all.into_iter().filter(|b| b.id != page_id).collect();

    let backlinks: Vec<BacklinkItem> = {
        let mut stmt = conn.prepare(
            "SELECT
               l.source_id,
               l.link_type,
               s.page_id AS source_page_id,
               s.plain_text AS snippet,
               p.content AS page_content,
               p.plain_text AS page_plain
             FROM block_links l
             JOIN blocks s ON s.id = l.source_id AND s.deleted_at IS NULL
             LEFT JOIN blocks p ON p.id = s.page_id AND p.deleted_at IS NULL
             WHERE l.target_id = ?1",
        )?;
        let mapped = stmt.query_map([page_id], |r| {
            let snippet_full: String = r.get(3)?;
            let p_content_str: Option<String> = r.get(4)?;
            let p_plain: Option<String> = r.get(5)?;
            let p_val: Value = p_content_str
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or(json!({}));
            let (p_title, p_icon) =
                extract_title_icon(&p_val, p_plain.as_deref().unwrap_or(""), "📄");
            Ok(BacklinkItem {
                source_id: r.get(0)?,
                link_type: r.get(1)?,
                source_page_id: r.get(2)?,
                source_page_title: p_title,
                source_page_icon: p_icon,
                snippet: snippet_full.chars().take(120).collect(),
            })
        })?;
        mapped.collect::<std::result::Result<Vec<_>, _>>()?
    };

    let parent_db = if let Some(ref pid) = page.parent_id {
        conn.query_row(
            "SELECT id, type, content, plain_text FROM blocks WHERE id = ?1 AND deleted_at IS NULL",
            [pid],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            },
        )
        .optional()?
        .and_then(|(id, btype, c_str, pt)| {
            if btype != "database" {
                return None;
            }
            let c: Value = serde_json::from_str(&c_str).unwrap_or(json!({}));
            let (title, icon) = extract_title_icon(&c, &pt, "🗂️");
            Some(ParentDbInfo { id, title, icon })
        })
    } else {
        None
    };

    Ok(PageBundle {
        page,
        blocks,
        backlinks,
        parent_db,
    })
}

pub fn search_fts(conn: &Connection, raw_query: &str, limit: usize) -> Result<Vec<SearchHit>> {
    search_fts_filtered(conn, raw_query, limit, "all")
}

/// 全文检索（支持类型过滤先于 LIMIT 生效，并对精确标题 / 连续短语优先加权，宽松分词作为次级召回）
pub fn search_fts_filtered(
    conn: &Connection,
    raw_query: &str,
    limit: usize,
    filter_type: &str,
) -> Result<Vec<SearchHit>> {
    let match_expr = build_fts_match_query(raw_query);
    if match_expr.is_empty() || limit == 0 {
        return Ok(vec![]);
    }

    let type_clause = match filter_type {
        "all" => "",
        "page" => " AND b.type = 'page'",
        "database" => " AND b.type = 'database'",
        "block" => " AND b.type NOT IN ('page', 'database')",
        _ => return Err(anyhow!("Invalid search filter type: {}", filter_type)),
    };

    // 先按类型过滤拉取宽候选集，再按连续短语与标题精确度重排后截断至 limit
    let candidate_limit = (limit.saturating_mul(6)).clamp(60, 500);
    let sql = format!(
        "SELECT
           b.id AS block_id,
           CASE WHEN b.type IN ('page', 'database') THEN b.id ELSE b.page_id END AS target_page_id,
           b.type AS block_type,
           b.plain_text AS snippet,
           bm25(blocks_fts) AS score,
           p.content AS page_content,
           p.plain_text AS page_plain
         FROM blocks_fts
         JOIN blocks b ON b.seq = blocks_fts.rowid
         LEFT JOIN blocks p ON p.id = (CASE WHEN b.type IN ('page', 'database') THEN b.id ELSE b.page_id END)
         WHERE blocks_fts MATCH ?1 AND b.deleted_at IS NULL{}
         ORDER BY score ASC
         LIMIT ?2",
        type_clause
    );

    let q_norm = raw_query.trim().to_lowercase();
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![match_expr, candidate_limit as i64], |r| {
        let btype: String = r.get(2)?;
        let snippet_full: String = r.get(3)?;
        let p_content_str: Option<String> = r.get(5)?;
        let p_plain: Option<String> = r.get(6)?;
        let p_val: Value = p_content_str
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or(json!({}));
        let def_icon = if btype == "database" { "🗂️" } else { "📄" };
        let (p_title, p_icon) = extract_title_icon(&p_val, p_plain.as_deref().unwrap_or(""), def_icon);
        let raw_score: f64 = r.get(4)?;
        Ok((
            SearchHit {
                block_id: r.get(0)?,
                page_id: r.get(1)?,
                page_title: p_title,
                page_icon: p_icon,
                block_type: btype,
                snippet: snippet_full.chars().take(160).collect(),
                score: raw_score,
            },
            snippet_full,
        ))
    })?;

    let mut ranked: Vec<(u8, usize, f64, SearchHit)> = Vec::new();
    for row in rows {
        let (hit, snippet_full) = row?;
        let is_container = hit.block_type == "page" || hit.block_type == "database";
        let title_lower = hit.page_title.to_lowercase();
        let text_lower = snippet_full.to_lowercase();

        // 0: 标题精确相等  1: 标题前缀连续命中  2: 标题连续包含  3: 正文连续短语包含  4: 宽松分词召回
        let tier: u8 = if !q_norm.is_empty() && is_container && title_lower == q_norm {
            0
        } else if !q_norm.is_empty() && is_container && title_lower.starts_with(&q_norm) {
            1
        } else if !q_norm.is_empty() && is_container && title_lower.contains(&q_norm) {
            2
        } else if !q_norm.is_empty() && text_lower.contains(&q_norm) {
            3
        } else {
            4
        };
        let len_tie = if is_container {
            hit.page_title.chars().count()
        } else {
            snippet_full.chars().count()
        };
        ranked.push((tier, len_tie, hit.score, hit));
    }

    ranked.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.2.partial_cmp(&b.2).unwrap_or(std::cmp::Ordering::Equal))
            .then_with(|| a.1.cmp(&b.1))
    });

    Ok(ranked.into_iter().take(limit).map(|(_, _, _, h)| h).collect())
}

pub fn get_trash(conn: &Connection) -> Result<Vec<TrashItem>> {
    let mut stmt = conn.prepare(
        "SELECT
           b.id, b.type, b.content, b.plain_text, b.deleted_at,
           (SELECT COUNT(*) - 1 FROM blocks c WHERE c.trashed_by = b.id) AS descendant_count
         FROM blocks b
         WHERE b.deleted_at IS NOT NULL AND b.trashed_by = b.id
         ORDER BY b.deleted_at DESC",
    )?;
    let rows = stmt.query_map([], |r| {
        let item_type: String = r.get(1)?;
        let c_str: String = r.get(2)?;
        let pt: String = r.get(3)?;
        let c: Value = serde_json::from_str(&c_str).unwrap_or(json!({}));
        let short_pt: String = pt.chars().take(40).collect();
        let (title, icon) = extract_title_icon(&c, &short_pt, "📄");
        let desc: i64 = r.get(5)?;
        Ok(TrashItem {
            id: r.get(0)?,
            item_type,
            title,
            icon,
            deleted_at: r.get(4)?,
            descendant_count: desc.max(0),
        })
    })?;
    Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
}

pub fn get_database_row_options(
    conn: &Connection,
    db_id: &str,
    query: &str,
    limit: usize,
) -> Result<Vec<DatabaseRowOption>> {
    let q = query.trim();
    let map_row = |r: &rusqlite::Row| -> rusqlite::Result<DatabaseRowOption> {
        let c_str: String = r.get(1)?;
        let pt: String = r.get(2)?;
        let c: Value = serde_json::from_str(&c_str).unwrap_or(json!({}));
        let (title, icon) = extract_title_icon(&c, &pt, "📄");
        Ok(DatabaseRowOption {
            id: r.get(0)?,
            title,
            icon,
        })
    };

    if q.is_empty() {
        let mut stmt = conn.prepare(
            "SELECT id, content, plain_text FROM blocks
             WHERE parent_id = ?1 AND type = 'page' AND deleted_at IS NULL
             ORDER BY rank ASC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![db_id, limit as i64], map_row)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    } else {
        let escaped = format!(
            "%{}%",
            q.replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        );
        let mut stmt = conn.prepare(
            "SELECT id, content, plain_text FROM blocks
             WHERE parent_id = ?1 AND type = 'page' AND deleted_at IS NULL
               AND plain_text LIKE ?2 ESCAPE '\\'
             ORDER BY rank ASC LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![db_id, escaped, limit as i64], map_row)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }
}

fn collect_referenced_asset_names(blocks: &[BlockRow]) -> Vec<String> {
    let mut names = HashSet::new();
    for b in blocks {
        let serialized = b.content.to_string();
        let mut rest = serialized.as_str();
        while let Some(pos) = rest.find("/api/assets/") {
            let after = &rest[pos + "/api/assets/".len()..];
            let end = after
                .find(|c: char| matches!(c, '"' | '\'' | ')' | ' ' | '\\' | '\n' | '\r' | '<' | '>'))
                .unwrap_or(after.len());
            let candidate = &after[..end];
            if !candidate.is_empty()
                && !candidate.contains('/')
                && !candidate.contains('\\')
                && !candidate.contains("..")
            {
                names.insert(candidate.to_string());
            }
            rest = &after[end..];
        }
    }
    let mut out: Vec<String> = names.into_iter().collect();
    out.sort();
    out
}

pub fn export_workspace_json(conn: &Connection, assets_dir: Option<&Path>) -> Result<Value> {
    let blocks: Vec<BlockRow> = {
        let mut stmt =
            conn.prepare("SELECT * FROM blocks WHERE deleted_at IS NULL ORDER BY seq ASC")?;
        let mapped = stmt.query_map([], parse_block_row)?;
        mapped.collect::<std::result::Result<Vec<_>, _>>()?
    };

    let surviving_ids: HashSet<String> = blocks.iter().map(|b| b.id.clone()).collect();

    let property_defs: Vec<Value> = {
        let mut stmt = conn.prepare(
            "SELECT id, db_id, name, prop_type, config, rank, updated_at, hlc
             FROM property_defs ORDER BY db_id ASC, rank ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let cfg_raw: String = r.get(4)?;
            let cfg: Value = serde_json::from_str(&cfg_raw).unwrap_or_else(|_| json!({}));
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "db_id": r.get::<_, String>(1)?,
                "name": r.get::<_, String>(2)?,
                "prop_type": r.get::<_, String>(3)?,
                "config": cfg,
                "rank": r.get::<_, String>(5)?,
                "updated_at": r.get::<_, i64>(6)?,
                "hlc": r.get::<_, String>(7)?,
            }))
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()?
            .into_iter()
            .filter(|v| {
                v.get("db_id")
                    .and_then(|x| x.as_str())
                    .map(|id| surviving_ids.contains(id))
                    .unwrap_or(false)
            })
            .collect()
    };

    let database_views: Vec<Value> = {
        let mut stmt = conn.prepare(
            "SELECT id, db_id, name, view_type, config, rank, updated_at, hlc
             FROM database_views ORDER BY db_id ASC, rank ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let cfg_raw: String = r.get(4)?;
            let cfg: Value = serde_json::from_str(&cfg_raw).unwrap_or_else(|_| json!({}));
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "db_id": r.get::<_, String>(1)?,
                "name": r.get::<_, String>(2)?,
                "view_type": r.get::<_, String>(3)?,
                "config": cfg,
                "rank": r.get::<_, String>(5)?,
                "updated_at": r.get::<_, i64>(6)?,
                "hlc": r.get::<_, String>(7)?,
            }))
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()?
            .into_iter()
            .filter(|v| {
                v.get("db_id")
                    .and_then(|x| x.as_str())
                    .map(|id| surviving_ids.contains(id))
                    .unwrap_or(false)
            })
            .collect()
    };

    let prop_def_ids: HashSet<String> = property_defs
        .iter()
        .filter_map(|v| v.get("id").and_then(|x| x.as_str()).map(|s| s.to_string()))
        .collect();

    let property_values: Vec<Value> = {
        let mut stmt = conn.prepare(
            "SELECT block_id, db_id, prop_id, item_key, val_text, val_num, val_date_end, hlc
             FROM property_values ORDER BY db_id ASC, block_id ASC, prop_id ASC, item_key ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(json!({
                "block_id": r.get::<_, String>(0)?,
                "db_id": r.get::<_, String>(1)?,
                "prop_id": r.get::<_, String>(2)?,
                "item_key": r.get::<_, String>(3)?,
                "val_text": r.get::<_, Option<String>>(4)?,
                "val_num": r.get::<_, Option<f64>>(5)?,
                "val_date_end": r.get::<_, Option<f64>>(6)?,
                "hlc": r.get::<_, String>(7)?,
            }))
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()?
            .into_iter()
            .filter(|v| {
                let bid_ok = v
                    .get("block_id")
                    .and_then(|x| x.as_str())
                    .map(|id| surviving_ids.contains(id))
                    .unwrap_or(false);
                let db_ok = v
                    .get("db_id")
                    .and_then(|x| x.as_str())
                    .map(|id| surviving_ids.contains(id))
                    .unwrap_or(false);
                let pid_ok = v
                    .get("prop_id")
                    .and_then(|x| x.as_str())
                    .map(|id| prop_def_ids.contains(id))
                    .unwrap_or(false);
                bid_ok && db_ok && pid_ok
            })
            .collect()
    };

    let block_links: Vec<Value> = {
        let mut stmt = conn.prepare(
            "SELECT source_id, target_id, link_type, prop_id, rank
             FROM block_links ORDER BY source_id ASC, prop_id ASC, rank ASC, target_id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(json!({
                "source_id": r.get::<_, String>(0)?,
                "target_id": r.get::<_, String>(1)?,
                "link_type": r.get::<_, String>(2)?,
                "prop_id": r.get::<_, String>(3)?,
                "rank": r.get::<_, String>(4)?,
            }))
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()?
            .into_iter()
            .filter(|v| {
                let s_ok = v
                    .get("source_id")
                    .and_then(|x| x.as_str())
                    .map(|id| surviving_ids.contains(id))
                    .unwrap_or(false);
                let t_ok = v
                    .get("target_id")
                    .and_then(|x| x.as_str())
                    .map(|id| surviving_ids.contains(id))
                    .unwrap_or(false);
                s_ok && t_ok
            })
            .collect()
    };

    let mut exported_assets: Vec<Value> = Vec::new();
    if let Some(dir) = assets_dir {
        for fname in collect_referenced_asset_names(&blocks) {
            let abs = dir.join(&fname);
            if let Ok(meta) = fs::metadata(&abs) {
                if meta.is_file() && meta.len() <= 20 * 1024 * 1024 {
                    if let Ok(bytes) = fs::read(&abs) {
                        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
                        exported_assets.push(json!({
                            "filename": fname,
                            "data_base64": b64,
                        }));
                    }
                }
            }
        }
    }

    let mut by_parent: HashMap<String, Vec<&BlockRow>> = HashMap::new();
    for b in &blocks {
        let key = b.parent_id.clone().unwrap_or_else(|| "__ROOT__".to_string());
        by_parent.entry(key).or_default().push(b);
    }

    let mut markdown_files = Vec::new();
    for page in blocks.iter().filter(|b| b.block_type == "page") {
        let (title, _) = extract_title_icon(&page.content, &page.plain_text, "📄");
        let mut lines = vec![format!("# {}", title), String::new()];

        fn render(
            parent_id: &str,
            depth: usize,
            by_parent: &HashMap<String, Vec<&BlockRow>>,
            lines: &mut Vec<String>,
        ) {
            let Some(children) = by_parent.get(parent_id) else {
                return;
            };
            let indent = "  ".repeat(depth);
            for c in children {
                if c.block_type == "page" {
                    let (t, _) = extract_title_icon(&c.content, &c.plain_text, "📄");
                    lines.push(format!("{}- [[{}]]", indent, t));
                    continue;
                }
                if c.block_type == "database" {
                    let (t, _) = extract_title_icon(&c.content, &c.plain_text, "🗂️");
                    lines.push(format!("{}- [Database: {}]", indent, t));
                    continue;
                }
                let txt = &c.plain_text;
                match c.block_type.as_str() {
                    "heading" => {
                        let lvl = c
                            .content
                            .get("props")
                            .and_then(|p| p.get("level"))
                            .and_then(|v| v.as_u64())
                            .unwrap_or(2)
                            .clamp(1, 6) as usize;
                        lines.push(format!("{} {}", "#".repeat(lvl), txt));
                    }
                    "bulletListItem" => lines.push(format!("{}- {}", indent, txt)),
                    "numberedListItem" => lines.push(format!("{}1. {}", indent, txt)),
                    "checkListItem" => {
                        let chk = c
                            .content
                            .get("props")
                            .and_then(|p| p.get("checked"))
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        lines.push(format!("{}- [{}] {}", indent, if chk { "x" } else { " " }, txt));
                    }
                    "codeBlock" => {
                        lines.push("```".to_string());
                        lines.push(txt.clone());
                        lines.push("```".to_string());
                    }
                    "quote" => lines.push(format!("> {}", txt)),
                    _ => {
                        if !txt.trim().is_empty() {
                            lines.push(format!("{}{}", indent, txt));
                        }
                    }
                }
                render(&c.id, depth + 1, by_parent, lines);
            }
        }

        render(&page.id, 0, &by_parent, &mut lines);
        let safe_name = crate::markdown_io::sanitize_filename(&title, &page.id);
        markdown_files.push(json!({
            "filename": format!("{}.md", safe_name),
            "page_id": page.id,
            "markdown": format!("{}\n", lines.join("\n")),
        }));
    }

    Ok(json!({
        "exported_at": Utc::now().to_rfc3339(),
        "schema_version": 2,
        "scope": {
            "includes_trash": false,
            "includes_op_log": false,
            "includes_assets": assets_dir.is_some(),
        },
        "markdown_files": markdown_files,
        "json_backup": {
            "schema_version": 2,
            "blocks": blocks,
            "property_defs": property_defs,
            "property_values": property_values,
            "database_views": database_views,
            "block_links": block_links,
            "assets": exported_assets,
        }
    }))
}

/// 从完整 JSON 备份原子恢复工作区（支持空工作区或覆盖恢复：块树、FTS5 索引、字段定义、属性值、视图、关联与附件）
pub fn restore_workspace_json(
    conn: &mut Connection,
    assets_dir: &Path,
    backup_root: &Value,
) -> Result<Value> {
    let payload = backup_root.get("json_backup").unwrap_or(backup_root);
    let raw_blocks = payload
        .get("blocks")
        .and_then(|v| v.as_array())
        .ok_or_else(|| anyhow!("无效的备份文件：缺少 blocks 数组"))?;

    let raw_prop_defs = payload
        .get("property_defs")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let raw_prop_vals = payload
        .get("property_values")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let raw_views = payload
        .get("database_views")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let raw_links = payload
        .get("block_links")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let raw_assets = payload
        .get("assets")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    // 拓扑排序：先插入父块再插入子块，满足 blocks(parent_id) 外键约束
    let block_id_set: HashSet<String> = raw_blocks
        .iter()
        .filter_map(|b| b.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .collect();
    let mut inserted_ids: HashSet<String> = HashSet::new();
    let mut ordered_blocks: Vec<&Value> = Vec::with_capacity(raw_blocks.len());
    let mut remaining: Vec<&Value> = raw_blocks.iter().collect();

    while !remaining.is_empty() {
        let mut next_remaining = Vec::new();
        let mut progressed = false;
        for b in remaining {
            let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let pid = b.get("parent_id").and_then(|v| v.as_str());
            let parent_ready = match pid {
                None => true,
                Some(p) if !block_id_set.contains(p) => true,
                Some(p) => inserted_ids.contains(p),
            };
            if parent_ready {
                if !id.is_empty() {
                    inserted_ids.insert(id.to_string());
                }
                ordered_blocks.push(b);
                progressed = true;
            } else {
                next_remaining.push(b);
            }
        }
        if !progressed {
            // 兜底：若存在异常孤环，仍按原序写入
            ordered_blocks.extend(next_remaining);
            break;
        }
        remaining = next_remaining;
    }

    let now_ms = Utc::now().timestamp_millis();
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

    tx.execute_batch(
        "DELETE FROM property_values;
         DELETE FROM block_links;
         DELETE FROM database_views;
         DELETE FROM property_defs;
         DELETE FROM blocks_fts;
         DELETE FROM blocks;",
    )?;

    let mut restored_blocks = 0usize;
    for b in &ordered_blocks {
        let id = b
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("备份块缺少 id"))?;
        let raw_parent = b.get("parent_id").and_then(|v| v.as_str());
        let parent_id = raw_parent.filter(|p| block_id_set.contains(*p));
        let page_id = b.get("page_id").and_then(|v| v.as_str()).unwrap_or(id);
        let block_type = b
            .get("type")
            .or_else(|| b.get("block_type"))
            .and_then(|v| v.as_str())
            .unwrap_or("paragraph");
        let rank = b.get("rank").and_then(|v| v.as_str()).unwrap_or("a0");
        let content_str = match b.get("content") {
            Some(Value::String(s)) => s.clone(),
            Some(v) => serde_json::to_string(v)?,
            None => "{}".to_string(),
        };
        let plain_text = b.get("plain_text").and_then(|v| v.as_str()).unwrap_or("");
        let created_at = b.get("created_at").and_then(|v| v.as_i64()).unwrap_or(now_ms);
        let updated_at = b.get("updated_at").and_then(|v| v.as_i64()).unwrap_or(now_ms);
        let hlc = b.get("hlc").and_then(|v| v.as_str()).unwrap_or("0000000000000-0000-restore");
        let deleted_at = b.get("deleted_at").and_then(|v| v.as_i64());
        let trashed_by = b.get("trashed_by").and_then(|v| v.as_str());

        tx.execute(
            "INSERT INTO blocks (id, parent_id, page_id, type, rank, content, plain_text, created_at, updated_at, hlc, deleted_at, trashed_by)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                id,
                parent_id,
                page_id,
                block_type,
                rank,
                content_str,
                plain_text,
                created_at,
                updated_at,
                hlc,
                deleted_at,
                trashed_by
            ],
        )?;
        let seq: i64 = tx.query_row("SELECT seq FROM blocks WHERE id = ?1", params![id], |r| r.get(0))?;
        if deleted_at.is_none() {
            let tokenized = tokenize_for_fts(plain_text);
            tx.execute(
                "INSERT INTO blocks_fts (rowid, tokenized_text) VALUES (?1, ?2)",
                params![seq, tokenized],
            )?;
        }
        restored_blocks += 1;
    }

    let mut restored_prop_defs = 0usize;
    let mut valid_prop_defs: HashSet<String> = HashSet::new();
    for pd in &raw_prop_defs {
        let Some(id) = pd.get("id").and_then(|v| v.as_str()) else { continue };
        let Some(db_id) = pd.get("db_id").and_then(|v| v.as_str()) else { continue };
        if !block_id_set.contains(db_id) {
            continue;
        }
        let name = pd.get("name").and_then(|v| v.as_str()).unwrap_or("未命名列");
        let prop_type = pd
            .get("prop_type")
            .or_else(|| pd.get("type"))
            .and_then(|v| v.as_str())
            .unwrap_or("text");
        let config_str = match pd.get("config") {
            Some(Value::String(s)) => s.clone(),
            Some(v) => serde_json::to_string(v)?,
            None => "{}".to_string(),
        };
        let rank = pd.get("rank").and_then(|v| v.as_str()).unwrap_or("a0");
        let updated_at = pd.get("updated_at").and_then(|v| v.as_i64()).unwrap_or(now_ms);
        let hlc = pd.get("hlc").and_then(|v| v.as_str()).unwrap_or("0000000000000-0000-restore");
        tx.execute(
            "INSERT INTO property_defs (id, db_id, name, prop_type, config, rank, updated_at, hlc)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, db_id, name, prop_type, config_str, rank, updated_at, hlc],
        )?;
        valid_prop_defs.insert(id.to_string());
        restored_prop_defs += 1;
    }

    let mut restored_views = 0usize;
    for vw in &raw_views {
        let Some(id) = vw.get("id").and_then(|v| v.as_str()) else { continue };
        let Some(db_id) = vw.get("db_id").and_then(|v| v.as_str()) else { continue };
        if !block_id_set.contains(db_id) {
            continue;
        }
        let name = vw.get("name").and_then(|v| v.as_str()).unwrap_or("默认视图");
        let view_type = vw
            .get("view_type")
            .or_else(|| vw.get("type"))
            .and_then(|v| v.as_str())
            .unwrap_or("table");
        let config_str = match vw.get("config") {
            Some(Value::String(s)) => s.clone(),
            Some(v) => serde_json::to_string(v)?,
            None => "{}".to_string(),
        };
        let rank = vw.get("rank").and_then(|v| v.as_str()).unwrap_or("a0");
        let updated_at = vw.get("updated_at").and_then(|v| v.as_i64()).unwrap_or(now_ms);
        let hlc = vw.get("hlc").and_then(|v| v.as_str()).unwrap_or("0000000000000-0000-restore");
        tx.execute(
            "INSERT INTO database_views (id, db_id, name, view_type, config, rank, updated_at, hlc)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, db_id, name, view_type, config_str, rank, updated_at, hlc],
        )?;
        restored_views += 1;
    }

    let mut restored_prop_vals = 0usize;
    for pv in &raw_prop_vals {
        let Some(block_id) = pv.get("block_id").and_then(|v| v.as_str()) else { continue };
        let Some(db_id) = pv.get("db_id").and_then(|v| v.as_str()) else { continue };
        let Some(prop_id) = pv.get("prop_id").and_then(|v| v.as_str()) else { continue };
        if !block_id_set.contains(block_id)
            || !block_id_set.contains(db_id)
            || !valid_prop_defs.contains(prop_id)
        {
            continue;
        }
        let item_key = pv.get("item_key").and_then(|v| v.as_str()).unwrap_or("");
        let val_text = pv.get("val_text").and_then(|v| v.as_str());
        let val_num = pv.get("val_num").and_then(|v| v.as_f64());
        let val_date_end = pv.get("val_date_end").and_then(|v| v.as_f64());
        let hlc = pv.get("hlc").and_then(|v| v.as_str()).unwrap_or("0000000000000-0000-restore");
        tx.execute(
            "INSERT INTO property_values (block_id, db_id, prop_id, item_key, val_text, val_num, val_date_end, hlc)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![block_id, db_id, prop_id, item_key, val_text, val_num, val_date_end, hlc],
        )?;
        restored_prop_vals += 1;
    }

    let mut restored_links = 0usize;
    for lk in &raw_links {
        let Some(source_id) = lk.get("source_id").and_then(|v| v.as_str()) else { continue };
        let Some(target_id) = lk.get("target_id").and_then(|v| v.as_str()) else { continue };
        if !block_id_set.contains(source_id) || !block_id_set.contains(target_id) {
            continue;
        }
        let link_type = lk.get("link_type").and_then(|v| v.as_str()).unwrap_or("mention");
        let prop_id = lk.get("prop_id").and_then(|v| v.as_str()).unwrap_or("");
        let rank = lk.get("rank").and_then(|v| v.as_str()).unwrap_or("");
        tx.execute(
            "INSERT OR REPLACE INTO block_links (source_id, target_id, link_type, prop_id, rank)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![source_id, target_id, link_type, prop_id, rank],
        )?;
        restored_links += 1;
    }

    tx.commit()?;

    // 恢复附件文件
    let mut restored_assets = 0usize;
    if !raw_assets.is_empty() {
        fs::create_dir_all(assets_dir)?;
        for a in &raw_assets {
            let Some(fname) = a.get("filename").and_then(|v| v.as_str()) else { continue };
            let Some(b64) = a.get("data_base64").and_then(|v| v.as_str()) else { continue };
            if fname.is_empty() || fname.contains('/') || fname.contains('\\') || fname.contains("..") {
                continue;
            }
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) {
                fs::write(assets_dir.join(fname), bytes)?;
                restored_assets += 1;
            }
        }
    }

    Ok(json!({
        "blocks": restored_blocks,
        "property_defs": restored_prop_defs,
        "property_values": restored_prop_vals,
        "database_views": restored_views,
        "block_links": restored_links,
        "assets": restored_assets,
    }))
}
