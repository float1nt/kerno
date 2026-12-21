use anyhow::{anyhow, Result};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;

use crate::fts::build_fts_match_query;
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
    let match_expr = build_fts_match_query(raw_query);
    if match_expr.is_empty() {
        return Ok(vec![]);
    }

    let mut stmt = conn.prepare(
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
         WHERE blocks_fts MATCH ?1 AND b.deleted_at IS NULL
         ORDER BY score ASC
         LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![match_expr, limit as i64], |r| {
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
        Ok(SearchHit {
            block_id: r.get(0)?,
            page_id: r.get(1)?,
            page_title: p_title,
            page_icon: p_icon,
            block_type: btype,
            snippet: snippet_full.chars().take(160).collect(),
            score: r.get(4)?,
        })
    })?;
    Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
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

pub fn export_workspace_json(conn: &Connection) -> Result<Value> {
    let blocks: Vec<BlockRow> = {
        let mut stmt = conn.prepare("SELECT * FROM blocks WHERE deleted_at IS NULL ORDER BY rank ASC")?;
        let mapped = stmt.query_map([], parse_block_row)?;
        mapped.collect::<std::result::Result<Vec<_>, _>>()?
    };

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
        "markdown_files": markdown_files,
        "json_backup": {
            "blocks": blocks,
        }
    }))
}
