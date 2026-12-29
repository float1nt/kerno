use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::process::{Command, Stdio};

use anyhow::{anyhow, Result};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use crate::agent_runner::changes::collect_run_changes;
use crate::agent_runner::credentials::{build_enriched_path, inject_saved_provider_env};
use crate::agent_runner::providers::command::{
    build_prompt_envelope, build_provider_command, resolve_kerno_cli_cmd,
};
use crate::agent_runner::providers::stream::{parse_stream_line, ParsedLine};
use crate::db::{query_max_op_seq, AppState};
use crate::hlc::format_agent_device_id;
use crate::models::{AgentRunChanges, AgentRunRequest, AgentStreamEvent, ExternalChangePayload};

struct RunningJob {
    pid: u32,
    cancelled: AtomicBool,
}

#[derive(Default)]
pub struct AgentManager {
    jobs: Mutex<HashMap<String, Arc<RunningJob>>>,
}

impl AgentManager {
    pub fn new() -> Self {
        Self::default()
    }

    fn insert(&self, run_id: String, job: Arc<RunningJob>) {
        if let Ok(mut map) = self.jobs.lock() {
            map.insert(run_id, job);
        }
    }

    fn remove(&self, run_id: &str) {
        if let Ok(mut map) = self.jobs.lock() {
            map.remove(run_id);
        }
    }

    pub fn has_active_runs(&self) -> bool {
        self.jobs
            .lock()
            .map(|map| !map.is_empty())
            .unwrap_or(false)
    }

    pub fn cancel(&self, run_id: &str) -> Result<bool> {
        let job = {
            let map = self.jobs.lock().map_err(|e| anyhow!(e.to_string()))?;
            map.get(run_id).cloned()
        };
        let Some(job) = job else {
            return Ok(false);
        };
        job.cancelled.store(true, Ordering::SeqCst);
        kill_pid(job.pid);
        Ok(true)
    }
}

fn kill_pid(pid: u32) {
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}


pub fn spawn_agent_run(app: AppHandle, req: AgentRunRequest) -> Result<String> {
    if req.prompt.trim().is_empty() {
        return Err(anyhow!("请输入指令内容"));
    }

    let run_id = req
        .run_id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| Uuid::now_v7().to_string());

    let state = app.state::<AppState>();
    let before_seq = {
        let conn = state
            .read_conn
            .lock()
            .map_err(|e| anyhow!(e.to_string()))?;
        query_max_op_seq(&conn)?
    };
    let data_dir = state.data_dir.clone();
    let kerno_bin = resolve_kerno_cli_cmd();
    let enriched_path = build_enriched_path();
    let full_prompt = build_prompt_envelope(&req, &kerno_bin, &data_dir);

    let (mut cmd, command_preview, use_stdin) = build_provider_command(&req, &enriched_path)?;
    if !use_stdin {
        cmd.arg(&full_prompt);
    }

    if let Some(ref cwd) = req.working_dir {
        let trimmed = cwd.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_dir() {
                cmd.current_dir(p);
            }
        }
    }

    cmd.env("PATH", &enriched_path)
        .env("KERNO_DATA_DIR", &data_dir)
        .env("KERNO_MODE", &req.mode)
        .env("KERNO_AGENT_RUN_ID", &run_id)
        .stdin(if use_stdin { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    inject_saved_provider_env(&mut cmd, &data_dir, &req.provider);

    if let Some(ref pid) = req.page_id {
        cmd.env("KERNO_PAGE_ID", pid);
    }
    if let Some(ref did) = req.db_id {
        cmd.env("KERNO_DB_ID", did);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| anyhow!("启动外部 AI 进程失败 ({}): {}", command_preview, e))?;

    let job = Arc::new(RunningJob {
        pid: child.id(),
        cancelled: AtomicBool::new(false),
    });
    app.state::<AgentManager>()
        .insert(run_id.clone(), job.clone());

    if use_stdin {
        if let Some(mut stdin) = child.stdin.take() {
            let prompt_bytes = full_prompt.into_bytes();
            std::thread::spawn(move || {
                let _ = stdin.write_all(&prompt_bytes);
                let _ = stdin.flush();
            });
        }
    }

    let _ = app.emit(
        "kerno://agent-event",
        AgentStreamEvent {
            run_id: run_id.clone(),
            kind: "started".to_string(),
            text: Some(command_preview),
            tool: None,
            session_id: None,
            exit_code: None,
            cancelled: None,
            has_error: None,
            changes: None,
        },
    );

    let provider = req.provider.clone();
    let run_id_bg = run_id.clone();
    let app_bg = app.clone();

    std::thread::spawn(move || {
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let err_handle = stderr.map(|se| {
            let app_err = app_bg.clone();
            let rid = run_id_bg.clone();
            std::thread::spawn(move || {
                let reader = BufReader::new(se);
                for line in reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let _ = app_err.emit(
                        "kerno://agent-event",
                        AgentStreamEvent {
                            run_id: rid.clone(),
                            kind: "stderr".to_string(),
                            text: Some(trimmed.to_string()),
                            tool: None,
                            session_id: None,
                            exit_code: None,
                            cancelled: None,
                            has_error: None,
                            changes: None,
                        },
                    );
                }
            })
        });

        let mut saw_stream_error = false;
        let mut last_session_id: Option<String> = None;

        if let Some(so) = stdout {
            let reader = BufReader::new(so);
            for line in reader.lines().map_while(Result::ok) {
                for parsed in parse_stream_line(&provider, &line) {
                    match parsed {
                        ParsedLine::Session(sid) => {
                            if last_session_id.as_deref() != Some(sid.as_str()) {
                                last_session_id = Some(sid.clone());
                                let _ = app_bg.emit(
                                    "kerno://agent-event",
                                    AgentStreamEvent {
                                        run_id: run_id_bg.clone(),
                                        kind: "session".to_string(),
                                        text: None,
                                        tool: None,
                                        session_id: Some(sid),
                                        exit_code: None,
                                        cancelled: None,
                                        has_error: None,
                                        changes: None,
                                    },
                                );
                            }
                        }
                        ParsedLine::Text(delta) => {
                            let _ = app_bg.emit(
                                "kerno://agent-event",
                                AgentStreamEvent {
                                    run_id: run_id_bg.clone(),
                                    kind: "text".to_string(),
                                    text: Some(delta),
                                    tool: None,
                                    session_id: None,
                                    exit_code: None,
                                    cancelled: None,
                                    has_error: None,
                                    changes: None,
                                },
                            );
                        }
                        ParsedLine::Tool(summary) => {
                            let _ = app_bg.emit(
                                "kerno://agent-event",
                                AgentStreamEvent {
                                    run_id: run_id_bg.clone(),
                                    kind: "tool".to_string(),
                                    text: None,
                                    tool: Some(summary),
                                    session_id: None,
                                    exit_code: None,
                                    cancelled: None,
                                    has_error: None,
                                    changes: None,
                                },
                            );
                        }
                        ParsedLine::Error(msg) => {
                            saw_stream_error = true;
                            let _ = app_bg.emit(
                                "kerno://agent-event",
                                AgentStreamEvent {
                                    run_id: run_id_bg.clone(),
                                    kind: "error".to_string(),
                                    text: Some(msg),
                                    tool: None,
                                    session_id: None,
                                    exit_code: None,
                                    cancelled: None,
                                    has_error: Some(true),
                                    changes: None,
                                },
                            );
                        }
                        ParsedLine::Ignore => {}
                    }
                }
            }
        }

        if let Some(h) = err_handle {
            let _ = h.join();
        }

        let status = child.wait().ok();
        let exit_code = status.and_then(|s| s.code()).unwrap_or(-1);
        let cancelled = job.cancelled.load(Ordering::SeqCst);

        app_bg.state::<AgentManager>().remove(&run_id_bg);

        let state = app_bg.state::<AppState>();
        let expected_dev = format_agent_device_id(&state.device_id, &run_id_bg);
        let (after_seq, changes) = match state.read_conn.lock() {
            Ok(conn) => collect_run_changes(&conn, before_seq, expected_dev.as_deref()).unwrap_or((
                before_seq,
                AgentRunChanges {
                    tx_ids: vec![],
                    op_count: 0,
                    affected_items: vec![],
                    diffs: vec![],
                },
            )),
            Err(_) => (
                before_seq,
                AgentRunChanges {
                    tx_ids: vec![],
                    op_count: 0,
                    affected_items: vec![],
                    diffs: vec![],
                },
            ),
        };

        if !changes.tx_ids.is_empty() && after_seq > before_seq {
            let affected_page_ids: Vec<String> = changes
                .affected_items
                .iter()
                .filter(|i| i.item_type == "page")
                .map(|i| i.id.clone())
                .collect();
            let affected_db_ids: Vec<String> = changes
                .affected_items
                .iter()
                .filter(|i| i.item_type == "database")
                .map(|i| i.id.clone())
                .collect();
            let _ = app_bg.emit(
                "kerno://external-change",
                ExternalChangePayload {
                    max_seq: after_seq,
                    full_reload: false,
                    affected_page_ids,
                    affected_db_ids,
                },
            );
        }

        let _ = app_bg.emit(
            "kerno://agent-event",
            AgentStreamEvent {
                run_id: run_id_bg,
                kind: "finished".to_string(),
                text: None,
                tool: None,
                session_id: last_session_id,
                exit_code: Some(exit_code),
                cancelled: Some(cancelled),
                has_error: Some(saw_stream_error || exit_code != 0),
                changes: Some(changes),
            },
        );
    });

    Ok(run_id)
}

