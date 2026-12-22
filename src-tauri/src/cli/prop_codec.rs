use chrono::{DateTime, NaiveDate, TimeZone, Utc};
use rusqlite::{params, Connection};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fmt;

use crate::models::{
    DateInput, FilterNode, FilterOp, FilterRule, FilterValue, HydratedCellValue, MutationOp,
    PropertyDef, PropertyValueInput, RelationTargetInput, SelectOption, SortDir, SortRule,
};
use crate::rank::generate_n_keys_after;

#[derive(Debug, Clone)]
pub struct CliError {
    pub code: i32,
    pub message: String,
}

impl CliError {
    pub fn runtime(msg: impl Into<String>) -> Self {
        Self {
            code: 1,
            message: msg.into(),
        }
    }

    pub fn usage(msg: impl Into<String>) -> Self {
        Self {
            code: 2,
            message: msg.into(),
        }
    }

    pub fn not_found(msg: impl Into<String>) -> Self {
        Self {
            code: 3,
            message: msg.into(),
        }
    }
}

impl fmt::Display for CliError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for CliError {}

impl From<anyhow::Error> for CliError {
    fn from(err: anyhow::Error) -> Self {
        Self::runtime(err.to_string())
    }
}

impl From<rusqlite::Error> for CliError {
    fn from(err: rusqlite::Error) -> Self {
        Self::runtime(err.to_string())
    }
}

impl From<serde_json::Error> for CliError {
    fn from(err: serde_json::Error) -> Self {
        Self::usage(format!("Invalid JSON: {}", err))
    }
}

pub type CliResult<T> = Result<T, CliError>;

pub fn parse_select_options(prop: &PropertyDef) -> Vec<SelectOption> {
    prop.config
        .get("options")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default()
}

pub fn resolve_property_def<'a>(defs: &'a [PropertyDef], key: &str) -> CliResult<&'a PropertyDef> {
    let trimmed = key.trim();
    if let Some(p) = defs.iter().find(|p| p.id == trimmed) {
        return Ok(p);
    }
    if let Some(p) = defs.iter().find(|p| p.name == trimmed) {
        return Ok(p);
    }
    let lower = trimmed.to_lowercase();
    if let Some(p) = defs.iter().find(|p| p.name.to_lowercase() == lower) {
        return Ok(p);
    }
    let available: Vec<String> = defs
        .iter()
        .map(|p| format!("{} ({})", p.name, p.id))
        .collect();
    Err(CliError::usage(format!(
        "Unknown property '{}'. Available properties: [{}]",
        key,
        available.join(", ")
    )))
}

fn match_select_option<'a>(options: &'a [SelectOption], raw: &str) -> Option<&'a SelectOption> {
    let trimmed = raw.trim();
    if let Some(o) = options.iter().find(|o| o.id == trimmed) {
        return Some(o);
    }
    if let Some(o) = options.iter().find(|o| o.label == trimmed) {
        return Some(o);
    }
    let lower = trimmed.to_lowercase();
    options.iter().find(|o| o.label.to_lowercase() == lower)
}

fn format_valid_options(options: &[SelectOption]) -> String {
    if options.is_empty() {
        return "(none configured)".to_string();
    }
    options
        .iter()
        .map(|o| format!("{} ({})", o.label, o.id))
        .collect::<Vec<_>>()
        .join(", ")
}

/// 将 YYYY-MM-DD、RFC3339 或毫秒数字解析为 UTC 毫秒时间戳
pub fn parse_date_point_ms(raw: &str, end_of_day: bool) -> CliResult<f64> {
    let s = raw.trim();
    if let Ok(n) = s.parse::<f64>() {
        if n.is_finite() {
            return Ok(n);
        }
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Ok(dt.timestamp_millis() as f64);
    }
    if let Ok(d) = NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        let dt = if end_of_day {
            Utc.from_utc_datetime(&d.and_hms_milli_opt(23, 59, 59, 999).unwrap())
        } else {
            Utc.from_utc_datetime(&d.and_hms_opt(0, 0, 0).unwrap())
        };
        return Ok(dt.timestamp_millis() as f64);
    }
    Err(CliError::usage(format!(
        "Invalid date '{}'. Expected YYYY-MM-DD, YYYY-MM-DD..YYYY-MM-DD, RFC3339, or epoch ms.",
        raw
    )))
}

pub fn parse_date_input_value(val: &Value) -> CliResult<Option<DateInput>> {
    match val {
        Value::Null => Ok(None),
        Value::Number(n) => {
            let ms = n
                .as_f64()
                .ok_or_else(|| CliError::usage("Invalid numeric date timestamp"))?;
            Ok(Some(DateInput {
                start_ms: ms,
                end_ms: None,
            }))
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if let Some((a, b)) = trimmed.split_once("..") {
                let start_ms = parse_date_point_ms(a, false)?;
                let end_ms = parse_date_point_ms(b, false)?;
                return Ok(Some(DateInput {
                    start_ms,
                    end_ms: Some(end_ms),
                }));
            }
            if let Some((a, b)) = trimmed.split_once('~') {
                let start_ms = parse_date_point_ms(a, false)?;
                let end_ms = parse_date_point_ms(b, false)?;
                return Ok(Some(DateInput {
                    start_ms,
                    end_ms: Some(end_ms),
                }));
            }
            let start_ms = parse_date_point_ms(trimmed, false)?;
            Ok(Some(DateInput {
                start_ms,
                end_ms: None,
            }))
        }
        Value::Object(map) => {
            let start_val = map
                .get("start")
                .or_else(|| map.get("start_ms"))
                .ok_or_else(|| CliError::usage("Date object must contain 'start' or 'start_ms'"))?;
            let start_ms = match start_val {
                Value::String(s) => parse_date_point_ms(s, false)?,
                Value::Number(n) => n
                    .as_f64()
                    .ok_or_else(|| CliError::usage("Invalid start_ms"))?,
                _ => return Err(CliError::usage("Date 'start' must be string or number")),
            };
            let end_ms = match map.get("end").or_else(|| map.get("end_ms")) {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if !s.trim().is_empty() => Some(parse_date_point_ms(s, false)?),
                Some(Value::String(_)) => None,
                Some(Value::Number(n)) => n.as_f64(),
                _ => return Err(CliError::usage("Date 'end' must be string or number")),
            };
            Ok(Some(DateInput { start_ms, end_ms }))
        }
        _ => Err(CliError::usage(
            "Invalid date value. Expected YYYY-MM-DD string, number, or {start, end} object.",
        )),
    }
}

pub fn format_date_ymd(ms: f64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms as i64)
        .map(|d| d.format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}

fn parse_bool_str(s: &str) -> CliResult<bool> {
    match s.trim().to_lowercase().as_str() {
        "true" | "1" | "yes" | "y" | "on" => Ok(true),
        "false" | "0" | "no" | "n" | "off" => Ok(false),
        _ => Err(CliError::usage(format!(
            "Invalid checkbox value '{}'. Expected true/false.",
            s
        ))),
    }
}

fn resolve_relation_targets(
    conn: &Connection,
    prop: &PropertyDef,
    items: &[String],
) -> CliResult<Vec<String>> {
    let target_db_id = prop
        .config
        .get("target_db_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CliError::usage(format!(
                "Relation property '{}' has no target_db_id configured",
                prop.name
            ))
        })?;

    let mut stmt = conn.prepare(
        "SELECT id, content, plain_text FROM blocks
         WHERE parent_id = ?1 AND type = 'page' AND deleted_at IS NULL",
    )?;
    let rows = stmt.query_map(params![target_db_id], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
    })?;

    let mut by_id: HashSet<String> = HashSet::new();
    let mut by_title: HashMap<String, Vec<(String, String)>> = HashMap::new();
    for row in rows {
        let (id, c_str, pt) = row?;
        let c: Value = serde_json::from_str(&c_str).unwrap_or(json!({}));
        let title = c
            .get("title")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&pt)
            .to_string();
        by_id.insert(id.clone());
        by_title
            .entry(title.to_lowercase())
            .or_default()
            .push((id, title));
    }

    let mut resolved = Vec::new();
    let mut seen = HashSet::new();
    for raw in items {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if by_id.contains(trimmed) {
            if seen.insert(trimmed.to_string()) {
                resolved.push(trimmed.to_string());
            }
            continue;
        }
        let lower = trimmed.to_lowercase();
        match by_title.get(&lower) {
            Some(matches) if matches.len() == 1 => {
                let tid = &matches[0].0;
                if seen.insert(tid.clone()) {
                    resolved.push(tid.clone());
                }
            }
            Some(matches) if matches.len() > 1 => {
                let cands: Vec<String> = matches
                    .iter()
                    .map(|(id, t)| format!("{} ({})", t, id))
                    .collect();
                return Err(CliError::usage(format!(
                    "Ambiguous relation target '{}' for property '{}'. Specify exact ID from: [{}]",
                    trimmed,
                    prop.name,
                    cands.join(", ")
                )));
            }
            _ => {
                return Err(CliError::usage(format!(
                    "Relation target '{}' not found in target database '{}' for property '{}'",
                    trimmed, target_db_id, prop.name
                )));
            }
        }
    }
    Ok(resolved)
}

/// 将用户/AI 传入的属性值（支持字段名/选项标签/ISO 日期/Relation 标题）转换为内核 MutationOp
pub fn coerce_property_op(
    conn: &Connection,
    block_id: &str,
    db_id: &str,
    prop: &PropertyDef,
    value: &Value,
) -> CliResult<MutationOp> {
    if prop.prop_type == "relation" {
        let raw_items: Vec<String> = match value {
            Value::Null => vec![],
            Value::String(s) if s.trim().is_empty() => vec![],
            Value::String(s) => s.split(',').map(|x| x.trim().to_string()).collect(),
            Value::Array(arr) => arr
                .iter()
                .map(|v| match v {
                    Value::String(s) => Ok(s.clone()),
                    _ => Err(CliError::usage(format!(
                        "Relation array items for '{}' must be strings",
                        prop.name
                    ))),
                })
                .collect::<CliResult<Vec<_>>>()?,
            _ => {
                return Err(CliError::usage(format!(
                    "Property '{}' (relation) expects string ID/title or string array",
                    prop.name
                )))
            }
        };
        let target_ids = resolve_relation_targets(conn, prop, &raw_items)?;
        let ranks = generate_n_keys_after(None, target_ids.len());
        let targets = target_ids
            .into_iter()
            .zip(ranks.into_iter())
            .map(|(target_id, rank)| RelationTargetInput { target_id, rank })
            .collect();
        return Ok(MutationOp::SetRelationLinks {
            source_id: block_id.to_string(),
            prop_id: prop.id.clone(),
            targets,
        });
    }

    let prop_val = match prop.prop_type.as_str() {
        "text" | "url" => match value {
            Value::Null => PropertyValueInput::Empty,
            Value::String(s) if s.is_empty() => PropertyValueInput::Empty,
            Value::String(s) => PropertyValueInput::Text(s.clone()),
            other => PropertyValueInput::Text(other.to_string()),
        },
        "number" => match value {
            Value::Null => PropertyValueInput::Empty,
            Value::Number(n) => {
                let f = n
                    .as_f64()
                    .ok_or_else(|| CliError::usage(format!("Invalid number for '{}'", prop.name)))?;
                PropertyValueInput::Number(f)
            }
            Value::String(s) if s.trim().is_empty() => PropertyValueInput::Empty,
            Value::String(s) => {
                let f = s.trim().parse::<f64>().map_err(|_| {
                    CliError::usage(format!(
                        "Invalid number '{}' for property '{}'",
                        s, prop.name
                    ))
                })?;
                PropertyValueInput::Number(f)
            }
            _ => {
                return Err(CliError::usage(format!(
                    "Property '{}' (number) expects a numeric value",
                    prop.name
                )))
            }
        },
        "checkbox" => match value {
            Value::Null => PropertyValueInput::Empty,
            Value::Bool(b) => PropertyValueInput::Checkbox(*b),
            Value::String(s) if s.trim().is_empty() => PropertyValueInput::Empty,
            Value::String(s) => PropertyValueInput::Checkbox(parse_bool_str(s)?),
            Value::Number(n) => PropertyValueInput::Checkbox(n.as_f64().unwrap_or(0.0) != 0.0),
            _ => {
                return Err(CliError::usage(format!(
                    "Property '{}' (checkbox) expects boolean",
                    prop.name
                )))
            }
        },
        "select" => {
            let opts = parse_select_options(prop);
            match value {
                Value::Null => PropertyValueInput::Empty,
                Value::String(s) if s.trim().is_empty() => PropertyValueInput::Empty,
                Value::String(s) => {
                    let matched = match_select_option(&opts, s).ok_or_else(|| {
                        CliError::usage(format!(
                            "Invalid select option '{}' for '{}'. Valid options: [{}]",
                            s,
                            prop.name,
                            format_valid_options(&opts)
                        ))
                    })?;
                    PropertyValueInput::Text(matched.id.clone())
                }
                _ => {
                    return Err(CliError::usage(format!(
                        "Property '{}' (select) expects an option label or ID string",
                        prop.name
                    )))
                }
            }
        }
        "multi_select" => {
            let opts = parse_select_options(prop);
            let raw_list: Vec<String> = match value {
                Value::Null => vec![],
                Value::String(s) if s.trim().is_empty() => vec![],
                Value::String(s) => s
                    .split(',')
                    .map(|x| x.trim().to_string())
                    .filter(|x| !x.is_empty())
                    .collect(),
                Value::Array(arr) => arr
                    .iter()
                    .map(|v| match v {
                        Value::String(s) => Ok(s.trim().to_string()),
                        _ => Err(CliError::usage(format!(
                            "Property '{}' (multi_select) array items must be strings",
                            prop.name
                        ))),
                    })
                    .collect::<CliResult<Vec<_>>>()?,
                _ => {
                    return Err(CliError::usage(format!(
                        "Property '{}' (multi_select) expects comma-separated string or string array",
                        prop.name
                    )))
                }
            };
            let mut ids = Vec::new();
            let mut seen = HashSet::new();
            for item in raw_list {
                if item.is_empty() {
                    continue;
                }
                let matched = match_select_option(&opts, &item).ok_or_else(|| {
                    CliError::usage(format!(
                        "Invalid multi_select option '{}' for '{}'. Valid options: [{}]",
                        item,
                        prop.name,
                        format_valid_options(&opts)
                    ))
                })?;
                if seen.insert(matched.id.clone()) {
                    ids.push(matched.id.clone());
                }
            }
            if ids.is_empty() {
                PropertyValueInput::Empty
            } else {
                PropertyValueInput::MultiSelect(ids)
            }
        }
        "date" => match parse_date_input_value(value)? {
            Some(di) => PropertyValueInput::Date(di),
            None => PropertyValueInput::Empty,
        },
        _ => match value {
            Value::Null => PropertyValueInput::Empty,
            Value::String(s) if s.is_empty() => PropertyValueInput::Empty,
            Value::String(s) => PropertyValueInput::Text(s.clone()),
            other => PropertyValueInput::Text(other.to_string()),
        },
    };

    Ok(MutationOp::SetPropertyValue {
        block_id: block_id.to_string(),
        db_id: db_id.to_string(),
        prop_id: prop.id.clone(),
        value: prop_val,
    })
}

/// 将单行 HydratedCellValue 映射为按字段名组织的人类/AI 可读 JSON
pub fn hydrate_props_human(
    defs: &[PropertyDef],
    cells: &HashMap<String, HydratedCellValue>,
) -> Map<String, Value> {
    let mut map = Map::new();
    for p in defs {
        let Some(c) = cells.get(&p.id) else {
            map.insert(p.name.clone(), Value::Null);
            continue;
        };
        let opts = parse_select_options(p);
        let val = match p.prop_type.as_str() {
            "select" => match c.text.as_deref() {
                Some(id) if !id.is_empty() => {
                    let label = opts
                        .iter()
                        .find(|o| o.id == id)
                        .map(|o| o.label.clone())
                        .unwrap_or_else(|| id.to_string());
                    Value::String(label)
                }
                _ => Value::Null,
            },
            "multi_select" => {
                let labels: Vec<Value> = c
                    .multi
                    .iter()
                    .map(|id| {
                        let lbl = opts
                            .iter()
                            .find(|o| o.id == *id)
                            .map(|o| o.label.clone())
                            .unwrap_or_else(|| id.clone());
                        Value::String(lbl)
                    })
                    .collect();
                Value::Array(labels)
            }
            "checkbox" => Value::Bool(c.num == Some(1.0)),
            "number" => c
                .num
                .and_then(serde_json::Number::from_f64)
                .map(Value::Number)
                .unwrap_or(Value::Null),
            "date" => match c.num {
                Some(s) => {
                    let start = format_date_ymd(s);
                    if let Some(e) = c.date_end {
                        if (e - s).abs() > 1.0 {
                            Value::String(format!("{}..{}", start, format_date_ymd(e)))
                        } else {
                            Value::String(start)
                        }
                    } else {
                        Value::String(start)
                    }
                }
                None => Value::Null,
            },
            "relation" => Value::Array(
                c.relations
                    .iter()
                    .map(|r| json!({ "id": r.target_id, "title": r.target_title }))
                    .collect(),
            ),
            _ => match c.text.as_deref() {
                Some(s) if !s.is_empty() => Value::String(s.to_string()),
                _ => Value::Null,
            },
        };
        map.insert(p.name.clone(), val);
    }
    map
}

pub fn format_human_value_cell(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::Bool(b) => if *b { "✓" } else { "✗" }.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .map(|item| {
                if let Some(t) = item.get("title").and_then(|x| x.as_str()) {
                    t.to_string()
                } else if let Some(s) = item.as_str() {
                    s.to_string()
                } else {
                    item.to_string()
                }
            })
            .collect::<Vec<_>>()
            .join(", "),
        other => other.to_string(),
    }
}

/// 解析 `--set key=val` 键值对（仅按首个 '=' 切分，允许值含 '=' 如 URL）
pub fn parse_key_value_arg(raw: &str) -> CliResult<(String, String)> {
    let (k, v) = raw.split_once('=').ok_or_else(|| {
        CliError::usage(format!(
            "Invalid --set argument '{}'. Expected 'PropertyName=Value'.",
            raw
        ))
    })?;
    let key = k.trim();
    if key.is_empty() {
        return Err(CliError::usage(format!(
            "Empty property name in --set '{}'",
            raw
        )));
    }
    Ok((key.to_string(), v.to_string()))
}

/// 解析 `--sort 字段[:asc|desc]`，支持内置虚拟字段 `$title` / `$created_at` / `$updated_at`
pub fn parse_sort_expr(raw: &str, defs: &[PropertyDef]) -> CliResult<SortRule> {
    let trimmed = raw.trim();
    let (field_part, dir) = if let Some((left, right)) = trimmed.rsplit_once(':') {
        let d = match right.trim().to_lowercase().as_str() {
            "asc" => SortDir::Asc,
            "desc" => SortDir::Desc,
            other => {
                return Err(CliError::usage(format!(
                    "Invalid sort direction '{}' in '{}'. Expected 'asc' or 'desc'.",
                    other, raw
                )))
            }
        };
        (left.trim(), d)
    } else {
        (trimmed, SortDir::Asc)
    };

    let prop_id = match field_part {
        "$title" | "$created_at" | "$updated_at" => field_part.to_string(),
        _ => resolve_property_def(defs, field_part)?.id.clone(),
    };

    Ok(SortRule { prop_id, dir })
}

/// 解析简洁 `--where` 表达式为 Kerno 原生 FilterNode（P1-2：多字符优先 + 首匹配切分 + 日期 DateOverlap + 虚拟字段）
pub fn parse_where_expr(
    conn: &Connection,
    raw: &str,
    defs: &[PropertyDef],
) -> CliResult<FilterNode> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CliError::usage("Empty --where expression"));
    }

    // 1. 先检查尾部一元谓词 is_empty / is_not_empty
    let lower = trimmed.to_lowercase();
    for (suffix, op) in [
        (" is_not_empty", FilterOp::IsNotEmpty),
        (" is_empty", FilterOp::IsEmpty),
    ] {
        if lower.ends_with(suffix) {
            let field_str = trimmed[..trimmed.len() - suffix.len()].trim();
            let prop_id = resolve_where_prop_id(field_str, defs)?;
            return Ok(FilterNode::Rule {
                rule: FilterRule {
                    prop_id,
                    op,
                    value: None,
                },
            });
        }
    }

    // 2. 多字符操作符优先，首次出现位置切分（避免值含 '=' 被误切）
    let operators: &[(&str, &str)] = &[
        ("!=", "neq"),
        ("!~", "not_contains"),
        (">=", "gte"),
        ("<=", "lte"),
        (" has ", "has"),
        ("=", "eq"),
        ("~", "contains"),
        (">", "gt"),
        ("<", "lt"),
    ];

    let mut chosen: Option<(usize, usize, &str)> = None;
    for &(tok, tag) in operators {
        if let Some(pos) = find_operator_case_insensitive(trimmed, tok) {
            let replace = match chosen {
                None => true,
                Some((best_pos, best_len, _)) => {
                    pos < best_pos || (pos == best_pos && tok.len() > best_len)
                }
            };
            if replace {
                chosen = Some((pos, tok.len(), tag));
            }
        }
    }

    let Some((pos, len, tag)) = chosen else {
        return Err(CliError::usage(format!(
            "Invalid --where expression '{}'. Supported operators: =, !=, ~, !~, >=, <=, >, <, ' has ', ' is_empty', ' is_not_empty'.",
            raw
        )));
    };

    let field_str = trimmed[..pos].trim();
    let val_str = trimmed[pos + len..].trim();
    if field_str.is_empty() {
        return Err(CliError::usage(format!(
            "Missing property name in --where '{}'",
            raw
        )));
    }

    // 虚拟字段处理（$title / $created_at / $updated_at）
    if matches!(field_str, "$title" | "$created_at" | "$updated_at") {
        let op = match tag {
            "eq" => FilterOp::Eq,
            "neq" => FilterOp::Neq,
            "contains" => FilterOp::Contains,
            "not_contains" => FilterOp::NotContains,
            "gt" => FilterOp::Gt,
            "gte" => FilterOp::Gte,
            "lt" => FilterOp::Lt,
            "lte" => FilterOp::Lte,
            _ => {
                return Err(CliError::usage(format!(
                    "Operator '{}' is not supported for built-in field '{}'",
                    tag, field_str
                )))
            }
        };
        let value = if field_str == "$title" {
            FilterValue::Text(val_str.to_string())
        } else {
            let ms = parse_date_point_ms(val_str, matches!(tag, "lte" | "gt"))?;
            FilterValue::Number(ms)
        };
        return Ok(FilterNode::Rule {
            rule: FilterRule {
                prop_id: field_str.to_string(),
                op,
                value: Some(value),
            },
        });
    }

    let prop = resolve_property_def(defs, field_str)?;
    let rule = compile_where_rule_for_prop(conn, prop, tag, val_str)?;
    Ok(FilterNode::Rule { rule })
}

fn find_operator_case_insensitive(haystack: &str, needle: &str) -> Option<usize> {
    if needle.chars().all(|c| !c.is_ascii_alphabetic()) {
        return haystack.find(needle);
    }
    let h_lower = haystack.to_lowercase();
    let n_lower = needle.to_lowercase();
    // 仅当 ASCII 大小写转换不改变字节偏移时定位；否则逐字节查找 ASCII 关键字
    if h_lower.len() == haystack.len() {
        h_lower.find(&n_lower)
    } else {
        haystack.find(needle)
    }
}

fn resolve_where_prop_id(field_str: &str, defs: &[PropertyDef]) -> CliResult<String> {
    if matches!(field_str, "$title" | "$created_at" | "$updated_at") {
        return Ok(field_str.to_string());
    }
    Ok(resolve_property_def(defs, field_str)?.id.clone())
}

fn compile_where_rule_for_prop(
    conn: &Connection,
    prop: &PropertyDef,
    tag: &str,
    val_str: &str,
) -> CliResult<FilterRule> {
    match prop.prop_type.as_str() {
        "select" => {
            let opts = parse_select_options(prop);
            let matched = match_select_option(&opts, val_str).ok_or_else(|| {
                CliError::usage(format!(
                    "Invalid select option '{}' in --where for '{}'. Valid options: [{}]",
                    val_str,
                    prop.name,
                    format_valid_options(&opts)
                ))
            })?;
            let op = match tag {
                "eq" | "has" => FilterOp::Eq,
                "neq" => FilterOp::Neq,
                _ => {
                    return Err(CliError::usage(format!(
                        "Operator '{}' not supported on select property '{}'",
                        tag, prop.name
                    )))
                }
            };
            Ok(FilterRule {
                prop_id: prop.id.clone(),
                op,
                value: Some(FilterValue::Text(matched.id.clone())),
            })
        }
        "multi_select" => {
            let opts = parse_select_options(prop);
            let mut ids = Vec::new();
            for part in val_str.split(',').map(|s| s.trim()).filter(|s| !s.is_empty()) {
                let matched = match_select_option(&opts, part).ok_or_else(|| {
                    CliError::usage(format!(
                        "Invalid multi_select option '{}' in --where for '{}'. Valid options: [{}]",
                        part,
                        prop.name,
                        format_valid_options(&opts)
                    ))
                })?;
                ids.push(matched.id.clone());
            }
            if ids.is_empty() {
                return Err(CliError::usage(format!(
                    "Empty value for multi_select property '{}'",
                    prop.name
                )));
            }
            let op = match tag {
                "eq" | "has" | "contains" => FilterOp::HasAny,
                "neq" | "not_contains" => FilterOp::NotIn,
                _ => {
                    return Err(CliError::usage(format!(
                        "Operator '{}' not supported on multi_select property '{}'",
                        tag, prop.name
                    )))
                }
            };
            Ok(FilterRule {
                prop_id: prop.id.clone(),
                op,
                value: Some(FilterValue::List(ids)),
            })
        }
        "number" => {
            let num = val_str.parse::<f64>().map_err(|_| {
                CliError::usage(format!(
                    "Invalid numeric value '{}' for property '{}'",
                    val_str, prop.name
                ))
            })?;
            let op = match tag {
                "eq" => FilterOp::Eq,
                "neq" => FilterOp::Neq,
                "gt" => FilterOp::Gt,
                "gte" => FilterOp::Gte,
                "lt" => FilterOp::Lt,
                "lte" => FilterOp::Lte,
                _ => {
                    return Err(CliError::usage(format!(
                        "Operator '{}' not supported on number property '{}'",
                        tag, prop.name
                    )))
                }
            };
            Ok(FilterRule {
                prop_id: prop.id.clone(),
                op,
                value: Some(FilterValue::Number(num)),
            })
        }
        "checkbox" => {
            let b = parse_bool_str(val_str)?;
            let op = match tag {
                "eq" => FilterOp::Eq,
                "neq" => FilterOp::Neq,
                _ => {
                    return Err(CliError::usage(format!(
                        "Operator '{}' not supported on checkbox property '{}'",
                        tag, prop.name
                    )))
                }
            };
            Ok(FilterRule {
                prop_id: prop.id.clone(),
                op,
                value: Some(FilterValue::Bool(b)),
            })
        }
        "date" => {
            // 日期等值查询自动编译为当日 UTC DateOverlap（同时匹配单日与跨天区间记录）
            if tag == "eq" {
                if let Some((a, b)) = val_str.split_once("..") {
                    let start = parse_date_point_ms(a, false)?;
                    let end = parse_date_point_ms(b, true)?;
                    return Ok(FilterRule {
                        prop_id: prop.id.clone(),
                        op: FilterOp::DateOverlap,
                        value: Some(FilterValue::Range { start, end }),
                    });
                }
                let start = parse_date_point_ms(val_str, false)?;
                let end = parse_date_point_ms(val_str, true)?;
                return Ok(FilterRule {
                    prop_id: prop.id.clone(),
                    op: FilterOp::DateOverlap,
                    value: Some(FilterValue::Range { start, end }),
                });
            }
            let (op, end_of_day) = match tag {
                "gte" => (FilterOp::Gte, false),
                "gt" => (FilterOp::Gt, true),
                "lte" => (FilterOp::Lte, true),
                "lt" => (FilterOp::Lt, false),
                "neq" => (FilterOp::Neq, false),
                _ => {
                    return Err(CliError::usage(format!(
                        "Operator '{}' not supported on date property '{}'",
                        tag, prop.name
                    )))
                }
            };
            let ms = parse_date_point_ms(val_str, end_of_day)?;
            Ok(FilterRule {
                prop_id: prop.id.clone(),
                op,
                value: Some(FilterValue::Number(ms)),
            })
        }
        "relation" => {
            let items: Vec<String> = val_str
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            let resolved = resolve_relation_targets(conn, prop, &items)?;
            let first = resolved.into_iter().next().ok_or_else(|| {
                CliError::usage(format!(
                    "Missing relation target for property '{}'",
                    prop.name
                ))
            })?;
            if !matches!(tag, "eq" | "has" | "contains") {
                return Err(CliError::usage(format!(
                    "Operator '{}' not supported on relation property '{}' (use '=' or ' has ')",
                    tag, prop.name
                )));
            }
            Ok(FilterRule {
                prop_id: prop.id.clone(),
                op: FilterOp::RelationContains,
                value: Some(FilterValue::Text(first)),
            })
        }
        _ => {
            let op = match tag {
                "eq" => FilterOp::Eq,
                "neq" => FilterOp::Neq,
                "contains" | "has" => FilterOp::Contains,
                "not_contains" => FilterOp::NotContains,
                _ => {
                    return Err(CliError::usage(format!(
                        "Operator '{}' not supported on text property '{}'",
                        tag, prop.name
                    )))
                }
            };
            Ok(FilterRule {
                prop_id: prop.id.clone(),
                op,
                value: Some(FilterValue::Text(val_str.to_string())),
            })
        }
    }
}

/// 将 `--filter-json` 中的字段名与下拉选项标签规范化为内部 ID
pub fn normalize_filter_node(node: FilterNode, defs: &[PropertyDef]) -> CliResult<FilterNode> {
    match node {
        FilterNode::Group { op, children } => {
            let mut next = Vec::with_capacity(children.len());
            for c in children {
                next.push(normalize_filter_node(c, defs)?);
            }
            Ok(FilterNode::Group { op, children: next })
        }
        FilterNode::Rule { mut rule } => {
            if matches!(rule.prop_id.as_str(), "$title" | "$created_at" | "$updated_at") {
                return Ok(FilterNode::Rule { rule });
            }
            let prop = resolve_property_def(defs, &rule.prop_id)?;
            rule.prop_id = prop.id.clone();
            if prop.prop_type == "select" {
                let opts = parse_select_options(prop);
                if let Some(FilterValue::Text(s)) = &rule.value {
                    if let Some(m) = match_select_option(&opts, s) {
                        rule.value = Some(FilterValue::Text(m.id.clone()));
                    }
                }
            } else if prop.prop_type == "multi_select" {
                let opts = parse_select_options(prop);
                if let Some(FilterValue::List(list)) = &rule.value {
                    let mapped: Vec<String> = list
                        .iter()
                        .map(|s| {
                            match_select_option(&opts, s)
                                .map(|m| m.id.clone())
                                .unwrap_or_else(|| s.clone())
                        })
                        .collect();
                    rule.value = Some(FilterValue::List(mapped));
                }
            }
            Ok(FilterNode::Rule { rule })
        }
    }
}
