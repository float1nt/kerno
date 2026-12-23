pub mod commands;
pub mod format;
pub mod prop_codec;

use clap::{Parser, Subcommand};
use std::path::PathBuf;

use crate::cli::commands::{
    cmd_db_add, cmd_db_create, cmd_db_query, cmd_db_schema, cmd_db_update, cmd_delete,
    cmd_export_json, cmd_export_md, cmd_info, cmd_page_append, cmd_page_create, cmd_page_get,
    cmd_page_update, cmd_search, cmd_trash_list, cmd_trash_restore, cmd_tree, cmd_undo,
    read_markdown_input,
};
use crate::cli::prop_codec::{CliError, CliResult};
use crate::db::open_cli_state;

/// 显式白名单：判断命令行调用是否应进入无头 CLI（避免 macOS Finder 注入 -psn_* 等参数误触发）
pub fn is_cli_invocation(args: &[String]) -> bool {
    let Some(first) = args.get(1).map(|s| s.as_str()) else {
        return false;
    };
    matches!(
        first,
        "info"
            | "tree"
            | "search"
            | "page"
            | "db"
            | "delete"
            | "trash"
            | "undo"
            | "export"
            | "help"
            | "--help"
            | "-h"
            | "--version"
            | "-V"
            | "--data-dir"
            | "--json"
            | "--read-only"
            | "--init"
    ) || first.starts_with("--data-dir=")
}

#[derive(Parser, Debug)]
#[command(
    name = "kerno",
    version,
    about = "Kerno — Local-First Notion Workspace CLI (SQLite WAL + FTS5)"
)]
pub struct Cli {
    /// 指定工作区数据目录（包含 workspace.db）
    #[arg(long, global = true)]
    pub data_dir: Option<PathBuf>,

    /// 输出机器可读 JSON 到 stdout
    #[arg(long, global = true)]
    pub json: bool,

    /// 严格只读模式（SQLite READ_ONLY + 禁用所有写命令）
    #[arg(long, global = true)]
    pub read_only: bool,

    /// 若目标目录不存在 workspace.db，允许初始化空工作区
    #[arg(long, global = true)]
    pub init: bool,

    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand, Debug)]
pub enum Command {
    /// 查看当前工作区路径与数据统计
    Info,

    /// 列出工作区导航树（页面、子页面、数据库）
    Tree {
        /// 隐藏数据库节点，仅列出页面
        #[arg(long)]
        no_db: bool,
    },

    /// 全文检索（CJK Bigram FTS5）
    Search {
        /// 检索关键词
        #[arg(allow_hyphen_values = true)]
        query: String,
        /// 最大返回条数（默认 20，上限 200）
        #[arg(long, default_value_t = 20)]
        limit: usize,
        /// 类型过滤：all | page | database | block
        #[arg(long = "type", default_value = "all")]
        filter_type: String,
    },

    /// 页面读写操作
    Page {
        #[command(subcommand)]
        action: PageAction,
    },

    /// 结构化数据库查询与记录操作
    Db {
        #[command(subcommand)]
        action: DbAction,
    },

    /// 软删除页面、数据库或块到回收站（绝不物理销毁）
    Delete {
        /// 目标块/页面/数据库 ID
        id: String,
    },

    /// 回收站查询与恢复
    Trash {
        #[command(subcommand)]
        action: TrashAction,
    },

    /// 按 tx_id 原子撤销写事务
    Undo {
        /// 写操作返回的事务 ID
        tx_id: String,
    },

    /// 导出工作区为 Markdown 目录树或 JSON 备份
    Export {
        #[command(subcommand)]
        format: ExportFormat,
    },
}

#[derive(Subcommand, Debug)]
pub enum PageAction {
    /// 读取页面（Markdown + Frontmatter + 反链 + 数据库行属性）
    Get {
        id: String,
        /// 在 --json 模式下附带原始 blocks 数组
        #[arg(long)]
        raw_blocks: bool,
    },
    /// 新建页面或子页面（支持 Markdown 与 [[双链]]）
    Create {
        #[arg(long)]
        title: String,
        #[arg(long)]
        parent: Option<String>,
        #[arg(long)]
        icon: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        body: Option<String>,
        #[arg(long)]
        file: Option<PathBuf>,
        #[arg(long)]
        stdin: bool,
    },
    /// 向页面末尾安全追加 Markdown 块（不修改已有块与子页面）
    Append {
        id: String,
        #[arg(long, allow_hyphen_values = true)]
        body: Option<String>,
        #[arg(long)]
        file: Option<PathBuf>,
        #[arg(long)]
        stdin: bool,
    },
    /// 更新页面标题/图标，或替换正文（强制保留子页面与内嵌数据库）
    Update {
        id: String,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        icon: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        body: Option<String>,
        #[arg(long)]
        file: Option<PathBuf>,
        #[arg(long)]
        stdin: bool,
    },
}

#[derive(Subcommand, Debug)]
pub enum DbAction {
    /// 创建新结构化数据库（支持自定义字段 Schema JSON 与默认表格视图）
    Create {
        #[arg(long)]
        title: String,
        #[arg(long)]
        icon: Option<String>,
        /// 父页面 ID（省略则在工作区根创建）
        #[arg(long)]
        parent: Option<String>,
        /// 自定义字段 Schema JSON 数组，如 '[{"name":"模块域","type":"select","options":["加密流量","用户识别"]}]'
        #[arg(long)]
        schema_json: Option<String>,
    },
    /// 查看数据库 Schema（字段、选项、Relation 与视图）
    Schema { db_id: String },
    /// 查询数据库记录（支持 --view、--where、--sort、--filter-json）
    Query {
        db_id: String,
        /// 按视图 ID 或名称继承过滤与排序
        #[arg(long)]
        view: Option<String>,
        /// 过滤表达式（可重复，AND 叠加），如 "状态=进行中"、"截止日期>=2026-12-01"、"$title~架构"
        #[arg(long = "where", allow_hyphen_values = true)]
        where_exprs: Vec<String>,
        /// 原生 FilterNode JSON（与 --where 做 AND 叠加）
        #[arg(long)]
        filter_json: Option<String>,
        /// 排序规则（可重复），格式 "字段名:asc|desc" 或 "$updated_at:desc"
        #[arg(long = "sort", allow_hyphen_values = true)]
        sort_exprs: Vec<String>,
        /// 最大返回条数（默认 50，上限 1000）
        #[arg(long, default_value_t = 50)]
        limit: usize,
        #[arg(long, default_value_t = 0)]
        offset: usize,
    },
    /// 向数据库插入新记录
    Add {
        db_id: String,
        #[arg(long)]
        title: String,
        #[arg(long)]
        icon: Option<String>,
        /// 设置字段值（可重复），格式 "字段名=值"
        #[arg(long = "set", allow_hyphen_values = true)]
        sets: Vec<String>,
        /// 批量设置字段值 JSON 对象，如 '{"状态":"进行中","标签":["工作"]}'
        #[arg(long)]
        props_json: Option<String>,
        /// 可选行页面正文 Markdown
        #[arg(long, allow_hyphen_values = true)]
        body: Option<String>,
        #[arg(long)]
        file: Option<PathBuf>,
        #[arg(long)]
        stdin: bool,
    },
    /// 更新已有数据库记录的标题/图标/属性
    Update {
        row_id: String,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        icon: Option<String>,
        #[arg(long = "set", allow_hyphen_values = true)]
        sets: Vec<String>,
        /// 清空指定字段值（可重复）
        #[arg(long = "unset")]
        unsets: Vec<String>,
        #[arg(long)]
        props_json: Option<String>,
    },
}

#[derive(Subcommand, Debug)]
pub enum TrashAction {
    /// 列出回收站条目
    List,
    /// 从回收站恢复指定条目
    Restore { id: String },
}

#[derive(Subcommand, Debug)]
pub enum ExportFormat {
    /// 导出为带双链与 CSV 的真实 Markdown 目录树
    Md {
        /// 目标导出根目录（默认 <data_dir>/exports）
        #[arg(long)]
        out: Option<PathBuf>,
    },
    /// 输出全量 JSON 结构化备份到 stdout
    Json,
}

pub fn default_cli_data_dir() -> PathBuf {
    if let Ok(env_dir) = std::env::var("KERNO_DATA_DIR") {
        if !env_dir.trim().is_empty() {
            return PathBuf::from(env_dir);
        }
    }
    if cfg!(debug_assertions) {
        return PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .map(|p| p.join("data"))
            .unwrap_or_else(|| PathBuf::from("data"));
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join("com.kerno.workspace");
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return PathBuf::from(appdata).join("com.kerno.workspace");
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            if !xdg.trim().is_empty() {
                return PathBuf::from(xdg).join("com.kerno.workspace");
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join(".local")
                .join("share")
                .join("com.kerno.workspace");
        }
    }
    PathBuf::from("data")
}

pub fn execute_cli(cli: Cli) -> CliResult<String> {
    let data_dir = cli.data_dir.unwrap_or_else(default_cli_data_dir);
    let mut state = open_cli_state(&data_dir, cli.read_only, cli.init)
        .map_err(|e| CliError::runtime(e.to_string()))?;

    match cli.command {
        Command::Info => cmd_info(&state, cli.json),
        Command::Tree { no_db } => cmd_tree(&state, !no_db, cli.json),
        Command::Search {
            query,
            limit,
            filter_type,
        } => cmd_search(&state, &query, limit, &filter_type, cli.json),
        Command::Page { action } => match action {
            PageAction::Get { id, raw_blocks } => cmd_page_get(&state, &id, raw_blocks, cli.json),
            PageAction::Create {
                title,
                parent,
                icon,
                body,
                file,
                stdin,
            } => {
                let md = read_markdown_input(body, file, stdin)?;
                cmd_page_create(
                    &mut state,
                    &title,
                    parent.as_deref(),
                    icon.as_deref(),
                    md.as_deref(),
                    cli.json,
                )
            }
            PageAction::Append {
                id,
                body,
                file,
                stdin,
            } => {
                let md = read_markdown_input(body, file, stdin)?.ok_or_else(|| {
                    CliError::usage("Provide markdown via --body, --file, or --stdin.")
                })?;
                cmd_page_append(&mut state, &id, &md, cli.json)
            }
            PageAction::Update {
                id,
                title,
                icon,
                body,
                file,
                stdin,
            } => {
                let md = read_markdown_input(body, file, stdin)?;
                cmd_page_update(
                    &mut state,
                    &id,
                    title.as_deref(),
                    icon.as_deref(),
                    md.as_deref(),
                    cli.json,
                )
            }
        },
        Command::Db { action } => match action {
            DbAction::Create {
                title,
                icon,
                parent,
                schema_json,
            } => cmd_db_create(
                &mut state,
                &title,
                icon.as_deref(),
                parent.as_deref(),
                schema_json.as_deref(),
                cli.json,
            ),
            DbAction::Schema { db_id } => cmd_db_schema(&state, &db_id, cli.json),
            DbAction::Query {
                db_id,
                view,
                where_exprs,
                filter_json,
                sort_exprs,
                limit,
                offset,
            } => cmd_db_query(
                &state,
                &db_id,
                view.as_deref(),
                &where_exprs,
                filter_json.as_deref(),
                &sort_exprs,
                limit,
                offset,
                cli.json,
            ),
            DbAction::Add {
                db_id,
                title,
                icon,
                sets,
                props_json,
                body,
                file,
                stdin,
            } => {
                let md = read_markdown_input(body, file, stdin)?;
                cmd_db_add(
                    &mut state,
                    &db_id,
                    &title,
                    icon.as_deref(),
                    &sets,
                    props_json.as_deref(),
                    md.as_deref(),
                    cli.json,
                )
            }
            DbAction::Update {
                row_id,
                title,
                icon,
                sets,
                unsets,
                props_json,
            } => cmd_db_update(
                &mut state,
                &row_id,
                title.as_deref(),
                icon.as_deref(),
                &sets,
                &unsets,
                props_json.as_deref(),
                cli.json,
            ),
        },
        Command::Delete { id } => cmd_delete(&mut state, &id, cli.json),
        Command::Trash { action } => match action {
            TrashAction::List => cmd_trash_list(&state, cli.json),
            TrashAction::Restore { id } => cmd_trash_restore(&mut state, &id, cli.json),
        },
        Command::Undo { tx_id } => cmd_undo(&mut state, &tx_id, cli.json),
        Command::Export { format } => match format {
            ExportFormat::Md { out } => cmd_export_md(&state, out, cli.json),
            ExportFormat::Json => cmd_export_json(&state),
        },
    }
}

/// CLI 进程主入口：严格分离 stdout（数据）与 stderr（报错），返回标准退出码
pub fn run_from_args(args: &[String]) -> i32 {
    match Cli::try_parse_from(args) {
        Ok(cli) => match execute_cli(cli) {
            Ok(out) => {
                if !out.is_empty() {
                    println!("{}", out);
                }
                0
            }
            Err(err) => {
                eprintln!("Error: {}", err.message);
                err.code
            }
        },
        Err(clap_err) => {
            let code = clap_err.exit_code();
            let _ = clap_err.print();
            code
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_app_state;
    use crate::models::MutationOp;
    use crate::mutation_engine::apply_ops;
    use serde_json::{json, Value};
    use uuid::Uuid;

    fn run_cli_in(dir: &PathBuf, extra: &[&str]) -> CliResult<String> {
        let mut argv = vec![
            "kerno".to_string(),
            "--data-dir".to_string(),
            dir.to_string_lossy().to_string(),
        ];
        for s in extra {
            argv.push((*s).to_string());
        }
        let parsed = Cli::try_parse_from(argv).map_err(|e| CliError::usage(e.to_string()))?;
        execute_cli(parsed)
    }

    #[test]
    fn cli_end_to_end_page_protection_db_query_undo_and_readonly() {
        let tmp = std::env::temp_dir().join(format!("kerno-cli-test-{}", Uuid::now_v7()));
        let app = open_app_state(&tmp, true).expect("open seeded workspace");
        drop(app);

        // 1. tree --json
        let tree_out = run_cli_in(&tmp, &["tree", "--json"]).expect("tree");
        let tree_val: Value = serde_json::from_str(&tree_out).unwrap();
        let items = tree_val["items"].as_array().unwrap();
        let db_id = items
            .iter()
            .find(|i| i["type"] == "database")
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        let welcome_title = items
            .iter()
            .find(|i| i["type"] == "page")
            .unwrap()["title"]
            .as_str()
            .unwrap()
            .to_string();

        // 2. page create with [[wikilink]] and hyphen markdown list
        let create_out = run_cli_in(
            &tmp,
            &[
                "page",
                "create",
                "--title",
                "CLI 测试页",
                "--body",
                &format!("- [ ] 关联 [[{}]]\n- 第二条", welcome_title),
                "--json",
            ],
        )
        .expect("page create");
        let created: Value = serde_json::from_str(&create_out).unwrap();
        let page_id = created["page_id"].as_str().unwrap().to_string();
        assert_eq!(created["block_count"].as_u64().unwrap(), 2);

        // 3. Nested sub-page inside a bullet container, then page update MUST hoist & preserve it (P0-1)
        let nested_sub_id = Uuid::now_v7().to_string();
        {
            let mut st = open_cli_state(&tmp, false, false).unwrap();
            let first_bullet: String = st
                .conn
                .query_row(
                    "SELECT id FROM blocks WHERE parent_id = ?1 ORDER BY rank ASC LIMIT 1",
                    [&page_id],
                    |r| r.get(0),
                )
                .unwrap();
            let clk = st.clock.as_mut().unwrap();
            apply_ops(
                &mut st.conn,
                clk,
                &[MutationOp::UpsertBlock {
                    id: nested_sub_id.clone(),
                    parent_id: Some(first_bullet),
                    page_id: page_id.clone(),
                    block_type: "page".to_string(),
                    rank: "a0".to_string(),
                    content: json!({ "title": "重要嵌套子页", "icon": "📌" }),
                    plain_text: "重要嵌套子页".to_string(),
                    mentions: vec![],
                }],
                true,
            )
            .unwrap();
        }

        let upd_out = run_cli_in(
            &tmp,
            &[
                "page",
                "update",
                &page_id,
                "--body",
                "- 全新重写内容",
                "--json",
            ],
        )
        .expect("page update");
        let upd_val: Value = serde_json::from_str(&upd_out).unwrap();
        let upd_tx = upd_val["tx_id"].as_str().unwrap().to_string();
        assert_eq!(upd_val["preserved_children"].as_array().unwrap().len(), 1);
        assert_eq!(upd_val["preserved_children"][0]["hoisted"], Value::Bool(true));

        // Verify nested sub-page is STILL alive and hoisted
        let sub_get = run_cli_in(&tmp, &["page", "get", &nested_sub_id, "--json"]).expect("sub alive");
        let sub_val: Value = serde_json::from_str(&sub_get).unwrap();
        assert_eq!(sub_val["parent_id"].as_str().unwrap(), page_id);

        // Undo the page update -> sub-page restored back to original parent, old body restored!
        run_cli_in(&tmp, &["undo", &upd_tx, "--json"]).expect("undo page update");
        let restored_page = run_cli_in(&tmp, &["page", "get", &page_id, "--json"]).expect("get restored");
        assert!(restored_page.contains("第二条"));

        // 4. db add + db query --where + db update
        let add_out = run_cli_in(
            &tmp,
            &[
                "db",
                "add",
                &db_id,
                "--title",
                "CLI 自动任务",
                "--set",
                "状态=进行中",
                "--set",
                "截止日期=2026-12-25",
                "--json",
            ],
        )
        .expect("db add");
        let row_id = serde_json::from_str::<Value>(&add_out).unwrap()["row_id"]
            .as_str()
            .unwrap()
            .to_string();

        let q_out = run_cli_in(
            &tmp,
            &[
                "db",
                "query",
                &db_id,
                "--where",
                "状态=进行中",
                "--where",
                "截止日期=2026-12-25",
                "--where",
                "$title~自动任务",
                "--json",
            ],
        )
        .expect("db query");
        let q_val: Value = serde_json::from_str(&q_out).unwrap();
        assert_eq!(q_val["count"].as_u64().unwrap(), 1);
        assert_eq!(q_val["rows"][0]["id"].as_str().unwrap(), row_id);

        // Invalid select option -> exit code 2 with valid options hint
        let bad_opt = run_cli_in(
            &tmp,
            &["db", "update", &row_id, "--set", "状态=不存在的状态"],
        )
        .unwrap_err();
        assert_eq!(bad_opt.code, 2);
        assert!(bad_opt.message.contains("进行中"));

        // 5. Invalid tx_id undo -> exit code 3 with db path hint
        let bad_undo = run_cli_in(&tmp, &["undo", "nonexistent-tx"]).unwrap_err();
        assert_eq!(bad_undo.code, 3);
        assert!(bad_undo.message.contains("workspace.db"));

        // 6. --read-only allows reads and rejects writes with exit code 2
        run_cli_in(&tmp, &["--read-only", "tree"]).expect("readonly tree");
        let ro_err = run_cli_in(
            &tmp,
            &["--read-only", "page", "create", "--title", "should fail"],
        )
        .unwrap_err();
        assert_eq!(ro_err.code, 2);

        // 7. Cross-process HLC monotonicity check
        {
            let app_state = open_app_state(&tmp, false).unwrap();
            let mut cli_state = open_cli_state(&tmp, false, false).unwrap();
            let mut w = app_state.write_conn.lock().unwrap();
            let mut app_clk = app_state.clock.lock().unwrap();
            let r1 = apply_ops(
                &mut w,
                &mut app_clk,
                &[MutationOp::UpsertBlock {
                    id: Uuid::now_v7().to_string(),
                    parent_id: None,
                    page_id: Uuid::now_v7().to_string(),
                    block_type: "page".to_string(),
                    rank: "z1".to_string(),
                    content: json!({ "title": "A" }),
                    plain_text: "A".to_string(),
                    mentions: vec![],
                }],
                true,
            )
            .unwrap();
            drop(w);
            let cli_clk = cli_state.clock.as_mut().unwrap();
            let r2 = apply_ops(
                &mut cli_state.conn,
                cli_clk,
                &[MutationOp::UpsertBlock {
                    id: Uuid::now_v7().to_string(),
                    parent_id: None,
                    page_id: Uuid::now_v7().to_string(),
                    block_type: "page".to_string(),
                    rank: "z2".to_string(),
                    content: json!({ "title": "B" }),
                    plain_text: "B".to_string(),
                    mentions: vec![],
                }],
                true,
            )
            .unwrap();
            assert!(r2.hlc > r1.hlc, "CLI HLC {} must be > App HLC {}", r2.hlc, r1.hlc);
        }

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
