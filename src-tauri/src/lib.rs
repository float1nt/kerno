#[path = "agent/mod.rs"]
mod agent_runner;
mod assets;
pub mod cli;
mod commands;
mod db;
mod fts;
mod hlc;
mod markdown_io;
mod models;
mod mutation_engine;
mod query_compiler;
mod query_engine;
mod rank;

use rusqlite::params;
use serde_json::Value;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::time::Duration;
use tauri::{http::Response, Emitter, Manager};

use crate::assets::read_asset_bytes;
use crate::db::{open_app_state, query_max_op_seq, AppState};
use crate::models::ExternalChangePayload;

fn resolve_data_dir(app: &tauri::App) -> PathBuf {
    if let Ok(env_dir) = std::env::var("KERNO_DATA_DIR") {
        if !env_dir.trim().is_empty() {
            return PathBuf::from(env_dir);
        }
    }
    // 开发态（tauri dev）直接复用当前项目 data/workspace.db，与 Web 版无缝共享
    if cfg!(debug_assertions) {
        let dev_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .map(|p| p.join("data"))
            .unwrap_or_else(|| PathBuf::from("data"));
        return dev_dir;
    }
    // 生产打包版按系统标准目录落盘（与 CLI default_cli_data_dir 保持三端一致）：
    // - macOS:   ~/Library/Application Support/com.kerno.workspace/
    // - Windows: %APPDATA%\com.kerno.workspace\
    // - Linux:   $XDG_DATA_HOME/com.kerno.workspace/ (~/.local/share/com.kerno.workspace/)
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("data"))
}

/// 轻量后台监听 SQLite PRAGMA data_version：仅在外部进程（如 kerno CLI）提交写事务时
/// 精准聚合受影响的 page_id / db_id 并向前端推送 kerno://external-change 事件。
fn spawn_external_change_watcher(app_handle: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut last_data_version: i64 = 0;
        let mut last_seen_seq: i64 = {
            let state = app_handle.state::<AppState>();
            let init_seq = state
                .read_conn
                .lock()
                .ok()
                .and_then(|c| {
                    last_data_version = c
                        .query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0))
                        .unwrap_or(0);
                    query_max_op_seq(&c).ok()
                })
                .unwrap_or(0);
            init_seq
        };

        loop {
            std::thread::sleep(Duration::from_millis(1500));
            let state = app_handle.state::<AppState>();
            let Ok(conn) = state.read_conn.lock() else {
                continue;
            };

            let dv: i64 = match conn.query_row("PRAGMA data_version", [], |r| r.get(0)) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if dv == last_data_version {
                continue;
            }
            last_data_version = dv;

            let (max_seq, delta_count): (i64, i64) = match conn.query_row(
                "SELECT COALESCE(MAX(seq), 0), COUNT(*) FROM op_log WHERE seq > ?1",
                params![last_seen_seq],
                |r| Ok((r.get(0)?, r.get(1)?)),
            ) {
                Ok(v) => v,
                Err(_) => continue,
            };

            if max_seq <= last_seen_seq || delta_count == 0 {
                continue;
            }

            let local_seq = state.last_local_op_seq.load(Ordering::SeqCst);
            if max_seq <= local_seq {
                last_seen_seq = max_seq;
                continue;
            }

            if delta_count > 200 {
                last_seen_seq = max_seq;
                drop(conn);
                let _ = app_handle.emit(
                    "kerno://external-change",
                    ExternalChangePayload {
                        max_seq,
                        full_reload: true,
                        affected_page_ids: vec![],
                        affected_db_ids: vec![],
                    },
                );
                continue;
            }

            let mut affected_pages: HashSet<String> = HashSet::new();
            let mut affected_dbs: HashSet<String> = HashSet::new();

            if let Ok(mut stmt) = conn.prepare(
                "SELECT o.entity_type, o.entity_id, o.payload, b.page_id, b.parent_id, b.type, p.type
                 FROM op_log o
                 LEFT JOIN blocks b ON b.id = o.entity_id
                 LEFT JOIN blocks p ON p.id = b.parent_id
                 WHERE o.seq > ?1
                 ORDER BY o.seq ASC",
            ) {
                if let Ok(rows) = stmt.query_map(params![last_seen_seq], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, Option<String>>(5)?,
                        r.get::<_, Option<String>>(6)?,
                    ))
                }) {
                    for item in rows.flatten() {
                        let (etype, eid, payload_str, b_page_id, b_parent_id, b_type, p_type) =
                            item;
                        if let Some(pid) = b_page_id {
                            affected_pages.insert(pid);
                        }
                        if etype == "block" {
                            affected_pages.insert(eid.clone());
                            if b_type.as_deref() == Some("database") {
                                affected_dbs.insert(eid.clone());
                            }
                            if p_type.as_deref() == Some("database") {
                                if let Some(ref dbid) = b_parent_id {
                                    affected_dbs.insert(dbid.clone());
                                }
                            }
                        }
                        if let Ok(val) = serde_json::from_str::<Value>(&payload_str) {
                            if let Some(dbid) = val.get("db_id").and_then(|v| v.as_str()) {
                                affected_dbs.insert(dbid.to_string());
                            }
                            if let Some(pgid) = val.get("page_id").and_then(|v| v.as_str()) {
                                affected_pages.insert(pgid.to_string());
                            }
                            if let Some(bid) = val.get("block_id").and_then(|v| v.as_str()) {
                                affected_pages.insert(bid.to_string());
                            }
                            if let Some(sid) = val.get("source_id").and_then(|v| v.as_str()) {
                                affected_pages.insert(sid.to_string());
                            }
                        }
                    }
                }
            }

            last_seen_seq = max_seq;
            drop(conn);

            let _ = app_handle.emit(
                "kerno://external-change",
                ExternalChangePayload {
                    max_seq,
                    full_reload: false,
                    affected_page_ids: affected_pages.into_iter().collect(),
                    affected_db_ids: affected_dbs.into_iter().collect(),
                },
            );
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .register_uri_scheme_protocol("notion-asset", |ctx, request| {
            let path = request.uri().path().trim_start_matches('/');
            let state = ctx.app_handle().state::<AppState>();
            match read_asset_bytes(&state.assets_dir, path) {
                Ok((bytes, mime)) => Response::builder()
                    .status(200)
                    .header("Content-Type", mime)
                    .header("Cache-Control", "public, max-age=31536000, immutable")
                    .body(bytes)
                    .unwrap(),
                Err(_) => Response::builder()
                    .status(404)
                    .body(b"Asset not found".to_vec())
                    .unwrap(),
            }
        })
        .setup(|app| {
            let data_dir = resolve_data_dir(app);
            let state = open_app_state(&data_dir, true)?;
            app.manage(state);
            app.manage(agent_runner::AgentManager::new());
            spawn_external_change_watcher(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_nav_tree,
            commands::load_page,
            commands::apply_ops,
            commands::undo_tx,
            commands::query_database_view,
            commands::query_board_view,
            commands::get_database_row_options,
            commands::search_blocks,
            commands::get_trash,
            commands::export_workspace_json,
            commands::restore_workspace_json,
            commands::save_text_export,
            commands::export_markdown_directory,
            commands::export_database_markdown,
            commands::import_markdown_files,
            commands::get_workspace_info,
            commands::get_cli_info,
            commands::gc_assets,
            commands::upload_asset,
            commands::detect_agent_providers,
            commands::probe_agent_provider,
            commands::get_agent_api_keys_status,
            commands::save_agent_api_key,
            commands::start_agent_run,
            commands::cancel_agent_run,
            commands::undo_agent_run,
            commands::insert_agent_draft,
            commands::list_agent_threads,
            commands::load_agent_thread,
            commands::save_agent_thread_snapshot,
            commands::delete_agent_thread,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Kerno Tauri application");
}
