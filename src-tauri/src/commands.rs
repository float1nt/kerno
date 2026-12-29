use rusqlite::OptionalExtension;
use serde_json::Value;
use tauri::{ipc::InvokeBody, State};

use crate::agent_runner::{
    append_markdown_draft, delete_agent_thread as delete_thread_impl,
    detect_agent_providers as detect_providers_impl,
    get_agent_api_keys_status as get_api_keys_impl, list_agent_threads as list_threads_impl,
    load_agent_thread as load_thread_impl, probe_agent_provider as probe_provider_impl,
    save_agent_api_key as save_api_key_impl,
    save_agent_thread_snapshot as save_thread_snapshot_impl, spawn_agent_run, undo_agent_run_txs,
    AgentManager,
};
use crate::assets::{gc_assets as run_gc_assets, get_workspace_info as query_workspace_info, save_asset};
use crate::db::AppState;
use crate::markdown_io::{
    export_database_directory_to as run_export_db_md_to, export_markdown_directory as run_export_md,
    import_markdown_files as run_import_md, resolve_user_downloads_dir,
};
use crate::models::{
    AgentApiKeyStatus, AgentProbeResult, AgentProviderInfo, AgentRunRecord, AgentRunRequest,
    AgentThreadDetail, AgentThreadSummary, ApplyOpsResult, BoardQueryResult, BoardQuerySpec,
    CliInfo, DatabaseRowOption, GcAssetsResult, InsertDraftResult, MarkdownExportResult,
    MarkdownImportAsset, MarkdownImportFile, MarkdownImportResult, MutationOp, NavItem, PageBundle,
    SearchHit, TrashItem, UndoAgentRunResult, UploadAssetResult, ViewQueryResult, ViewQuerySpec,
    WorkspaceInfo,
};
use crate::mutation_engine::{apply_ops as exec_apply_ops, undo_tx as exec_undo_tx};
use crate::query_compiler::{execute_board_view_query, execute_two_stage_view_query};
use crate::query_engine::{
    export_workspace_json as run_export_json, get_database_row_options as query_db_options,
    get_nav_tree as query_nav_tree, get_trash as query_trash, load_page as query_load_page,
    restore_workspace_json as run_restore_json, search_fts,
};

#[tauri::command]
pub fn get_nav_tree(state: State<'_, AppState>) -> Result<Vec<NavItem>, String> {
    let conn = state.read_conn.lock().map_err(|e| e.to_string())?;
    query_nav_tree(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn load_page(state: State<'_, AppState>, page_id: String) -> Result<PageBundle, String> {
    let conn = state.read_conn.lock().map_err(|e| e.to_string())?;
    query_load_page(&conn, &page_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn apply_ops(
    state: State<'_, AppState>,
    ops: Vec<MutationOp>,
    record_undo: Option<bool>,
) -> Result<ApplyOpsResult, String> {
    let mut conn = state.write_conn.lock().map_err(|e| e.to_string())?;
    let mut clk = state.clock.lock().map_err(|e| e.to_string())?;
    let res = exec_apply_ops(&mut conn, &mut clk, &ops, record_undo.unwrap_or(true))
        .map_err(|e| e.to_string())?;
    state.record_local_op_seq(&conn);
    Ok(res)
}

#[tauri::command]
pub fn undo_tx(state: State<'_, AppState>, tx_id: String) -> Result<ApplyOpsResult, String> {
    let mut conn = state.write_conn.lock().map_err(|e| e.to_string())?;
    let mut clk = state.clock.lock().map_err(|e| e.to_string())?;
    let res = exec_undo_tx(&mut conn, &mut clk, &tx_id).map_err(|e| e.to_string())?;
    state.record_local_op_seq(&conn);
    Ok(res)
}

#[tauri::command]
pub fn query_database_view(
    state: State<'_, AppState>,
    spec: ViewQuerySpec,
) -> Result<ViewQueryResult, String> {
    let conn = state.read_conn.lock().map_err(|e| e.to_string())?;
    execute_two_stage_view_query(&conn, &spec).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn query_board_view(
    state: State<'_, AppState>,
    spec: BoardQuerySpec,
) -> Result<BoardQueryResult, String> {
    let conn = state.read_conn.lock().map_err(|e| e.to_string())?;
    execute_board_view_query(&conn, &spec).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_database_row_options(
    state: State<'_, AppState>,
    db_id: String,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<DatabaseRowOption>, String> {
    let conn = state.read_conn.lock().map_err(|e| e.to_string())?;
    query_db_options(&conn, &db_id, query.as_deref().unwrap_or(""), limit.unwrap_or(50))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn search_blocks(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SearchHit>, String> {
    let conn = state.read_conn.lock().map_err(|e| e.to_string())?;
    search_fts(&conn, &query, limit.unwrap_or(30)).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_trash(state: State<'_, AppState>) -> Result<Vec<TrashItem>, String> {
    let conn = state.read_conn.lock().map_err(|e| e.to_string())?;
    query_trash(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn export_workspace_json(state: State<'_, AppState>) -> Result<Value, String> {
    let conn = state.read_conn.lock().map_err(|e| e.to_string())?;
    run_export_json(&conn, Some(&state.assets_dir)).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn restore_workspace_json(
    window: tauri::Window,
    state: State<'_, AppState>,
    agent_manager: State<'_, AgentManager>,
) -> Result<Option<Value>, String> {
    if agent_manager.has_active_runs() {
        return Err("当前有正在运行的 AI 任务，请先停止后再恢复备份".to_string());
    }
    let default_dir = resolve_user_downloads_dir(&state.exports_dir);
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .set_directory(&default_dir)
        .set_title("选择工作区 JSON 备份文件")
        .add_filter("JSON Backup", &["json"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    if agent_manager.has_active_runs() {
        return Err("当前有正在运行的 AI 任务，请先停止后再恢复备份".to_string());
    }
    let raw = std::fs::read_to_string(file.path()).map_err(|e| e.to_string())?;
    let parsed: Value = serde_json::from_str(&raw).map_err(|e| format!("JSON 解析失败: {}", e))?;
    let mut conn = state.write_conn.lock().map_err(|e| e.to_string())?;
    let summary = run_restore_json(&mut conn, &state.assets_dir, &parsed)
        .map_err(|e| e.to_string())?;
    if let Ok(mut clk) = state.clock.lock() {
        if let Ok(Some(last_hlc)) = conn.query_row(
            "SELECT value FROM local_meta WHERE key = 'last_hlc'",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()
        {
            clk.observe(&last_hlc);
        }
    }
    state.record_local_op_seq(&conn);
    Ok(Some(summary))
}

#[tauri::command]
pub async fn save_text_export(
    window: tauri::Window,
    state: State<'_, AppState>,
    default_name: String,
    extension: String,
    content: String,
) -> Result<Option<String>, String> {
    let ext = extension.trim().trim_start_matches('.').to_string();
    let default_dir = resolve_user_downloads_dir(&state.exports_dir);
    let mut dialog = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .set_directory(&default_dir)
        .set_file_name(&default_name);
    if !ext.is_empty() {
        let label = match ext.as_str() {
            "md" | "markdown" => "Markdown",
            "csv" => "CSV",
            "json" => "JSON",
            _ => "File",
        };
        dialog = dialog.add_filter(label, &[ext.as_str()]);
    }
    let Some(handle) = dialog.save_file().await else {
        return Ok(None);
    };
    let path = handle.path().to_path_buf();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, content.as_bytes()).map_err(|e| e.to_string())?;
    Ok(Some(path.to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn export_markdown_directory(
    window: tauri::Window,
    state: State<'_, AppState>,
) -> Result<Option<MarkdownExportResult>, String> {
    let default_dir = resolve_user_downloads_dir(&state.exports_dir);
    let Some(folder) = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .set_directory(&default_dir)
        .set_title("选择导出目录")
        .pick_folder()
        .await
    else {
        return Ok(None);
    };
    let target_dir = folder.path().to_path_buf();
    let conn = state.read_conn.lock().map_err(|e| e.to_string())?;
    let res = run_export_md(&conn, &state.assets_dir, &target_dir).map_err(|e| e.to_string())?;
    reveal_directory_in_os(&res.export_dir);
    Ok(Some(res))
}

#[tauri::command]
pub async fn export_database_markdown(
    window: tauri::Window,
    state: State<'_, AppState>,
    db_id: String,
) -> Result<Option<MarkdownExportResult>, String> {
    let default_dir = resolve_user_downloads_dir(&state.exports_dir);
    let Some(folder) = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .set_directory(&default_dir)
        .set_title("选择导出目录")
        .pick_folder()
        .await
    else {
        return Ok(None);
    };
    let target_dir = folder.path().to_path_buf();
    let conn = state.read_conn.lock().map_err(|e| e.to_string())?;
    let res = run_export_db_md_to(&conn, &db_id, &state.assets_dir, &target_dir)
        .map_err(|e| e.to_string())?;
    reveal_directory_in_os(&res.export_dir);
    Ok(Some(res))
}

fn reveal_directory_in_os(dir: &str) {
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(dir).spawn();
    }
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("explorer").arg(dir).spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = std::process::Command::new("xdg-open").arg(dir).spawn();
    }
}

#[tauri::command]
pub fn import_markdown_files(
    state: State<'_, AppState>,
    files: Vec<MarkdownImportFile>,
    assets: Option<Vec<MarkdownImportAsset>>,
) -> Result<MarkdownImportResult, String> {
    let mut conn = state.write_conn.lock().map_err(|e| e.to_string())?;
    let mut clk = state.clock.lock().map_err(|e| e.to_string())?;
    let res = run_import_md(
        &mut conn,
        &mut clk,
        &state.assets_dir,
        &files,
        assets.as_deref().unwrap_or(&[]),
    )
    .map_err(|e| e.to_string())?;
    state.record_local_op_seq(&conn);
    Ok(res)
}

#[tauri::command]
pub fn get_cli_info(state: State<'_, AppState>) -> Result<CliInfo, String> {
    let current_exe = std::env::current_exe().ok();

    #[cfg(target_os = "windows")]
    let (exe_path, install_cmd) = {
        // Windows 下若同目录存在独立控制台版 kerno-cli.exe，优先指向它以获得完整管道/重定向支持
        let resolved = current_exe
            .as_ref()
            .and_then(|p| {
                let sibling = p.with_file_name("kerno-cli.exe");
                if sibling.exists() {
                    Some(sibling)
                } else {
                    Some(p.clone())
                }
            })
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| r"%LOCALAPPDATA%\Kerno\kerno-cli.exe".to_string());
        let cmd = format!(
            "$bin=\"$env:LOCALAPPDATA\\Kerno\\bin\"; New-Item -ItemType Directory -Force -Path $bin | Out-Null; Set-Content -Path \"$bin\\kerno.cmd\" -Value ('@echo off' + \"`r`n\" + '\"{}\" %*'); $p=[Environment]::GetEnvironmentVariable('Path','User'); if($p -notlike \"*$bin*\"){{[Environment]::SetEnvironmentVariable('Path',\"$p;$bin\",'User')}}",
            resolved
        );
        (resolved, cmd)
    };

    #[cfg(target_os = "macos")]
    let (exe_path, install_cmd) = {
        let resolved = current_exe
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| "/Applications/Kerno.app/Contents/MacOS/kerno".to_string());
        let cmd = format!(
            "mkdir -p ~/.local/bin && ln -sf \"{}\" ~/.local/bin/kerno",
            resolved
        );
        (resolved, cmd)
    };

    #[cfg(all(unix, not(target_os = "macos")))]
    let (exe_path, install_cmd) = {
        let resolved = current_exe
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| "/usr/bin/kerno".to_string());
        let cmd = format!(
            "mkdir -p ~/.local/bin && ln -sf \"{}\" ~/.local/bin/kerno",
            resolved
        );
        (resolved, cmd)
    };

    let data_dir = state.data_dir.to_string_lossy().to_string();
    let db_path = state.db_path.to_string_lossy().to_string();
    Ok(CliInfo {
        executable_path: exe_path,
        data_dir,
        db_path,
        is_dev_mode: cfg!(debug_assertions),
        install_cmd,
    })
}

#[tauri::command]
pub fn get_workspace_info(state: State<'_, AppState>) -> Result<WorkspaceInfo, String> {
    let conn = state.read_conn.lock().map_err(|e| e.to_string())?;
    query_workspace_info(&conn, &state.db_path, &state.assets_dir, &state.device_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn gc_assets(
    state: State<'_, AppState>,
    grace_days: Option<u32>,
) -> Result<GcAssetsResult, String> {
    let conn = state.read_conn.lock().map_err(|e| e.to_string())?;
    run_gc_assets(&conn, &state.assets_dir, grace_days.unwrap_or(7)).map_err(|e| e.to_string())
}

/// Tauri v2 原生二进制 IPC 上传附件（零 JSON 膨胀，通过 x-asset-ext 请求头传递扩展名）
#[tauri::command]
pub fn upload_asset(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<UploadAssetResult, String> {
    let ext = request
        .headers()
        .get("x-asset-ext")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("bin");
    let bytes = match request.body() {
        InvokeBody::Raw(b) => b.as_slice(),
        InvokeBody::Json(_) => return Err("Expected raw binary Uint8Array body".to_string()),
    };
    if bytes.len() > 50 * 1024 * 1024 {
        return Err("Asset exceeds 50MB limit".to_string());
    }
    save_asset(&state.assets_dir, bytes, ext).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn detect_agent_providers(
    state: State<'_, AppState>,
) -> Result<Vec<AgentProviderInfo>, String> {
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || detect_providers_impl(&data_dir))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn probe_agent_provider(
    state: State<'_, AppState>,
    provider: String,
    model: Option<String>,
) -> Result<AgentProbeResult, String> {
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        probe_provider_impl(&data_dir, &provider, model.as_deref())
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_agent_api_keys_status(
    state: State<'_, AppState>,
) -> Result<Vec<AgentApiKeyStatus>, String> {
    Ok(get_api_keys_impl(&state.data_dir))
}

#[tauri::command]
pub fn save_agent_api_key(
    state: State<'_, AppState>,
    provider: String,
    api_key: Option<String>,
    base_url: Option<String>,
) -> Result<AgentApiKeyStatus, String> {
    save_api_key_impl(
        &state.data_dir,
        &provider,
        api_key.as_deref(),
        base_url.as_deref(),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn start_agent_run(
    app: tauri::AppHandle,
    req: AgentRunRequest,
) -> Result<String, String> {
    spawn_agent_run(app, req).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn cancel_agent_run(
    manager: State<'_, AgentManager>,
    run_id: String,
) -> Result<bool, String> {
    manager.cancel(&run_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn undo_agent_run(
    state: State<'_, AppState>,
    run_id: String,
    tx_ids: Vec<String>,
) -> Result<UndoAgentRunResult, String> {
    undo_agent_run_txs(&state, &run_id, &tx_ids).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn insert_agent_draft(
    state: State<'_, AppState>,
    page_id: String,
    markdown: String,
    run_id: String,
) -> Result<InsertDraftResult, String> {
    append_markdown_draft(&state, &page_id, &markdown, &run_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_agent_threads(
    state: State<'_, AppState>,
) -> Result<Vec<AgentThreadSummary>, String> {
    let conn = state.read_conn.lock().map_err(|e| e.to_string())?;
    list_threads_impl(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn load_agent_thread(
    state: State<'_, AppState>,
    thread_id: String,
) -> Result<Option<AgentThreadDetail>, String> {
    let conn = state.read_conn.lock().map_err(|e| e.to_string())?;
    load_thread_impl(&conn, &thread_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_agent_thread_snapshot(
    state: State<'_, AppState>,
    thread: AgentThreadSummary,
    runs: Vec<AgentRunRecord>,
) -> Result<(), String> {
    let mut conn = state.write_conn.lock().map_err(|e| e.to_string())?;
    save_thread_snapshot_impl(&mut conn, &thread, &runs).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_agent_thread(
    state: State<'_, AppState>,
    thread_id: String,
) -> Result<(), String> {
    let conn = state.write_conn.lock().map_err(|e| e.to_string())?;
    delete_thread_impl(&conn, &thread_id).map_err(|e| e.to_string())
}
