use anyhow::{anyhow, Result};
use rusqlite::{params_from_iter, types::Value as SqlVal, Connection, OptionalExtension, Row};
use serde_json::Value;
use std::collections::HashMap;
use std::time::Instant;

use crate::models::{
    BlockRow, BoardColumnResult, BoardQueryResult, BoardQuerySpec, DatabaseView, FilterNode,
    FilterOp, FilterRule, FilterValue, HydratedCellValue, HydratedRow, LogicalOp, PropertyDef,
    RelationChip, SelectOption, SortDir, ViewQueryResult, ViewQuerySpec,
};

pub fn parse_block_row(r: &Row) -> rusqlite::Result<BlockRow> {
    let content_str: String = r.get("content")?;
    let content: Value = serde_json::from_str(&content_str).unwrap_or(Value::Object(Default::default()));
    Ok(BlockRow {
        seq: r.get("seq")?,
        id: r.get("id")?,
        parent_id: r.get("parent_id")?,
        page_id: r.get("page_id")?,
        block_type: r.get("type")?,
        rank: r.get("rank")?,
        content,
        plain_text: r.get("plain_text")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        hlc: r.get("hlc")?,
        deleted_at: r.get("deleted_at")?,
        trashed_by: r.get("trashed_by")?,
    })
}

fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 4);
    out.push('%');
    for ch in input.chars() {
        if matches!(ch, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('%');
    out
}

pub struct CompiledSql {
    pub sql: String,
    pub count_sql: String,
    pub params: Vec<SqlVal>,
    pub count_params: Vec<SqlVal>,
}

pub fn compile_stage1_query(
    spec: &ViewQuerySpec,
    schema: &HashMap<String, String>,
) -> CompiledSql {
    let mut joins: Vec<String> = Vec::new();
    let mut where_parts: Vec<String> = vec![
        "b.parent_id = ?".to_string(),
        "b.type = 'page'".to_string(),
        "b.deleted_at IS NULL".to_string(),
    ];
    let mut order_parts: Vec<String> = Vec::new();

    let mut join_params: Vec<SqlVal> = Vec::new();
    let mut where_params: Vec<SqlVal> = vec![SqlVal::Text(spec.db_id.clone())];
    let mut order_params: Vec<SqlVal> = Vec::new();

    for (idx, sort) in spec.sorts.iter().enumerate() {
        let dir_kw = match sort.dir {
            SortDir::Asc => "ASC",
            SortDir::Desc => "DESC",
        };
        match sort.prop_id.as_str() {
            "$title" => {
                order_parts.push(format!("b.plain_text COLLATE NOCASE {}", dir_kw));
                continue;
            }
            "$created_at" => {
                order_parts.push(format!("b.created_at {}", dir_kw));
                continue;
            }
            "$updated_at" => {
                order_parts.push(format!("b.updated_at {}", dir_kw));
                continue;
            }
            _ => {}
        }

        let Some(ptype) = schema.get(&sort.prop_id) else {
            continue;
        };

        if ptype == "multi_select" {
            order_parts.push(format!(
                "(SELECT MIN(pv.val_text) FROM property_values pv WHERE pv.db_id = ? AND pv.prop_id = ? AND pv.block_id = b.id) {} NULLS LAST",
                dir_kw
            ));
            order_params.push(SqlVal::Text(spec.db_id.clone()));
            order_params.push(SqlVal::Text(sort.prop_id.clone()));
        } else if ptype == "relation" {
            order_parts.push(format!(
                "(SELECT MIN(t.plain_text) FROM block_links l JOIN blocks t ON t.id = l.target_id AND t.deleted_at IS NULL WHERE l.source_id = b.id AND l.link_type = 'relation' AND l.prop_id = ?) {} NULLS LAST",
                dir_kw
            ));
            order_params.push(SqlVal::Text(sort.prop_id.clone()));
        } else {
            let alias = format!("s{}", idx);
            let col = if matches!(ptype.as_str(), "number" | "checkbox" | "date") {
                "val_num"
            } else {
                "val_text"
            };
            joins.push(format!(
                "LEFT JOIN property_values {a} ON {a}.db_id = ? AND {a}.prop_id = ? AND {a}.block_id = b.id AND {a}.item_key = ''",
                a = alias
            ));
            join_params.push(SqlVal::Text(spec.db_id.clone()));
            join_params.push(SqlVal::Text(sort.prop_id.clone()));
            order_parts.push(format!("{}.{} {} NULLS LAST", alias, col, dir_kw));
        }
    }

    order_parts.push("b.rank ASC".to_string());

    if let Some(root) = &spec.filter {
        if let Some(expr) = compile_filter_node(root, &spec.db_id, schema, &mut where_params) {
            where_parts.push(expr);
        }
    }

    let join_sql = if joins.is_empty() {
        String::new()
    } else {
        format!(" {}", joins.join(" "))
    };
    let where_sql = where_parts.join(" AND ");
    let order_sql = order_parts.join(", ");

    let count_params = where_params.clone();
    let mut params = Vec::new();
    params.extend(join_params);
    params.extend(where_params);
    params.extend(order_params);
    params.push(SqlVal::Integer(spec.limit as i64));
    params.push(SqlVal::Integer(spec.offset as i64));

    CompiledSql {
        sql: format!(
            "SELECT b.id FROM blocks b{} WHERE {} ORDER BY {} LIMIT ? OFFSET ?",
            join_sql, where_sql, order_sql
        ),
        count_sql: format!("SELECT COUNT(*) AS total FROM blocks b WHERE {}", where_sql),
        params,
        count_params,
    }
}

fn compile_filter_node(
    node: &FilterNode,
    db_id: &str,
    schema: &HashMap<String, String>,
    params: &mut Vec<SqlVal>,
) -> Option<String> {
    match node {
        FilterNode::Group { op, children } => {
            let mut parts = Vec::new();
            for c in children {
                if let Some(s) = compile_filter_node(c, db_id, schema, params) {
                    parts.push(s);
                }
            }
            if parts.is_empty() {
                return None;
            }
            let sep = match op {
                LogicalOp::And => " AND ",
                LogicalOp::Or => " OR ",
            };
            Some(format!("({})", parts.join(sep)))
        }
        FilterNode::Rule { rule } => compile_rule(rule, db_id, schema, params),
    }
}

fn compile_rule(
    rule: &FilterRule,
    db_id: &str,
    schema: &HashMap<String, String>,
    params: &mut Vec<SqlVal>,
) -> Option<String> {
    if rule.prop_id == "$title" {
        return match (rule.op, &rule.value) {
            (FilterOp::Contains, Some(FilterValue::Text(s))) => {
                params.push(SqlVal::Text(escape_like(s)));
                Some("b.plain_text LIKE ? ESCAPE '\\'".to_string())
            }
            (FilterOp::NotContains, Some(FilterValue::Text(s))) => {
                params.push(SqlVal::Text(escape_like(s)));
                Some("b.plain_text NOT LIKE ? ESCAPE '\\'".to_string())
            }
            (FilterOp::Eq, Some(FilterValue::Text(s))) => {
                params.push(SqlVal::Text(s.clone()));
                Some("b.plain_text = ?".to_string())
            }
            (FilterOp::IsEmpty, _) => Some("b.plain_text = ''".to_string()),
            (FilterOp::IsNotEmpty, _) => Some("b.plain_text != ''".to_string()),
            _ => None,
        };
    }

    let ptype = schema.get(&rule.prop_id)?;

    if ptype == "relation" {
        return match (rule.op, &rule.value) {
            (FilterOp::RelationContains, Some(FilterValue::Text(target_id))) => {
                params.push(SqlVal::Text(rule.prop_id.clone()));
                params.push(SqlVal::Text(target_id.clone()));
                Some(
                    "EXISTS (SELECT 1 FROM block_links l JOIN blocks tb ON tb.id = l.target_id AND tb.deleted_at IS NULL WHERE l.source_id = b.id AND l.link_type = 'relation' AND l.prop_id = ? AND l.target_id = ?)".to_string(),
                )
            }
            (FilterOp::IsEmpty, _) => {
                params.push(SqlVal::Text(rule.prop_id.clone()));
                Some(
                    "NOT EXISTS (SELECT 1 FROM block_links l JOIN blocks tb ON tb.id = l.target_id AND tb.deleted_at IS NULL WHERE l.source_id = b.id AND l.link_type = 'relation' AND l.prop_id = ?)".to_string(),
                )
            }
            (FilterOp::IsNotEmpty, _) => {
                params.push(SqlVal::Text(rule.prop_id.clone()));
                Some(
                    "EXISTS (SELECT 1 FROM block_links l JOIN blocks tb ON tb.id = l.target_id AND tb.deleted_at IS NULL WHERE l.source_id = b.id AND l.link_type = 'relation' AND l.prop_id = ?)".to_string(),
                )
            }
            _ => None,
        };
    }

    let is_num = matches!(ptype.as_str(), "number" | "checkbox" | "date");
    let prefix = "SELECT 1 FROM property_values pv WHERE pv.db_id = ? AND pv.prop_id = ?";

    match (rule.op, &rule.value) {
        (FilterOp::IsEmpty, _) => {
            params.push(SqlVal::Text(db_id.to_string()));
            params.push(SqlVal::Text(rule.prop_id.clone()));
            Some(format!("NOT EXISTS ({} AND pv.block_id = b.id)", prefix))
        }
        (FilterOp::IsNotEmpty, _) => {
            params.push(SqlVal::Text(db_id.to_string()));
            params.push(SqlVal::Text(rule.prop_id.clone()));
            Some(format!("EXISTS ({} AND pv.block_id = b.id)", prefix))
        }
        (FilterOp::Eq | FilterOp::Neq, Some(val)) => {
            let neg = if matches!(rule.op, FilterOp::Neq) { "NOT " } else { "" };
            let cond = match (is_num, val) {
                (false, FilterValue::Text(s)) => {
                    params.push(SqlVal::Text(db_id.to_string()));
                    params.push(SqlVal::Text(rule.prop_id.clone()));
                    params.push(SqlVal::Text(s.clone()));
                    "pv.val_text = ?"
                }
                (true, FilterValue::Number(n)) => {
                    params.push(SqlVal::Text(db_id.to_string()));
                    params.push(SqlVal::Text(rule.prop_id.clone()));
                    params.push(SqlVal::Real(*n));
                    "pv.val_num = ?"
                }
                (true, FilterValue::Bool(b)) => {
                    params.push(SqlVal::Text(db_id.to_string()));
                    params.push(SqlVal::Text(rule.prop_id.clone()));
                    params.push(SqlVal::Real(if *b { 1.0 } else { 0.0 }));
                    "pv.val_num = ?"
                }
                _ => return None,
            };
            Some(format!("{}EXISTS ({} AND {} AND pv.block_id = b.id)", neg, prefix, cond))
        }
        (FilterOp::Contains | FilterOp::NotContains, Some(FilterValue::Text(s))) => {
            let neg = if matches!(rule.op, FilterOp::NotContains) { "NOT " } else { "" };
            params.push(SqlVal::Text(db_id.to_string()));
            params.push(SqlVal::Text(rule.prop_id.clone()));
            params.push(SqlVal::Text(escape_like(s)));
            Some(format!(
                "{}EXISTS ({} AND pv.val_text LIKE ? ESCAPE '\\' AND pv.block_id = b.id)",
                neg, prefix
            ))
        }
        (op @ (FilterOp::Gt | FilterOp::Gte | FilterOp::Lt | FilterOp::Lte), Some(FilterValue::Number(n))) => {
            let sym = match op {
                FilterOp::Gt => ">",
                FilterOp::Gte => ">=",
                FilterOp::Lt => "<",
                FilterOp::Lte => "<=",
                _ => unreachable!(),
            };
            params.push(SqlVal::Text(db_id.to_string()));
            params.push(SqlVal::Text(rule.prop_id.clone()));
            params.push(SqlVal::Real(*n));
            Some(format!("EXISTS ({} AND pv.val_num {} ? AND pv.block_id = b.id)", prefix, sym))
        }
        (FilterOp::Between, Some(FilterValue::Range { start, end })) => {
            params.push(SqlVal::Text(db_id.to_string()));
            params.push(SqlVal::Text(rule.prop_id.clone()));
            params.push(SqlVal::Real(*start));
            params.push(SqlVal::Real(*end));
            Some(format!("EXISTS ({} AND pv.val_num BETWEEN ? AND ? AND pv.block_id = b.id)", prefix))
        }
        (FilterOp::DateOverlap, Some(FilterValue::Range { start, end })) => {
            params.push(SqlVal::Text(db_id.to_string()));
            params.push(SqlVal::Text(rule.prop_id.clone()));
            params.push(SqlVal::Real(*end));
            params.push(SqlVal::Real(*start));
            Some(format!(
                "EXISTS ({} AND pv.val_num <= ? AND pv.val_date_end >= ? AND pv.block_id = b.id)",
                prefix
            ))
        }
        (FilterOp::HasAny, Some(FilterValue::List(items))) if !items.is_empty() => {
            params.push(SqlVal::Text(db_id.to_string()));
            params.push(SqlVal::Text(rule.prop_id.clone()));
            let ph = vec!["?"; items.len()].join(", ");
            for it in items {
                params.push(SqlVal::Text(it.clone()));
            }
            Some(format!("EXISTS ({} AND pv.val_text IN ({}) AND pv.block_id = b.id)", prefix, ph))
        }
        (FilterOp::NotIn, Some(FilterValue::List(items))) if !items.is_empty() => {
            params.push(SqlVal::Text(db_id.to_string()));
            params.push(SqlVal::Text(rule.prop_id.clone()));
            let ph = vec!["?"; items.len()].join(", ");
            for it in items {
                params.push(SqlVal::Text(it.clone()));
            }
            Some(format!(
                "NOT EXISTS ({} AND pv.val_text IN ({}) AND pv.block_id = b.id)",
                prefix, ph
            ))
        }
        (FilterOp::HasAll, Some(FilterValue::List(items))) if !items.is_empty() => {
            let mut clauses = Vec::with_capacity(items.len());
            for it in items {
                params.push(SqlVal::Text(db_id.to_string()));
                params.push(SqlVal::Text(rule.prop_id.clone()));
                params.push(SqlVal::Text(it.clone()));
                clauses.push(format!("EXISTS ({} AND pv.val_text = ? AND pv.block_id = b.id)", prefix));
            }
            Some(format!("({})", clauses.join(" AND ")))
        }
        _ => None,
    }
}

pub fn execute_two_stage_view_query(conn: &Connection, spec: &ViewQuerySpec) -> Result<ViewQueryResult> {
    let t0 = Instant::now();

    let db_block = conn
        .query_row(
            "SELECT * FROM blocks WHERE id = ?1 AND deleted_at IS NULL",
            [&spec.db_id],
            parse_block_row,
        )
        .optional()?
        .ok_or_else(|| anyhow!("Database not found: {}", spec.db_id))?;

    let prop_defs: Vec<PropertyDef> = {
        let mut stmt = conn.prepare("SELECT * FROM property_defs WHERE db_id = ?1 ORDER BY rank ASC")?;
        let mapped = stmt.query_map([&spec.db_id], |r| {
            let cfg_str: String = r.get("config")?;
            Ok(PropertyDef {
                id: r.get("id")?,
                db_id: r.get("db_id")?,
                name: r.get("name")?,
                prop_type: r.get("prop_type")?,
                config: serde_json::from_str(&cfg_str).unwrap_or(Value::Object(Default::default())),
                rank: r.get("rank")?,
                updated_at: r.get("updated_at")?,
                hlc: r.get("hlc")?,
            })
        })?;
        mapped.collect::<std::result::Result<Vec<_>, _>>()?
    };

    let views: Vec<DatabaseView> = {
        let mut stmt = conn.prepare("SELECT * FROM database_views WHERE db_id = ?1 ORDER BY rank ASC")?;
        let mapped = stmt.query_map([&spec.db_id], |r| {
            let cfg_str: String = r.get("config")?;
            Ok(DatabaseView {
                id: r.get("id")?,
                db_id: r.get("db_id")?,
                name: r.get("name")?,
                view_type: r.get("view_type")?,
                config: serde_json::from_str(&cfg_str).unwrap_or(Value::Object(Default::default())),
                rank: r.get("rank")?,
                updated_at: r.get("updated_at")?,
                hlc: r.get("hlc")?,
            })
        })?;
        mapped.collect::<std::result::Result<Vec<_>, _>>()?
    };

    let schema_map: HashMap<String, String> = prop_defs
        .iter()
        .map(|p| (p.id.clone(), p.prop_type.clone()))
        .collect();
    let compiled = compile_stage1_query(spec, &schema_map);

    let ids: Vec<String> = {
        let mut stmt = conn.prepare(&compiled.sql)?;
        let mapped = stmt.query_map(params_from_iter(compiled.params.iter()), |r| r.get(0))?;
        mapped.collect::<std::result::Result<Vec<_>, _>>()?
    };
    let total: i64 = conn.query_row(
        &compiled.count_sql,
        params_from_iter(compiled.count_params.iter()),
        |r| r.get(0),
    )?;

    if ids.is_empty() {
        return Ok(ViewQueryResult {
            db: db_block,
            property_defs: prop_defs,
            views,
            rows: vec![],
            total,
            query_ms: (t0.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0,
        });
    }

    // Stage 2: 批量水合
    let ph = vec!["?"; ids.len()].join(", ");
    let id_params: Vec<SqlVal> = ids.iter().cloned().map(SqlVal::Text).collect();

    let mut block_map: HashMap<String, BlockRow> = HashMap::new();
    {
        let sql = format!("SELECT * FROM blocks WHERE id IN ({})", ph);
        let mut stmt = conn.prepare(&sql)?;
        let mapped = stmt.query_map(params_from_iter(id_params.iter()), parse_block_row)?;
        for row in mapped {
            let b = row?;
            block_map.insert(b.id.clone(), b);
        }
    }

    let mut props_by_block: HashMap<String, HashMap<String, HydratedCellValue>> = HashMap::new();
    {
        let sql = format!(
            "SELECT block_id, prop_id, item_key, val_text, val_num, val_date_end FROM property_values WHERE block_id IN ({})",
            ph
        );
        let mut stmt = conn.prepare(&sql)?;
        let mapped = stmt.query_map(params_from_iter(id_params.iter()), |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<f64>>(4)?,
                r.get::<_, Option<f64>>(5)?,
            ))
        })?;
        for row in mapped {
            let (bid, pid, item_key, val_text, val_num, val_date_end) = row?;
            let cell = props_by_block
                .entry(bid)
                .or_default()
                .entry(pid.clone())
                .or_insert_with(|| HydratedCellValue {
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

    if prop_defs.iter().any(|p| p.prop_type == "relation") {
        let sql = format!(
            "SELECT l.source_id, l.prop_id, l.target_id, t.plain_text AS target_title
             FROM block_links l
             JOIN blocks t ON t.id = l.target_id AND t.deleted_at IS NULL
             WHERE l.source_id IN ({}) AND l.link_type = 'relation'
             ORDER BY l.rank ASC",
            ph
        );
        let mut stmt = conn.prepare(&sql)?;
        let mapped = stmt.query_map(params_from_iter(id_params.iter()), |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?;
        for row in mapped {
            let (src, pid, target_id, target_title) = row?;
            let cell = props_by_block
                .entry(src)
                .or_default()
                .entry(pid.clone())
                .or_insert_with(|| HydratedCellValue {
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

    let rows: Vec<HydratedRow> = ids
        .into_iter()
        .filter_map(|id| {
            let block = block_map.remove(&id)?;
            let properties = props_by_block.remove(&id).unwrap_or_default();
            Some(HydratedRow { block, properties })
        })
        .collect();

    Ok(ViewQueryResult {
        db: db_block,
        property_defs: prop_defs,
        views,
        rows,
        total,
        query_ms: (t0.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0,
    })
}

pub fn execute_board_view_query(conn: &Connection, spec: &BoardQuerySpec) -> Result<BoardQueryResult> {
    let t0 = Instant::now();
    let limit_per_col = spec.per_column_limit.unwrap_or(30).clamp(1, 10_000);

    let meta = execute_two_stage_view_query(
        conn,
        &ViewQuerySpec {
            db_id: spec.db_id.clone(),
            filter: None,
            sorts: vec![],
            limit: 0,
            offset: 0,
        },
    )?;

    let options: Vec<SelectOption> = meta
        .property_defs
        .iter()
        .find(|p| p.id == spec.group_prop_id)
        .and_then(|p| p.config.get("options"))
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();

    let active_option_ids: Vec<String> = options.iter().map(|o| o.id.clone()).collect();

    let combine = |extra: Option<FilterNode>| -> Option<FilterNode> {
        match (&spec.filter, extra) {
            (None, e) => e,
            (Some(f), None) => Some(f.clone()),
            (Some(f), Some(e)) => Some(FilterNode::Group {
                op: LogicalOp::And,
                children: vec![f.clone(), e],
            }),
        }
    };

    let mut columns = Vec::with_capacity(options.len() + 1);
    for opt in &options {
        let col_res = execute_two_stage_view_query(
            conn,
            &ViewQuerySpec {
                db_id: spec.db_id.clone(),
                filter: combine(Some(FilterNode::Rule {
                    rule: FilterRule {
                        prop_id: spec.group_prop_id.clone(),
                        op: FilterOp::Eq,
                        value: Some(FilterValue::Text(opt.id.clone())),
                    },
                })),
                sorts: spec.sorts.clone(),
                limit: limit_per_col,
                offset: 0,
            },
        )?;
        columns.push(BoardColumnResult {
            option_id: Some(opt.id.clone()),
            label: opt.label.clone(),
            color: opt.color.clone(),
            total: col_res.total,
            rows: col_res.rows,
        });
    }

    let ungrouped_extra = if active_option_ids.is_empty() {
        None
    } else {
        Some(FilterNode::Rule {
            rule: FilterRule {
                prop_id: spec.group_prop_id.clone(),
                op: FilterOp::NotIn,
                value: Some(FilterValue::List(active_option_ids)),
            },
        })
    };

    let ungrouped = execute_two_stage_view_query(
        conn,
        &ViewQuerySpec {
            db_id: spec.db_id.clone(),
            filter: combine(ungrouped_extra),
            sorts: spec.sorts.clone(),
            limit: limit_per_col,
            offset: 0,
        },
    )?;

    columns.push(BoardColumnResult {
        option_id: None,
        label: "未分组".to_string(),
        color: "#f3f4f6".to_string(),
        total: ungrouped.total,
        rows: ungrouped.rows,
    });

    Ok(BoardQueryResult {
        db: meta.db,
        property_defs: meta.property_defs,
        views: meta.views,
        group_prop_id: spec.group_prop_id.clone(),
        columns,
        query_ms: (t0.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0,
    })
}
