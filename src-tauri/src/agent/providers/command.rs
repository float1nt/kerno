use std::path::Path;
use std::process::Command;

use anyhow::{anyhow, Result};

use crate::agent_runner::credentials::find_binary_in_path;
use crate::agent_runner::providers::discovery::{
    discover_agy_models, resolve_agy_cli_model_args,
};
use crate::models::AgentRunRequest;

pub fn resolve_kerno_cli_cmd() -> String {
    if let Ok(exe) = std::env::current_exe() {
        #[cfg(windows)]
        {
            let sibling = exe.with_file_name("kerno-cli.exe");
            if sibling.exists() {
                return sibling.to_string_lossy().to_string();
            }
        }
        return exe.to_string_lossy().to_string();
    }
    "kerno".to_string()
}

pub fn build_prompt_envelope(req: &AgentRunRequest, kerno_bin: &str, data_dir: &Path) -> String {
    // 若是在已有会话中多轮续接，只附简洁当前聚焦上下文，避免每轮重复塞入冗长系统前缀
    let is_followup = req
        .session_id
        .as_deref()
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);

    let mut lines: Vec<String> = Vec::new();
    if !is_followup {
        lines.push("你正在被 Kerno 本地知识库桌面端直接调度，请协作完成用户指令。".to_string());
        lines.push(format!(
            "- Kerno CLI：`{}`（已加入 PATH，可直接运行 `kerno`；`KERNO_DATA_DIR={}` 已绑定）。",
            kerno_bin,
            data_dir.to_string_lossy()
        ));
    }

    if let Some(ref pid) = req.page_id {
        lines.push(format!(
            "- 当前页面 ID：`{}`{}",
            pid,
            req.page_title
                .as_deref()
                .map(|t| format!("（{}）", t))
                .unwrap_or_default()
        ));
    }
    if let Some(ref did) = req.db_id {
        lines.push(format!(
            "- 当前数据库 ID：`{}`{}",
            did,
            req.page_title
                .as_deref()
                .map(|t| format!("（{}）", t))
                .unwrap_or_default()
        ));
    }
    if let Some(ref cwd) = req.working_dir {
        if !cwd.trim().is_empty() {
            lines.push(format!("- 已绑定本地工作目录：`{}`。", cwd.trim()));
        }
    }
    if let Some(ref sel) = req.selected_text {
        let trimmed = sel.trim();
        if !trimmed.is_empty() {
            lines.push(format!("- 当前选中文本：\n>>>\n{}\n<<<", trimmed));
        }
    }
    if !req.extra_contexts.is_empty() {
        lines.push(
            "- 用户显式 `@` 引用的额外文档/数据库（请按需用 `kerno page get <id>` 或 `kerno db schema/query <id>` 查阅）："
                .to_string(),
        );
        for ctx in &req.extra_contexts {
            let kind_label = if ctx.item_type == "database" {
                "数据库"
            } else {
                "页面"
            };
            lines.push(format!("  - [{}] {}（ID: `{}`）", kind_label, ctx.title, ctx.id));
        }
    }

    if !is_followup {
        if req.mode == "readonly" {
            lines.push(
                "- 【只读建议模式】：严禁写入/修改/删除 Kerno，仅允许 `kerno --read-only` 查阅，直接输出清晰 Markdown 建议。"
                    .to_string(),
            );
        } else {
            lines.push(
                "- 【直接执行模式（支持一键撤销）】：请直接通过 `kerno` CLI 完成修改（严禁直接用 sqlite3 写 workspace.db）。常用命令：`kerno page get <id>`、`kerno page create --title \"...\" --json`、`kerno page append <id> --body \"...\"`（也支持 `--file` 或 `--stdin`）、`kerno page update <id>`、`kerno db schema/query/add/update`、`kerno search`（参数不确定先跑 `--help`）。补充优先用 `page append`，明确重写整页才用 `page update`。完成后简洁总结改动。"
                    .to_string(),
            );
        }
    }

    lines.push(String::new());
    lines.push(req.prompt.trim().to_string());
    lines.join("\n")
}

pub(crate) fn build_provider_command(
    req: &AgentRunRequest,
    enriched_path: &str,
) -> Result<(Command, String, bool)> {
    let is_readonly = req.mode == "readonly";
    let resume_id = req
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    match req.provider.as_str() {
        "agy" => {
            let bin = find_binary_in_path("agy", enriched_path)
                .ok_or_else(|| anyhow!("未在本机 PATH 中找到 `agy` CLI"))?;
            let mut cmd = Command::new(&bin);
            cmd.args(["--output-format", "stream-json"]);
            if is_readonly {
                cmd.args(["--mode", "plan"]);
            } else {
                cmd.args(["--mode", "auto", "--dangerously-skip-permissions"]);
            }
            if let Some(sid) = resume_id {
                cmd.args(["--resume", sid]);
            }
            let (_, agy_models) = discover_agy_models(Some(&bin), enriched_path);
            let (resolved_model, resolved_effort) = resolve_agy_cli_model_args(
                req.model.as_deref(),
                req.effort.as_deref(),
                &agy_models,
            );
            if let Some(m) = resolved_model {
                cmd.args(["--model", &m]);
            }
            if let Some(ef) = resolved_effort {
                cmd.args(["--effort", &ef]);
            }
            if let Some(ref cwd) = req.working_dir {
                if !cwd.trim().is_empty() {
                    cmd.args(["--add-dir", cwd.trim()]);
                }
            }
            // `-p` 后由 spawn_agent_run 追加完整 prompt 参数
            cmd.arg("-p");
            let preview = format!(
                "agy --output-format stream-json --mode {}",
                if is_readonly { "plan" } else { "auto" }
            );
            Ok((cmd, preview, false))
        }
        "codex" => {
            let bin = find_binary_in_path("codex", enriched_path)
                .ok_or_else(|| anyhow!("未在本机 PATH 中找到 `codex` CLI"))?;
            let mut cmd = Command::new(&bin);
            if let Some(tid) = resume_id {
                cmd.args([
                    "exec",
                    "resume",
                    tid,
                    "--json",
                    "--skip-git-repo-check",
                    "-c",
                    r#"approval_policy="never""#,
                    "-c",
                    if is_readonly {
                        r#"sandbox_mode="read-only""#
                    } else {
                        r#"sandbox_mode="danger-full-access""#
                    },
                ]);
            } else {
                cmd.args([
                    "exec",
                    "--json",
                    "--skip-git-repo-check",
                    "-c",
                    r#"approval_policy="never""#,
                    "--sandbox",
                    if is_readonly {
                        "read-only"
                    } else {
                        "danger-full-access"
                    },
                ]);
            }
            if let Some(ref model) = req.model {
                if !model.trim().is_empty() {
                    cmd.args(["-m", model.trim()]);
                }
            }
            if let Some(ref effort) = req.effort {
                let ef = effort.trim();
                if matches!(ef, "low" | "medium" | "high" | "xhigh") {
                    cmd.args(["-c", &format!(r#"model_reasoning_effort="{}""#, ef)]);
                }
            }
            if resume_id.is_none() {
                if let Some(ref cwd) = req.working_dir {
                    if !cwd.trim().is_empty() {
                        cmd.args(["-C", cwd.trim()]);
                    }
                }
            }
            cmd.arg("-");
            let preview = format!("codex exec{} --json", if resume_id.is_some() { " resume" } else { "" });
            Ok((cmd, preview, true))
        }
        "claude" => {
            let bin = find_binary_in_path("claude", enriched_path)
                .ok_or_else(|| anyhow!("未在本机 PATH 中找到 `claude` CLI"))?;
            let mut cmd = Command::new(&bin);
            if let Some(sid) = resume_id {
                cmd.args(["-r", sid]);
            }
            cmd.args([
                "-p",
                "--output-format",
                "stream-json",
                "--verbose",
                "--strict-mcp-config",
                "--mcp-config",
                r#"{"mcpServers":{}}"#,
            ]);
            if let Some(ref model) = req.model {
                if !model.trim().is_empty() {
                    cmd.args(["--model", model.trim()]);
                }
            }
            if let Some(ref effort) = req.effort {
                let ef = effort.trim();
                if matches!(ef, "low" | "medium" | "high" | "xhigh" | "max") {
                    cmd.args(["--effort", ef]);
                }
            }
            if let Some(ref cwd) = req.working_dir {
                if !cwd.trim().is_empty() {
                    cmd.args(["--add-dir", cwd.trim()]);
                }
            }
            if is_readonly {
                cmd.args([
                    "--allowedTools",
                    "Bash(kerno --read-only *)",
                    "Read",
                    "Glob",
                    "Grep",
                ]);
            } else {
                cmd.args([
                    "--permission-mode",
                    "acceptEdits",
                    "--allowedTools",
                    "Bash(kerno *)",
                    "Read",
                    "Glob",
                    "Grep",
                ]);
            }
            let preview = format!("claude -p --output-format stream-json ({})", req.mode);
            Ok((cmd, preview, true))
        }
        "gemini" => {
            let bin = find_binary_in_path("gemini", enriched_path)
                .ok_or_else(|| anyhow!("未在本机 PATH 中找到 `gemini` CLI"))?;
            let mut cmd = Command::new(&bin);
            cmd.args([
                "-p",
                "",
                "--output-format",
                "stream-json",
                "--skip-trust",
                "--approval-mode",
                if is_readonly { "plan" } else { "yolo" },
            ]);
            if let Some(sid) = resume_id {
                cmd.args(["-r", sid]);
            }
            if let Some(ref model) = req.model {
                let m = model.trim();
                if !m.is_empty() && m != "auto" {
                    cmd.args(["-m", m]);
                }
            }
            if let Some(ref cwd) = req.working_dir {
                if !cwd.trim().is_empty() {
                    cmd.args(["--include-directories", cwd.trim()]);
                }
            }
            let preview = format!("gemini -p --output-format stream-json ({})", req.mode);
            Ok((cmd, preview, true))
        }
        "dsh" => {
            let bin = find_binary_in_path("dsh", enriched_path)
                .ok_or_else(|| anyhow!("未在本机 PATH 中找到 `dsh` CLI"))?;
            let mut cmd = Command::new(&bin);
            cmd.args(["--profile", "headless"]);

            // 若显式选择了模型或推理强度，通过临时 cordis patch 覆盖 agent-default-model
            let custom_model = req.model.as_deref().map(str::trim).filter(|s| !s.is_empty());
            let custom_effort = req
                .effort
                .as_deref()
                .map(str::trim)
                .filter(|s| matches!(*s, "low" | "medium" | "high"));
            if custom_model.is_some() || custom_effort.is_some() {
                let mut patch_lines = vec![
                    "- id: agent-default-model".to_string(),
                    "  config:".to_string(),
                ];
                if let Some(m) = custom_model {
                    patch_lines.push(format!("    model: {}", m));
                }
                if let Some(ef) = custom_effort {
                    patch_lines.push(format!("    reasoningEffort: {}", ef));
                }
                let patch_path = std::env::temp_dir().join(format!(
                    "kerno-dsh-patch-{}.yml",
                    req.run_id.as_deref().unwrap_or("run")
                ));
                if std::fs::write(&patch_path, format!("{}\n", patch_lines.join("\n"))).is_ok() {
                    cmd.args(["--patch", &patch_path.to_string_lossy()]);
                }
            }

            cmd.args([
                "--json",
                "--permission-mode",
                if is_readonly {
                    "workspace-write"
                } else {
                    "danger-full-access"
                },
                "--approval-policy",
                "never",
            ]);
            if let Some(sid) = resume_id {
                cmd.args(["--session-id", sid]);
            }
            if is_readonly {
                if let Some(ref cwd) = req.working_dir {
                    let trimmed = cwd.trim();
                    if !trimmed.is_empty() && Path::new(trimmed).is_absolute() {
                        cmd.args(["--add-dir", trimmed]);
                    }
                }
            }
            cmd.arg("-");
            let preview = format!(
                "dsh --profile headless --json ({})",
                if is_readonly {
                    "workspace-write"
                } else {
                    "danger-full-access"
                }
            );
            Ok((cmd, preview, true))
        }
        "opencode" => {
            let bin = find_binary_in_path("opencode", enriched_path)
                .ok_or_else(|| anyhow!("未在本机 PATH 中找到 `opencode` CLI"))?;
            let mut cmd = Command::new(&bin);
            cmd.args(["run", "--format", "json"]);
            if let Some(sid) = resume_id {
                cmd.args(["-s", sid]);
            }
            if let Some(ref model) = req.model {
                if !model.trim().is_empty() {
                    cmd.args(["-m", model.trim()]);
                }
            }
            if let Some(ref cwd) = req.working_dir {
                if !cwd.trim().is_empty() {
                    cmd.args(["--dir", cwd.trim()]);
                }
            }
            let preview = "opencode run --format json".to_string();
            Ok((cmd, preview, false))
        }
        "custom" => {
            let raw = req
                .custom_command
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow!("请先在设置中填写自定义外部 AI CLI 命令"))?;
            #[cfg(windows)]
            let cmd = {
                let mut c = Command::new("cmd");
                c.args(["/C", raw]);
                c
            };
            #[cfg(not(windows))]
            let cmd = {
                let mut c = Command::new("/bin/sh");
                c.args(["-c", raw]);
                c
            };
            Ok((cmd, raw.to_string(), true))
        }
        other => Err(anyhow!("未知的外部 AI 引擎: {}", other)),
    }
}

