use anyhow::{anyhow, Result};
use chrono::Utc;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Mutex;
use uuid::Uuid;

use crate::hlc::{format_agent_device_id, HlcClock};
use crate::models::{DateInput, MutationOp, PropertyValueInput};
use crate::mutation_engine::apply_ops;
use crate::rank::generate_n_keys_after;

const SCHEMA_SQL: &str = include_str!("../../server/schema.sql");

pub struct AppState {
    pub write_conn: Mutex<Connection>,
    pub read_conn: Mutex<Connection>,
    pub clock: Mutex<HlcClock>,
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    pub assets_dir: PathBuf,
    pub exports_dir: PathBuf,
    pub device_id: String,
    pub last_local_op_seq: AtomicI64,
}

impl AppState {
    pub fn record_local_op_seq(&self, conn: &Connection) {
        if let Ok(seq) = query_max_op_seq(conn) {
            self.last_local_op_seq.fetch_max(seq, Ordering::SeqCst);
        }
    }
}

pub fn query_max_op_seq(conn: &Connection) -> Result<i64> {
    let seq: i64 = conn.query_row("SELECT COALESCE(MAX(seq), 0) FROM op_log", [], |r| r.get(0))?;
    Ok(seq)
}

pub struct CliState {
    pub conn: Connection,
    pub clock: Option<HlcClock>,
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    pub assets_dir: PathBuf,
    pub exports_dir: PathBuf,
    pub device_id: String,
    pub read_only: bool,
}

/// 打开原生 CLI 工作区连接：
/// - 默认禁止自动创建幽灵库，仅当 allow_init=true 且非 read_only 时才初始化新库
/// - read_only 模式从 SQLite 驱动层锁死（绝不执行 WAL/建表写语句）
/// - 写模式使用独立临时 device_id（cli_<8hex>），绝不覆盖桌面端 local_meta.device_id
pub fn open_cli_state(data_dir: &Path, read_only: bool, allow_init: bool) -> Result<CliState> {
    let db_path = data_dir.join("workspace.db");
    let assets_dir = data_dir.join("assets");
    let exports_dir = data_dir.join("exports");

    if !db_path.exists() {
        if read_only {
            return Err(anyhow!(
                "Workspace database not found: {} (cannot initialize in --read-only mode)",
                db_path.display()
            ));
        }
        if !allow_init {
            return Err(anyhow!(
                "Workspace database not found: {}\nHint: launch Kerno.app once, specify --data-dir / KERNO_DATA_DIR, or pass --init to create a new workspace.",
                db_path.display()
            ));
        }
        fs::create_dir_all(data_dir)?;
    }

    if read_only {
        let conn = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.execute_batch(
            "PRAGMA busy_timeout = 5000;
             PRAGMA query_only   = ON;",
        )?;
        let device_id = conn
            .query_row("SELECT value FROM local_meta WHERE key = 'device_id'", [], |r| {
                r.get::<_, String>(0)
            })
            .optional()?
            .unwrap_or_else(|| "readonly".to_string());
        return Ok(CliState {
            conn,
            clock: None,
            data_dir: data_dir.to_path_buf(),
            db_path,
            assets_dir,
            exports_dir,
            device_id,
            read_only: true,
        });
    }

    fs::create_dir_all(&assets_dir)?;
    fs::create_dir_all(&exports_dir)?;

    let conn = Connection::open(&db_path)?;
    configure_connection(&conn, true)?;
    conn.execute_batch(SCHEMA_SQL)?;

    // 若是全新初始化的库，写入基础元数据但不强行塞示例页（保持 CLI --init 干净）
    let existing_dev: Option<String> = conn
        .query_row("SELECT value FROM local_meta WHERE key = 'device_id'", [], |r| r.get(0))
        .optional()?;
    let host_device_id = if let Some(dev) = existing_dev {
        dev
    } else {
        let full = Uuid::now_v7().to_string();
        let id = full[full.len().saturating_sub(12)..].to_string();
        conn.execute(
            "INSERT INTO local_meta(key, value) VALUES ('device_id', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [&id],
        )?;
        conn.execute(
            "INSERT INTO local_meta(key, value) VALUES ('schema_version', '1')
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [],
        )?;
        id
    };

    // 若由桌面端 AI 调度拉起且携带合法 KERNO_AGENT_RUN_ID，则使用 `<host>.agent_<run_id>` 标识来源（兼容 beta 宿主机切分）
    // 普通 CLI 沿用临时 cli_<8hex> 标识，不改 local_meta.device_id
    let cli_device_id = std::env::var("KERNO_AGENT_RUN_ID")
        .ok()
        .and_then(|raw| format_agent_device_id(&host_device_id, &raw))
        .unwrap_or_else(|| {
            let full = Uuid::now_v7().to_string();
            format!("cli_{}", &full[full.len().saturating_sub(8)..])
        });
    let last_hlc: Option<String> = conn
        .query_row("SELECT value FROM local_meta WHERE key = 'last_hlc'", [], |r| r.get(0))
        .optional()?;
    let clock = HlcClock::new(cli_device_id.clone(), last_hlc.as_deref());

    Ok(CliState {
        conn,
        clock: Some(clock),
        data_dir: data_dir.to_path_buf(),
        db_path,
        assets_dir,
        exports_dir,
        device_id: cli_device_id,
        read_only: false,
    })
}

fn configure_connection(conn: &Connection, enable_wal: bool) -> Result<()> {
    if enable_wal {
        conn.execute_batch("PRAGMA journal_mode = WAL;")?;
    }
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;
         PRAGMA synchronous  = NORMAL;
         PRAGMA temp_store   = MEMORY;
         PRAGMA busy_timeout = 5000;
         PRAGMA cache_size   = -64000;",
    )?;
    Ok(())
}

pub fn open_app_state(data_dir: &Path, seed_if_empty: bool) -> Result<AppState> {
    fs::create_dir_all(data_dir)?;
    let db_path = data_dir.join("workspace.db");
    let assets_dir = data_dir.join("assets");
    let exports_dir = data_dir.join("exports");
    fs::create_dir_all(&assets_dir)?;
    fs::create_dir_all(&exports_dir)?;

    let mut write_conn = Connection::open(&db_path)?;
    configure_connection(&write_conn, true)?;
    write_conn.execute_batch(SCHEMA_SQL)?;

    let read_conn = Connection::open(&db_path)?;
    configure_connection(&read_conn, false)?;

    let device_id = match write_conn
        .query_row("SELECT value FROM local_meta WHERE key = 'device_id'", [], |r| {
            r.get::<_, String>(0)
        })
        .optional()?
    {
        Some(id) => id,
        None => {
            // 取 UUIDv7 末尾 12 位纯随机位，避免同毫秒时间戳前缀冲突
            let full = Uuid::now_v7().to_string();
            let id = full[full.len().saturating_sub(12)..].to_string();
            write_conn.execute(
                "INSERT INTO local_meta(key, value) VALUES ('device_id', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [&id],
            )?;
            write_conn.execute(
                "INSERT INTO local_meta(key, value) VALUES ('schema_version', '1')
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [],
            )?;
            id
        }
    };

    let last_hlc: Option<String> = write_conn
        .query_row("SELECT value FROM local_meta WHERE key = 'last_hlc'", [], |r| r.get(0))
        .optional()?;
    let mut clock = HlcClock::new(device_id.clone(), last_hlc.as_deref());

    if seed_if_empty {
        let count: i64 = write_conn.query_row("SELECT COUNT(*) FROM blocks", [], |r| r.get(0))?;
        if count == 0 {
            seed_welcome_workspace(&mut write_conn, &mut clock)?;
        }
    }

    let initial_seq = query_max_op_seq(&write_conn).unwrap_or(0);

    Ok(AppState {
        write_conn: Mutex::new(write_conn),
        read_conn: Mutex::new(read_conn),
        clock: Mutex::new(clock),
        data_dir: data_dir.to_path_buf(),
        db_path,
        assets_dir,
        exports_dir,
        device_id,
        last_local_op_seq: AtomicI64::new(initial_seq),
    })
}

fn seed_welcome_workspace(conn: &mut Connection, clock: &mut HlcClock) -> Result<()> {
    let welcome_id = Uuid::now_v7().to_string();
    let sub_page_id = Uuid::now_v7().to_string();
    let tasks_db_id = Uuid::now_v7().to_string();

    let root_ranks = generate_n_keys_after(None, 2);
    let body_ranks = generate_n_keys_after(None, 4);
    let sub_ranks = generate_n_keys_after(None, 2);

    apply_ops(
        conn,
        clock,
        &[
            MutationOp::UpsertBlock {
                id: welcome_id.clone(),
                parent_id: None,
                page_id: welcome_id.clone(),
                block_type: "page".into(),
                rank: root_ranks[0].clone(),
                content: json!({ "title": "欢迎使用 Kerno", "icon": "⚡" }),
                plain_text: "欢迎使用 Kerno".into(),
                mentions: vec![],
            },
            MutationOp::UpsertBlock {
                id: Uuid::now_v7().to_string(),
                parent_id: Some(welcome_id.clone()),
                page_id: welcome_id.clone(),
                block_type: "heading".into(),
                rank: body_ranks[0].clone(),
                content: json!({
                    "props": { "level": 2 },
                    "inlineContent": [{ "type": "text", "text": "Rust + SQLite 原生本地引擎已就绪", "styles": {} }]
                }),
                plain_text: "Rust + SQLite 原生本地引擎已就绪".into(),
                mentions: vec![],
            },
            MutationOp::UpsertBlock {
                id: Uuid::now_v7().to_string(),
                parent_id: Some(welcome_id.clone()),
                page_id: welcome_id.clone(),
                block_type: "paragraph".into(),
                rank: body_ranks[1].clone(),
                content: json!({
                    "props": {},
                    "inlineContent": [{
                        "type": "text",
                        "text": "输入 / 唤起块菜单，输入 @ 建立页面双向链接，按 Cmd+K / Ctrl+K 体验 1~2 字中英文毫秒检索。",
                        "styles": {}
                    }]
                }),
                plain_text: "输入 / 唤起块菜单，输入 @ 建立页面双向链接，按 Cmd+K / Ctrl+K 体验 1~2 字中英文毫秒检索。".into(),
                mentions: vec![],
            },
            MutationOp::UpsertBlock {
                id: sub_page_id.clone(),
                parent_id: Some(welcome_id.clone()),
                page_id: welcome_id.clone(),
                block_type: "page".into(),
                rank: body_ranks[2].clone(),
                content: json!({ "title": "架构笔记（嵌套子页面示例）", "icon": "🧱" }),
                plain_text: "架构笔记（嵌套子页面示例）".into(),
                mentions: vec![],
            },
            MutationOp::UpsertBlock {
                id: Uuid::now_v7().to_string(),
                parent_id: Some(sub_page_id.clone()),
                page_id: sub_page_id.clone(),
                block_type: "paragraph".into(),
                rank: sub_ranks[0].clone(),
                content: json!({
                    "props": {},
                    "inlineContent": [{ "type": "text", "text": "关键词测试：周报、预算、AI、OKR", "styles": {} }]
                }),
                plain_text: "关键词测试：周报、预算、AI、OKR".into(),
                mentions: vec![welcome_id],
            },
        ],
        false,
    )?;

    let p_status = format!("p_{}", Uuid::now_v7());
    let p_priority = format!("p_{}", Uuid::now_v7());
    let p_due = format!("p_{}", Uuid::now_v7());
    let pr = generate_n_keys_after(None, 3);
    let vr = generate_n_keys_after(None, 1);
    let rr = generate_n_keys_after(None, 2);
    let row1 = Uuid::now_v7().to_string();
    let row2 = Uuid::now_v7().to_string();
    let now_ms = Utc::now().timestamp_millis() as f64;

    apply_ops(
        conn,
        clock,
        &[
            MutationOp::UpsertBlock {
                id: tasks_db_id.clone(),
                parent_id: None,
                page_id: tasks_db_id.clone(),
                block_type: "database".into(),
                rank: root_ranks[1].clone(),
                content: json!({ "title": "任务与路线图数据库", "icon": "🗂️" }),
                plain_text: "任务与路线图数据库".into(),
                mentions: vec![],
            },
            MutationOp::UpsertPropertyDef {
                id: p_status.clone(),
                db_id: tasks_db_id.clone(),
                name: "状态".into(),
                prop_type: "select".into(),
                config: json!({
                    "options": [
                        { "id": "opt_todo", "label": "待办", "color": "#e5e7eb" },
                        { "id": "opt_doing", "label": "进行中", "color": "#dbeafe" },
                        { "id": "opt_done", "label": "已完成", "color": "#dcfce7" }
                    ]
                }),
                rank: pr[0].clone(),
            },
            MutationOp::UpsertPropertyDef {
                id: p_priority.clone(),
                db_id: tasks_db_id.clone(),
                name: "优先级".into(),
                prop_type: "number".into(),
                config: json!({}),
                rank: pr[1].clone(),
            },
            MutationOp::UpsertPropertyDef {
                id: p_due.clone(),
                db_id: tasks_db_id.clone(),
                name: "截止日期".into(),
                prop_type: "date".into(),
                config: json!({}),
                rank: pr[2].clone(),
            },
            MutationOp::UpsertView {
                id: Uuid::now_v7().to_string(),
                db_id: tasks_db_id.clone(),
                name: "全部任务".into(),
                view_type: "table".into(),
                config: json!({ "sorts": [] }),
                rank: vr[0].clone(),
            },
            MutationOp::UpsertBlock {
                id: row1.clone(),
                parent_id: Some(tasks_db_id.clone()),
                page_id: tasks_db_id.clone(),
                block_type: "page".into(),
                rank: rr[0].clone(),
                content: json!({ "title": "完成 Kerno 原生 Rust 引擎", "icon": "📄" }),
                plain_text: "完成 Kerno 原生 Rust 引擎".into(),
                mentions: vec![],
            },
            MutationOp::SetPropertyValue {
                block_id: row1.clone(),
                db_id: tasks_db_id.clone(),
                prop_id: p_status.clone(),
                value: PropertyValueInput::Text("opt_done".into()),
            },
            MutationOp::SetPropertyValue {
                block_id: row1.clone(),
                db_id: tasks_db_id.clone(),
                prop_id: p_priority.clone(),
                value: PropertyValueInput::Number(10.0),
            },
            MutationOp::SetPropertyValue {
                block_id: row1,
                db_id: tasks_db_id.clone(),
                prop_id: p_due.clone(),
                value: PropertyValueInput::Date(DateInput {
                    start_ms: now_ms,
                    end_ms: None,
                }),
            },
            MutationOp::UpsertBlock {
                id: row2.clone(),
                parent_id: Some(tasks_db_id.clone()),
                page_id: tasks_db_id.clone(),
                block_type: "page".into(),
                rank: rr[1].clone(),
                content: json!({ "title": "体验暗黑模式与多视图看板", "icon": "📄" }),
                plain_text: "体验暗黑模式与多视图看板".into(),
                mentions: vec![],
            },
            MutationOp::SetPropertyValue {
                block_id: row2.clone(),
                db_id: tasks_db_id.clone(),
                prop_id: p_status,
                value: PropertyValueInput::Text("opt_doing".into()),
            },
            MutationOp::SetPropertyValue {
                block_id: row2,
                db_id: tasks_db_id,
                prop_id: p_priority,
                value: PropertyValueInput::Number(8.0),
            },
        ],
        false,
    )?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::assets::{gc_assets, save_asset};
    use crate::markdown_io::{
        export_database_directory_to, export_markdown_directory, import_markdown_files,
        sanitize_filename,
    };
    use crate::models::{
        BoardQuerySpec, MarkdownImportAsset, MarkdownImportFile, RelationTargetInput, ViewQuerySpec,
    };
    use crate::mutation_engine::undo_tx;
    use crate::query_compiler::{execute_board_view_query, execute_two_stage_view_query};
    use crate::query_engine::{get_nav_tree, load_page, search_fts};

    fn make_temp_state(seed: bool) -> (AppState, PathBuf) {
        let dir = std::env::temp_dir().join(format!("kerno-rs-test-{}", Uuid::now_v7()));
        let state = open_app_state(&dir, seed).unwrap();
        (state, dir)
    }

    #[test]
    fn fts_cjk_soft_delete_restore_and_cycle_guard() {
        let (state, dir) = make_temp_state(false);
        let p_id = Uuid::now_v7().to_string();
        let b_id = Uuid::now_v7().to_string();
        let old_del = Uuid::now_v7().to_string();
        let sub_id = Uuid::now_v7().to_string();
        let r = generate_n_keys_after(None, 3);

        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops(
                &mut conn,
                &mut clk,
                &[
                    MutationOp::UpsertBlock {
                        id: p_id.clone(),
                        parent_id: None,
                        page_id: p_id.clone(),
                        block_type: "page".into(),
                        rank: r[0].clone(),
                        content: json!({ "title": "周报" }),
                        plain_text: "周报".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: b_id.clone(),
                        parent_id: Some(p_id.clone()),
                        page_id: p_id.clone(),
                        block_type: "paragraph".into(),
                        rank: r[0].clone(),
                        content: json!({}),
                        plain_text: "讨论AI预算与OKR规划".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: old_del.clone(),
                        parent_id: Some(p_id.clone()),
                        page_id: p_id.clone(),
                        block_type: "paragraph".into(),
                        rank: r[1].clone(),
                        content: json!({}),
                        plain_text: "历史废弃草稿".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: sub_id.clone(),
                        parent_id: Some(b_id.clone()),
                        page_id: p_id.clone(),
                        block_type: "page".into(),
                        rank: r[0].clone(),
                        content: json!({ "title": "缩进子页" }),
                        plain_text: "缩进子页".into(),
                        mentions: vec![],
                    },
                ],
                false,
            )
            .unwrap();

            // 1~2 字中文与 2 字母英文命中
            assert!(search_fts(&conn, "AI", 10).unwrap().iter().any(|h| h.block_id == b_id));
            assert!(search_fts(&conn, "预算", 10).unwrap().iter().any(|h| h.block_id == b_id));

            // 缩进块内子页在 nav_tree 中通过 nav_parent_id 正确归属 p_id
            let nav = get_nav_tree(&conn).unwrap();
            assert_eq!(
                nav.iter().find(|n| n.id == sub_id).unwrap().nav_parent_id.as_deref(),
                Some(p_id.as_str())
            );

            // 防环校验：禁止把 p_id 移入后代 sub_id
            let err = apply_ops(
                &mut conn,
                &mut clk,
                &[MutationOp::MoveBlock {
                    id: p_id.clone(),
                    new_parent_id: Some(sub_id.clone()),
                    new_page_id: sub_id.clone(),
                    new_rank: r[0].clone(),
                }],
                false,
            );
            assert!(err.is_err());

            // 软删除隔离与精准恢复
            apply_ops(&mut conn, &mut clk, &[MutationOp::SoftDeleteBlock { id: old_del }], false).unwrap();
            apply_ops(&mut conn, &mut clk, &[MutationOp::SoftDeleteBlock { id: p_id.clone() }], false).unwrap();
            assert!(search_fts(&conn, "预算", 10).unwrap().is_empty());

            apply_ops(&mut conn, &mut clk, &[MutationOp::RestoreBlock { id: p_id }], false).unwrap();
            assert!(search_fts(&conn, "预算", 10).unwrap().iter().any(|h| h.block_id == b_id));
            assert!(search_fts(&conn, "废弃", 10).unwrap().is_empty());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn board_orphan_fallback_relation_undo_and_asset_gc() {
        let (state, dir) = make_temp_state(false);
        let db_id = Uuid::now_v7().to_string();
        let row1 = Uuid::now_v7().to_string();
        let row2 = Uuid::now_v7().to_string();
        let r = generate_n_keys_after(None, 3);

        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();

            // 存 2 个附件：a1 被引用，a2 是孤儿
            let a1 = save_asset(&state.assets_dir, b"hello-referenced", "png").unwrap();
            let _a2 = save_asset(&state.assets_dir, b"orphan-unused", "png").unwrap();

            apply_ops(
                &mut conn,
                &mut clk,
                &[
                    MutationOp::UpsertBlock {
                        id: db_id.clone(),
                        parent_id: None,
                        page_id: db_id.clone(),
                        block_type: "database".into(),
                        rank: r[0].clone(),
                        content: json!({ "title": "BoardDB" }),
                        plain_text: "BoardDB".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertPropertyDef {
                        id: "p_st".into(),
                        db_id: db_id.clone(),
                        name: "状态".into(),
                        prop_type: "select".into(),
                        config: json!({ "options": [{ "id": "opt_a", "label": "A", "color": "#eee" }] }),
                        rank: r[0].clone(),
                    },
                    MutationOp::UpsertPropertyDef {
                        id: "p_rel".into(),
                        db_id: db_id.clone(),
                        name: "关联".into(),
                        prop_type: "relation".into(),
                        config: json!({ "target_db_id": db_id }),
                        rank: r[1].clone(),
                    },
                    MutationOp::UpsertBlock {
                        id: row1.clone(),
                        parent_id: Some(db_id.clone()),
                        page_id: db_id.clone(),
                        block_type: "page".into(),
                        rank: r[0].clone(),
                        content: json!({ "title": "Card1", "cover": a1.url }),
                        plain_text: "Card1".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: row2.clone(),
                        parent_id: Some(db_id.clone()),
                        page_id: db_id.clone(),
                        block_type: "page".into(),
                        rank: r[1].clone(),
                        content: json!({ "title": "Card2" }),
                        plain_text: "Card2".into(),
                        mentions: vec![],
                    },
                    MutationOp::SetPropertyValue {
                        block_id: row1.clone(),
                        db_id: db_id.clone(),
                        prop_id: "p_st".into(),
                        value: PropertyValueInput::Text("opt_a".into()),
                    },
                    MutationOp::SetPropertyValue {
                        block_id: row2.clone(),
                        db_id: db_id.clone(),
                        prop_id: "p_st".into(),
                        value: PropertyValueInput::Text("opt_deleted".into()),
                    },
                ],
                false,
            )
            .unwrap();

            // 看板孤儿兜底
            let board = execute_board_view_query(
                &conn,
                &BoardQuerySpec {
                    db_id: db_id.clone(),
                    group_prop_id: "p_st".into(),
                    filter: None,
                    sorts: vec![],
                    per_column_limit: Some(30),
                },
            )
            .unwrap();
            assert_eq!(board.columns[0].rows[0].block.id, row1);
            assert_eq!(board.columns[1].rows[0].block.id, row2);

            // Relation + Undo
            let tx = apply_ops(
                &mut conn,
                &mut clk,
                &[MutationOp::SetRelationLinks {
                    source_id: row1.clone(),
                    prop_id: "p_rel".into(),
                    targets: vec![RelationTargetInput {
                        target_id: row2.clone(),
                        rank: r[0].clone(),
                    }],
                }],
                true,
            )
            .unwrap();
            let q1 = execute_two_stage_view_query(
                &conn,
                &ViewQuerySpec {
                    db_id: db_id.clone(),
                    filter: None,
                    sorts: vec![],
                    limit: 20,
                    offset: 0,
                },
            )
            .unwrap();
            assert_eq!(q1.rows[0].properties["p_rel"].relations[0].target_title, "Card2");

            undo_tx(&mut conn, &mut clk, &tx.tx_id).unwrap();
            let q2 = execute_two_stage_view_query(
                &conn,
                &ViewQuerySpec {
                    db_id: db_id.clone(),
                    filter: None,
                    sorts: vec![],
                    limit: 20,
                    offset: 0,
                },
            )
            .unwrap();
            assert!(q2.rows[0]
                .properties
                .get("p_rel")
                .map(|c| c.relations.is_empty())
                .unwrap_or(true));

            // 打开行记录自带 parent_db
            let bundle = load_page(&conn, &row1).unwrap();
            assert_eq!(bundle.parent_db.unwrap().id, db_id);

            // 附件 GC（grace_days = 0 只删孤儿 a2，保留被引用的 a1）
            let gc = gc_assets(&conn, &state.assets_dir, 0).unwrap();
            assert_eq!(gc.scanned, 2);
            assert_eq!(gc.deleted_count, 1);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn markdown_pulldown_cmark_wikilink_and_export_roundtrip() {
        let (state, dir) = make_temp_state(false);
        let tiny_png =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();

            let imp = import_markdown_files(
                &mut conn,
                &mut clk,
                &state.assets_dir,
                &[
                    MarkdownImportFile {
                        path: "知识库.md".into(),
                        content: "# 知识库总览\n\n- [x] 已完成\n".into(),
                    },
                    MarkdownImportFile {
                        path: "知识库/架构.md".into(),
                        content: "# ../../恶意标题\n\n参考 [[知识库总览]] 的设计。\n\n![示意图](../assets/demo.png)\n".into(),
                    },
                ],
                &[MarkdownImportAsset {
                    path: "assets/demo.png".into(),
                    data_base64: tiny_png.into(),
                }],
            )
            .unwrap();

            assert_eq!(imp.imported_pages, 2);
            assert_eq!(imp.resolved_mentions, 1);

            let exp = export_markdown_directory(&conn, &state.assets_dir, &state.exports_dir).unwrap();
            assert_eq!(exp.page_count, 2);
            assert_eq!(exp.asset_count, 1);
            assert!(exp.files.iter().all(|f| !f.contains("..")));
            assert_eq!(sanitize_filename("../../etc/passwd", "x"), "_etc_passwd");

            let child_rel = exp.files.iter().find(|f| f.contains("恶意标题")).unwrap();
            let child_md = fs::read_to_string(Path::new(&exp.export_dir).join(child_rel)).unwrap();
            assert!(child_md.contains("[[知识库总览]]"));
            assert!(child_md.contains("](../assets/"));
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_database_directory_exports_every_row_document_and_index() {
        let (state, dir) = make_temp_state(false);
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            let db_id = Uuid::now_v7().to_string();
            let prop_status = Uuid::now_v7().to_string();
            let row_1 = Uuid::now_v7().to_string();
            let row_2 = Uuid::now_v7().to_string();
            let body_1 = Uuid::now_v7().to_string();

            apply_ops(
                &mut conn,
                &mut clk,
                &[
                    MutationOp::UpsertBlock {
                        id: db_id.clone(),
                        parent_id: None,
                        page_id: db_id.clone(),
                        block_type: "database".into(),
                        rank: "a0".into(),
                        content: json!({ "title": "架构文档库", "icon": "icon:database" }),
                        plain_text: "架构文档库".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertPropertyDef {
                        id: prop_status.clone(),
                        db_id: db_id.clone(),
                        name: "状态".into(),
                        prop_type: "text".into(),
                        rank: "a0".into(),
                        config: json!({}),
                    },
                    MutationOp::UpsertBlock {
                        id: row_1.clone(),
                        parent_id: Some(db_id.clone()),
                        page_id: row_1.clone(),
                        block_type: "page".into(),
                        rank: "a0".into(),
                        content: json!({ "title": "用户识别架构", "icon": "icon:file-text" }),
                        plain_text: "用户识别架构".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: body_1.clone(),
                        parent_id: Some(row_1.clone()),
                        page_id: row_1.clone(),
                        block_type: "paragraph".into(),
                        rank: "a0".into(),
                        content: json!({ "inlineContent": [{ "type": "text", "text": "核心图聚类说明" }] }),
                        plain_text: "核心图聚类说明".into(),
                        mentions: vec![],
                    },
                    MutationOp::SetPropertyValue {
                        block_id: row_1.clone(),
                        db_id: db_id.clone(),
                        prop_id: prop_status.clone(),
                        value: PropertyValueInput::Text("已完成".into()),
                    },
                    MutationOp::UpsertBlock {
                        id: row_2.clone(),
                        parent_id: Some(db_id.clone()),
                        page_id: row_2.clone(),
                        block_type: "page".into(),
                        rank: "a1".into(),
                        content: json!({ "title": "流量识别架构", "icon": "icon:file-text" }),
                        plain_text: "流量识别架构".into(),
                        mentions: vec![],
                    },
                ],
                false,
            )
            .unwrap();

            let exp = export_database_directory_to(&conn, &db_id, &state.assets_dir, &state.exports_dir)
                .unwrap();
            assert_eq!(exp.page_count, 2);
            assert_eq!(exp.database_count, 1);
            let root = Path::new(&exp.export_dir);
            let doc1 = fs::read_to_string(root.join("用户识别架构.md")).unwrap();
            assert!(doc1.contains("状态: \"已完成\""));
            assert!(doc1.contains("核心图聚类说明"));
            assert!(root.join("流量识别架构.md").exists());
            let index_md = fs::read_to_string(root.join("架构文档库.md")).unwrap();
            assert!(index_md.contains("[用户识别架构](./用户识别架构.md)"));
            let index_csv = fs::read_to_string(root.join("架构文档库.csv")).unwrap();
            assert!(index_csv.starts_with('\u{FEFF}'));
            assert!(index_csv.contains("用户识别架构,已完成"));
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn property_type_change_migrates_values_atomically() {
        let (state, dir) = make_temp_state(false);
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            let db_id = Uuid::now_v7().to_string();
            let db_ref = Uuid::now_v7().to_string();
            let row_a = Uuid::now_v7().to_string();
            let row_b = Uuid::now_v7().to_string();
            let ref_1 = Uuid::now_v7().to_string();
            let ranks = generate_n_keys_after(None, 3);

            apply_ops(
                &mut conn,
                &mut clk,
                &[
                    MutationOp::UpsertBlock {
                        id: db_id.clone(),
                        parent_id: None,
                        page_id: db_id.clone(),
                        block_type: "database".into(),
                        rank: ranks[0].clone(),
                        content: json!({ "title": "路线图" }),
                        plain_text: "路线图".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: db_ref.clone(),
                        parent_id: None,
                        page_id: db_ref.clone(),
                        block_type: "database".into(),
                        rank: ranks[1].clone(),
                        content: json!({ "title": "关联库" }),
                        plain_text: "关联库".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: row_a.clone(),
                        parent_id: Some(db_id.clone()),
                        page_id: db_id.clone(),
                        block_type: "page".into(),
                        rank: ranks[0].clone(),
                        content: json!({ "title": "任务A" }),
                        plain_text: "任务A".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: row_b.clone(),
                        parent_id: Some(db_id.clone()),
                        page_id: db_id.clone(),
                        block_type: "page".into(),
                        rank: ranks[1].clone(),
                        content: json!({ "title": "任务B" }),
                        plain_text: "任务B".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: ref_1.clone(),
                        parent_id: Some(db_ref.clone()),
                        page_id: db_ref.clone(),
                        block_type: "page".into(),
                        rank: ranks[0].clone(),
                        content: json!({ "title": "核心模块" }),
                        plain_text: "核心模块".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertPropertyDef {
                        id: "p_prio".into(),
                        db_id: db_id.clone(),
                        name: "优先级".into(),
                        prop_type: "number".into(),
                        config: json!({}),
                        rank: ranks[0].clone(),
                    },
                    MutationOp::UpsertPropertyDef {
                        id: "p_rel".into(),
                        db_id: db_id.clone(),
                        name: "关联".into(),
                        prop_type: "relation".into(),
                        config: json!({ "target_db_id": db_ref }),
                        rank: ranks[1].clone(),
                    },
                    MutationOp::SetPropertyValue {
                        block_id: row_a.clone(),
                        db_id: db_id.clone(),
                        prop_id: "p_prio".into(),
                        value: PropertyValueInput::Number(1.0),
                    },
                    MutationOp::SetPropertyValue {
                        block_id: row_b.clone(),
                        db_id: db_id.clone(),
                        prop_id: "p_prio".into(),
                        value: PropertyValueInput::Number(2.0),
                    },
                    MutationOp::SetRelationLinks {
                        source_id: row_a.clone(),
                        prop_id: "p_rel".into(),
                        targets: vec![RelationTargetInput {
                            target_id: ref_1.clone(),
                            rank: ranks[0].clone(),
                        }],
                    },
                ],
                false,
            )
            .unwrap();

            // 1. number -> select：自动生成 "1" / "2" 选项并迁移到 val_text
            apply_ops(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertPropertyDef {
                    id: "p_prio".into(),
                    db_id: db_id.clone(),
                    name: "优先级".into(),
                    prop_type: "select".into(),
                    config: json!({ "options": [] }),
                    rank: ranks[0].clone(),
                }],
                false,
            )
            .unwrap();

            let q1 = execute_two_stage_view_query(
                &conn,
                &ViewQuerySpec {
                    db_id: db_id.clone(),
                    filter: None,
                    sorts: vec![],
                    limit: 20,
                    offset: 0,
                },
            )
            .unwrap();
            let p_def = q1.property_defs.iter().find(|p| p.id == "p_prio").unwrap();
            assert_eq!(p_def.prop_type, "select");
            let opts = p_def.config["options"].as_array().unwrap();
            assert_eq!(opts.len(), 2);
            let opt1_id = opts
                .iter()
                .find(|o| o["label"] == "1")
                .unwrap()["id"]
                .as_str()
                .unwrap()
                .to_string();
            let row_a_cell = q1
                .rows
                .iter()
                .find(|r| r.block.id == row_a)
                .unwrap()
                .properties
                .get("p_prio")
                .unwrap();
            assert_eq!(row_a_cell.text.as_deref(), Some(opt1_id.as_str()));
            assert_eq!(row_a_cell.num, None);

            // 2. select -> multi_select -> text -> number（非法数字清空）
            apply_ops(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertPropertyDef {
                    id: "p_prio".into(),
                    db_id: db_id.clone(),
                    name: "优先级".into(),
                    prop_type: "multi_select".into(),
                    config: p_def.config.clone(),
                    rank: ranks[0].clone(),
                }],
                false,
            )
            .unwrap();
            let q2 = execute_two_stage_view_query(
                &conn,
                &ViewQuerySpec {
                    db_id: db_id.clone(),
                    filter: None,
                    sorts: vec![],
                    limit: 20,
                    offset: 0,
                },
            )
            .unwrap();
            assert_eq!(
                q2.rows
                    .iter()
                    .find(|r| r.block.id == row_a)
                    .unwrap()
                    .properties
                    .get("p_prio")
                    .unwrap()
                    .multi,
                vec![opt1_id.clone()]
            );

            apply_ops(
                &mut conn,
                &mut clk,
                &[
                    MutationOp::UpsertPropertyDef {
                        id: "p_prio".into(),
                        db_id: db_id.clone(),
                        name: "优先级".into(),
                        prop_type: "text".into(),
                        config: json!({}),
                        rank: ranks[0].clone(),
                    },
                    MutationOp::SetPropertyValue {
                        block_id: row_b.clone(),
                        db_id: db_id.clone(),
                        prop_id: "p_prio".into(),
                        value: PropertyValueInput::Text("非数字".into()),
                    },
                    MutationOp::UpsertPropertyDef {
                        id: "p_prio".into(),
                        db_id: db_id.clone(),
                        name: "优先级".into(),
                        prop_type: "number".into(),
                        config: json!({}),
                        rank: ranks[0].clone(),
                    },
                ],
                false,
            )
            .unwrap();
            let q3 = execute_two_stage_view_query(
                &conn,
                &ViewQuerySpec {
                    db_id: db_id.clone(),
                    filter: None,
                    sorts: vec![],
                    limit: 20,
                    offset: 0,
                },
            )
            .unwrap();
            assert_eq!(
                q3.rows
                    .iter()
                    .find(|r| r.block.id == row_a)
                    .unwrap()
                    .properties
                    .get("p_prio")
                    .unwrap()
                    .num,
                Some(1.0)
            );
            assert!(
                !q3.rows
                    .iter()
                    .find(|r| r.block.id == row_b)
                    .unwrap()
                    .properties
                    .contains_key("p_prio")
            );

            // 3. relation -> text：保留关联标题并清空 block_links
            apply_ops(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertPropertyDef {
                    id: "p_rel".into(),
                    db_id: db_id.clone(),
                    name: "关联".into(),
                    prop_type: "text".into(),
                    config: json!({}),
                    rank: ranks[1].clone(),
                }],
                false,
            )
            .unwrap();
            let q4 = execute_two_stage_view_query(
                &conn,
                &ViewQuerySpec {
                    db_id: db_id.clone(),
                    filter: None,
                    sorts: vec![],
                    limit: 20,
                    offset: 0,
                },
            )
            .unwrap();
            assert_eq!(
                q4.rows
                    .iter()
                    .find(|r| r.block.id == row_a)
                    .unwrap()
                    .properties
                    .get("p_rel")
                    .unwrap()
                    .text
                    .as_deref(),
                Some("核心模块")
            );
            let leftover: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM block_links WHERE link_type = 'relation' AND prop_id = 'p_rel'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(leftover, 0);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn markdown_table_roundtrip_and_undo_tx_double_undo_protection() {
        let (state, dir) = make_temp_state(false);
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();

            // 1. 测试纯 Markdown 表格与混合正文解析 + 回渲染
            let page_id = Uuid::now_v7().to_string();
            let tx_create = apply_ops(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: page_id.clone(),
                    parent_id: None,
                    page_id: page_id.clone(),
                    block_type: "page".into(),
                    rank: "a0".into(),
                    content: json!({ "title": "Old", "icon": "icon:file-text" }),
                    plain_text: "Old".into(),
                    mentions: vec![],
                }],
                true,
            )
            .unwrap();
            assert!(!tx_create.tx_id.is_empty());

            let table_md = "| 字段 | 说明 |\n| --- | --- |\n| 延迟 | **< 10ms** |\n| 引擎 | `SQLite` |\n";
            let table_ops = crate::markdown_io::parse_markdown_to_block_ops(
                &conn, &page_id, &page_id, table_md, None,
            )
            .unwrap();
            assert_eq!(table_ops.len(), 1);
            apply_ops(&mut conn, &mut clk, &table_ops, true).unwrap();

            let bundle = crate::query_engine::load_page(&conn, &page_id).unwrap();
            let rendered = crate::markdown_io::render_page_to_markdown(&conn, &bundle).unwrap();
            assert!(rendered.contains("| 字段 | 说明 |"));
            assert!(rendered.contains("| 延迟 | **< 10ms** |"));
            assert!(rendered.contains("| 引擎 | `SQLite` |"));

            // 2. 测试普通 undo_tx：Old -> Edit -> 撤销 -> My new title -> 再次撤销同一 tx 必须被拒绝
            let tx_edit = apply_ops(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: page_id.clone(),
                    parent_id: None,
                    page_id: page_id.clone(),
                    block_type: "page".into(),
                    rank: "a0".into(),
                    content: json!({ "title": "Edit", "icon": "icon:file-text" }),
                    plain_text: "Edit".into(),
                    mentions: vec![],
                }],
                true,
            )
            .unwrap();
            undo_tx(&mut conn, &mut clk, &tx_edit.tx_id).unwrap();
            let after_first_undo: String = conn
                .query_row(
                    "SELECT plain_text FROM blocks WHERE id = ?1",
                    rusqlite::params![page_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(after_first_undo, "Old");

            // 手动改为 My new title
            let tx_new = apply_ops(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: page_id.clone(),
                    parent_id: None,
                    page_id: page_id.clone(),
                    block_type: "page".into(),
                    rank: "a0".into(),
                    content: json!({ "title": "My new title", "icon": "icon:file-text" }),
                    plain_text: "My new title".into(),
                    mentions: vec![],
                }],
                true,
            )
            .unwrap();
            // 重复撤销旧 tx_edit 必须拒绝，标题保持 My new title
            assert!(undo_tx(&mut conn, &mut clk, &tx_edit.tx_id).is_err());
            let still_new: String = conn
                .query_row(
                    "SELECT plain_text FROM blocks WHERE id = ?1",
                    rusqlite::params![page_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(still_new, "My new title");

            // 3. 测试正常连续撤销：My new title -> V2 -> V3 -> undo(V3) -> undo(V2) -> undo(My new title)
            let tx_v2 = apply_ops(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: page_id.clone(),
                    parent_id: None,
                    page_id: page_id.clone(),
                    block_type: "page".into(),
                    rank: "a0".into(),
                    content: json!({ "title": "V2", "icon": "icon:file-text" }),
                    plain_text: "V2".into(),
                    mentions: vec![],
                }],
                true,
            )
            .unwrap();
            let tx_v3 = apply_ops(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: page_id.clone(),
                    parent_id: None,
                    page_id: page_id.clone(),
                    block_type: "page".into(),
                    rank: "a0".into(),
                    content: json!({ "title": "V3", "icon": "icon:file-text" }),
                    plain_text: "V3".into(),
                    mentions: vec![],
                }],
                true,
            )
            .unwrap();
            // 跳级直接撤销过期的 tx_v2 必须被拒绝
            assert!(undo_tx(&mut conn, &mut clk, &tx_v2.tx_id).is_err());
            // 先撤 V3 再撤 V2 必须成功
            undo_tx(&mut conn, &mut clk, &tx_v3.tx_id).unwrap();
            undo_tx(&mut conn, &mut clk, &tx_v2.tx_id).unwrap();
            undo_tx(&mut conn, &mut clk, &tx_new.tx_id).unwrap();
            let restored_old: String = conn
                .query_row(
                    "SELECT plain_text FROM blocks WHERE id = ?1",
                    rusqlite::params![page_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(restored_old, "Old");
            // 撤销不存在的事务必须报错
            assert!(undo_tx(&mut conn, &mut clk, "tx_nonexistent_999").is_err());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn full_json_backup_restore_to_empty_workspace_and_workspace_md_row_bodies() {
        let (src_state, src_dir) = make_temp_state(false);
        let (dst_state, dst_dir) = make_temp_state(false);

        let db_id = Uuid::now_v7().to_string();
        let ref_db_id = Uuid::now_v7().to_string();
        let prop_budget = Uuid::now_v7().to_string();
        let prop_rel = Uuid::now_v7().to_string();
        let view_board = Uuid::now_v7().to_string();
        let row_main = Uuid::now_v7().to_string();
        let row_ref = Uuid::now_v7().to_string();
        let row_body = Uuid::now_v7().to_string();
        let img_blk = Uuid::now_v7().to_string();

        // 写入一个真实附件
        let asset_bytes = b"fake-png-binary-payload-12345";
        fs::write(src_state.assets_dir.join("arch.png"), asset_bytes).unwrap();

        let backup_json = {
            let mut conn = src_state.write_conn.lock().unwrap();
            let mut clk = src_state.clock.lock().unwrap();
            apply_ops(
                &mut conn,
                &mut clk,
                &[
                    MutationOp::UpsertBlock {
                        id: db_id.clone(),
                        parent_id: None,
                        page_id: db_id.clone(),
                        block_type: "database".into(),
                        rank: "a0".into(),
                        content: json!({ "title": "项目台账", "icon": "icon:database" }),
                        plain_text: "项目台账".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: ref_db_id.clone(),
                        parent_id: None,
                        page_id: ref_db_id.clone(),
                        block_type: "database".into(),
                        rank: "a1".into(),
                        content: json!({ "title": "客户库", "icon": "icon:database" }),
                        plain_text: "客户库".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertPropertyDef {
                        id: prop_budget.clone(),
                        db_id: db_id.clone(),
                        name: "预算".into(),
                        prop_type: "number".into(),
                        rank: "a0".into(),
                        config: json!({}),
                    },
                    MutationOp::UpsertPropertyDef {
                        id: prop_rel.clone(),
                        db_id: db_id.clone(),
                        name: "关联客户".into(),
                        prop_type: "relation".into(),
                        rank: "a1".into(),
                        config: json!({ "target_db_id": ref_db_id }),
                    },
                    MutationOp::UpsertView {
                        id: view_board.clone(),
                        db_id: db_id.clone(),
                        name: "看板视图".into(),
                        view_type: "board".into(),
                        rank: "a0".into(),
                        config: json!({ "group_prop_id": prop_budget }),
                    },
                    MutationOp::UpsertBlock {
                        id: row_ref.clone(),
                        parent_id: Some(ref_db_id.clone()),
                        page_id: row_ref.clone(),
                        block_type: "page".into(),
                        rank: "a0".into(),
                        content: json!({ "title": "重点客户Alpha", "icon": "icon:file-text" }),
                        plain_text: "重点客户Alpha".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: row_main.clone(),
                        parent_id: Some(db_id.clone()),
                        page_id: row_main.clone(),
                        block_type: "page".into(),
                        rank: "a0".into(),
                        content: json!({ "title": "核心交付项", "icon": "icon:file-text" }),
                        plain_text: "核心交付项".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: row_body.clone(),
                        parent_id: Some(row_main.clone()),
                        page_id: row_main.clone(),
                        block_type: "paragraph".into(),
                        rank: "a0".into(),
                        content: json!({ "inlineContent": [{ "type": "text", "text": "独立行正文详述XYZ" }] }),
                        plain_text: "独立行正文详述XYZ".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: img_blk.clone(),
                        parent_id: Some(row_main.clone()),
                        page_id: row_main.clone(),
                        block_type: "image".into(),
                        rank: "a1".into(),
                        content: json!({ "props": { "url": "/api/assets/arch.png", "caption": "架构图" } }),
                        plain_text: "架构图".into(),
                        mentions: vec![],
                    },
                    MutationOp::SetPropertyValue {
                        block_id: row_main.clone(),
                        db_id: db_id.clone(),
                        prop_id: prop_budget.clone(),
                        value: PropertyValueInput::Number(42000.0),
                    },
                    MutationOp::SetRelationLinks {
                        source_id: row_main.clone(),
                        prop_id: prop_rel.clone(),
                        targets: vec![RelationTargetInput {
                            target_id: row_ref.clone(),
                            rank: "a0".into(),
                        }],
                    },
                ],
                true,
            )
            .unwrap();

            // 校验工作区 Markdown 导出同样保留数据库行正文与附件
            let md_exp =
                export_markdown_directory(&conn, &src_state.assets_dir, &src_state.exports_dir)
                    .unwrap();
            let row_doc_path = Path::new(&md_exp.export_dir)
                .join("项目台账")
                .join("核心交付项.md");
            assert!(row_doc_path.exists());
            let row_doc_md = fs::read_to_string(&row_doc_path).unwrap();
            assert!(row_doc_md.contains("独立行正文详述XYZ"));
            assert!(row_doc_md.contains("预算: \"42000\""));
            assert!(md_exp.asset_count >= 1);

            crate::query_engine::export_workspace_json(&conn, Some(&src_state.assets_dir)).unwrap()
        };

        // 在全新空工作区恢复并逐项比对
        {
            let mut dst_conn = dst_state.write_conn.lock().unwrap();
            let restored = crate::query_engine::restore_workspace_json(
                &mut dst_conn,
                &dst_state.assets_dir,
                &backup_json,
            )
            .unwrap();
            assert!(restored["blocks"].as_u64().unwrap() >= 6);
            assert_eq!(restored["property_defs"].as_u64().unwrap(), 2);
            assert_eq!(restored["property_values"].as_u64().unwrap(), 1);
            assert_eq!(restored["database_views"].as_u64().unwrap(), 1);
            assert_eq!(restored["block_links"].as_u64().unwrap(), 1);
            assert_eq!(restored["assets"].as_u64().unwrap(), 1);

            let q = execute_two_stage_view_query(
                &dst_conn,
                &ViewQuerySpec {
                    db_id: db_id.clone(),
                    filter: None,
                    sorts: vec![],
                    limit: 50,
                    offset: 0,
                },
            )
            .unwrap();
            assert_eq!(q.property_defs.len(), 2);
            assert_eq!(q.views.len(), 1);
            assert_eq!(q.views[0].name, "看板视图");
            assert_eq!(q.rows.len(), 1);
            assert_eq!(
                q.rows[0].properties.get(&prop_budget).unwrap().num,
                Some(42000.0)
            );
            assert_eq!(
                q.rows[0].properties.get(&prop_rel).unwrap().relations[0].target_title,
                "重点客户Alpha"
            );

            let bundle = crate::query_engine::load_page(&dst_conn, &row_main).unwrap();
            assert!(bundle.blocks.iter().any(|b| b.plain_text.contains("独立行正文详述XYZ")));
            assert_eq!(
                crate::query_engine::search_fts(&dst_conn, "独立行正文详述XYZ", 10)
                    .unwrap()
                    .len(),
                1
            );
            assert_eq!(
                fs::read(dst_state.assets_dir.join("arch.png")).unwrap(),
                asset_bytes
            );
        }

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn large_database_export_does_not_truncate_at_10000_rows() {
        let (state, dir) = make_temp_state(false);
        {
            let mut conn = state.write_conn.lock().unwrap();
            let db_id = Uuid::now_v7().to_string();
            let now = chrono::Utc::now().timestamp_millis();
            let tx = conn.transaction().unwrap();
            tx.execute(
                "INSERT INTO blocks (id, parent_id, page_id, type, rank, content, plain_text, created_at, updated_at, hlc)
                 VALUES (?1, NULL, ?1, 'database', 'a0', '{\"title\":\"超大型表\"}', '超大型表', ?2, ?2, 'h0')",
                rusqlite::params![db_id, now],
            )
            .unwrap();
            {
                let mut ins = tx
                    .prepare(
                        "INSERT INTO blocks (id, parent_id, page_id, type, rank, content, plain_text, created_at, updated_at, hlc)
                         VALUES (?1, ?2, ?1, 'page', ?3, ?4, ?5, ?6, ?6, 'h1')",
                    )
                    .unwrap();
                for i in 0..10_001usize {
                    let rid = format!("r_{:05}", i);
                    let rk = format!("r{:05}", i);
                    let title = format!("记录{:05}", i);
                    let content = format!("{{\"title\":\"{}\"}}", title);
                    ins.execute(rusqlite::params![rid, db_id, rk, content, title, now])
                        .unwrap();
                }
            }
            tx.commit().unwrap();

            let exp = export_database_directory_to(
                &conn,
                &db_id,
                &state.assets_dir,
                &state.exports_dir,
            )
            .unwrap();
            assert_eq!(exp.page_count, 10_001);
            let csv = fs::read_to_string(Path::new(&exp.export_dir).join("超大型表.csv")).unwrap();
            let data_rows = csv.lines().count().saturating_sub(1);
            assert_eq!(data_rows, 10_001);
            assert!(csv.contains("记录10000"));
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn markdown_import_preserves_tables_links_and_details_toggle_titles() {
        let (state, dir) = make_temp_state(false);
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            let sample_md = "# 富文本导入回归\n\n访问 [Kerno 官网](https://kerno.example.com/docs) 查看说明。\n\n<details><summary>展开架构细节</summary>\n\n折叠内部正文内容\n\n</details>\n\n| 模块 | 状态 |\n| --- | --- |\n| 引擎 | 就绪 |\n";
            let imp = import_markdown_files(
                &mut conn,
                &mut clk,
                &state.assets_dir,
                &[MarkdownImportFile {
                    path: "rich.md".into(),
                    content: sample_md.into(),
                }],
                &[],
            )
            .unwrap();
            assert_eq!(imp.imported_pages, 1);
            assert!(imp.imported_blocks >= 4);

            let nav = crate::query_engine::get_nav_tree(&conn).unwrap();
            let page_id = &nav[0].id;
            let bundle = crate::query_engine::load_page(&conn, page_id).unwrap();
            assert!(bundle.blocks.iter().any(|b| b.block_type == "table"));
            assert!(bundle
                .blocks
                .iter()
                .any(|b| b.block_type == "toggle" && b.plain_text == "展开架构细节"));

            let rendered = crate::markdown_io::render_page_to_markdown(&conn, &bundle).unwrap();
            assert!(rendered.contains("[Kerno 官网](https://kerno.example.com/docs)"));
            assert!(rendered.contains("展开架构细节"));
            assert!(rendered.contains("折叠内部正文内容"));
            assert!(rendered.contains("| 模块 | 状态 |"));
            assert!(rendered.contains("| 引擎 | 就绪 |"));
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn chinese_phrase_search_ranks_exact_and_contiguous_before_loose_and_filters_type_before_limit() {
        let (state, dir) = make_temp_state(false);
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();

            let titles = ["构架", "架构", "架构师", "全员架构", "架子与结构"];
            let mut page_ids = Vec::new();
            let mut ops = Vec::new();
            for (idx, t) in titles.iter().enumerate() {
                let id = Uuid::now_v7().to_string();
                page_ids.push((id.clone(), *t));
                ops.push(MutationOp::UpsertBlock {
                    id: id.clone(),
                    parent_id: None,
                    page_id: id,
                    block_type: "page".into(),
                    rank: format!("a{}", idx),
                    content: json!({ "title": t, "icon": "icon:file-text" }),
                    plain_text: (*t).into(),
                    mentions: vec![],
                });
            }
            // 再加 5 个正文块包含精确短语「目标关键词」，以及 1 个页面标题包含「目标关键词」，验证 --type page --limit 1 不会返回空
            let target_page = Uuid::now_v7().to_string();
            ops.push(MutationOp::UpsertBlock {
                id: target_page.clone(),
                parent_id: None,
                page_id: target_page.clone(),
                block_type: "page".into(),
                rank: "z0".into(),
                content: json!({ "title": "目标关键词页", "icon": "icon:file-text" }),
                plain_text: "目标关键词页".into(),
                mentions: vec![],
            });
            for i in 0..5usize {
                ops.push(MutationOp::UpsertBlock {
                    id: Uuid::now_v7().to_string(),
                    parent_id: Some(target_page.clone()),
                    page_id: target_page.clone(),
                    block_type: "paragraph".into(),
                    rank: format!("b{}", i),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "目标关键词 目标关键词" }] }),
                    plain_text: "目标关键词 目标关键词".into(),
                    mentions: vec![],
                });
            }
            apply_ops(&mut conn, &mut clk, &ops, false).unwrap();

            let hits = crate::query_engine::search_fts(&conn, "架构", 10).unwrap();
            let ranked_titles: Vec<String> = hits.iter().map(|h| h.page_title.clone()).collect();
            assert_eq!(ranked_titles.len(), 5);
            assert_eq!(ranked_titles[0], "架构");
            assert_eq!(ranked_titles[1], "架构师");
            assert_eq!(ranked_titles[2], "全员架构");
            assert!(ranked_titles[3..].contains(&"构架".to_string()));
            assert!(ranked_titles[3..].contains(&"架子与结构".to_string()));

            // 类型过滤必须先于 LIMIT 生效：limit=1 时仍必须返回目标页面而不是空数组
            let page_only =
                crate::query_engine::search_fts_filtered(&conn, "目标关键词", 1, "page").unwrap();
            assert_eq!(page_only.len(), 1);
            assert_eq!(page_only[0].block_id, target_page);
            assert_eq!(page_only[0].block_type, "page");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_restore_rejects_bad_payload_or_asset_failure_without_overwriting_existing_workspace() {
        let (src_state, src_dir) = make_temp_state(false);
        let (dst_state, dst_dir) = make_temp_state(false);
        {
            // 1. 源库：包含 1 个已引用小附件 + 1 个超 20 MiB（21 MiB）但 <= 50 MiB 的合法附件 + 1 个缺失附件引用
            let mut src_conn = src_state.write_conn.lock().unwrap();
            let mut src_clk = src_state.clock.lock().unwrap();
            fs::write(src_state.assets_dir.join("small.bin"), vec![7u8; 512]).unwrap();
            fs::write(src_state.assets_dir.join("large21m.bin"), vec![9u8; 21 * 1024 * 1024])
                .unwrap();

            let p_id = Uuid::now_v7().to_string();
            let img1 = Uuid::now_v7().to_string();
            let img2 = Uuid::now_v7().to_string();
            let img_missing = Uuid::now_v7().to_string();
            apply_ops(
                &mut src_conn,
                &mut src_clk,
                &[
                    MutationOp::UpsertBlock {
                        id: p_id.clone(),
                        parent_id: None,
                        page_id: p_id.clone(),
                        block_type: "page".into(),
                        rank: "a0".into(),
                        content: json!({ "title": "BACKUP" }),
                        plain_text: "BACKUP".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: img1,
                        parent_id: Some(p_id.clone()),
                        page_id: p_id.clone(),
                        block_type: "image".into(),
                        rank: "a1".into(),
                        content: json!({ "props": { "url": "/api/assets/small.bin" } }),
                        plain_text: String::new(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: img2,
                        parent_id: Some(p_id.clone()),
                        page_id: p_id.clone(),
                        block_type: "image".into(),
                        rank: "a2".into(),
                        content: json!({ "props": { "url": "/api/assets/large21m.bin" } }),
                        plain_text: String::new(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: img_missing,
                        parent_id: Some(p_id.clone()),
                        page_id: p_id.clone(),
                        block_type: "image".into(),
                        rank: "a3".into(),
                        content: json!({ "props": { "url": "/api/assets/ghost.bin" } }),
                        plain_text: String::new(),
                        mentions: vec![],
                    },
                ],
                false,
            )
            .unwrap();

            let backup =
                crate::query_engine::export_workspace_json(&src_conn, Some(&src_state.assets_dir))
                    .unwrap();
            let exported_assets = backup["json_backup"]["assets"].as_array().unwrap();
            assert_eq!(exported_assets.len(), 2, "21 MiB asset must be included up to 50 MiB cap");
            let missing_assets = backup["scope"]["missing_assets"].as_array().unwrap();
            assert_eq!(missing_assets.len(), 1);
            assert_eq!(missing_assets[0]["filename"], "ghost.bin");

            // 2. 目标库：已有页面 EXISTING 与原附件
            let mut dst_conn = dst_state.write_conn.lock().unwrap();
            let mut dst_clk = dst_state.clock.lock().unwrap();
            let existing_id = Uuid::now_v7().to_string();
            apply_ops(
                &mut dst_conn,
                &mut dst_clk,
                &[MutationOp::UpsertBlock {
                    id: existing_id.clone(),
                    parent_id: None,
                    page_id: existing_id.clone(),
                    block_type: "page".into(),
                    rank: "a0".into(),
                    content: json!({ "title": "EXISTING" }),
                    plain_text: "EXISTING".into(),
                    mentions: vec![],
                }],
                false,
            )
            .unwrap();

            // 2a. 未知版本 + 空 blocks 不得清空非空目标库
            let unknown_ver = json!({ "schema_version": 99, "blocks": [] });
            assert!(crate::query_engine::restore_workspace_json(
                &mut dst_conn,
                &dst_state.assets_dir,
                &unknown_ver
            )
            .is_err());
            let still_existing = crate::query_engine::load_page(&dst_conn, &existing_id).unwrap();
            assert_eq!(still_existing.page.plain_text, "EXISTING");

            // 2a-2. 含 missing_assets（缺附件）的不完整备份默认必须拒绝覆盖
            assert!(crate::query_engine::restore_workspace_json(
                &mut dst_conn,
                &dst_state.assets_dir,
                &backup
            )
            .is_err());
            assert_eq!(
                crate::query_engine::load_page(&dst_conn, &existing_id)
                    .unwrap()
                    .page
                    .plain_text,
                "EXISTING"
            );

            // 2a-3. 仅含 id 的畸形块对象必须拒绝覆盖
            let malformed_block = json!({
                "schema_version": 2,
                "blocks": [{ "id": "stub-only-id" }],
                "property_defs": [],
                "property_values": [],
                "database_views": [],
                "block_links": [],
                "assets": []
            });
            assert!(crate::query_engine::restore_workspace_json(
                &mut dst_conn,
                &dst_state.assets_dir,
                &malformed_block
            )
            .is_err());
            assert_eq!(
                crate::query_engine::load_page(&dst_conn, &existing_id)
                    .unwrap()
                    .page
                    .plain_text,
                "EXISTING"
            );

            // 构造一份完整无缺失附件的备份，用于测试后续损坏 Base64、SHA-256 篡改和附件目录不可写回滚
            let mut clean_backup = backup.clone();
            clean_backup["scope"]["missing_assets_count"] = json!(0);
            clean_backup["scope"]["missing_assets"] = json!([]);
            clean_backup["json_backup"]["missing_assets"] = json!([]);
            clean_backup["json_backup"]["blocks"]
                .as_array_mut()
                .unwrap()
                .retain(|b| !b["content"].to_string().contains("ghost.bin"));

            // 2b. 损坏 Base64 附件必须报错并回滚，绝不静默跳过
            let mut bad_b64 = clean_backup.clone();
            bad_b64["json_backup"]["assets"][0]["data_base64"] = json!("!!!not-base64!!!");
            assert!(crate::query_engine::restore_workspace_json(
                &mut dst_conn,
                &dst_state.assets_dir,
                &bad_b64
            )
            .is_err());
            assert_eq!(
                crate::query_engine::load_page(&dst_conn, &existing_id)
                    .unwrap()
                    .page
                    .plain_text,
                "EXISTING"
            );

            // 2b-2. 原生 SHA-256 命名附件被篡改内容（合法 Base64 但摘要不匹配）必须拒绝并保留原库
            let mut tampered_sha = clean_backup.clone();
            let fake_sha_name = format!("{}.png", "a".repeat(64));
            tampered_sha["json_backup"]["assets"]
                .as_array_mut()
                .unwrap()
                .push(json!({
                    "filename": fake_sha_name,
                    "data_base64": "AQ=="
                }));
            assert!(crate::query_engine::restore_workspace_json(
                &mut dst_conn,
                &dst_state.assets_dir,
                &tampered_sha
            )
            .is_err());
            assert_eq!(
                crate::query_engine::load_page(&dst_conn, &existing_id)
                    .unwrap()
                    .page
                    .plain_text,
                "EXISTING"
            );

            // 2c. 附件目标路径不可用（用普通文件阻断目录创建）时，数据库事务必须回滚，原页面仍为 EXISTING
            let blocked_assets = dst_dir.join("blocked_assets_file");
            fs::write(&blocked_assets, b"not a directory").unwrap();
            assert!(crate::query_engine::restore_workspace_json(
                &mut dst_conn,
                &blocked_assets,
                &clean_backup
            )
            .is_err());
            let after_blocked = crate::query_engine::load_page(&dst_conn, &existing_id).unwrap();
            assert_eq!(after_blocked.page.plain_text, "EXISTING");
        }
        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn restore_resets_history_boundary_so_pre_restore_undo_is_blocked_while_post_restore_undo_works() {
        let (state, dir) = make_temp_state(false);
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();

            let pid = Uuid::now_v7().to_string();
            apply_ops(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: pid.clone(),
                    parent_id: None,
                    page_id: pid.clone(),
                    block_type: "page".into(),
                    rank: "a0".into(),
                    content: json!({ "title": "BACKUP" }),
                    plain_text: "BACKUP".into(),
                    mentions: vec![],
                }],
                true,
            )
            .unwrap();

            let backup =
                crate::query_engine::export_workspace_json(&conn, Some(&state.assets_dir)).unwrap();

            // 恢复前连续改名 LATER-1 -> LATER-2
            apply_ops(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: pid.clone(),
                    parent_id: None,
                    page_id: pid.clone(),
                    block_type: "page".into(),
                    rank: "a0".into(),
                    content: json!({ "title": "LATER-1" }),
                    plain_text: "LATER-1".into(),
                    mentions: vec![],
                }],
                true,
            )
            .unwrap();
            let tx_later2 = apply_ops(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: pid.clone(),
                    parent_id: None,
                    page_id: pid.clone(),
                    block_type: "page".into(),
                    rank: "a0".into(),
                    content: json!({ "title": "LATER-2" }),
                    plain_text: "LATER-2".into(),
                    mentions: vec![],
                }],
                true,
            )
            .unwrap();

            // 覆盖恢复回 BACKUP
            crate::query_engine::restore_workspace_json(&mut conn, &state.assets_dir, &backup)
                .unwrap();
            assert_eq!(
                crate::query_engine::load_page(&conn, &pid).unwrap().page.plain_text,
                "BACKUP"
            );

            // 恢复前的事务 tx_later2 绝对不可再撤销
            assert!(undo_tx(&mut conn, &mut clk, &tx_later2.tx_id).is_err());
            assert_eq!(
                crate::query_engine::load_page(&conn, &pid).unwrap().page.plain_text,
                "BACKUP"
            );

            // 恢复后新建的操作仍可正常撤销
            let tx_post = apply_ops(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: pid.clone(),
                    parent_id: None,
                    page_id: pid.clone(),
                    block_type: "page".into(),
                    rank: "a0".into(),
                    content: json!({ "title": "POST-RESTORE" }),
                    plain_text: "POST-RESTORE".into(),
                    mentions: vec![],
                }],
                true,
            )
            .unwrap();
            assert_eq!(
                crate::query_engine::load_page(&conn, &pid).unwrap().page.plain_text,
                "POST-RESTORE"
            );
            undo_tx(&mut conn, &mut clk, &tx_post.tx_id).unwrap();
            assert_eq!(
                crate::query_engine::load_page(&conn, &pid).unwrap().page.plain_text,
                "BACKUP"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn workspace_markdown_export_preserves_normal_page_tables_and_closed_toggles() {
        let (state, dir) = make_temp_state(false);
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            let md = "# 水果价格页\n\n| Fruit | Price |\n| --- | --- |\n| Kiwi | 2345 |\n\n<details><summary>更多详情</summary>\n\n折叠内文本\n\n</details>\n";
            import_markdown_files(
                &mut conn,
                &mut clk,
                &state.assets_dir,
                &[MarkdownImportFile {
                    path: "fruit.md".into(),
                    content: md.into(),
                }],
                &[],
            )
            .unwrap();

            let exp = crate::markdown_io::export_markdown_directory(
                &conn,
                &state.assets_dir,
                &state.exports_dir,
            )
            .unwrap();
            assert_eq!(exp.page_count, 1);
            let exported_md =
                fs::read_to_string(Path::new(&exp.export_dir).join(&exp.files[0])).unwrap();
            assert!(exported_md.contains("| Fruit | Price |"));
            assert!(exported_md.contains("| Kiwi | 2345 |"));
            assert!(exported_md.contains("<details><summary>更多详情</summary>"));
            assert!(exported_md.contains("</details>"));
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn board_view_single_column_loads_beyond_200_cards() {
        let (state, dir) = make_temp_state(false);
        {
            let mut conn = state.write_conn.lock().unwrap();
            let db_id = Uuid::now_v7().to_string();
            let prop_id = "p_status".to_string();
            let now = chrono::Utc::now().timestamp_millis();
            let tx = conn.transaction().unwrap();
            tx.execute(
                "INSERT INTO blocks (id, parent_id, page_id, type, rank, content, plain_text, created_at, updated_at, hlc)
                 VALUES (?1, NULL, ?1, 'database', 'a0', '{\"title\":\"看板201\"}', '看板201', ?2, ?2, 'h0')",
                rusqlite::params![db_id, now],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO property_defs (id, db_id, name, prop_type, config, rank, updated_at, hlc)
                 VALUES (?1, ?2, '状态', 'select', '{\"options\":[{\"id\":\"todo\",\"label\":\"待办\",\"color\":\"#eee\"}]}', 'a0', ?3, 'h0')",
                rusqlite::params![prop_id, db_id, now],
            )
            .unwrap();
            {
                let mut ins_blk = tx
                    .prepare(
                        "INSERT INTO blocks (id, parent_id, page_id, type, rank, content, plain_text, created_at, updated_at, hlc)
                         VALUES (?1, ?2, ?1, 'page', ?3, ?4, ?5, ?6, ?6, 'h1')",
                    )
                    .unwrap();
                let mut ins_val = tx
                    .prepare(
                        "INSERT INTO property_values (block_id, db_id, prop_id, item_key, val_text, val_num, val_date_end, hlc)
                         VALUES (?1, ?2, ?3, '', 'todo', NULL, NULL, 'h1')",
                    )
                    .unwrap();
                for i in 0..201usize {
                    let rid = format!("card_{:03}", i);
                    let rk = format!("r{:03}", i);
                    let title = format!("卡片{:03}", i);
                    let content = format!("{{\"title\":\"{}\"}}", title);
                    ins_blk
                        .execute(rusqlite::params![rid, db_id, rk, content, title, now])
                        .unwrap();
                    ins_val
                        .execute(rusqlite::params![rid, db_id, prop_id])
                        .unwrap();
                }
            }
            tx.commit().unwrap();

            let res = crate::query_compiler::execute_board_view_query(
                &conn,
                &crate::models::BoardQuerySpec {
                    db_id: db_id.clone(),
                    group_prop_id: prop_id,
                    filter: None,
                    sorts: vec![],
                    per_column_limit: Some(210),
                },
            )
            .unwrap();
            assert_eq!(res.columns[0].total, 201);
            assert_eq!(res.columns[0].rows.len(), 201);
            assert_eq!(res.columns[0].rows[200].block.plain_text, "卡片200");
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
