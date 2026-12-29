use anyhow::{anyhow, Result};
use base64::Engine as _;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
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

fn extract_asset_names_from_str(serialized: &str, out: &mut HashSet<String>) {
    let mut rest = serialized;
    while let Some(pos) = rest.find("/api/assets/") {
        let after = &rest[pos + "/api/assets/".len()..];
        let end = after
            .find(|c: char| matches!(c, '"' | '\'' | ')' | ' ' | '\\' | '\n' | '\r' | '<' | '>'))
            .unwrap_or(after.len());
        let candidate = &after[..end];
        if is_safe_asset_filename(candidate) {
            out.insert(candidate.to_string());
        }
        rest = &after[end..];
    }
}

fn collect_referenced_asset_names(blocks: &[BlockRow]) -> Vec<String> {
    let mut names = HashSet::new();
    for b in blocks {
        extract_asset_names_from_str(&b.content.to_string(), &mut names);
    }
    let mut out: Vec<String> = names.into_iter().collect();
    out.sort();
    out
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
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

    const MAX_BACKUP_ASSET_BYTES: u64 = 50 * 1024 * 1024;
    let mut exported_assets: Vec<Value> = Vec::new();
    let mut missing_assets: Vec<Value> = Vec::new();
    if let Some(dir) = assets_dir {
        for fname in collect_referenced_asset_names(&blocks) {
            let abs = dir.join(&fname);
            match fs::metadata(&abs) {
                Ok(meta) if meta.is_file() => {
                    if meta.len() > MAX_BACKUP_ASSET_BYTES {
                        missing_assets.push(json!({
                            "filename": fname,
                            "reason": format!("exceeds_limit_{}B", meta.len()),
                        }));
                    } else {
                        match fs::read(&abs) {
                            Ok(bytes) => {
                                let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
                                exported_assets.push(json!({
                                    "filename": fname,
                                    "data_base64": b64,
                                }));
                            }
                            Err(err) => {
                                missing_assets.push(json!({
                                    "filename": fname,
                                    "reason": format!("read_error: {}", err),
                                }));
                            }
                        }
                    }
                }
                _ => {
                    missing_assets.push(json!({
                        "filename": fname,
                        "reason": "missing",
                    }));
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
            "asset_max_bytes": MAX_BACKUP_ASSET_BYTES,
            "missing_assets_count": missing_assets.len(),
            "missing_assets": missing_assets,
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
            "missing_assets": missing_assets,
        }
    }))
}

fn is_safe_asset_filename(name: &str) -> bool {
    !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && name != "."
        && name.len() <= 255
}

/// 从完整 JSON 备份原子恢复工作区（支持空工作区或覆盖恢复）：
/// - 覆盖前严格校验版本（仅允许 schema_version == 2）、必需字段数组、引用完整性与全部附件 Base64；
/// - 任何校验失败或附件读写错误都会完整回滚，绝不破坏原数据库与原附件目录；
/// - 恢复作为明确的历史边界：清空恢复前的 op_log、撤销标记与 AI 会话记录，杜绝旧撤销篡改新工作区。
pub fn restore_workspace_json(
    conn: &mut Connection,
    assets_dir: &Path,
    backup_root: &Value,
) -> Result<Value> {
    const MAX_RESTORE_ASSET_BYTES: usize = 50 * 1024 * 1024;

    if !backup_root.is_object() {
        return Err(anyhow!("无效的备份文件：顶层必须是 JSON 对象"));
    }
    let payload = match backup_root.get("json_backup") {
        Some(v) => v
            .as_object()
            .map(|_| v)
            .ok_or_else(|| anyhow!("无效的备份文件：json_backup 必须是 JSON 对象"))?,
        None => backup_root,
    };

    let schema_version = payload
        .get("schema_version")
        .or_else(|| backup_root.get("schema_version"))
        .and_then(|v| v.as_u64())
        .ok_or_else(|| anyhow!("拒绝恢复：备份文件缺少 schema_version（不支持旧版或不完整快照直接覆盖）"))?;
    if schema_version != 2 {
        return Err(anyhow!(
            "拒绝恢复：不支持的备份版本 schema_version={}（仅支持 schema_version=2 完整工作区快照）",
            schema_version
        ));
    }

    let raw_blocks = payload
        .get("blocks")
        .and_then(|v| v.as_array())
        .ok_or_else(|| anyhow!("拒绝恢复：缺少必需字段 blocks 数组"))?;
    let raw_prop_defs = payload
        .get("property_defs")
        .and_then(|v| v.as_array())
        .ok_or_else(|| anyhow!("拒绝恢复：缺少必需字段 property_defs 数组"))?;
    let raw_prop_vals = payload
        .get("property_values")
        .and_then(|v| v.as_array())
        .ok_or_else(|| anyhow!("拒绝恢复：缺少必需字段 property_values 数组"))?;
    let raw_views = payload
        .get("database_views")
        .and_then(|v| v.as_array())
        .ok_or_else(|| anyhow!("拒绝恢复：缺少必需字段 database_views 数组"))?;
    let raw_links = payload
        .get("block_links")
        .and_then(|v| v.as_array())
        .ok_or_else(|| anyhow!("拒绝恢复：缺少必需字段 block_links 数组"))?;
    let raw_assets = payload
        .get("assets")
        .and_then(|v| v.as_array())
        .ok_or_else(|| anyhow!("拒绝恢复：缺少必需字段 assets 数组"))?;

    // 0) 拒绝明确带有 missing_assets 的不完整备份快照，防止静默丢图覆盖健康工作区
    let declared_missing = payload
        .get("missing_assets")
        .or_else(|| backup_root.get("scope").and_then(|s| s.get("missing_assets")))
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    let declared_missing_count = backup_root
        .get("scope")
        .and_then(|s| s.get("missing_assets_count"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    if declared_missing > 0 || declared_missing_count > 0 {
        return Err(anyhow!(
            "拒绝恢复：该备份快照不完整（记录了 {} 个缺失或超限附件），默认禁止覆盖现有工作区",
            declared_missing.max(declared_missing_count as usize)
        ));
    }

    // 1) 预先严格校验全部块必需字段、引用关系与附件，任何异常在打开写事务前直接拒绝
    let mut block_id_set: HashSet<String> = HashSet::with_capacity(raw_blocks.len());
    let mut referenced_assets: HashSet<String> = HashSet::new();
    for (idx, b) in raw_blocks.iter().enumerate() {
        let id = b
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| anyhow!("拒绝恢复：blocks[{}] 缺少有效 id", idx))?;
        let block_type = b
            .get("type")
            .or_else(|| b.get("block_type"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| anyhow!("拒绝恢复：blocks[{}] ({}) 缺少有效 type", idx, id))?;
        let _ = block_type;
        let _page_id = b
            .get("page_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| anyhow!("拒绝恢复：blocks[{}] ({}) 缺少有效 page_id", idx, id))?;
        match b.get("content") {
            Some(Value::Object(_)) => {
                extract_asset_names_from_str(&b["content"].to_string(), &mut referenced_assets);
            }
            Some(Value::String(s)) => {
                let parsed: Value = serde_json::from_str(s).map_err(|e| {
                    anyhow!("拒绝恢复：blocks[{}] ({}) 的 content JSON 无效：{}", idx, id, e)
                })?;
                if !parsed.is_object() {
                    return Err(anyhow!(
                        "拒绝恢复：blocks[{}] ({}) 的 content 必须是 JSON 对象",
                        idx,
                        id
                    ));
                }
                extract_asset_names_from_str(s, &mut referenced_assets);
            }
            _ => {
                return Err(anyhow!(
                    "拒绝恢复：blocks[{}] ({}) 缺少有效 content 对象",
                    idx,
                    id
                ));
            }
        }
        if !block_id_set.insert(id.to_string()) {
            return Err(anyhow!("拒绝恢复：blocks 中存在重复 id '{}'", id));
        }
    }
    for (idx, b) in raw_blocks.iter().enumerate() {
        if let Some(pid) = b.get("parent_id").and_then(|v| v.as_str()) {
            if !block_id_set.contains(pid) {
                return Err(anyhow!(
                    "拒绝恢复：blocks[{}] 引用了不存在的父块 parent_id='{}'",
                    idx,
                    pid
                ));
            }
        }
    }

    let mut prop_def_ids: HashSet<String> = HashSet::with_capacity(raw_prop_defs.len());
    for (idx, pd) in raw_prop_defs.iter().enumerate() {
        let id = pd
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| anyhow!("拒绝恢复：property_defs[{}] 缺少有效 id", idx))?;
        let db_id = pd
            .get("db_id")
            .and_then(|v| v.as_str())
            .filter(|s| block_id_set.contains(*s))
            .ok_or_else(|| anyhow!("拒绝恢复：property_defs[{}] 引用了不存在的数据库 db_id", idx))?;
        let _ = db_id;
        if !prop_def_ids.insert(id.to_string()) {
            return Err(anyhow!("拒绝恢复：property_defs 中存在重复 id '{}'", id));
        }
    }

    for (idx, vw) in raw_views.iter().enumerate() {
        let _id = vw
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| anyhow!("拒绝恢复：database_views[{}] 缺少有效 id", idx))?;
        let _db_id = vw
            .get("db_id")
            .and_then(|v| v.as_str())
            .filter(|s| block_id_set.contains(*s))
            .ok_or_else(|| anyhow!("拒绝恢复：database_views[{}] 引用了不存在的数据库 db_id", idx))?;
    }

    for (idx, pv) in raw_prop_vals.iter().enumerate() {
        let block_id = pv
            .get("block_id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("拒绝恢复：property_values[{}] 缺少 block_id", idx))?;
        let db_id = pv
            .get("db_id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("拒绝恢复：property_values[{}] 缺少 db_id", idx))?;
        let prop_id = pv
            .get("prop_id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("拒绝恢复：property_values[{}] 缺少 prop_id", idx))?;
        if !block_id_set.contains(block_id)
            || !block_id_set.contains(db_id)
            || !prop_def_ids.contains(prop_id)
        {
            return Err(anyhow!(
                "拒绝恢复：property_values[{}] 引用完整性校验失败（block_id={}, db_id={}, prop_id={}）",
                idx,
                block_id,
                db_id,
                prop_id
            ));
        }
    }

    for (idx, lk) in raw_links.iter().enumerate() {
        let source_id = lk
            .get("source_id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("拒绝恢复：block_links[{}] 缺少 source_id", idx))?;
        let target_id = lk
            .get("target_id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("拒绝恢复：block_links[{}] 缺少 target_id", idx))?;
        if !block_id_set.contains(source_id) || !block_id_set.contains(target_id) {
            return Err(anyhow!(
                "拒绝恢复：block_links[{}] 引用了不存在的节点（source_id={}, target_id={}）",
                idx,
                source_id,
                target_id
            ));
        }
    }

    // 严格校验并预解码全部附件：禁止静默跳过损坏的 Base64 或非法文件名
    let mut decoded_assets: Vec<(String, Vec<u8>)> = Vec::with_capacity(raw_assets.len());
    let mut seen_asset_names: HashSet<String> = HashSet::with_capacity(raw_assets.len());
    for (idx, a) in raw_assets.iter().enumerate() {
        let fname = a
            .get("filename")
            .and_then(|v| v.as_str())
            .filter(|s| is_safe_asset_filename(s))
            .ok_or_else(|| anyhow!("拒绝恢复：assets[{}] 文件名缺失或非法", idx))?;
        let b64 = a
            .get("data_base64")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("拒绝恢复：assets[{}] ({}) 缺少 data_base64", idx, fname))?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| anyhow!("拒绝恢复：附件 '{}' Base64 解码失败：{}", fname, e))?;
        if bytes.len() > MAX_RESTORE_ASSET_BYTES {
            return Err(anyhow!(
                "拒绝恢复：附件 '{}' 解码后体积 {} 字节超过 50 MiB 上限",
                fname,
                bytes.len()
            ));
        }
        // 对 Kerno 原生 SHA-256 哈希命名的附件校验内容摘要，防止损坏或被篡改的内容覆盖同名原件
        if let Some(stem) = Path::new(fname).file_stem().and_then(|s| s.to_str()) {
            if is_sha256_hex(stem) {
                let mut hasher = Sha256::new();
                hasher.update(&bytes);
                let actual = format!("{:x}", hasher.finalize());
                if actual != stem {
                    return Err(anyhow!(
                        "拒绝恢复：附件 '{}' 内容摘要不匹配（可能已损坏）",
                        fname
                    ));
                }
            }
        }
        if seen_asset_names.insert(fname.to_string()) {
            decoded_assets.push((fname.to_string(), bytes));
        }
    }

    // 校验所有被块正文引用的附件均完整包含在 assets[] 中，防止残缺备份静默丢图
    let mut missing_referenced: Vec<String> = referenced_assets
        .into_iter()
        .filter(|name| !seen_asset_names.contains(name))
        .collect();
    if !missing_referenced.is_empty() {
        missing_referenced.sort();
        return Err(anyhow!(
            "拒绝恢复：备份缺少正文引用的 {} 个附件（{}），默认禁止覆盖现有工作区",
            missing_referenced.len(),
            missing_referenced.join(", ")
        ));
    }

    // 2) 拓扑排序：先插入父块再插入子块，满足 blocks(parent_id) 外键约束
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
            return Err(anyhow!("拒绝恢复：blocks 存在循环父子引用"));
        }
        remaining = next_remaining;
    }

    // 3) 在单一 SQLite IMMEDIATE 事务内验证并写入数据库（尚未 commit），同时清理历史边界
    let now_ms = Utc::now().timestamp_millis();
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

    tx.execute_batch(
        "DELETE FROM property_values;
         DELETE FROM block_links;
         DELETE FROM database_views;
         DELETE FROM property_defs;
         DELETE FROM blocks_fts;
         DELETE FROM blocks;
         DELETE FROM op_log;
         DELETE FROM local_meta WHERE key LIKE 'undone_tx:%' OR key LIKE 'undo_result_tx:%';
         DELETE FROM agent_runs;
         DELETE FROM agent_threads;",
    )?;

    let mut max_hlc: Option<String> = tx
        .query_row("SELECT value FROM local_meta WHERE key = 'last_hlc'", [], |r| {
            r.get::<_, String>(0)
        })
        .optional()?;
    let mut track_hlc = |hlc: &str| {
        if max_hlc.as_deref().map(|cur| hlc > cur).unwrap_or(true) {
            max_hlc = Some(hlc.to_string());
        }
    };

    let mut restored_blocks = 0usize;
    for b in &ordered_blocks {
        let id = b
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("备份块缺少 id"))?;
        let parent_id = b.get("parent_id").and_then(|v| v.as_str());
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
        track_hlc(hlc);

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
    for pd in raw_prop_defs {
        let id = pd.get("id").and_then(|v| v.as_str()).unwrap();
        let db_id = pd.get("db_id").and_then(|v| v.as_str()).unwrap();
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
        track_hlc(hlc);
        tx.execute(
            "INSERT INTO property_defs (id, db_id, name, prop_type, config, rank, updated_at, hlc)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, db_id, name, prop_type, config_str, rank, updated_at, hlc],
        )?;
        restored_prop_defs += 1;
    }

    let mut restored_views = 0usize;
    for vw in raw_views {
        let id = vw.get("id").and_then(|v| v.as_str()).unwrap();
        let db_id = vw.get("db_id").and_then(|v| v.as_str()).unwrap();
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
        track_hlc(hlc);
        tx.execute(
            "INSERT INTO database_views (id, db_id, name, view_type, config, rank, updated_at, hlc)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, db_id, name, view_type, config_str, rank, updated_at, hlc],
        )?;
        restored_views += 1;
    }

    let mut restored_prop_vals = 0usize;
    for pv in raw_prop_vals {
        let block_id = pv.get("block_id").and_then(|v| v.as_str()).unwrap();
        let db_id = pv.get("db_id").and_then(|v| v.as_str()).unwrap();
        let prop_id = pv.get("prop_id").and_then(|v| v.as_str()).unwrap();
        let item_key = pv.get("item_key").and_then(|v| v.as_str()).unwrap_or("");
        let val_text = pv.get("val_text").and_then(|v| v.as_str());
        let val_num = pv.get("val_num").and_then(|v| v.as_f64());
        let val_date_end = pv.get("val_date_end").and_then(|v| v.as_f64());
        let hlc = pv.get("hlc").and_then(|v| v.as_str()).unwrap_or("0000000000000-0000-restore");
        track_hlc(hlc);
        tx.execute(
            "INSERT INTO property_values (block_id, db_id, prop_id, item_key, val_text, val_num, val_date_end, hlc)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![block_id, db_id, prop_id, item_key, val_text, val_num, val_date_end, hlc],
        )?;
        restored_prop_vals += 1;
    }

    let mut restored_links = 0usize;
    for lk in raw_links {
        let source_id = lk.get("source_id").and_then(|v| v.as_str()).unwrap();
        let target_id = lk.get("target_id").and_then(|v| v.as_str()).unwrap();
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

    if let Some(hlc) = max_hlc {
        tx.execute(
            "INSERT INTO local_meta(key, value) VALUES ('last_hlc', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![hlc],
        )?;
    }

    // 事务提交前进行外键完整性复核
    let fk_violation: Option<String> = tx
        .query_row("PRAGMA foreign_key_check", [], |r| r.get::<_, String>(0))
        .optional()?;
    if let Some(tbl) = fk_violation {
        return Err(anyhow!("拒绝恢复：数据库外键完整性校验失败（表 {}）", tbl));
    }

    // 4) 先写入并验证全部附件（支持失败时完整回滚已写入文件），成功后再提交 SQLite 事务
    let mut created_files: Vec<std::path::PathBuf> = Vec::new();
    let mut overwritten_backups: Vec<(std::path::PathBuf, Vec<u8>)> = Vec::new();
    let rollback_assets =
        |created: &[std::path::PathBuf], overwritten: &[(std::path::PathBuf, Vec<u8>)]| {
            for p in created {
                let _ = fs::remove_file(p);
            }
            for (p, orig) in overwritten {
                let _ = fs::write(p, orig);
            }
        };

    if !decoded_assets.is_empty() {
        if let Err(err) = fs::create_dir_all(assets_dir) {
            return Err(anyhow!(
                "恢复失败（原工作区未改动）：无法准备附件目录 {}：{}",
                assets_dir.display(),
                err
            ));
        }
        for (fname, bytes) in &decoded_assets {
            let dest = assets_dir.join(fname);
            let write_res: std::io::Result<()> = (|| {
                if dest.exists() {
                    let orig = fs::read(&dest)?;
                    overwritten_backups.push((dest.clone(), orig));
                } else {
                    created_files.push(dest.clone());
                }
                fs::write(&dest, bytes)?;
                Ok(())
            })();
            if let Err(err) = write_res {
                rollback_assets(&created_files, &overwritten_backups);
                return Err(anyhow!(
                    "恢复失败（原工作区与附件均已回滚）：写入附件 '{}' 失败：{}",
                    fname,
                    err
                ));
            }
        }
    }

    if let Err(err) = tx.commit() {
        rollback_assets(&created_files, &overwritten_backups);
        return Err(anyhow!("恢复失败（已回滚附件）：提交数据库事务失败：{}", err));
    }

    Ok(json!({
        "blocks": restored_blocks,
        "property_defs": restored_prop_defs,
        "property_values": restored_prop_vals,
        "database_views": restored_views,
        "block_links": restored_links,
        "assets": decoded_assets.len(),
        "history_reset": true,
    }))
}
