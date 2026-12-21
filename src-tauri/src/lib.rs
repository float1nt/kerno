mod assets;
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

use std::path::PathBuf;
use tauri::{http::Response, Manager};

use crate::assets::read_asset_bytes;
use crate::db::{open_app_state, AppState};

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
    // 生产打包版使用 macOS 标准 ~/Library/Application Support/com.kerno.app/
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("data"))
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
            commands::export_markdown_directory,
            commands::import_markdown_files,
            commands::get_workspace_info,
            commands::gc_assets,
            commands::upload_asset,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Kerno Tauri application");
}
