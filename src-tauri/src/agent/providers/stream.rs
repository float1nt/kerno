use serde_json::Value;

#[derive(Debug, PartialEq)]
pub enum ParsedLine {
    Session(String),
    Text(String),
    Tool(String),
    Error(String),
    Ignore,
}

/// 统一解析各外部 AI CLI 的 JSONL 流（含会话 ID 捕获与 JSON 内嵌错误体识别）。
pub fn parse_stream_line(provider: &str, line: &str) -> Vec<ParsedLine> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return vec![];
    }

    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        return vec![ParsedLine::Text(format!("{}\n", line))];
    };

    let mut out: Vec<ParsedLine> = Vec::new();
    match provider {
        "agy" => {
            let ev = val.get("event").and_then(|v| v.as_str()).unwrap_or("");
            if ev == "init" {
                if let Some(cid) = val.get("conversation_id").and_then(|v| v.as_str()) {
                    if !cid.is_empty() {
                        out.push(ParsedLine::Session(cid.to_string()));
                    }
                }
            } else if ev == "step_update" {
                if let Some(su) = val.get("step_update") {
                    if let Some(cid) = su.get("conversation_id").and_then(|v| v.as_str()) {
                        if !cid.is_empty() {
                            out.push(ParsedLine::Session(cid.to_string()));
                        }
                    }
                    let step_type = su.get("step_type").and_then(|v| v.as_str()).unwrap_or("");
                    let state = su.get("state").and_then(|v| v.as_str()).unwrap_or("");
                    if step_type == "agent_response" {
                        if let Some(delta) = su.get("text_delta").and_then(|v| v.as_str()) {
                            if !delta.is_empty() {
                                out.push(ParsedLine::Text(delta.to_string()));
                            }
                        }
                    } else if step_type == "tool" && state == "ACTIVE" {
                        let name = su
                            .get("tool_name")
                            .or_else(|| su.get("tool_info").and_then(|ti| ti.get("name")))
                            .and_then(|v| v.as_str())
                            .unwrap_or("tool");
                        let detail = su
                            .get("tool_info")
                            .and_then(|ti| ti.get("parameters"))
                            .and_then(|p| {
                                p.get("CommandLine")
                                    .or_else(|| p.get("Path"))
                                    .or_else(|| p.get("Query"))
                                    .or_else(|| p.get("SearchPath"))
                                    .and_then(|v| v.as_str())
                            })
                            .map(|s| truncate_chars(s, 72))
                            .unwrap_or_default();
                        out.push(ParsedLine::Tool(if detail.is_empty() {
                            format!("调用工具 · {}", name)
                        } else {
                            format!("{} · {}", name, detail)
                        }));
                    }
                }
            } else if ev == "result" {
                if let Some(res) = val.get("result") {
                    let status = res.get("status").and_then(|v| v.as_str()).unwrap_or("SUCCESS");
                    if status != "SUCCESS" {
                        let msg = res
                            .get("error")
                            .or_else(|| res.get("message"))
                            .or_else(|| res.get("response"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("Antigravity 执行失败");
                        out.push(ParsedLine::Error(msg.to_string()));
                    }
                }
            }
        }
        "claude" => {
            let kind = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if kind == "system" {
                if let Some(sid) = val.get("session_id").and_then(|v| v.as_str()) {
                    if !sid.is_empty() {
                        out.push(ParsedLine::Session(sid.to_string()));
                    }
                }
            } else if kind == "assistant" {
                if let Some(blocks) = val
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .and_then(|c| c.as_array())
                {
                    for b in blocks {
                        let btype = b.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        if btype == "text" {
                            if let Some(txt) = b.get("text").and_then(|v| v.as_str()) {
                                if !txt.is_empty() {
                                    out.push(ParsedLine::Text(txt.to_string()));
                                }
                            }
                        } else if btype == "tool_use" {
                            let name = b.get("name").and_then(|v| v.as_str()).unwrap_or("tool");
                            let detail = b
                                .get("input")
                                .and_then(|inp| {
                                    inp.get("command")
                                        .or_else(|| inp.get("file_path"))
                                        .or_else(|| inp.get("pattern"))
                                        .or_else(|| inp.get("path"))
                                        .and_then(|v| v.as_str())
                                })
                                .map(|s| truncate_chars(s, 72))
                                .unwrap_or_default();
                            out.push(ParsedLine::Tool(if detail.is_empty() {
                                format!("调用工具 · {}", name)
                            } else {
                                format!("{} · {}", name, detail)
                            }));
                        }
                    }
                }
            } else if kind == "result" && val.get("is_error").and_then(|v| v.as_bool()).unwrap_or(false) {
                let err = val
                    .get("result")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Claude 返回错误");
                out.push(ParsedLine::Error(err.to_string()));
            }
        }
        "codex" => {
            let kind = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if kind == "thread.started" {
                if let Some(tid) = val.get("thread_id").and_then(|v| v.as_str()) {
                    if !tid.is_empty() {
                        out.push(ParsedLine::Session(tid.to_string()));
                    }
                }
            } else if matches!(kind, "item.completed" | "item.started") {
                if let Some(item) = val.get("item") {
                    let itype = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    if kind == "item.completed" && itype == "agent_message" {
                        if let Some(txt) = item.get("text").and_then(|v| v.as_str()) {
                            if !txt.is_empty() {
                                out.push(ParsedLine::Text(format!("{}\n", txt)));
                            }
                        }
                    } else if itype == "command_execution" && kind == "item.started" {
                        if let Some(cmd) = item.get("command").and_then(|v| v.as_str()) {
                            out.push(ParsedLine::Tool(format!(
                                "Bash · {}",
                                truncate_chars(cmd, 72)
                            )));
                        }
                    }
                }
            } else if kind == "error" || kind == "turn.failed" {
                let msg = val
                    .get("message")
                    .or_else(|| val.get("error").and_then(|e| e.get("message")))
                    .and_then(|v| v.as_str())
                    .unwrap_or("Codex 执行失败");
                out.push(ParsedLine::Error(msg.to_string()));
            }
        }
        "dsh" => {
            let kind = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match kind {
                "session" => {
                    if let Some(sid) = val.get("sessionId").and_then(|v| v.as_str()) {
                        if !sid.is_empty() {
                            out.push(ParsedLine::Session(sid.to_string()));
                        }
                    }
                }
                "text" => {
                    if let Some(txt) = val.get("text").and_then(|v| v.as_str()) {
                        if !txt.is_empty() {
                            out.push(ParsedLine::Text(format!("{}\n", txt)));
                        }
                    }
                }
                "tool_call" => {
                    let name = val.get("tool").and_then(|v| v.as_str()).unwrap_or("tool");
                    let detail = val
                        .get("input")
                        .and_then(|inp| {
                            inp.get("command")
                                .or_else(|| inp.get("cmd"))
                                .or_else(|| inp.get("path"))
                                .or_else(|| inp.get("file_path"))
                                .or_else(|| inp.get("query"))
                                .and_then(|v| v.as_str())
                        })
                        .map(|s| truncate_chars(s, 72))
                        .unwrap_or_default();
                    out.push(ParsedLine::Tool(if detail.is_empty() {
                        format!("调用工具 · {}", name)
                    } else {
                        format!("{} · {}", name, detail)
                    }));
                }
                "error" => {
                    let msg = val
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("DeepSeek Harness 执行失败");
                    out.push(ParsedLine::Error(msg.to_string()));
                }
                "final" => {
                    if let Some(sid) = val.get("sessionId").and_then(|v| v.as_str()) {
                        if !sid.is_empty() {
                            out.push(ParsedLine::Session(sid.to_string()));
                        }
                    }
                    if let Some(reason) = val.get("reason") {
                        let rk = reason.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                        if rk == "error" || rk == "aborted" {
                            let msg = reason
                                .get("message")
                                .or_else(|| reason.get("code"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("DeepSeek Harness 任务未完成");
                            out.push(ParsedLine::Error(msg.to_string()));
                        }
                    }
                }
                _ => {}
            }
        }
        "opencode" | "gemini" => {
            let kind = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(sid) = val
                .get("sessionID")
                .or_else(|| val.get("session_id"))
                .and_then(|v| v.as_str())
            {
                if !sid.is_empty() {
                    out.push(ParsedLine::Session(sid.to_string()));
                }
            }
            if kind == "error" {
                let msg = val
                    .get("error")
                    .and_then(|e| {
                        e.get("data")
                            .and_then(|d| d.get("message"))
                            .or_else(|| e.get("message"))
                    })
                    .or_else(|| val.get("message"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("外部 CLI 返回错误");
                out.push(ParsedLine::Error(msg.to_string()));
            } else if let Some(txt) = val
                .get("part")
                .and_then(|p| p.get("text"))
                .and_then(|v| v.as_str())
                .or_else(|| val.get("delta").and_then(|v| v.as_str()))
                .or_else(|| {
                    if matches!(kind, "text" | "message" | "content") {
                        val.get("text")
                            .or_else(|| val.get("content"))
                            .and_then(|v| v.as_str())
                    } else {
                        None
                    }
                })
            {
                if !txt.is_empty() {
                    out.push(ParsedLine::Text(txt.to_string()));
                }
            } else if kind.contains("tool") {
                let name = val
                    .get("part")
                    .and_then(|p| p.get("tool"))
                    .or_else(|| val.get("tool"))
                    .or_else(|| val.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool");
                out.push(ParsedLine::Tool(format!("调用工具 · {}", name)));
            }
        }
        _ => {
            out.push(ParsedLine::Text(format!("{}\n", line)));
        }
    }

    if out.is_empty() {
        out.push(ParsedLine::Ignore);
    }
    out
}

pub(crate) fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut iter = s.chars();
    let taken: String = iter.by_ref().take(max_chars).collect();
    if iter.next().is_some() {
        format!("{}…", taken)
    } else {
        taken
    }
}

/// 扫描 `(before_seq, max_seq]` 区间内且 `device_id` 精确匹配本次 AI 运行标识的 `op_log`，
/// 汇总本次运行产生的事务 ID、操作数与受影响页面/数据库；缺失运行标识时绝不按时间范围猜测归属。

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_stream_sessions_tools_and_errors() {
        let claude_init = r#"{"type":"system","subtype":"init","session_id":"sess-abc"}"#;
        assert_eq!(
            parse_stream_line("claude", claude_init),
            vec![ParsedLine::Session("sess-abc".to_string())]
        );

        let codex_thread = r#"{"type":"thread.started","thread_id":"thr-123"}"#;
        assert_eq!(
            parse_stream_line("codex", codex_thread),
            vec![ParsedLine::Session("thr-123".to_string())]
        );

        let opencode_err = r#"{"type":"error","sessionID":"ses_1","error":{"name":"UnknownError","data":{"message":"unknown certificate verification error"}}}"#;
        assert_eq!(
            parse_stream_line("opencode", opencode_err),
            vec![
                ParsedLine::Session("ses_1".to_string()),
                ParsedLine::Error("unknown certificate verification error".to_string()),
            ]
        );

        let agy_init = r#"{"event":"init","conversation_id":"conv-agy-1"}"#;
        assert_eq!(
            parse_stream_line("agy", agy_init),
            vec![ParsedLine::Session("conv-agy-1".to_string())]
        );

        let agy_tool = r#"{"event":"step_update","step_update":{"conversation_id":"conv-agy-1","state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"kerno tree --json"}}}}"#;
        assert_eq!(
            parse_stream_line("agy", agy_tool),
            vec![
                ParsedLine::Session("conv-agy-1".to_string()),
                ParsedLine::Tool("run_command · kerno tree --json".to_string()),
            ]
        );

        let agy_text = r#"{"event":"step_update","step_update":{"conversation_id":"conv-agy-1","state":"ACTIVE","step_type":"agent_response","text_delta":"OK"}}"#;
        assert_eq!(
            parse_stream_line("agy", agy_text),
            vec![
                ParsedLine::Session("conv-agy-1".to_string()),
                ParsedLine::Text("OK".to_string()),
            ]
        );

        let dsh_sess = r#"{"type":"session","sessionId":"session-dsh-1","cwd":"/tmp"}"#;
        assert_eq!(
            parse_stream_line("dsh", dsh_sess),
            vec![ParsedLine::Session("session-dsh-1".to_string())]
        );

        let dsh_tool = r#"{"type":"tool_call","callId":"c1","tool":"bash","input":{"command":"kerno tree --json"}}"#;
        assert_eq!(
            parse_stream_line("dsh", dsh_tool),
            vec![ParsedLine::Tool("bash · kerno tree --json".to_string())]
        );

        let dsh_text = r#"{"type":"text","text":"已完成修改"}"#;
        assert_eq!(
            parse_stream_line("dsh", dsh_text),
            vec![ParsedLine::Text("已完成修改\n".to_string())]
        );

        let dsh_err = r#"{"type":"error","message":"Missing DEEPSEEK_API_KEY"}"#;
        assert_eq!(
            parse_stream_line("dsh", dsh_err),
            vec![ParsedLine::Error("Missing DEEPSEEK_API_KEY".to_string())]
        );
    }

}
