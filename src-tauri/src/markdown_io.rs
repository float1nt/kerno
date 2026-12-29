use anyhow::{anyhow, Result};
use base64::Engine as _;
use chrono::{DateTime, Utc};
use pulldown_cmark::{CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use uuid::Uuid;

use crate::assets::save_asset;
use crate::hlc::HlcClock;
use crate::models::{
    BlockRow, MarkdownExportResult, MarkdownImportAsset, MarkdownImportFile, MarkdownImportResult,
    MutationOp, PageBundle, SelectOption, ViewQueryResult, ViewQuerySpec,
};
use crate::mutation_engine::apply_ops;
use crate::query_compiler::{execute_two_stage_view_query, parse_block_row};
use crate::rank::{generate_key_after, generate_n_keys_after};

/// 清洗文件名并折叠连续下划线，防止路径穿越
pub fn sanitize_filename(raw: &str, fallback: &str) -> String {
    let mut step1 = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if (ch as u32) < 0x20 || ch as u32 == 0x7f {
            continue;
        }
        if matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            step1.push('_');
        } else {
            step1.push(ch);
        }
    }
    // 替换连续的 .. 为 _
    while step1.contains("..") {
        step1 = step1.replace("..", "_");
    }
    // 折叠连续 _
    let mut collapsed = String::with_capacity(step1.len());
    let mut prev_underscore = false;
    for ch in step1.chars() {
        if ch == '_' {
            if !prev_underscore {
                collapsed.push('_');
            }
            prev_underscore = true;
        } else {
            collapsed.push(ch);
            prev_underscore = false;
        }
    }
    let trimmed: String = collapsed.trim().chars().take(80).collect();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        fallback.to_string()
    } else {
        trimmed
    }
}

fn assert_inside_root(root: &Path, target: &Path) -> Result<PathBuf> {
    let mut norm_root = PathBuf::new();
    for c in root.components() {
        norm_root.push(c);
    }
    let mut norm_target = PathBuf::new();
    for c in target.components() {
        match c {
            Component::ParentDir => anyhow::bail!("Unsafe parent dir in export path"),
            other => norm_target.push(other),
        }
    }
    if norm_target != norm_root && !norm_target.starts_with(&norm_root) {
        return Err(anyhow!("Unsafe export path outside root"));
    }
    Ok(norm_target)
}

fn format_iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|d| d.to_rfc3339())
        .unwrap_or_default()
}

fn format_date_ymd(ms: f64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms as i64)
        .map(|d| d.format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}

fn relative_posix_path(from_dir: &Path, to_file: &Path) -> String {
    let from_parts: Vec<_> = from_dir.components().collect();
    let to_parts: Vec<_> = to_file.components().collect();
    let mut common = 0;
    while common < from_parts.len() && common < to_parts.len() && from_parts[common] == to_parts[common]
    {
        common += 1;
    }
    let mut rel = Vec::new();
    for _ in common..from_parts.len() {
        rel.push("..".to_string());
    }
    for part in &to_parts[common..] {
        rel.push(part.as_os_str().to_string_lossy().to_string());
    }
    let joined = rel.join("/");
    if joined.starts_with('.') {
        joined
    } else {
        format!("./{}", joined)
    }
}

/// 分批拉取数据库全部行，杜绝 10,000 条静默截断，并在结束时核对总数与唯一 ID
fn query_all_database_rows(conn: &Connection, db_id: &str) -> Result<ViewQueryResult> {
    const PAGE_SIZE: usize = 2_000;
    let first = execute_two_stage_view_query(
        conn,
        &ViewQuerySpec {
            db_id: db_id.to_string(),
            filter: None,
            sorts: vec![],
            limit: PAGE_SIZE,
            offset: 0,
        },
    )?;
    let expected_total = first.total.max(0) as usize;
    let mut all_rows = first.rows;
    let mut seen_ids: HashSet<String> = all_rows.iter().map(|r| r.block.id.clone()).collect();
    let mut offset = all_rows.len();

    while all_rows.len() < expected_total {
        let batch = execute_two_stage_view_query(
            conn,
            &ViewQuerySpec {
                db_id: db_id.to_string(),
                filter: None,
                sorts: vec![],
                limit: PAGE_SIZE,
                offset,
            },
        )?;
        if batch.rows.is_empty() {
            break;
        }
        offset += batch.rows.len();
        for r in batch.rows {
            if seen_ids.insert(r.block.id.clone()) {
                all_rows.push(r);
            }
        }
    }

    if all_rows.len() != expected_total {
        return Err(anyhow!(
            "数据库（{}）导出校验失败：预期 {} 条记录，实际读取 {} 条（已中止不完整导出）",
            db_id,
            expected_total,
            all_rows.len()
        ));
    }

    Ok(ViewQueryResult {
        db: first.db,
        property_defs: first.property_defs,
        views: first.views,
        rows: all_rows,
        total: first.total,
        query_ms: first.query_ms,
    })
}

/// 解析 HTML 片段中的 `<details><summary>标题</summary>` 折叠标题；
/// 返回 `Some(Some(title))` 表示命中折叠标题，`Some(None)` 表示纯 `</details>`/`<details>` 控制标签，
/// `None` 表示普通未知 HTML（需要保留原文以免丢字）。
fn parse_details_html_tag(raw_html: &str) -> Option<Option<String>> {
    let trimmed = raw_html.trim();
    let lower = trimmed.to_ascii_lowercase();
    if let (Some(s_start), Some(s_end)) = (lower.find("<summary>"), lower.find("</summary>")) {
        if s_end > s_start + "<summary>".len() {
            let title = trimmed[s_start + "<summary>".len()..s_end].trim().to_string();
            return Some(Some(title));
        }
    }
    if lower == "<details>"
        || lower == "<details open>"
        || lower == "</details>"
        || lower == "</summary>"
        || (lower.starts_with("<details ") && lower.ends_with('>'))
    {
        return Some(None);
    }
    None
}

// ============================================================
// 一、真实 Markdown 目录树导出
// ============================================================

pub fn export_markdown_directory(
    conn: &Connection,
    assets_dir: &Path,
    exports_base_dir: &Path,
) -> Result<MarkdownExportResult> {
    let now = Utc::now();
    let stamp = now.format("%Y%m%d-%H%M%S").to_string();
    let export_root = exports_base_dir.join(format!("export-{}", stamp));
    let export_assets_dir = export_root.join("assets");
    fs::create_dir_all(&export_root)?;

    let all_blocks: Vec<BlockRow> = {
        let mut stmt = conn.prepare("SELECT * FROM blocks WHERE deleted_at IS NULL ORDER BY rank ASC")?;
        let mapped = stmt.query_map([], parse_block_row)?;
        mapped.collect::<std::result::Result<Vec<_>, _>>()?
    };

    let block_by_id: HashMap<&str, &BlockRow> =
        all_blocks.iter().map(|b| (b.id.as_str(), b)).collect();
    let mut by_parent: HashMap<&str, Vec<&BlockRow>> = HashMap::new();
    for b in &all_blocks {
        let key = b.parent_id.as_deref().unwrap_or("__ROOT__");
        by_parent.entry(key).or_default().push(b);
    }

    let get_title = |b: &BlockRow| -> String {
        b.content
            .get("title")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| if !b.plain_text.is_empty() { Some(b.plain_text.as_str()) } else { None })
            .unwrap_or("无标题")
            .to_string()
    };

    let nav_nodes: Vec<&BlockRow> = all_blocks
        .iter()
        .filter(|b| {
            if b.block_type != "page" && b.block_type != "database" {
                return false;
            }
            if let Some(pid) = b.parent_id.as_deref() {
                if block_by_id.get(pid).map(|p| p.block_type.as_str()) == Some("database") {
                    return false;
                }
            }
            true
        })
        .collect();

    let mut nav_children: HashMap<&str, Vec<&BlockRow>> = HashMap::new();
    let mut title_count: HashMap<String, usize> = HashMap::new();
    for n in &nav_nodes {
        let pkey = if n.page_id == n.id {
            "__ROOT__"
        } else {
            n.page_id.as_str()
        };
        nav_children.entry(pkey).or_default().push(n);
        *title_count.entry(get_title(n)).or_insert(0) += 1;
    }

    let mut node_file_rel: HashMap<String, String> = HashMap::new();
    let mut node_wiki_target: HashMap<String, String> = HashMap::new();

    fn plan_paths<'a>(
        parent_key: &str,
        rel_dir: &str,
        nav_children: &HashMap<&'a str, Vec<&'a BlockRow>>,
        title_count: &HashMap<String, usize>,
        get_title: &dyn Fn(&BlockRow) -> String,
        node_file_rel: &mut HashMap<String, String>,
        node_wiki_target: &mut HashMap<String, String>,
    ) {
        let Some(children) = nav_children.get(parent_key) else {
            return;
        };
        let mut used = HashSet::new();
        for node in children {
            let title = get_title(node);
            let fallback: String = node.id.chars().take(8).collect();
            let base = sanitize_filename(&title, &fallback);
            let mut stem = base.clone();
            let mut idx = 2;
            while used.contains(&stem.to_lowercase()) {
                stem = format!("{}-{}", base, idx);
                idx += 1;
            }
            used.insert(stem.to_lowercase());

            let rel_file = if rel_dir.is_empty() {
                format!("{}.md", stem)
            } else {
                format!("{}/{}.md", rel_dir, stem)
            };
            node_file_rel.insert(node.id.clone(), rel_file);

            let is_dup = title_count.get(&title).copied().unwrap_or(0) > 1;
            let wiki = if is_dup && !rel_dir.is_empty() {
                format!("{}/{}", rel_dir, title)
            } else {
                title
            };
            node_wiki_target.insert(node.id.clone(), wiki);

            if nav_children.contains_key(node.id.as_str()) {
                let next_dir = if rel_dir.is_empty() {
                    stem
                } else {
                    format!("{}/{}", rel_dir, stem)
                };
                plan_paths(
                    &node.id,
                    &next_dir,
                    nav_children,
                    title_count,
                    get_title,
                    node_file_rel,
                    node_wiki_target,
                );
            }
        }
    }

    plan_paths(
        "__ROOT__",
        "",
        &nav_children,
        &title_count,
        &get_title,
        &mut node_file_rel,
        &mut node_wiki_target,
    );

    let mut copied_assets: HashSet<String> = HashSet::new();
    let mut copy_asset_and_rel = |asset_url: &str, md_abs: &Path| -> Result<String> {
        let trimmed = asset_url.trim();
        if let Some(rest) = trimmed.strip_prefix("/api/assets/") {
            let fname = Path::new(rest)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            if !fname.is_empty() {
                let src = assets_dir.join(fname);
                if src.exists() {
                    fs::create_dir_all(&export_assets_dir)?;
                    let dst = assert_inside_root(&export_root, &export_assets_dir.join(fname))?;
                    if !copied_assets.contains(fname) {
                        fs::copy(&src, &dst)?;
                        copied_assets.insert(fname.to_string());
                    }
                    let from_dir = md_abs.parent().unwrap_or(&export_root);
                    return Ok(relative_posix_path(from_dir, &dst));
                }
            }
        }
        Ok(trimmed.to_string())
    };

    let mut exported_files = Vec::new();
    let mut page_count = 0usize;
    let mut db_count = 0usize;

    for node in &nav_nodes {
        let Some(rel_file) = node_file_rel.get(&node.id) else {
            continue;
        };
        let abs_path = assert_inside_root(&export_root, &export_root.join(rel_file))?;
        if let Some(p) = abs_path.parent() {
            fs::create_dir_all(p)?;
        }

        let title = get_title(node);
        let icon = node
            .content
            .get("icon")
            .and_then(|v| v.as_str())
            .unwrap_or(if node.block_type == "database" { "🗂️" } else { "📄" });

        if node.block_type == "database" {
            db_count += 1;
            let view_res = query_all_database_rows(conn, &node.id)?;
            let mut headers = vec!["标题".to_string()];
            for p in &view_res.property_defs {
                headers.push(p.name.clone());
            }
            let esc_md = |v: &str| v.replace('|', "\\|").replace('\n', " ");
            let esc_csv = |v: &str| {
                if v.contains(',') || v.contains('"') || v.contains('\n') {
                    format!("\"{}\"", v.replace('"', "\"\""))
                } else {
                    v.to_string()
                }
            };
            let esc_yaml = |v: &str| v.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', " ");

            let db_dir_rel = rel_file.trim_end_matches(".md").to_string();
            let db_dir_abs = assert_inside_root(&export_root, &export_root.join(&db_dir_rel))?;
            fs::create_dir_all(&db_dir_abs)?;
            let db_dir_name = db_dir_abs
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&db_dir_rel);

            let mut md_lines = vec![
                "---".to_string(),
                format!("id: {}", node.id),
                "type: database".to_string(),
                format!("icon: \"{}\"", icon),
                format!("updated_at: {}", format_iso(node.updated_at)),
                "---".to_string(),
                String::new(),
                format!("# {}", title),
                String::new(),
                format!("| {} |", headers.iter().map(|h| esc_md(h)).collect::<Vec<_>>().join(" | ")),
                format!("| {} |", headers.iter().map(|_| "---").collect::<Vec<_>>().join(" | ")),
            ];
            let mut csv_lines = vec![headers.iter().map(|h| esc_csv(h)).collect::<Vec<_>>().join(",")];
            let mut used_row_stems: HashSet<String> = HashSet::new();

            for row in &view_res.rows {
                let row_title = get_title(&row.block);
                let fallback: String = row.block.id.chars().take(8).collect();
                let stem_base = sanitize_filename(&row_title, &fallback);
                let mut stem = stem_base.clone();
                let mut dup_idx = 2;
                while used_row_stems.contains(&stem.to_lowercase()) {
                    stem = format!("{}-{}", stem_base, dup_idx);
                    dup_idx += 1;
                }
                used_row_stems.insert(stem.to_lowercase());

                let row_rel = format!("{}/{}.md", db_dir_rel, stem);
                let row_abs = assert_inside_root(&export_root, &export_root.join(&row_rel))?;

                let mut csv_cells = vec![row_title.clone()];
                let mut md_cells = vec![format!("[{}](./{}/{}.md)", esc_md(&row_title), db_dir_name, stem)];
                let mut frontmatter = vec![
                    "---".to_string(),
                    format!("id: {}", row.block.id),
                    format!("title: \"{}\"", esc_yaml(&row_title)),
                    format!("database: \"{}\"", esc_yaml(&title)),
                ];

                for p in &view_res.property_defs {
                    let val = if let Some(c) = row.properties.get(&p.id) {
                        let opts: Vec<SelectOption> = p
                            .config
                            .get("options")
                            .and_then(|v| serde_json::from_value(v.clone()).ok())
                            .unwrap_or_default();
                        match p.prop_type.as_str() {
                            "select" => c
                                .text
                                .as_deref()
                                .map(|id| {
                                    opts.iter()
                                        .find(|o| o.id == id)
                                        .map(|o| o.label.clone())
                                        .unwrap_or_else(|| id.to_string())
                                })
                                .unwrap_or_default(),
                            "multi_select" => c
                                .multi
                                .iter()
                                .map(|id| {
                                    opts.iter()
                                        .find(|o| o.id == *id)
                                        .map(|o| o.label.clone())
                                        .unwrap_or_else(|| id.clone())
                                })
                                .collect::<Vec<_>>()
                                .join(", "),
                            "checkbox" => if c.num == Some(1.0) { "true" } else { "false" }.to_string(),
                            "date" => c
                                .num
                                .map(|s| {
                                    let start = format_date_ymd(s);
                                    if let Some(e) = c.date_end {
                                        if (e - s).abs() > 1.0 {
                                            return format!("{} ~ {}", start, format_date_ymd(e));
                                        }
                                    }
                                    start
                                })
                                .unwrap_or_default(),
                            "number" => c.num.map(|n| n.to_string()).unwrap_or_default(),
                            "relation" => c
                                .relations
                                .iter()
                                .map(|r| r.target_title.clone())
                                .collect::<Vec<_>>()
                                .join(", "),
                            _ => c.text.clone().unwrap_or_default(),
                        }
                    } else {
                        String::new()
                    };
                    if !val.trim().is_empty() {
                        frontmatter.push(format!("{}: \"{}\"", esc_yaml(&p.name), esc_yaml(&val)));
                    }
                    csv_cells.push(val.clone());
                    md_cells.push(esc_md(&val));
                }

                frontmatter.push(format!("updated_at: {}", format_iso(row.block.updated_at)));
                frontmatter.push("---".to_string());

                let mut row_lines = frontmatter;
                row_lines.push(String::new());
                row_lines.push(format!("# {}", row_title));
                row_lines.push(String::new());
                render_blocks_md(
                    &row.block.id,
                    0,
                    &row_abs,
                    &by_parent,
                    &block_by_id,
                    &node_wiki_target,
                    &get_title,
                    &mut copy_asset_and_rel,
                    &mut row_lines,
                )?;
                let mut row_text = row_lines.join("\n");
                while row_text.contains("\n\n\n") {
                    row_text = row_text.replace("\n\n\n", "\n\n");
                }
                fs::write(&row_abs, row_text)?;
                exported_files.push(row_rel);
                page_count += 1;

                md_lines.push(format!("| {} |", md_cells.join(" | ")));
                csv_lines.push(csv_cells.iter().map(|v| esc_csv(v)).collect::<Vec<_>>().join(","));
            }

            fs::write(&abs_path, format!("{}\n", md_lines.join("\n")))?;
            exported_files.push(rel_file.clone());

            let csv_rel = rel_file.trim_end_matches(".md").to_string() + ".csv";
            let csv_abs = assert_inside_root(&export_root, &export_root.join(&csv_rel))?;
            fs::write(&csv_abs, format!("\u{FEFF}{}\n", csv_lines.join("\n")))?;
            exported_files.push(csv_rel);
            continue;
        }

        // Page 导出
        page_count += 1;
        let mut lines = vec![
            "---".to_string(),
            format!("id: {}", node.id),
            format!("icon: \"{}\"", icon),
            format!("created_at: {}", format_iso(node.created_at)),
            format!("updated_at: {}", format_iso(node.updated_at)),
            "---".to_string(),
            String::new(),
            format!("# {}", title),
            String::new(),
        ];

        fn render_inline(
            val: &Value,
            md_abs: &Path,
            node_wiki_target: &HashMap<String, String>,
            copy_asset: &mut dyn FnMut(&str, &Path) -> Result<String>,
        ) -> Result<String> {
            let Some(arr) = val.as_array() else {
                return Ok(String::new());
            };
            let mut out = String::new();
            for item in arr {
                let t = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match t {
                    "text" => {
                        let mut txt = item.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let st = item.get("styles");
                        if st.and_then(|s| s.get("code")).and_then(|v| v.as_bool()).unwrap_or(false) {
                            txt = format!("`{}`", txt);
                        }
                        if st.and_then(|s| s.get("bold")).and_then(|v| v.as_bool()).unwrap_or(false) {
                            txt = format!("**{}**", txt);
                        }
                        if st.and_then(|s| s.get("italic")).and_then(|v| v.as_bool()).unwrap_or(false) {
                            txt = format!("*{}*", txt);
                        }
                        if st.and_then(|s| s.get("strike")).and_then(|v| v.as_bool()).unwrap_or(false) {
                            txt = format!("~~{}~~", txt);
                        }
                        out.push_str(&txt);
                    }
                    "link" => {
                        let href_raw = item.get("href").and_then(|v| v.as_str()).unwrap_or("");
                        let label = item
                            .get("content")
                            .map(|c| render_inline(c, md_abs, node_wiki_target, copy_asset))
                            .transpose()?
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| href_raw.to_string());
                        let href = copy_asset(href_raw, md_abs)?;
                        out.push_str(&format!("[{}]({})", label, href));
                    }
                    "pageMention" => {
                        let props = item.get("props");
                        let pid = props.and_then(|p| p.get("pageId")).and_then(|v| v.as_str());
                        let fallback = props.and_then(|p| p.get("title")).and_then(|v| v.as_str()).unwrap_or("无标题");
                        let wiki = pid
                            .and_then(|id| node_wiki_target.get(id))
                            .map(|s| s.as_str())
                            .unwrap_or(fallback);
                        out.push_str(&format!("[[{}]]", wiki));
                    }
                    "inlineMath" => {
                        let latex = item
                            .get("props")
                            .and_then(|p| p.get("latex"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim();
                        if !latex.is_empty() {
                            out.push_str(&format!("${}$", latex));
                        }
                    }
                    _ => {}
                }
            }
            Ok(out)
        }

        fn render_blocks<'a>(
            parent_id: &str,
            depth: usize,
            abs_path: &Path,
            by_parent: &HashMap<&'a str, Vec<&'a BlockRow>>,
            block_by_id: &HashMap<&'a str, &'a BlockRow>,
            node_wiki_target: &HashMap<String, String>,
            get_title: &dyn Fn(&BlockRow) -> String,
            copy_asset: &mut dyn FnMut(&str, &Path) -> Result<String>,
            lines: &mut Vec<String>,
        ) -> Result<()> {
            let Some(children) = by_parent.get(parent_id) else {
                return Ok(());
            };
            let indent = "  ".repeat(depth);
            for blk in children {
                if blk.block_type == "page" || blk.block_type == "database" {
                    let wiki = node_wiki_target
                        .get(&blk.id)
                        .cloned()
                        .unwrap_or_else(|| get_title(blk));
                    lines.push(format!("{}- [[{}]]", indent, wiki));
                    continue;
                }
                if blk.block_type == "linked_view" {
                    let target_title = blk
                        .content
                        .get("targetDbId")
                        .and_then(|v| v.as_str())
                        .and_then(|id| block_by_id.get(id))
                        .map(|b| get_title(b))
                        .unwrap_or_else(|| "未绑定数据库".to_string());
                    lines.push(format!("{}- [关联视图: {}]", indent, target_title));
                    continue;
                }
                if blk.block_type == "image" {
                    let props = blk.content.get("props");
                    let raw_url = props.and_then(|p| p.get("url")).and_then(|v| v.as_str()).unwrap_or("");
                    let caption = props.and_then(|p| p.get("caption")).and_then(|v| v.as_str()).unwrap_or("");
                    if !raw_url.is_empty() {
                        let rel = copy_asset(raw_url, abs_path)?;
                        lines.push(format!("{}![{}]({})", indent, caption, rel));
                        lines.push(String::new());
                    }
                    continue;
                }

                let inline_md = if let Some(ic) = blk.content.get("inlineContent") {
                    render_inline(ic, abs_path, node_wiki_target, copy_asset)?
                } else {
                    blk.plain_text.clone()
                };

                match blk.block_type.as_str() {
                    "heading" => {
                        let lvl = blk
                            .content
                            .get("props")
                            .and_then(|p| p.get("level"))
                            .and_then(|v| v.as_u64())
                            .unwrap_or(2)
                            .clamp(1, 6) as usize;
                        lines.push(format!("{} {}", "#".repeat(lvl), inline_md));
                        lines.push(String::new());
                    }
                    "bulletListItem" => lines.push(format!("{}- {}", indent, inline_md)),
                    "numberedListItem" => lines.push(format!("{}1. {}", indent, inline_md)),
                    "checkListItem" => {
                        let chk = blk
                            .content
                            .get("props")
                            .and_then(|p| p.get("checked"))
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        lines.push(format!("{}- [{}] {}", indent, if chk { "x" } else { " " }, inline_md));
                    }
                    "codeBlock" => {
                        let lang = blk
                            .content
                            .get("props")
                            .and_then(|p| p.get("language"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        lines.push(format!("{}```{}", indent, lang));
                        lines.push(blk.plain_text.clone());
                        lines.push(format!("{}```", indent));
                        lines.push(String::new());
                    }
                    "quote" => {
                        lines.push(format!("{}> {}", indent, inline_md));
                        lines.push(String::new());
                    }
                    "callout" => {
                        let variant = blk
                            .content
                            .get("props")
                            .and_then(|p| p.get("variant"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("info")
                            .to_uppercase();
                        lines.push(format!("{}> [!{}]", indent, variant));
                        lines.push(format!("{}> {}", indent, inline_md));
                        lines.push(String::new());
                    }
                    "toggle" => {
                        lines.push(format!("{}<details><summary>{}</summary>", indent, inline_md));
                        lines.push(String::new());
                    }
                    "mermaid" => {
                        let code = blk
                            .content
                            .get("props")
                            .and_then(|p| p.get("code"))
                            .and_then(|v| v.as_str())
                            .unwrap_or(&blk.plain_text)
                            .trim();
                        if !code.is_empty() {
                            lines.push(format!("{}```mermaid", indent));
                            lines.push(code.to_string());
                            lines.push(format!("{}```", indent));
                            lines.push(String::new());
                        }
                    }
                    "math" => {
                        let latex = blk
                            .content
                            .get("props")
                            .and_then(|p| p.get("latex"))
                            .and_then(|v| v.as_str())
                            .unwrap_or(&blk.plain_text)
                            .trim();
                        if !latex.is_empty() {
                            lines.push(format!("{}$$", indent));
                            lines.push(latex.to_string());
                            lines.push(format!("{}$$", indent));
                            lines.push(String::new());
                        }
                    }
                    _ => {
                        if !inline_md.trim().is_empty() {
                            lines.push(format!("{}{}", indent, inline_md));
                            lines.push(String::new());
                        }
                    }
                }
                render_blocks(
                    &blk.id,
                    depth + 1,
                    abs_path,
                    by_parent,
                    block_by_id,
                    node_wiki_target,
                    get_title,
                    copy_asset,
                    lines,
                )?;
            }
            Ok(())
        }

        render_blocks(
            &node.id,
            0,
            &abs_path,
            &by_parent,
            &block_by_id,
            &node_wiki_target,
            &get_title,
            &mut copy_asset_and_rel,
            &mut lines,
        )?;

        let mut text = lines.join("\n");
        while text.contains("\n\n\n") {
            text = text.replace("\n\n\n", "\n\n");
        }
        fs::write(&abs_path, text)?;
        exported_files.push(rel_file.clone());
    }

    Ok(MarkdownExportResult {
        export_dir: export_root.to_string_lossy().to_string(),
        exported_at: now.to_rfc3339(),
        page_count,
        database_count: db_count,
        asset_count: copied_assets.len(),
        files: exported_files,
    })
}

fn render_inline_md(
    val: &Value,
    md_abs: &Path,
    node_wiki_target: &HashMap<String, String>,
    copy_asset: &mut dyn FnMut(&str, &Path) -> Result<String>,
) -> Result<String> {
    let Some(arr) = val.as_array() else {
        return Ok(String::new());
    };
    let mut out = String::new();
    for item in arr {
        let t = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match t {
            "text" => {
                let mut txt = item
                    .get("text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let st = item.get("styles");
                if st
                    .and_then(|s| s.get("code"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    txt = format!("`{}`", txt);
                }
                if st
                    .and_then(|s| s.get("bold"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    txt = format!("**{}**", txt);
                }
                if st
                    .and_then(|s| s.get("italic"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    txt = format!("*{}*", txt);
                }
                if st
                    .and_then(|s| s.get("strike"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    txt = format!("~~{}~~", txt);
                }
                out.push_str(&txt);
            }
            "link" => {
                let href_raw = item.get("href").and_then(|v| v.as_str()).unwrap_or("");
                let label = item
                    .get("content")
                    .map(|c| render_inline_md(c, md_abs, node_wiki_target, copy_asset))
                    .transpose()?
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| href_raw.to_string());
                let href = copy_asset(href_raw, md_abs)?;
                out.push_str(&format!("[{}]({})", label, href));
            }
            "pageMention" => {
                let props = item.get("props");
                let pid = props.and_then(|p| p.get("pageId")).and_then(|v| v.as_str());
                let fallback = props
                    .and_then(|p| p.get("title"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("无标题");
                let wiki = pid
                    .and_then(|id| node_wiki_target.get(id))
                    .map(|s| s.as_str())
                    .unwrap_or(fallback);
                out.push_str(&format!("[[{}]]", wiki));
            }
            "inlineMath" => {
                let latex = item
                    .get("props")
                    .and_then(|p| p.get("latex"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if !latex.is_empty() {
                    out.push_str(&format!("${}$", latex));
                }
            }
            _ => {}
        }
    }
    Ok(out)
}

fn render_table_md(
    blk: &BlockRow,
    abs_path: &Path,
    node_wiki_target: &HashMap<String, String>,
    copy_asset: &mut dyn FnMut(&str, &Path) -> Result<String>,
    lines: &mut Vec<String>,
) -> Result<()> {
    let rows = blk
        .content
        .get("inlineContent")
        .filter(|ic| ic.get("type").and_then(|t| t.as_str()) == Some("tableContent"))
        .and_then(|tc| tc.get("rows"))
        .and_then(|v| v.as_array())
        .or_else(|| {
            blk.content
                .get("tableContent")
                .and_then(|tc| tc.get("rows"))
                .and_then(|v| v.as_array())
        });
    let Some(rows) = rows else {
        return Ok(());
    };
    if rows.is_empty() {
        return Ok(());
    }
    let esc_cell = |s: String| s.replace('|', "\\|").replace('\n', " ");
    let mut rendered_rows: Vec<Vec<String>> = Vec::with_capacity(rows.len());
    for row in rows {
        let cells = row
            .get("cells")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let mut out_cells = Vec::with_capacity(cells.len());
        for cell in &cells {
            let text = if cell.is_array() {
                render_inline_md(cell, abs_path, node_wiki_target, copy_asset)?
            } else if let Some(ic) = cell.get("content") {
                render_inline_md(ic, abs_path, node_wiki_target, copy_asset)?
            } else {
                String::new()
            };
            out_cells.push(esc_cell(text));
        }
        rendered_rows.push(out_cells);
    }
    let col_count = rendered_rows.iter().map(|r| r.len()).max().unwrap_or(0);
    if col_count == 0 {
        return Ok(());
    }
    for (r_idx, r) in rendered_rows.iter().enumerate() {
        let mut padded = r.clone();
        padded.resize(col_count, String::new());
        lines.push(format!("| {} |", padded.join(" | ")));
        if r_idx == 0 {
            lines.push(format!("| {} |", vec!["---"; col_count].join(" | ")));
        }
    }
    lines.push(String::new());
    Ok(())
}

fn render_blocks_md<'a>(
    parent_id: &str,
    depth: usize,
    abs_path: &Path,
    by_parent: &HashMap<&'a str, Vec<&'a BlockRow>>,
    block_by_id: &HashMap<&'a str, &'a BlockRow>,
    node_wiki_target: &HashMap<String, String>,
    get_title: &dyn Fn(&BlockRow) -> String,
    copy_asset: &mut dyn FnMut(&str, &Path) -> Result<String>,
    lines: &mut Vec<String>,
) -> Result<()> {
    let Some(children) = by_parent.get(parent_id) else {
        return Ok(());
    };
    let indent = "  ".repeat(depth);
    for blk in children {
        if blk.block_type == "page" || blk.block_type == "database" {
            let wiki = node_wiki_target
                .get(&blk.id)
                .cloned()
                .unwrap_or_else(|| get_title(blk));
            lines.push(format!("{}- [[{}]]", indent, wiki));
            continue;
        }
        if blk.block_type == "linked_view" {
            let target_title = blk
                .content
                .get("targetDbId")
                .and_then(|v| v.as_str())
                .and_then(|id| block_by_id.get(id))
                .map(|b| get_title(b))
                .unwrap_or_else(|| "未绑定数据库".to_string());
            lines.push(format!("{}- [关联视图: {}]", indent, target_title));
            continue;
        }
        if blk.block_type == "image" {
            let props = blk.content.get("props");
            let raw_url = props
                .and_then(|p| p.get("url"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let caption = props
                .and_then(|p| p.get("caption"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !raw_url.is_empty() {
                let rel = copy_asset(raw_url, abs_path)?;
                lines.push(format!("{}![{}]({})", indent, caption, rel));
                lines.push(String::new());
            }
            continue;
        }
        if blk.block_type == "table" {
            render_table_md(blk, abs_path, node_wiki_target, copy_asset, lines)?;
            continue;
        }

        let inline_md = if let Some(ic) = blk.content.get("inlineContent") {
            render_inline_md(ic, abs_path, node_wiki_target, copy_asset)?
        } else {
            blk.plain_text.clone()
        };

        let is_toggle = blk.block_type == "toggle";
        match blk.block_type.as_str() {
            "heading" => {
                let lvl = blk
                    .content
                    .get("props")
                    .and_then(|p| p.get("level"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(2)
                    .clamp(1, 6) as usize;
                lines.push(format!("{} {}", "#".repeat(lvl), inline_md));
                lines.push(String::new());
            }
            "bulletListItem" => lines.push(format!("{}- {}", indent, inline_md)),
            "numberedListItem" => lines.push(format!("{}1. {}", indent, inline_md)),
            "checkListItem" => {
                let chk = blk
                    .content
                    .get("props")
                    .and_then(|p| p.get("checked"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                lines.push(format!(
                    "{}- [{}] {}",
                    indent,
                    if chk { "x" } else { " " },
                    inline_md
                ));
            }
            "codeBlock" => {
                let lang = blk
                    .content
                    .get("props")
                    .and_then(|p| p.get("language"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                lines.push(format!("{}```{}", indent, lang));
                lines.push(blk.plain_text.clone());
                lines.push(format!("{}```", indent));
                lines.push(String::new());
            }
            "quote" => {
                lines.push(format!("{}> {}", indent, inline_md));
                lines.push(String::new());
            }
            "callout" => {
                let variant = blk
                    .content
                    .get("props")
                    .and_then(|p| p.get("variant"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("info")
                    .to_uppercase();
                lines.push(format!("{}> [!{}]", indent, variant));
                lines.push(format!("{}> {}", indent, inline_md));
                lines.push(String::new());
            }
            "toggle" => {
                lines.push(format!("{}<details><summary>{}</summary>", indent, inline_md));
                lines.push(String::new());
            }
            "mermaid" => {
                let code = blk
                    .content
                    .get("props")
                    .and_then(|p| p.get("code"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(&blk.plain_text)
                    .trim();
                if !code.is_empty() {
                    lines.push(format!("{}```mermaid", indent));
                    lines.push(code.to_string());
                    lines.push(format!("{}```", indent));
                    lines.push(String::new());
                }
            }
            "math" => {
                let latex = blk
                    .content
                    .get("props")
                    .and_then(|p| p.get("latex"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(&blk.plain_text)
                    .trim();
                if !latex.is_empty() {
                    lines.push(format!("{}$$", indent));
                    lines.push(latex.to_string());
                    lines.push(format!("{}$$", indent));
                    lines.push(String::new());
                }
            }
            _ => {
                if !inline_md.trim().is_empty() {
                    lines.push(format!("{}{}", indent, inline_md));
                    lines.push(String::new());
                }
            }
        }
        render_blocks_md(
            &blk.id,
            if is_toggle { depth } else { depth + 1 },
            abs_path,
            by_parent,
            block_by_id,
            node_wiki_target,
            get_title,
            copy_asset,
            lines,
        )?;
        if is_toggle {
            lines.push(format!("{}</details>", indent));
            lines.push(String::new());
        }
    }
    Ok(())
}

pub fn resolve_user_downloads_dir(fallback: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    let home = std::env::var_os("USERPROFILE").map(PathBuf::from);
    #[cfg(not(target_os = "windows"))]
    let home = std::env::var_os("HOME").map(PathBuf::from);

    if let Some(h) = home {
        let dl = h.join("Downloads");
        if dl.is_dir() {
            return dl;
        }
    }
    fallback.to_path_buf()
}

/// 导出单个数据库及其内含的每一篇文档到指定基准目录（含每行 .md 文档、附件、索引 .md 与 UTF-8 BOM .csv）
pub fn export_database_directory_to(
    conn: &Connection,
    db_id: &str,
    assets_dir: &Path,
    base_dir: &Path,
) -> Result<MarkdownExportResult> {
    let all_blocks: Vec<BlockRow> = {
        let mut stmt =
            conn.prepare("SELECT * FROM blocks WHERE deleted_at IS NULL ORDER BY rank ASC")?;
        let mapped = stmt.query_map([], parse_block_row)?;
        mapped.collect::<std::result::Result<Vec<_>, _>>()?
    };

    let block_by_id: HashMap<&str, &BlockRow> =
        all_blocks.iter().map(|b| (b.id.as_str(), b)).collect();
    let db_node = block_by_id
        .get(db_id)
        .copied()
        .filter(|b| b.block_type == "database")
        .ok_or_else(|| anyhow!("Database not found: {}", db_id))?;

    let mut by_parent: HashMap<&str, Vec<&BlockRow>> = HashMap::new();
    for b in &all_blocks {
        let key = b.parent_id.as_deref().unwrap_or("__ROOT__");
        by_parent.entry(key).or_default().push(b);
    }

    let get_title = |b: &BlockRow| -> String {
        b.content
            .get("title")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                if !b.plain_text.is_empty() {
                    Some(b.plain_text.as_str())
                } else {
                    None
                }
            })
            .unwrap_or("无标题")
            .to_string()
    };

    let db_title = get_title(db_node);
    let now = Utc::now();
    let folder_base = sanitize_filename(&db_title, "database-export");
    let mut export_root = base_dir.join(&folder_base);
    if export_root.exists() {
        export_root = base_dir.join(format!("{}-{}", folder_base, now.format("%Y%m%d-%H%M%S")));
    }
    let export_assets_dir = export_root.join("assets");
    fs::create_dir_all(&export_root)?;

    let view_res = query_all_database_rows(conn, db_id)?;

    let mut node_wiki_target: HashMap<String, String> = HashMap::new();
    for b in &all_blocks {
        if b.block_type == "page" || b.block_type == "database" {
            node_wiki_target.insert(b.id.clone(), get_title(b));
        }
    }

    let mut copied_assets: HashSet<String> = HashSet::new();
    let mut copy_asset_and_rel = |asset_url: &str, md_abs: &Path| -> Result<String> {
        let trimmed = asset_url.trim();
        if let Some(rest) = trimmed.strip_prefix("/api/assets/") {
            let fname = Path::new(rest)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            if !fname.is_empty() {
                let src = assets_dir.join(fname);
                if src.exists() {
                    fs::create_dir_all(&export_assets_dir)?;
                    let dst = assert_inside_root(&export_root, &export_assets_dir.join(fname))?;
                    if !copied_assets.contains(fname) {
                        fs::copy(&src, &dst)?;
                        copied_assets.insert(fname.to_string());
                    }
                    let from_dir = md_abs.parent().unwrap_or(&export_root);
                    return Ok(relative_posix_path(from_dir, &dst));
                }
            }
        }
        Ok(trimmed.to_string())
    };

    let esc_md = |v: &str| v.replace('|', "\\|").replace('\n', " ");
    let esc_csv = |v: &str| {
        if v.contains(',') || v.contains('"') || v.contains('\n') {
            format!("\"{}\"", v.replace('"', "\"\""))
        } else {
            v.to_string()
        }
    };
    let esc_yaml = |v: &str| v.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', " ");

    let mut headers = vec!["标题".to_string()];
    for p in &view_res.property_defs {
        headers.push(p.name.clone());
    }
    let mut index_md_lines = vec![
        format!("# {}", db_title),
        String::new(),
        format!(
            "| {} |",
            headers.iter().map(|h| esc_md(h)).collect::<Vec<_>>().join(" | ")
        ),
        format!(
            "| {} |",
            headers.iter().map(|_| "---").collect::<Vec<_>>().join(" | ")
        ),
    ];
    let mut csv_lines = vec![headers.iter().map(|h| esc_csv(h)).collect::<Vec<_>>().join(",")];

    let mut exported_files = Vec::new();
    let mut used_stems = HashSet::new();
    used_stems.insert(folder_base.to_lowercase());

    let mut page_count = 0usize;

    for row in &view_res.rows {
        let row_title = get_title(&row.block);
        let fallback: String = row.block.id.chars().take(8).collect();
        let stem_base = sanitize_filename(&row_title, &fallback);
        let mut stem = stem_base.clone();
        let mut dup_idx = 2;
        while used_stems.contains(&stem.to_lowercase()) {
            stem = format!("{}-{}", stem_base, dup_idx);
            dup_idx += 1;
        }
        used_stems.insert(stem.to_lowercase());

        let rel_file = format!("{}.md", stem);
        let abs_path = assert_inside_root(&export_root, &export_root.join(&rel_file))?;

        let mut csv_cells = vec![row_title.clone()];
        let mut md_cells = vec![format!("[{}](./{})", esc_md(&row_title), rel_file)];
        let mut frontmatter = vec![
            "---".to_string(),
            format!("title: \"{}\"", esc_yaml(&row_title)),
            format!("database: \"{}\"", esc_yaml(&db_title)),
        ];

        for p in &view_res.property_defs {
            let val = if let Some(c) = row.properties.get(&p.id) {
                let opts: Vec<SelectOption> = p
                    .config
                    .get("options")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                match p.prop_type.as_str() {
                    "select" => c
                        .text
                        .as_deref()
                        .map(|id| {
                            opts.iter()
                                .find(|o| o.id == id)
                                .map(|o| o.label.clone())
                                .unwrap_or_else(|| id.to_string())
                        })
                        .unwrap_or_default(),
                    "multi_select" => c
                        .multi
                        .iter()
                        .map(|id| {
                            opts.iter()
                                .find(|o| o.id == *id)
                                .map(|o| o.label.clone())
                                .unwrap_or_else(|| id.clone())
                        })
                        .collect::<Vec<_>>()
                        .join(", "),
                    "checkbox" => if c.num == Some(1.0) { "true" } else { "false" }.to_string(),
                    "date" => c
                        .num
                        .map(|s| {
                            let start = format_date_ymd(s);
                            if let Some(e) = c.date_end {
                                if (e - s).abs() > 1.0 {
                                    return format!("{} ~ {}", start, format_date_ymd(e));
                                }
                            }
                            start
                        })
                        .unwrap_or_default(),
                    "number" => c.num.map(|n| n.to_string()).unwrap_or_default(),
                    "relation" => c
                        .relations
                        .iter()
                        .map(|r| r.target_title.clone())
                        .collect::<Vec<_>>()
                        .join(", "),
                    _ => c.text.clone().unwrap_or_default(),
                }
            } else {
                String::new()
            };

            if !val.trim().is_empty() {
                frontmatter.push(format!("{}: \"{}\"", esc_yaml(&p.name), esc_yaml(&val)));
            }
            csv_cells.push(val.clone());
            md_cells.push(esc_md(&val));
        }

        frontmatter.push(format!("updated_at: {}", format_iso(row.block.updated_at)));
        frontmatter.push("---".to_string());

        let mut doc_lines = frontmatter;
        doc_lines.push(String::new());
        doc_lines.push(format!("# {}", row_title));
        doc_lines.push(String::new());

        render_blocks_md(
            &row.block.id,
            0,
            &abs_path,
            &by_parent,
            &block_by_id,
            &node_wiki_target,
            &get_title,
            &mut copy_asset_and_rel,
            &mut doc_lines,
        )?;

        let mut doc_text = doc_lines.join("\n");
        while doc_text.contains("\n\n\n") {
            doc_text = doc_text.replace("\n\n\n", "\n\n");
        }
        fs::write(&abs_path, doc_text)?;
        exported_files.push(rel_file);
        page_count += 1;

        index_md_lines.push(format!("| {} |", md_cells.join(" | ")));
        csv_lines.push(csv_cells.iter().map(|v| esc_csv(v)).collect::<Vec<_>>().join(","));
    }

    // 写入汇总表 .md 与 UTF-8 BOM .csv
    let index_md_rel = format!("{}.md", folder_base);
    let index_md_abs = assert_inside_root(&export_root, &export_root.join(&index_md_rel))?;
    fs::write(&index_md_abs, format!("{}\n", index_md_lines.join("\n")))?;
    exported_files.push(index_md_rel);

    let index_csv_rel = format!("{}.csv", folder_base);
    let index_csv_abs = assert_inside_root(&export_root, &export_root.join(&index_csv_rel))?;
    fs::write(&index_csv_abs, format!("\u{FEFF}{}\n", csv_lines.join("\n")))?;
    exported_files.push(index_csv_rel);

    Ok(MarkdownExportResult {
        export_dir: export_root.to_string_lossy().to_string(),
        exported_at: now.to_rfc3339(),
        page_count,
        database_count: 1,
        asset_count: copied_assets.len(),
        files: exported_files,
    })
}

// ============================================================
// 二、批量 Markdown 导入（pulldown-cmark + 连续 Text 合并拆解 [[双链]]）
// ============================================================

fn parse_frontmatter(raw: &str) -> (Option<String>, Option<String>, String) {
    let norm = raw.replace("\r\n", "\n");
    if !norm.starts_with("---\n") {
        return (None, None, norm);
    }
    let Some(end_idx) = norm[4..].find("\n---\n") else {
        return (None, None, norm);
    };
    let yaml = &norm[4..4 + end_idx];
    let body = norm[4 + end_idx + 5..].to_string();
    let mut icon = None;
    let mut title = None;
    for line in yaml.lines() {
        if let Some((k, v)) = line.trim().split_once(':') {
            let val = v.trim().trim_matches(|c| c == '"' || c == '\'').to_string();
            if !val.is_empty() {
                if k.trim() == "icon" {
                    icon = Some(val);
                } else if k.trim() == "title" {
                    title = Some(val);
                }
            }
        }
    }
    (icon, title, body)
}

#[derive(Clone)]
struct PageMeta {
    id: String,
    title: String,
    icon: String,
}

struct PlannedPage {
    id: String,
    parent_id: Option<String>,
    dir_path: String,
    title: String,
    icon: String,
    rank: String,
    body: String,
}

fn posix_dirname(p: &str) -> String {
    match p.rfind('/') {
        Some(idx) => p[..idx].to_string(),
        None => String::new(),
    }
}

fn posix_basename(p: &str) -> &str {
    match p.rfind('/') {
        Some(idx) => &p[idx + 1..],
        None => p,
    }
}

fn posix_normalize(p: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

pub fn import_markdown_files(
    conn: &mut Connection,
    clock: &mut HlcClock,
    assets_dir: &Path,
    files: &[MarkdownImportFile],
    assets: &[MarkdownImportAsset],
) -> Result<MarkdownImportResult> {
    fs::create_dir_all(assets_dir)?;

    let mut asset_by_path: HashMap<String, String> = HashMap::new();
    let mut asset_by_base: HashMap<String, String> = HashMap::new();
    let mut imported_assets = 0usize;

    for a in assets {
        let norm = posix_normalize(&a.path.replace('\\', "/"));
        let bytes = base64::engine::general_purpose::STANDARD.decode(&a.data_base64)?;
        let ext = Path::new(&norm).extension().and_then(|s| s.to_str()).unwrap_or("bin");
        let saved = save_asset(assets_dir, &bytes, ext)?;
        imported_assets += 1;
        asset_by_path.insert(norm.to_lowercase(), saved.url.clone());
        asset_by_base.insert(posix_basename(&norm).to_lowercase(), saved.url);
    }

    let mut last_root_rank: Option<String> = conn
        .query_row(
            "SELECT rank FROM blocks WHERE parent_id IS NULL AND deleted_at IS NULL ORDER BY rank DESC LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;

    let mut global_title_map: HashMap<String, PageMeta> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT id, content, plain_text FROM blocks WHERE type IN ('page', 'database') AND deleted_at IS NULL",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
        })?;
        for row in rows {
            let (id, c_str, pt) = row?;
            let c: Value = serde_json::from_str(&c_str).unwrap_or(json!({}));
            let title = c
                .get("title")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(&pt)
                .to_string();
            let icon = c.get("icon").and_then(|v| v.as_str()).unwrap_or("📄").to_string();
            if !title.is_empty() {
                global_title_map.insert(title.to_lowercase(), PageMeta { id, title, icon });
            }
        }
    }

    let mut normalized_files: Vec<(String, &str)> = files
        .iter()
        .filter(|f| {
            let lower = f.path.to_lowercase();
            lower.ends_with(".md") || lower.ends_with(".markdown")
        })
        .map(|f| (posix_normalize(&f.path.replace('\\', "/")), f.content.as_str()))
        .collect();
    normalized_files.sort_by(|a, b| {
        a.0.matches('/')
            .count()
            .cmp(&b.0.matches('/').count())
            .then_with(|| a.0.cmp(&b.0))
    });

    let mut folder_page_id: HashMap<String, String> = HashMap::new();
    let mut child_last_rank: HashMap<String, String> = HashMap::new();
    let mut planned_pages: Vec<PlannedPage> = Vec::new();
    let mut path_lookup: HashMap<String, PageMeta> = HashMap::new();
    let mut dir_title_lookup: HashMap<String, PageMeta> = HashMap::new();
    let mut root_page_ids: Vec<String> = Vec::new();

    let next_rank_for = |parent_id: Option<&str>,
                         last_root: &mut Option<String>,
                         child_ranks: &mut HashMap<String, String>|
     -> String {
        if let Some(pid) = parent_id {
            let next = generate_key_after(child_ranks.get(pid).map(|s| s.as_str()));
            child_ranks.insert(pid.to_string(), next.clone());
            next
        } else {
            let next = generate_key_after(last_root.as_deref());
            *last_root = Some(next.clone());
            next
        }
    };

    #[allow(clippy::too_many_arguments)]
    fn ensure_folder(
        dir_path: &str,
        folder_page_id: &mut HashMap<String, String>,
        planned_pages: &mut Vec<PlannedPage>,
        path_lookup: &mut HashMap<String, PageMeta>,
        global_title_map: &mut HashMap<String, PageMeta>,
        root_page_ids: &mut Vec<String>,
        last_root: &mut Option<String>,
        child_ranks: &mut HashMap<String, String>,
    ) -> Option<String> {
        if dir_path.is_empty() {
            return None;
        }
        if let Some(existing) = folder_page_id.get(dir_path) {
            return Some(existing.clone());
        }
        let parent_dir = posix_dirname(dir_path);
        let parent_id = if parent_dir.is_empty() {
            None
        } else {
            ensure_folder(
                &parent_dir,
                folder_page_id,
                planned_pages,
                path_lookup,
                global_title_map,
                root_page_ids,
                last_root,
                child_ranks,
            )
        };
        let folder_name = posix_basename(dir_path).to_string();
        let id = Uuid::now_v7().to_string();
        let rank = if let Some(ref pid) = parent_id {
            let next = generate_key_after(child_ranks.get(pid).map(|s| s.as_str()));
            child_ranks.insert(pid.clone(), next.clone());
            next
        } else {
            let next = generate_key_after(last_root.as_deref());
            *last_root = Some(next.clone());
            next
        };
        folder_page_id.insert(dir_path.to_string(), id.clone());
        if parent_id.is_none() {
            root_page_ids.push(id.clone());
        }
        planned_pages.push(PlannedPage {
            id: id.clone(),
            parent_id,
            dir_path: parent_dir,
            title: folder_name.clone(),
            icon: "📁".to_string(),
            rank,
            body: String::new(),
        });
        let meta = PageMeta {
            id: id.clone(),
            title: folder_name.clone(),
            icon: "📁".to_string(),
        };
        path_lookup.insert(dir_path.to_lowercase(), meta.clone());
        global_title_map.insert(folder_name.to_lowercase(), meta);
        Some(id)
    }

    for (rel_path, content) in normalized_files {
        let dir_path = posix_dirname(&rel_path);
        let base = posix_basename(&rel_path);
        let stem = base
            .strip_suffix(".markdown")
            .or_else(|| base.strip_suffix(".md"))
            .or_else(|| base.strip_suffix(".MD"))
            .unwrap_or(base)
            .to_string();
        let (fm_icon, fm_title, raw_body) = parse_frontmatter(content);
        let mut body = raw_body.trim_start().to_string();
        let mut title = fm_title.clone().unwrap_or_else(|| stem.clone());

        if let Some(rest) = body.strip_prefix("# ") {
            let first_end = rest.find('\n').unwrap_or(rest.len());
            let h1 = rest[..first_end].trim().to_string();
            if fm_title.is_none() && !h1.is_empty() {
                title = h1;
            }
            let after = if first_end < rest.len() {
                &rest[first_end + 1..]
            } else {
                ""
            };
            body = after.trim_start().to_string();
        }

        let parent_id = if dir_path.is_empty() {
            None
        } else {
            ensure_folder(
                &dir_path,
                &mut folder_page_id,
                &mut planned_pages,
                &mut path_lookup,
                &mut global_title_map,
                &mut root_page_ids,
                &mut last_root_rank,
                &mut child_last_rank,
            )
        };
        let id = Uuid::now_v7().to_string();
        let rank = next_rank_for(parent_id.as_deref(), &mut last_root_rank, &mut child_last_rank);
        let icon = fm_icon.unwrap_or_else(|| "📄".to_string());

        let possible_sub_dir = if dir_path.is_empty() {
            stem.clone()
        } else {
            format!("{}/{}", dir_path, stem)
        };
        folder_page_id.insert(possible_sub_dir.clone(), id.clone());
        if parent_id.is_none() {
            root_page_ids.push(id.clone());
        }

        let meta = PageMeta {
            id: id.clone(),
            title: title.clone(),
            icon: icon.clone(),
        };
        let full_title_path = if dir_path.is_empty() {
            title.clone()
        } else {
            format!("{}/{}", dir_path, title)
        };
        path_lookup.insert(full_title_path.to_lowercase(), meta.clone());
        path_lookup.insert(possible_sub_dir.to_lowercase(), meta.clone());
        dir_title_lookup.insert(format!("{}::{}", dir_path, title).to_lowercase(), meta.clone());
        global_title_map.insert(title.to_lowercase(), meta);

        planned_pages.push(PlannedPage {
            id,
            parent_id,
            dir_path,
            title,
            icon,
            rank,
            body,
        });
    }

    let resolve_wiki = |raw: &str, cur_dir: &str| -> Option<PageMeta> {
        let target = raw.split('|').next().unwrap_or("").trim();
        if target.is_empty() {
            return None;
        }
        let lower = target.to_lowercase();
        if let Some(m) = path_lookup.get(&lower) {
            return Some(m.clone());
        }
        if let Some(m) = dir_title_lookup.get(&format!("{}::{}", cur_dir, lower)) {
            return Some(m.clone());
        }
        global_title_map.get(&lower).cloned()
    };

    let resolve_asset = |raw_url: &str, cur_dir: &str| -> String {
        if raw_url.starts_with("http://")
            || raw_url.starts_with("https://")
            || raw_url.starts_with("/api/assets/")
        {
            return raw_url.to_string();
        }
        let joined = if cur_dir.is_empty() {
            posix_normalize(raw_url)
        } else {
            posix_normalize(&format!("{}/{}", cur_dir, raw_url))
        };
        asset_by_path
            .get(&joined.to_lowercase())
            .or_else(|| asset_by_base.get(&posix_basename(&joined).to_lowercase()))
            .cloned()
            .unwrap_or_else(|| raw_url.to_string())
    };

    let mut ops: Vec<MutationOp> = Vec::new();
    let mut imported_blocks = 0usize;
    let mut resolved_mentions = 0usize;

    for p in &planned_pages {
        ops.push(MutationOp::UpsertBlock {
            id: p.id.clone(),
            parent_id: p.parent_id.clone(),
            page_id: p.parent_id.clone().unwrap_or_else(|| p.id.clone()),
            block_type: "page".to_string(),
            rank: p.rank.clone(),
            content: json!({ "title": p.title, "icon": p.icon }),
            plain_text: p.title.clone(),
            mentions: vec![],
        });
    }

    // 拆解文本缓冲中的 [[双链]]
    let flush_text_buf = |buf: &mut String,
                          styles: &Value,
                          cur_dir: &str,
                          inline: &mut Vec<Value>,
                          plain: &mut String,
                          mentions: &mut HashSet<String>,
                          resolved_cnt: &mut usize| {
        if buf.is_empty() {
            return;
        }
        let text = std::mem::take(buf);
        let mut rest = text.as_str();
        while let Some(start) = rest.find("[[") {
            if let Some(rel_end) = rest[start + 2..].find("]]") {
                let before = &rest[..start];
                if !before.is_empty() {
                    inline.push(json!({ "type": "text", "text": before, "styles": styles }));
                    plain.push_str(before);
                }
                let inner = &rest[start + 2..start + 2 + rel_end];
                if let Some(m) = resolve_wiki(inner, cur_dir) {
                    inline.push(json!({
                        "type": "pageMention",
                        "props": { "pageId": m.id, "title": m.title, "icon": m.icon }
                    }));
                    plain.push_str(&format!("@{}", m.title));
                    mentions.insert(m.id);
                    *resolved_cnt += 1;
                } else {
                    let raw = format!("[[{}]]", inner);
                    inline.push(json!({ "type": "text", "text": raw, "styles": styles }));
                    plain.push_str(&raw);
                }
                rest = &rest[start + 2 + rel_end + 2..];
            } else {
                break;
            }
        }
        if !rest.is_empty() {
            inline.push(json!({ "type": "text", "text": rest, "styles": styles }));
            plain.push_str(rest);
        }
    };

    let md_opts = Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_TABLES
        | Options::ENABLE_MATH;

    for p in &planned_pages {
        if p.body.trim().is_empty() {
            continue;
        }
        let parser = Parser::new_ext(&p.body, md_opts);

        struct BuiltBlock {
            block_type: String,
            props: Value,
            inline: Value,
            plain: String,
            mentions: Vec<String>,
        }

        let mut built: Vec<BuiltBlock> = Vec::new();
        let mut cur_type: Option<String> = None;
        let mut cur_props: Value = json!({});
        let mut cur_inline: Vec<Value> = Vec::new();
        let mut cur_plain = String::new();
        let mut cur_mentions: HashSet<String> = HashSet::new();
        let mut text_buf = String::new();

        let mut bold = false;
        let mut italic = false;
        let mut strike = false;
        let mut in_list_ordered: Vec<bool> = Vec::new();
        let mut in_code_block = false;
        let mut in_image: Option<(String, String)> = None;
        let mut in_link: Option<(String, String)> = None;
        let mut table_rows: Option<Vec<Vec<Vec<Value>>>> = None;
        let mut cur_table_row: Option<Vec<Vec<Value>>> = None;
        let mut in_table_cell = false;
        let mut table_plain_rows: Vec<String> = Vec::new();
        let mut cur_table_plain_cells: Vec<String> = Vec::new();
        let mut table_mentions: HashSet<String> = HashSet::new();

        let make_styles = |b: bool, i: bool, s: bool| -> Value {
            let mut m = serde_json::Map::new();
            if b {
                m.insert("bold".into(), Value::Bool(true));
            }
            if i {
                m.insert("italic".into(), Value::Bool(true));
            }
            if s {
                m.insert("strike".into(), Value::Bool(true));
            }
            Value::Object(m)
        };

        let finish_cur = |built: &mut Vec<BuiltBlock>,
                          cur_type: &mut Option<String>,
                          cur_props: &mut Value,
                          cur_inline: &mut Vec<Value>,
                          cur_plain: &mut String,
                          cur_mentions: &mut HashSet<String>| {
            if let Some(bt) = cur_type.take() {
                built.push(BuiltBlock {
                    block_type: bt,
                    props: std::mem::replace(cur_props, json!({})),
                    inline: Value::Array(std::mem::take(cur_inline)),
                    plain: std::mem::take(cur_plain),
                    mentions: cur_mentions.drain().collect(),
                });
            }
        };

        for event in parser {
            match event {
                Event::Start(Tag::Table(_)) => {
                    let st = make_styles(bold, italic, strike);
                    flush_text_buf(
                        &mut text_buf,
                        &st,
                        &p.dir_path,
                        &mut cur_inline,
                        &mut cur_plain,
                        &mut cur_mentions,
                        &mut resolved_mentions,
                    );
                    finish_cur(
                        &mut built,
                        &mut cur_type,
                        &mut cur_props,
                        &mut cur_inline,
                        &mut cur_plain,
                        &mut cur_mentions,
                    );
                    table_rows = Some(Vec::new());
                    table_plain_rows.clear();
                    table_mentions.clear();
                }
                Event::End(TagEnd::Table) => {
                    if let Some(rows) = table_rows.take() {
                        let col_count = rows.iter().map(|r| r.len()).max().unwrap_or(0);
                        if !rows.is_empty() && col_count > 0 {
                            let normalized_rows: Vec<Value> = rows
                                .into_iter()
                                .map(|mut r| {
                                    while r.len() < col_count {
                                        r.push(vec![]);
                                    }
                                    json!({ "cells": r })
                                })
                                .collect();
                            built.push(BuiltBlock {
                                block_type: "table".to_string(),
                                props: json!({}),
                                inline: json!({
                                    "type": "tableContent",
                                    "rows": normalized_rows,
                                }),
                                plain: table_plain_rows.join("\n"),
                                mentions: table_mentions.drain().collect(),
                            });
                        }
                    }
                    table_plain_rows.clear();
                    cur_table_row = None;
                    cur_table_plain_cells.clear();
                    in_table_cell = false;
                }
                Event::Start(Tag::TableHead) | Event::Start(Tag::TableRow) => {
                    if table_rows.is_some() {
                        cur_table_row = Some(Vec::new());
                        cur_table_plain_cells.clear();
                    }
                }
                Event::End(TagEnd::TableHead) | Event::End(TagEnd::TableRow) => {
                    if let (Some(ref mut all_rows), Some(row)) = (&mut table_rows, cur_table_row.take()) {
                        if !row.is_empty() {
                            all_rows.push(row);
                            table_plain_rows.push(cur_table_plain_cells.join(" | "));
                        }
                    }
                    cur_table_plain_cells.clear();
                }
                Event::Start(Tag::TableCell) => {
                    if table_rows.is_some() {
                        in_table_cell = true;
                        cur_inline.clear();
                        cur_plain.clear();
                        cur_mentions.clear();
                        text_buf.clear();
                    }
                }
                Event::End(TagEnd::TableCell) => {
                    if in_table_cell {
                        let st = make_styles(bold, italic, strike);
                        flush_text_buf(
                            &mut text_buf,
                            &st,
                            &p.dir_path,
                            &mut cur_inline,
                            &mut cur_plain,
                            &mut cur_mentions,
                            &mut resolved_mentions,
                        );
                        let cell_inline = std::mem::take(&mut cur_inline);
                        let cell_plain = std::mem::take(&mut cur_plain);
                        for m in cur_mentions.drain() {
                            table_mentions.insert(m);
                        }
                        if let Some(ref mut row) = cur_table_row {
                            row.push(cell_inline);
                            cur_table_plain_cells.push(cell_plain);
                        }
                        in_table_cell = false;
                    }
                }
                Event::Start(Tag::Heading { level, .. }) => {
                    let lvl = match level {
                        HeadingLevel::H1 => 1,
                        HeadingLevel::H2 => 2,
                        _ => 3,
                    };
                    cur_type = Some("heading".to_string());
                    cur_props = json!({ "level": lvl });
                }
                Event::End(TagEnd::Heading(_)) => {
                    let st = make_styles(bold, italic, strike);
                    flush_text_buf(
                        &mut text_buf,
                        &st,
                        &p.dir_path,
                        &mut cur_inline,
                        &mut cur_plain,
                        &mut cur_mentions,
                        &mut resolved_mentions,
                    );
                    finish_cur(
                        &mut built,
                        &mut cur_type,
                        &mut cur_props,
                        &mut cur_inline,
                        &mut cur_plain,
                        &mut cur_mentions,
                    );
                }
                Event::Start(Tag::Paragraph) => {
                    if cur_type.is_none() {
                        cur_type = Some("paragraph".to_string());
                        cur_props = json!({});
                    }
                }
                Event::End(TagEnd::Paragraph) => {
                    let st = make_styles(bold, italic, strike);
                    flush_text_buf(
                        &mut text_buf,
                        &st,
                        &p.dir_path,
                        &mut cur_inline,
                        &mut cur_plain,
                        &mut cur_mentions,
                        &mut resolved_mentions,
                    );
                    if cur_type.as_deref() == Some("paragraph") {
                        if !cur_inline.is_empty() || !cur_plain.is_empty() {
                            finish_cur(
                                &mut built,
                                &mut cur_type,
                                &mut cur_props,
                                &mut cur_inline,
                                &mut cur_plain,
                                &mut cur_mentions,
                            );
                        } else {
                            cur_type = None;
                        }
                    }
                }
                Event::Start(Tag::BlockQuote(_)) => {
                    cur_type = Some("quote".to_string());
                    cur_props = json!({});
                }
                Event::End(TagEnd::BlockQuote(_)) => {
                    let st = make_styles(bold, italic, strike);
                    flush_text_buf(
                        &mut text_buf,
                        &st,
                        &p.dir_path,
                        &mut cur_inline,
                        &mut cur_plain,
                        &mut cur_mentions,
                        &mut resolved_mentions,
                    );
                    finish_cur(
                        &mut built,
                        &mut cur_type,
                        &mut cur_props,
                        &mut cur_inline,
                        &mut cur_plain,
                        &mut cur_mentions,
                    );
                }
                Event::Start(Tag::List(start_num)) => {
                    in_list_ordered.push(start_num.is_some());
                }
                Event::End(TagEnd::List(_)) => {
                    in_list_ordered.pop();
                }
                Event::Start(Tag::Item) => {
                    let ordered = in_list_ordered.last().copied().unwrap_or(false);
                    cur_type = Some(
                        if ordered {
                            "numberedListItem"
                        } else {
                            "bulletListItem"
                        }
                        .to_string(),
                    );
                    cur_props = json!({});
                }
                Event::TaskListMarker(checked) => {
                    cur_type = Some("checkListItem".to_string());
                    cur_props = json!({ "checked": checked });
                }
                Event::End(TagEnd::Item) => {
                    let st = make_styles(bold, italic, strike);
                    flush_text_buf(
                        &mut text_buf,
                        &st,
                        &p.dir_path,
                        &mut cur_inline,
                        &mut cur_plain,
                        &mut cur_mentions,
                        &mut resolved_mentions,
                    );
                    finish_cur(
                        &mut built,
                        &mut cur_type,
                        &mut cur_props,
                        &mut cur_inline,
                        &mut cur_plain,
                        &mut cur_mentions,
                    );
                }
                Event::Start(Tag::CodeBlock(kind)) => {
                    let lang = match kind {
                        CodeBlockKind::Fenced(l) => l.trim().to_string(),
                        CodeBlockKind::Indented => "text".to_string(),
                    };
                    in_code_block = true;
                    if lang.eq_ignore_ascii_case("mermaid") {
                        cur_type = Some("mermaid".to_string());
                        cur_props = json!({ "code": "", "caption": "" });
                    } else {
                        cur_type = Some("codeBlock".to_string());
                        cur_props = json!({ "language": if lang.is_empty() { "text" } else { &lang } });
                    }
                }
                Event::End(TagEnd::CodeBlock) => {
                    in_code_block = false;
                    let code = std::mem::take(&mut text_buf);
                    let trimmed = code.trim_end_matches('\n').to_string();
                    if cur_type.as_deref() == Some("mermaid") {
                        cur_props = json!({ "code": trimmed, "caption": "" });
                        cur_plain.push_str(&trimmed);
                    } else if !trimmed.is_empty() {
                        cur_inline.push(json!({ "type": "text", "text": trimmed, "styles": {} }));
                        cur_plain.push_str(&trimmed);
                    }
                    finish_cur(
                        &mut built,
                        &mut cur_type,
                        &mut cur_props,
                        &mut cur_inline,
                        &mut cur_plain,
                        &mut cur_mentions,
                    );
                }
                Event::Start(Tag::Image { dest_url, .. }) => {
                    in_image = Some((resolve_asset(&dest_url, &p.dir_path), String::new()));
                }
                Event::End(TagEnd::Image) => {
                    if let Some((url, caption)) = in_image.take() {
                        built.push(BuiltBlock {
                            block_type: "image".to_string(),
                            props: json!({ "url": url, "caption": caption }),
                            inline: json!([]),
                            plain: caption,
                            mentions: vec![],
                        });
                        if cur_type.as_deref() == Some("paragraph") && cur_inline.is_empty() && text_buf.is_empty() {
                            cur_type = None;
                        }
                    }
                }
                Event::Start(Tag::Link { dest_url, .. }) => {
                    let st = make_styles(bold, italic, strike);
                    flush_text_buf(
                        &mut text_buf,
                        &st,
                        &p.dir_path,
                        &mut cur_inline,
                        &mut cur_plain,
                        &mut cur_mentions,
                        &mut resolved_mentions,
                    );
                    in_link = Some((resolve_asset(&dest_url, &p.dir_path), String::new()));
                }
                Event::End(TagEnd::Link) => {
                    if let Some((href, label)) = in_link.take() {
                        let display = if label.is_empty() { href.clone() } else { label };
                        cur_inline.push(json!({
                            "type": "link",
                            "href": href,
                            "content": [{ "type": "text", "text": display, "styles": make_styles(bold, italic, strike) }]
                        }));
                        cur_plain.push_str(&display);
                    }
                }
                Event::Start(Tag::Strong) => {
                    let st = make_styles(bold, italic, strike);
                    flush_text_buf(&mut text_buf, &st, &p.dir_path, &mut cur_inline, &mut cur_plain, &mut cur_mentions, &mut resolved_mentions);
                    bold = true;
                }
                Event::End(TagEnd::Strong) => {
                    let st = make_styles(bold, italic, strike);
                    flush_text_buf(&mut text_buf, &st, &p.dir_path, &mut cur_inline, &mut cur_plain, &mut cur_mentions, &mut resolved_mentions);
                    bold = false;
                }
                Event::Start(Tag::Emphasis) => {
                    let st = make_styles(bold, italic, strike);
                    flush_text_buf(&mut text_buf, &st, &p.dir_path, &mut cur_inline, &mut cur_plain, &mut cur_mentions, &mut resolved_mentions);
                    italic = true;
                }
                Event::End(TagEnd::Emphasis) => {
                    let st = make_styles(bold, italic, strike);
                    flush_text_buf(&mut text_buf, &st, &p.dir_path, &mut cur_inline, &mut cur_plain, &mut cur_mentions, &mut resolved_mentions);
                    italic = false;
                }
                Event::Start(Tag::Strikethrough) => {
                    let st = make_styles(bold, italic, strike);
                    flush_text_buf(&mut text_buf, &st, &p.dir_path, &mut cur_inline, &mut cur_plain, &mut cur_mentions, &mut resolved_mentions);
                    strike = true;
                }
                Event::End(TagEnd::Strikethrough) => {
                    let st = make_styles(bold, italic, strike);
                    flush_text_buf(&mut text_buf, &st, &p.dir_path, &mut cur_inline, &mut cur_plain, &mut cur_mentions, &mut resolved_mentions);
                    strike = false;
                }
                Event::Code(code_txt) => {
                    if let Some((_, ref mut lbl)) = in_link {
                        lbl.push_str(&code_txt);
                    } else {
                        let st = make_styles(bold, italic, strike);
                        flush_text_buf(&mut text_buf, &st, &p.dir_path, &mut cur_inline, &mut cur_plain, &mut cur_mentions, &mut resolved_mentions);
                        cur_inline.push(json!({ "type": "text", "text": code_txt.as_ref(), "styles": { "code": true } }));
                        cur_plain.push_str(&code_txt);
                    }
                }
                Event::InlineMath(math_txt) => {
                    if let Some((_, ref mut lbl)) = in_link {
                        lbl.push_str(&math_txt);
                    } else {
                        let st = make_styles(bold, italic, strike);
                        flush_text_buf(&mut text_buf, &st, &p.dir_path, &mut cur_inline, &mut cur_plain, &mut cur_mentions, &mut resolved_mentions);
                        let latex = math_txt.trim();
                        if !latex.is_empty() {
                            cur_inline.push(json!({ "type": "inlineMath", "props": { "latex": latex } }));
                            cur_plain.push_str(latex);
                        }
                    }
                }
                Event::DisplayMath(math_txt) => {
                    let st = make_styles(bold, italic, strike);
                    flush_text_buf(&mut text_buf, &st, &p.dir_path, &mut cur_inline, &mut cur_plain, &mut cur_mentions, &mut resolved_mentions);
                    if cur_type.as_deref() == Some("paragraph") && (!cur_inline.is_empty() || !cur_plain.is_empty()) {
                        finish_cur(&mut built, &mut cur_type, &mut cur_props, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                    }
                    let latex = math_txt.trim();
                    if !latex.is_empty() {
                        built.push(BuiltBlock {
                            block_type: "math".to_string(),
                            props: json!({ "latex": latex }),
                            inline: json!([]),
                            plain: latex.to_string(),
                            mentions: vec![],
                        });
                    }
                }
                Event::Html(html_txt) | Event::InlineHtml(html_txt) => {
                    let trimmed = html_txt.trim();
                    if !trimmed.is_empty() {
                        match parse_details_html_tag(trimmed) {
                            Some(Some(summary_title)) => {
                                let st = make_styles(bold, italic, strike);
                                flush_text_buf(&mut text_buf, &st, &p.dir_path, &mut cur_inline, &mut cur_plain, &mut cur_mentions, &mut resolved_mentions);
                                finish_cur(&mut built, &mut cur_type, &mut cur_props, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                                built.push(BuiltBlock {
                                    block_type: "toggle".to_string(),
                                    props: json!({ "collapsed": false }),
                                    inline: json!([{ "type": "text", "text": summary_title, "styles": {} }]),
                                    plain: summary_title,
                                    mentions: vec![],
                                });
                            }
                            Some(None) => {}
                            None => {
                                if cur_type.is_none() && !in_table_cell {
                                    built.push(BuiltBlock {
                                        block_type: "paragraph".to_string(),
                                        props: json!({}),
                                        inline: json!([{ "type": "text", "text": trimmed, "styles": {} }]),
                                        plain: trimmed.to_string(),
                                        mentions: vec![],
                                    });
                                } else {
                                    text_buf.push_str(trimmed);
                                }
                            }
                        }
                    }
                }
                Event::Text(t) => {
                    if let Some((_, ref mut cap)) = in_image {
                        cap.push_str(&t);
                    } else if let Some((_, ref mut lbl)) = in_link {
                        lbl.push_str(&t);
                    } else {
                        text_buf.push_str(&t);
                    }
                }
                Event::SoftBreak | Event::HardBreak => {
                    if !in_code_block {
                        text_buf.push(' ');
                    }
                }
                _ => {}
            }
        }

        if built.is_empty() {
            continue;
        }
        let start_rank = child_last_rank.get(&p.id).map(|s| s.as_str());
        let ranks = generate_n_keys_after(start_rank, built.len());
        if let Some(last) = ranks.last() {
            child_last_rank.insert(p.id.clone(), last.clone());
        }

        for (item, rk) in built.into_iter().zip(ranks.into_iter()) {
            imported_blocks += 1;
            ops.push(MutationOp::UpsertBlock {
                id: Uuid::now_v7().to_string(),
                parent_id: Some(p.id.clone()),
                page_id: p.id.clone(),
                block_type: item.block_type,
                rank: rk,
                content: json!({ "props": item.props, "inlineContent": item.inline }),
                plain_text: item.plain,
                mentions: item.mentions,
            });
        }
    }

    apply_ops(conn, clock, &ops, false)?;

    Ok(MarkdownImportResult {
        imported_pages: planned_pages.len(),
        imported_blocks,
        imported_assets,
        resolved_mentions,
        root_page_ids,
    })
}

// ============================================================
// 三、单页零磁盘 I/O Markdown 双向转换（供 CLI 复用）
// ============================================================

fn block_display_title(b: &BlockRow) -> String {
    b.content
        .get("title")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| if !b.plain_text.is_empty() { Some(b.plain_text.as_str()) } else { None })
        .unwrap_or("无标题")
        .to_string()
}

fn collect_referenced_ids(blocks: &[BlockRow]) -> Vec<String> {
    let mut ids: HashSet<String> = HashSet::new();
    for b in blocks {
        if b.block_type == "linked_view" {
            if let Some(tid) = b.content.get("targetDbId").and_then(|v| v.as_str()) {
                if !tid.is_empty() {
                    ids.insert(tid.to_string());
                }
            }
        }
        if let Some(arr) = b.content.get("inlineContent").and_then(|v| v.as_array()) {
            for item in arr {
                if item.get("type").and_then(|v| v.as_str()) == Some("pageMention") {
                    if let Some(pid) = item
                        .get("props")
                        .and_then(|p| p.get("pageId"))
                        .and_then(|v| v.as_str())
                    {
                        if !pid.is_empty() {
                            ids.insert(pid.to_string());
                        }
                    }
                }
            }
        }
    }
    ids.into_iter().collect()
}

fn load_titles_by_ids(conn: &Connection, ids: &[String]) -> Result<HashMap<String, String>> {
    let mut out = HashMap::new();
    if ids.is_empty() {
        return Ok(out);
    }
    let placeholders = vec!["?"; ids.len()].join(",");
    let sql = format!(
        "SELECT id, content, plain_text FROM blocks WHERE id IN ({}) AND deleted_at IS NULL",
        placeholders
    );
    let mut stmt = conn.prepare(&sql)?;
    let params = rusqlite::params_from_iter(ids.iter());
    let rows = stmt.query_map(params, |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
    })?;
    for row in rows {
        let (id, c_str, pt) = row?;
        let c: Value = serde_json::from_str(&c_str).unwrap_or(json!({}));
        let title = c
            .get("title")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| if !pt.is_empty() { Some(pt.as_str()) } else { None })
            .unwrap_or("无标题")
            .to_string();
        out.insert(id, title);
    }
    Ok(out)
}

fn render_inline_pure(val: &Value, title_map: &HashMap<String, String>) -> String {
    let Some(arr) = val.as_array() else {
        return String::new();
    };
    let mut out = String::new();
    for item in arr {
        let t = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match t {
            "text" => {
                let mut txt = item.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let st = item.get("styles");
                if st.and_then(|s| s.get("code")).and_then(|v| v.as_bool()).unwrap_or(false) {
                    txt = format!("`{}`", txt);
                }
                if st.and_then(|s| s.get("bold")).and_then(|v| v.as_bool()).unwrap_or(false) {
                    txt = format!("**{}**", txt);
                }
                if st.and_then(|s| s.get("italic")).and_then(|v| v.as_bool()).unwrap_or(false) {
                    txt = format!("*{}*", txt);
                }
                if st.and_then(|s| s.get("strike")).and_then(|v| v.as_bool()).unwrap_or(false) {
                    txt = format!("~~{}~~", txt);
                }
                out.push_str(&txt);
            }
            "link" => {
                let href = item.get("href").and_then(|v| v.as_str()).unwrap_or("");
                let label = item
                    .get("content")
                    .map(|c| render_inline_pure(c, title_map))
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| href.to_string());
                out.push_str(&format!("[{}]({})", label, href));
            }
            "pageMention" => {
                let props = item.get("props");
                let pid = props.and_then(|p| p.get("pageId")).and_then(|v| v.as_str());
                let fallback = props
                    .and_then(|p| p.get("title"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("无标题");
                let label = pid
                    .and_then(|id| title_map.get(id))
                    .map(|s| s.as_str())
                    .unwrap_or(fallback);
                out.push_str(&format!("[[{}]]", label));
            }
            "inlineMath" => {
                let latex = item
                    .get("props")
                    .and_then(|p| p.get("latex"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if !latex.is_empty() {
                    out.push_str(&format!("${}$", latex));
                }
            }
            _ => {}
        }
    }
    out
}

/// 零全表扫描、零磁盘写入的单页 Markdown 正文渲染
pub fn render_page_to_markdown(conn: &Connection, bundle: &PageBundle) -> Result<String> {
    let ref_ids = collect_referenced_ids(&bundle.blocks);
    let title_map = load_titles_by_ids(conn, &ref_ids)?;

    let mut by_parent: HashMap<&str, Vec<&BlockRow>> = HashMap::new();
    for b in &bundle.blocks {
        if let Some(pid) = b.parent_id.as_deref() {
            by_parent.entry(pid).or_default().push(b);
        }
    }

    fn walk<'a>(
        parent_id: &str,
        depth: usize,
        by_parent: &HashMap<&'a str, Vec<&'a BlockRow>>,
        title_map: &HashMap<String, String>,
        lines: &mut Vec<String>,
    ) {
        let Some(children) = by_parent.get(parent_id) else {
            return;
        };
        let indent = "  ".repeat(depth);
        for blk in children {
            match blk.block_type.as_str() {
                "page" | "database" => {
                    let kind = if blk.block_type == "database" { "数据库" } else { "子页面" };
                    lines.push(format!("{}- [[{}]] ({}: `{}`)", indent, block_display_title(blk), kind, blk.id));
                    continue;
                }
                "linked_view" => {
                    let target_title = blk
                        .content
                        .get("targetDbId")
                        .and_then(|v| v.as_str())
                        .and_then(|id| title_map.get(id))
                        .cloned()
                        .unwrap_or_else(|| "未绑定数据库".to_string());
                    lines.push(format!("{}- [关联视图: {}]", indent, target_title));
                    continue;
                }
                "image" => {
                    let props = blk.content.get("props");
                    let url = props.and_then(|p| p.get("url")).and_then(|v| v.as_str()).unwrap_or("");
                    let caption = props.and_then(|p| p.get("caption")).and_then(|v| v.as_str()).unwrap_or("");
                    if !url.is_empty() {
                        lines.push(format!("{}![{}]({})", indent, caption, url));
                        lines.push(String::new());
                    }
                    continue;
                }
                "table" => {
                    let rows = blk
                        .content
                        .get("inlineContent")
                        .filter(|ic| ic.get("type").and_then(|t| t.as_str()) == Some("tableContent"))
                        .and_then(|tc| tc.get("rows"))
                        .and_then(|v| v.as_array())
                        .or_else(|| {
                            blk.content
                                .get("tableContent")
                                .and_then(|tc| tc.get("rows"))
                                .and_then(|v| v.as_array())
                        });
                    if let Some(rows) = rows {
                        let esc_cell = |s: String| s.replace('|', "\\|").replace('\n', " ");
                        let mut rendered_rows: Vec<Vec<String>> = Vec::with_capacity(rows.len());
                        for row in rows {
                            let cells = row
                                .get("cells")
                                .and_then(|v| v.as_array())
                                .cloned()
                                .unwrap_or_default();
                            let mut out_cells = Vec::with_capacity(cells.len());
                            for cell in &cells {
                                let text = if cell.is_array() {
                                    render_inline_pure(cell, title_map)
                                } else if let Some(ic) = cell.get("content") {
                                    render_inline_pure(ic, title_map)
                                } else {
                                    String::new()
                                };
                                out_cells.push(esc_cell(text));
                            }
                            rendered_rows.push(out_cells);
                        }
                        let col_count = rendered_rows.iter().map(|r| r.len()).max().unwrap_or(0);
                        if col_count > 0 {
                            for (r_idx, r) in rendered_rows.iter().enumerate() {
                                let mut padded = r.clone();
                                padded.resize(col_count, String::new());
                                lines.push(format!("| {} |", padded.join(" | ")));
                                if r_idx == 0 {
                                    lines.push(format!("| {} |", vec!["---"; col_count].join(" | ")));
                                }
                            }
                            lines.push(String::new());
                        }
                    }
                    continue;
                }
                _ => {}
            }

            let inline_md = if let Some(ic) = blk.content.get("inlineContent") {
                render_inline_pure(ic, title_map)
            } else {
                blk.plain_text.clone()
            };

            match blk.block_type.as_str() {
                "heading" => {
                    let lvl = blk
                        .content
                        .get("props")
                        .and_then(|p| p.get("level"))
                        .and_then(|v| v.as_u64())
                        .unwrap_or(2)
                        .clamp(1, 6) as usize;
                    lines.push(format!("{} {}", "#".repeat(lvl), inline_md));
                    lines.push(String::new());
                }
                "bulletListItem" => lines.push(format!("{}- {}", indent, inline_md)),
                "numberedListItem" => lines.push(format!("{}1. {}", indent, inline_md)),
                "checkListItem" => {
                    let chk = blk
                        .content
                        .get("props")
                        .and_then(|p| p.get("checked"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    lines.push(format!("{}- [{}] {}", indent, if chk { "x" } else { " " }, inline_md));
                }
                "codeBlock" => {
                    let lang = blk
                        .content
                        .get("props")
                        .and_then(|p| p.get("language"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    lines.push(format!("{}```{}", indent, lang));
                    lines.push(blk.plain_text.clone());
                    lines.push(format!("{}```", indent));
                    lines.push(String::new());
                }
                "quote" => {
                    lines.push(format!("{}> {}", indent, inline_md));
                    lines.push(String::new());
                }
                "callout" => {
                    let variant = blk
                        .content
                        .get("props")
                        .and_then(|p| p.get("variant"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("info")
                        .to_uppercase();
                    lines.push(format!("{}> [!{}]", indent, variant));
                    lines.push(format!("{}> {}", indent, inline_md));
                    lines.push(String::new());
                }
                "toggle" => {
                    lines.push(format!("{}<details><summary>{}</summary>", indent, inline_md));
                    lines.push(String::new());
                }
                "mermaid" => {
                    let code = blk
                        .content
                        .get("props")
                        .and_then(|p| p.get("code"))
                        .and_then(|v| v.as_str())
                        .unwrap_or(&blk.plain_text)
                        .trim();
                    if !code.is_empty() {
                        lines.push(format!("{}```mermaid", indent));
                        lines.push(code.to_string());
                        lines.push(format!("{}```", indent));
                        lines.push(String::new());
                    }
                }
                "math" => {
                    let latex = blk
                        .content
                        .get("props")
                        .and_then(|p| p.get("latex"))
                        .and_then(|v| v.as_str())
                        .unwrap_or(&blk.plain_text)
                        .trim();
                    if !latex.is_empty() {
                        lines.push(format!("{}$$", indent));
                        lines.push(latex.to_string());
                        lines.push(format!("{}$$", indent));
                        lines.push(String::new());
                    }
                }
                _ => {
                    if !inline_md.trim().is_empty() {
                        lines.push(format!("{}{}", indent, inline_md));
                        lines.push(String::new());
                    }
                }
            }
            walk(&blk.id, depth + 1, by_parent, title_map, lines);
        }
    }

    let mut lines: Vec<String> = Vec::new();
    walk(&bundle.page.id, 0, &by_parent, &title_map, &mut lines);
    let mut text = lines.join("\n").trim().to_string();
    while text.contains("\n\n\n") {
        text = text.replace("\n\n\n", "\n\n");
    }
    Ok(text)
}

/// 将 Markdown 正文解析为原生 Kerno MutationOp::UpsertBlock 列表（含 [[双链]] -> pageMention）
pub fn parse_markdown_to_block_ops(
    conn: &Connection,
    page_id: &str,
    parent_id: &str,
    markdown: &str,
    start_after_rank: Option<&str>,
) -> Result<Vec<MutationOp>> {
    if markdown.trim().is_empty() {
        return Ok(vec![]);
    }

    let mut title_map: HashMap<String, PageMeta> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT id, content, plain_text FROM blocks WHERE type IN ('page', 'database') AND deleted_at IS NULL",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
        })?;
        for row in rows {
            let (id, c_str, pt) = row?;
            let c: Value = serde_json::from_str(&c_str).unwrap_or(json!({}));
            let title = c
                .get("title")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(&pt)
                .to_string();
            let icon = c.get("icon").and_then(|v| v.as_str()).unwrap_or("📄").to_string();
            if !title.is_empty() {
                title_map.insert(title.to_lowercase(), PageMeta { id, title, icon });
            }
        }
    }

    let flush_text = |buf: &mut String,
                      styles: &Value,
                      inline: &mut Vec<Value>,
                      plain: &mut String,
                      mentions: &mut HashSet<String>| {
        if buf.is_empty() {
            return;
        }
        let text = std::mem::take(buf);
        let mut rest = text.as_str();
        while let Some(start) = rest.find("[[") {
            if let Some(rel_end) = rest[start + 2..].find("]]") {
                let before = &rest[..start];
                if !before.is_empty() {
                    inline.push(json!({ "type": "text", "text": before, "styles": styles }));
                    plain.push_str(before);
                }
                let inner = &rest[start + 2..start + 2 + rel_end];
                let target = inner.split('|').next().unwrap_or("").trim().to_lowercase();
                if let Some(m) = title_map.get(&target) {
                    inline.push(json!({
                        "type": "pageMention",
                        "props": { "pageId": m.id, "title": m.title, "icon": m.icon }
                    }));
                    plain.push_str(&format!("@{}", m.title));
                    mentions.insert(m.id.clone());
                } else {
                    let raw = format!("[[{}]]", inner);
                    inline.push(json!({ "type": "text", "text": raw, "styles": styles }));
                    plain.push_str(&raw);
                }
                rest = &rest[start + 2 + rel_end + 2..];
            } else {
                break;
            }
        }
        if !rest.is_empty() {
            inline.push(json!({ "type": "text", "text": rest, "styles": styles }));
            plain.push_str(rest);
        }
    };

    let md_opts = Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_TABLES
        | Options::ENABLE_MATH;
    let parser = Parser::new_ext(markdown, md_opts);

    struct BuiltBlock {
        block_type: String,
        props: Value,
        inline: Value,
        plain: String,
        mentions: Vec<String>,
    }

    let mut built: Vec<BuiltBlock> = Vec::new();
    let mut cur_type: Option<String> = None;
    let mut cur_props: Value = json!({});
    let mut cur_inline: Vec<Value> = Vec::new();
    let mut cur_plain = String::new();
    let mut cur_mentions: HashSet<String> = HashSet::new();
    let mut text_buf = String::new();

    let mut bold = false;
    let mut italic = false;
    let mut strike = false;
    let mut in_list_ordered: Vec<bool> = Vec::new();
    let mut in_code_block = false;
    let mut in_image: Option<(String, String)> = None;
    let mut in_link: Option<(String, String)> = None;
    let mut table_rows: Option<Vec<Vec<Vec<Value>>>> = None;
    let mut cur_table_row: Option<Vec<Vec<Value>>> = None;
    let mut in_table_cell = false;
    let mut table_plain_rows: Vec<String> = Vec::new();
    let mut cur_table_plain_cells: Vec<String> = Vec::new();
    let mut table_mentions: HashSet<String> = HashSet::new();

    let make_styles = |b: bool, i: bool, s: bool| -> Value {
        let mut m = serde_json::Map::new();
        if b {
            m.insert("bold".into(), Value::Bool(true));
        }
        if i {
            m.insert("italic".into(), Value::Bool(true));
        }
        if s {
            m.insert("strike".into(), Value::Bool(true));
        }
        Value::Object(m)
    };

    let finish_cur = |built: &mut Vec<BuiltBlock>,
                      cur_type: &mut Option<String>,
                      cur_props: &mut Value,
                      cur_inline: &mut Vec<Value>,
                      cur_plain: &mut String,
                      cur_mentions: &mut HashSet<String>| {
        if let Some(bt) = cur_type.take() {
            built.push(BuiltBlock {
                block_type: bt,
                props: std::mem::replace(cur_props, json!({})),
                inline: Value::Array(std::mem::take(cur_inline)),
                plain: std::mem::take(cur_plain),
                mentions: cur_mentions.drain().collect(),
            });
        }
    };

    for event in parser {
        match event {
            Event::Start(Tag::Table(_)) => {
                let st = make_styles(bold, italic, strike);
                flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                finish_cur(&mut built, &mut cur_type, &mut cur_props, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                table_rows = Some(Vec::new());
                table_plain_rows.clear();
                table_mentions.clear();
            }
            Event::End(TagEnd::Table) => {
                if let Some(rows) = table_rows.take() {
                    let col_count = rows.iter().map(|r| r.len()).max().unwrap_or(0);
                    if !rows.is_empty() && col_count > 0 {
                        let normalized_rows: Vec<Value> = rows
                            .into_iter()
                            .map(|mut r| {
                                while r.len() < col_count {
                                    r.push(vec![]);
                                }
                                json!({ "cells": r })
                            })
                            .collect();
                        built.push(BuiltBlock {
                            block_type: "table".to_string(),
                            props: json!({}),
                            inline: json!({
                                "type": "tableContent",
                                "rows": normalized_rows,
                            }),
                            plain: table_plain_rows.join("\n"),
                            mentions: table_mentions.drain().collect(),
                        });
                    }
                }
                table_plain_rows.clear();
                cur_table_row = None;
                cur_table_plain_cells.clear();
                in_table_cell = false;
            }
            Event::Start(Tag::TableHead) | Event::Start(Tag::TableRow) => {
                if table_rows.is_some() {
                    cur_table_row = Some(Vec::new());
                    cur_table_plain_cells.clear();
                }
            }
            Event::End(TagEnd::TableHead) | Event::End(TagEnd::TableRow) => {
                if let (Some(ref mut all_rows), Some(row)) = (&mut table_rows, cur_table_row.take())
                {
                    if !row.is_empty() {
                        all_rows.push(row);
                        table_plain_rows.push(cur_table_plain_cells.join(" | "));
                    }
                }
                cur_table_plain_cells.clear();
            }
            Event::Start(Tag::TableCell) => {
                if table_rows.is_some() {
                    in_table_cell = true;
                    cur_inline.clear();
                    cur_plain.clear();
                    cur_mentions.clear();
                    text_buf.clear();
                }
            }
            Event::End(TagEnd::TableCell) => {
                if in_table_cell {
                    let st = make_styles(bold, italic, strike);
                    flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                    let cell_inline = std::mem::take(&mut cur_inline);
                    let cell_plain = std::mem::take(&mut cur_plain);
                    for m in cur_mentions.drain() {
                        table_mentions.insert(m);
                    }
                    if let Some(ref mut row) = cur_table_row {
                        row.push(cell_inline);
                        cur_table_plain_cells.push(cell_plain);
                    }
                    in_table_cell = false;
                }
            }
            Event::Start(Tag::Heading { level, .. }) => {
                let lvl = match level {
                    HeadingLevel::H1 => 1,
                    HeadingLevel::H2 => 2,
                    _ => 3,
                };
                cur_type = Some("heading".to_string());
                cur_props = json!({ "level": lvl });
            }
            Event::End(TagEnd::Heading(_)) => {
                let st = make_styles(bold, italic, strike);
                flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                finish_cur(&mut built, &mut cur_type, &mut cur_props, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
            }
            Event::Start(Tag::Paragraph) => {
                if cur_type.is_none() {
                    cur_type = Some("paragraph".to_string());
                    cur_props = json!({});
                }
            }
            Event::End(TagEnd::Paragraph) => {
                let st = make_styles(bold, italic, strike);
                flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                if cur_type.as_deref() == Some("paragraph") {
                    if !cur_inline.is_empty() || !cur_plain.is_empty() {
                        finish_cur(&mut built, &mut cur_type, &mut cur_props, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                    } else {
                        cur_type = None;
                    }
                }
            }
            Event::Start(Tag::BlockQuote(_)) => {
                cur_type = Some("quote".to_string());
                cur_props = json!({});
            }
            Event::End(TagEnd::BlockQuote(_)) => {
                let st = make_styles(bold, italic, strike);
                flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                finish_cur(&mut built, &mut cur_type, &mut cur_props, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
            }
            Event::Start(Tag::List(start_num)) => {
                // 如果嵌套列表出现在已有列表项内部，先收尾当前父列表项，避免文本粘连
                if cur_type.is_some() {
                    let st = make_styles(bold, italic, strike);
                    flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                    finish_cur(&mut built, &mut cur_type, &mut cur_props, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                }
                in_list_ordered.push(start_num.is_some());
            }
            Event::End(TagEnd::List(_)) => {
                in_list_ordered.pop();
            }
            Event::Start(Tag::Item) => {
                let ordered = in_list_ordered.last().copied().unwrap_or(false);
                cur_type = Some(
                    if ordered {
                        "numberedListItem"
                    } else {
                        "bulletListItem"
                    }
                    .to_string(),
                );
                cur_props = json!({});
            }
            Event::TaskListMarker(checked) => {
                cur_type = Some("checkListItem".to_string());
                cur_props = json!({ "checked": checked });
            }
            Event::End(TagEnd::Item) => {
                let st = make_styles(bold, italic, strike);
                flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                finish_cur(&mut built, &mut cur_type, &mut cur_props, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
            }
            Event::Start(Tag::CodeBlock(kind)) => {
                let lang = match kind {
                    CodeBlockKind::Fenced(l) => l.trim().to_string(),
                    CodeBlockKind::Indented => "text".to_string(),
                };
                in_code_block = true;
                if lang.eq_ignore_ascii_case("mermaid") {
                    cur_type = Some("mermaid".to_string());
                    cur_props = json!({ "code": "", "caption": "" });
                } else {
                    cur_type = Some("codeBlock".to_string());
                    cur_props = json!({ "language": if lang.is_empty() { "text" } else { &lang } });
                }
            }
            Event::End(TagEnd::CodeBlock) => {
                in_code_block = false;
                let code = std::mem::take(&mut text_buf);
                let trimmed = code.trim_end_matches('\n').to_string();
                if cur_type.as_deref() == Some("mermaid") {
                    cur_props = json!({ "code": trimmed, "caption": "" });
                    cur_plain.push_str(&trimmed);
                } else if !trimmed.is_empty() {
                    cur_inline.push(json!({ "type": "text", "text": trimmed, "styles": {} }));
                    cur_plain.push_str(&trimmed);
                }
                finish_cur(&mut built, &mut cur_type, &mut cur_props, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
            }
            Event::Start(Tag::Image { dest_url, .. }) => {
                in_image = Some((dest_url.to_string(), String::new()));
            }
            Event::End(TagEnd::Image) => {
                if let Some((url, caption)) = in_image.take() {
                    built.push(BuiltBlock {
                        block_type: "image".to_string(),
                        props: json!({ "url": url, "caption": caption }),
                        inline: json!([]),
                        plain: caption,
                        mentions: vec![],
                    });
                    if cur_type.as_deref() == Some("paragraph") && cur_inline.is_empty() && text_buf.is_empty() {
                        cur_type = None;
                    }
                }
            }
            Event::Start(Tag::Link { dest_url, .. }) => {
                let st = make_styles(bold, italic, strike);
                flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                in_link = Some((dest_url.to_string(), String::new()));
            }
            Event::End(TagEnd::Link) => {
                if let Some((href, label)) = in_link.take() {
                    let display = if label.is_empty() { href.clone() } else { label };
                    cur_inline.push(json!({
                        "type": "link",
                        "href": href,
                        "content": [{ "type": "text", "text": display, "styles": make_styles(bold, italic, strike) }]
                    }));
                    cur_plain.push_str(&display);
                }
            }
            Event::Start(Tag::Strong) => {
                let st = make_styles(bold, italic, strike);
                flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                bold = true;
            }
            Event::End(TagEnd::Strong) => {
                let st = make_styles(bold, italic, strike);
                flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                bold = false;
            }
            Event::Start(Tag::Emphasis) => {
                let st = make_styles(bold, italic, strike);
                flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                italic = true;
            }
            Event::End(TagEnd::Emphasis) => {
                let st = make_styles(bold, italic, strike);
                flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                italic = false;
            }
            Event::Start(Tag::Strikethrough) => {
                let st = make_styles(bold, italic, strike);
                flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                strike = true;
            }
            Event::End(TagEnd::Strikethrough) => {
                let st = make_styles(bold, italic, strike);
                flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                strike = false;
            }
            Event::Code(code_txt) => {
                if let Some((_, ref mut lbl)) = in_link {
                    lbl.push_str(&code_txt);
                } else {
                    let st = make_styles(bold, italic, strike);
                    flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                    cur_inline.push(json!({ "type": "text", "text": code_txt.as_ref(), "styles": { "code": true } }));
                    cur_plain.push_str(&code_txt);
                }
            }
            Event::InlineMath(math_txt) => {
                if let Some((_, ref mut lbl)) = in_link {
                    lbl.push_str(&math_txt);
                } else {
                    let st = make_styles(bold, italic, strike);
                    flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                    let latex = math_txt.trim();
                    if !latex.is_empty() {
                        cur_inline.push(json!({ "type": "inlineMath", "props": { "latex": latex } }));
                        cur_plain.push_str(latex);
                    }
                }
            }
            Event::DisplayMath(math_txt) => {
                let st = make_styles(bold, italic, strike);
                flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                if cur_type.as_deref() == Some("paragraph") && (!cur_inline.is_empty() || !cur_plain.is_empty()) {
                    finish_cur(&mut built, &mut cur_type, &mut cur_props, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                }
                let latex = math_txt.trim();
                if !latex.is_empty() {
                    built.push(BuiltBlock {
                        block_type: "math".to_string(),
                        props: json!({ "latex": latex }),
                        inline: json!([]),
                        plain: latex.to_string(),
                        mentions: vec![],
                    });
                }
            }
            Event::Html(html_txt) | Event::InlineHtml(html_txt) => {
                let trimmed = html_txt.trim();
                if !trimmed.is_empty() {
                    match parse_details_html_tag(trimmed) {
                        Some(Some(summary_title)) => {
                            let st = make_styles(bold, italic, strike);
                            flush_text(&mut text_buf, &st, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                            finish_cur(&mut built, &mut cur_type, &mut cur_props, &mut cur_inline, &mut cur_plain, &mut cur_mentions);
                            built.push(BuiltBlock {
                                block_type: "toggle".to_string(),
                                props: json!({ "collapsed": false }),
                                inline: json!([{ "type": "text", "text": summary_title, "styles": {} }]),
                                plain: summary_title,
                                mentions: vec![],
                            });
                        }
                        Some(None) => {}
                        None => {
                            if cur_type.is_none() && !in_table_cell {
                                built.push(BuiltBlock {
                                    block_type: "paragraph".to_string(),
                                    props: json!({}),
                                    inline: json!([{ "type": "text", "text": trimmed, "styles": {} }]),
                                    plain: trimmed.to_string(),
                                    mentions: vec![],
                                });
                            } else {
                                text_buf.push_str(trimmed);
                            }
                        }
                    }
                }
            }
            Event::Text(t) => {
                if let Some((_, ref mut cap)) = in_image {
                    cap.push_str(&t);
                } else if let Some((_, ref mut lbl)) = in_link {
                    lbl.push_str(&t);
                } else {
                    text_buf.push_str(&t);
                }
            }
            Event::SoftBreak | Event::HardBreak => {
                if !in_code_block {
                    text_buf.push(' ');
                }
            }
            _ => {}
        }
    }

    if built.is_empty() {
        return Ok(vec![]);
    }

    let ranks = generate_n_keys_after(start_after_rank, built.len());
    let mut ops = Vec::with_capacity(built.len());
    for (item, rk) in built.into_iter().zip(ranks.into_iter()) {
        ops.push(MutationOp::UpsertBlock {
            id: Uuid::now_v7().to_string(),
            parent_id: Some(parent_id.to_string()),
            page_id: page_id.to_string(),
            block_type: item.block_type,
            rank: rk,
            content: json!({ "props": item.props, "inlineContent": item.inline }),
            plain_text: item.plain,
            mentions: item.mentions,
        });
    }
    Ok(ops)
}

#[cfg(test)]
mod math_tests {
    use super::*;
    use crate::db::open_app_state;
    use crate::query_engine::load_page;

    #[test]
    fn markdown_latex_display_and_inline_roundtrip() {
        let tmp = std::env::temp_dir().join(format!("kerno-math-test-{}", Uuid::now_v7()));
        let state = open_app_state(&tmp, true).expect("open state");

        let page_id = Uuid::now_v7().to_string();
        let md = "质量能量关系 $E = mc^2$ 与积分公式：\n\n$$\n\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}\n$$\n";

        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: page_id.clone(),
                    parent_id: None,
                    page_id: page_id.clone(),
                    block_type: "page".to_string(),
                    rank: "a0".to_string(),
                    content: json!({ "title": "公式测试页", "icon": "icon:sigma" }),
                    plain_text: "公式测试页".to_string(),
                    mentions: vec![],
                }],
                false,
            )
            .unwrap();

            let ops = parse_markdown_to_block_ops(&conn, &page_id, &page_id, md, None).unwrap();
            assert_eq!(ops.len(), 2, "expected 1 paragraph with inlineMath + 1 math block");
            apply_ops(&mut conn, &mut clk, &ops, false).unwrap();

            let bundle = load_page(&conn, &page_id).unwrap();
            assert!(bundle.blocks.iter().any(|b| b.block_type == "math"));
            let para = bundle
                .blocks
                .iter()
                .find(|b| b.block_type == "paragraph")
                .expect("paragraph block");
            let ic = para.content.get("inlineContent").and_then(|v| v.as_array()).unwrap();
            assert!(
                ic.iter()
                    .any(|item| item.get("type").and_then(|v| v.as_str()) == Some("inlineMath")),
                "expected inlineMath node in paragraph"
            );

            let rendered = render_page_to_markdown(&conn, &bundle).unwrap();
            assert!(rendered.contains("$E = mc^2$"), "rendered={}", rendered);
            assert!(
                rendered.contains("$$\n\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}\n$$"),
                "rendered={}",
                rendered
            );
        }

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
