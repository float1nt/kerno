use chrono::{DateTime, Utc};
use serde_json::{Map, Value};
use std::collections::HashMap;

use crate::cli::prop_codec::{format_human_value_cell, parse_select_options};
use crate::models::{
    DatabaseView, NavItem, PageBundle, PropertyDef, SearchHit, TrashItem, WorkspaceInfo,
};

pub fn format_iso_ms(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|d| d.to_rfc3339())
        .unwrap_or_default()
}

pub fn format_info_text(info: &WorkspaceInfo, read_only: bool) -> String {
    let mode = if read_only { "read-only" } else { "read-write" };
    format!(
        "Kerno Workspace ({})\n  db_path:    {}\n  assets_dir: {}\n  device_id:  {}\n  pages/dbs:  {}\n  blocks:     {}\n  db_size:    {} bytes\n  assets:     {} files ({} bytes)",
        mode,
        info.db_path,
        info.assets_dir,
        info.device_id,
        info.page_count,
        info.block_count,
        info.db_size_bytes,
        info.asset_count,
        info.asset_bytes
    )
}

pub fn format_tree_text(items: &[NavItem], include_databases: bool) -> String {
    let filtered: Vec<&NavItem> = items
        .iter()
        .filter(|it| include_databases || it.item_type != "database")
        .collect();
    if filtered.is_empty() {
        return "(empty workspace)".to_string();
    }

    let mut by_parent: HashMap<&str, Vec<&NavItem>> = HashMap::new();
    for item in &filtered {
        let key = item.nav_parent_id.as_deref().unwrap_or("__ROOT__");
        by_parent.entry(key).or_default().push(item);
    }

    fn walk<'a>(
        parent: &str,
        depth: usize,
        by_parent: &HashMap<&'a str, Vec<&'a NavItem>>,
        out: &mut Vec<String>,
    ) {
        let Some(children) = by_parent.get(parent) else {
            return;
        };
        let indent = "  ".repeat(depth);
        for item in children {
            let kind_tag = if item.item_type == "database" { " [db]" } else { "" };
            out.push(format!(
                "{}{} {}{}  ({})",
                indent, item.icon, item.title, kind_tag, item.id
            ));
            walk(&item.id, depth + 1, by_parent, out);
        }
    }

    let mut lines = Vec::new();
    walk("__ROOT__", 0, &by_parent, &mut lines);
    lines.join("\n")
}

pub fn format_search_text(hits: &[SearchHit]) -> String {
    if hits.is_empty() {
        return "No matching results.".to_string();
    }
    let mut lines = Vec::with_capacity(hits.len());
    for (idx, h) in hits.iter().enumerate() {
        let snippet = h.snippet.replace('\n', " ");
        lines.push(format!(
            "{}. {} {} [{}] ({})\n   {}",
            idx + 1,
            h.page_icon,
            h.page_title,
            h.block_type,
            h.page_id,
            snippet
        ));
    }
    lines.join("\n")
}

pub fn format_page_text(
    bundle: &PageBundle,
    markdown: &str,
    row_props: Option<&Map<String, Value>>,
) -> String {
    let title = bundle
        .page
        .content
        .get("title")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&bundle.page.plain_text);
    let icon = bundle
        .page
        .content
        .get("icon")
        .and_then(|v| v.as_str())
        .unwrap_or("📄");

    let mut out = vec![
        "---".to_string(),
        format!("id: {}", bundle.page.id),
        format!("title: {}", title),
        format!("icon: {}", icon),
        format!("updated_at: {}", format_iso_ms(bundle.page.updated_at)),
    ];
    if let Some(ref db) = bundle.parent_db {
        out.push(format!("parent_db: {} ({})", db.title, db.id));
    }
    if let Some(props) = row_props {
        if !props.is_empty() {
            out.push("properties:".to_string());
            for (k, v) in props {
                let rendered = format_human_value_cell(v);
                out.push(format!("  {}: {}", k, if rendered.is_empty() { "null" } else { &rendered }));
            }
        }
    }
    out.push("---".to_string());
    out.push(String::new());
    out.push(format!("# {} {}", icon, title));
    if !markdown.trim().is_empty() {
        out.push(String::new());
        out.push(markdown.to_string());
    }

    if !bundle.backlinks.is_empty() {
        out.push(String::new());
        out.push(format!("## Backlinks ({})", bundle.backlinks.len()));
        for bl in &bundle.backlinks {
            out.push(format!(
                "- {} {} ({}) [{}]: {}",
                bl.source_page_icon,
                bl.source_page_title,
                bl.source_page_id,
                bl.link_type,
                bl.snippet.replace('\n', " ")
            ));
        }
    }
    out.join("\n")
}

pub fn format_db_schema_text(
    db_id: &str,
    title: &str,
    icon: &str,
    defs: &[PropertyDef],
    views: &[DatabaseView],
    row_count: i64,
) -> String {
    let mut out = vec![
        format!("# {} {} ({})", icon, title, db_id),
        format!("Rows: {}", row_count),
        String::new(),
        "## Properties".to_string(),
        "| Name | ID | Type | Details |".to_string(),
        "| --- | --- | --- | --- |".to_string(),
    ];
    for p in defs {
        let details = match p.prop_type.as_str() {
            "select" | "multi_select" => {
                let opts = parse_select_options(p);
                opts.iter()
                    .map(|o| format!("{} (`{}`)", o.label, o.id))
                    .collect::<Vec<_>>()
                    .join(", ")
            }
            "relation" => p
                .config
                .get("target_db_id")
                .and_then(|v| v.as_str())
                .map(|t| format!("target_db: `{}`", t))
                .unwrap_or_default(),
            _ => String::new(),
        };
        out.push(format!(
            "| {} | `{}` | {} | {} |",
            esc_md(&p.name),
            p.id,
            p.prop_type,
            esc_md(&details)
        ));
    }

    if !views.is_empty() {
        out.push(String::new());
        out.push("## Views".to_string());
        for v in views {
            out.push(format!("- {} [{}] (`{}`)", v.name, v.view_type, v.id));
        }
    }
    out.join("\n")
}

pub fn format_db_query_text(
    db_title: &str,
    defs: &[PropertyDef],
    rows: &[(String, String, Map<String, Value>)],
    total: i64,
    query_ms: f64,
) -> String {
    let mut headers = vec!["ID".to_string(), "标题".to_string()];
    for p in defs {
        headers.push(p.name.clone());
    }
    let mut lines = vec![
        format!("# {} ({}/{} rows · {:.2} ms)", db_title, rows.len(), total, query_ms),
        String::new(),
        format!(
            "| {} |",
            headers.iter().map(|h| esc_md(h)).collect::<Vec<_>>().join(" | ")
        ),
        format!("| {} |", headers.iter().map(|_| "---").collect::<Vec<_>>().join(" | ")),
    ];
    for (id, title, props) in rows {
        let mut cells = vec![format!("`{}`", id), esc_md(title)];
        for p in defs {
            let cell = props
                .get(&p.name)
                .map(format_human_value_cell)
                .unwrap_or_default();
            cells.push(esc_md(&cell));
        }
        lines.push(format!("| {} |", cells.join(" | ")));
    }
    lines.join("\n")
}

pub fn format_trash_text(items: &[TrashItem]) -> String {
    if items.is_empty() {
        return "Trash is empty.".to_string();
    }
    let mut lines = Vec::with_capacity(items.len());
    for it in items {
        lines.push(format!(
            "- {} {} [{}] ({}) · deleted_at={} · descendants={}",
            it.icon,
            it.title,
            it.item_type,
            it.id,
            format_iso_ms(it.deleted_at),
            it.descendant_count
        ));
    }
    lines.join("\n")
}

fn esc_md(s: &str) -> String {
    s.replace('|', "\\|").replace('\n', " ")
}
