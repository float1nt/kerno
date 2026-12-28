use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use serde_json::{json, Value};

use crate::agent_runner::credentials::{
    build_enriched_path, find_binary_in_path, has_saved_key, inject_saved_provider_env,
    user_home_dir,
};
use crate::agent_runner::providers::stream::{parse_stream_line, truncate_chars, ParsedLine};
use crate::models::{AgentModelOption, AgentProbeResult, AgentProviderInfo};

fn model_cache() -> &'static Mutex<HashMap<String, Vec<AgentModelOption>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Vec<AgentModelOption>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn parse_codex_config() -> (Option<String>, Option<String>) {
    let Some(path) = user_home_dir().map(|h| h.join(".codex").join("config.toml")) else {
        return (None, None);
    };
    let Ok(raw) = std::fs::read_to_string(path) else {
        return (None, None);
    };
    let mut model = None;
    let mut effort = None;
    for line in raw.lines() {
        let trimmed = line.trim();
        if model.is_none() && trimmed.starts_with("model") && !trimmed.starts_with("model_") {
            if let Some((_, rhs)) = trimmed.split_once('=') {
                let val = rhs.trim().trim_matches('"').trim_matches('\'');
                if !val.is_empty() {
                    model = Some(val.to_string());
                }
            }
        } else if effort.is_none() && trimmed.starts_with("model_reasoning_effort") {
            if let Some((_, rhs)) = trimmed.split_once('=') {
                let val = rhs.trim().trim_matches('"').trim_matches('\'').to_lowercase();
                if matches!(val.as_str(), "low" | "medium" | "high" | "xhigh") {
                    effort = Some(val);
                }
            }
        }
    }
    (model, effort)
}

fn split_effort_suffix(id: &str) -> Option<(&str, &'static str)> {
    // 注意先匹配 `-xhigh` 再匹配 `-high`
    for (suffix, level) in [
        ("-xhigh", "xhigh"),
        ("-high", "high"),
        ("-medium", "medium"),
        ("-low", "low"),
    ] {
        if let Some(base) = id.strip_suffix(suffix) {
            if !base.is_empty() {
                return Some((base, level));
            }
        }
    }
    None
}

fn strip_effort_label(label: &str) -> String {
    let trimmed = label.trim();
    for suffix in ["(XHigh)", "(High)", "(Medium)", "(Low)", "(xhigh)", "(high)", "(medium)", "(low)"] {
        if let Some(base) = trimmed.strip_suffix(suffix) {
            return base.trim().to_string();
        }
    }
    trimmed.to_string()
}

fn sort_efforts_canonical(efforts: &mut Vec<String>) {
    let rank = |e: &str| match e {
        "low" => 0,
        "medium" => 1,
        "high" => 2,
        "xhigh" => 3,
        _ => 4,
    };
    efforts.sort_by_key(|e| rank(e));
    efforts.dedup();
}

/// 解析 `agy models` 输出并将 `-low/-medium/-high/-xhigh` 变体折叠为基础模型 + 独立 `efforts` 列表。
pub fn parse_agy_models_stdout(stdout: &str) -> Vec<AgentModelOption> {
    let mut order: Vec<String> = Vec::new();
    let mut map: HashMap<String, AgentModelOption> = HashMap::new();

    for raw_line in stdout.lines() {
        let segment = raw_line.rsplit('\r').next().unwrap_or(raw_line).trim();
        if segment.is_empty()
            || segment.starts_with("Fetching")
            || segment.starts_with("Available")
        {
            continue;
        }
        let Some((id_part, rest)) = segment.split_once(char::is_whitespace) else {
            continue;
        };
        let id = id_part.trim();
        let raw_label = rest.trim();
        if id.is_empty()
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
        {
            continue;
        }

        if let Some((base_id, level)) = split_effort_suffix(id) {
            let base_label = strip_effort_label(if raw_label.is_empty() {
                base_id
            } else {
                raw_label
            });
            let entry = map.entry(base_id.to_string()).or_insert_with(|| {
                order.push(base_id.to_string());
                AgentModelOption {
                    id: base_id.to_string(),
                    label: base_label,
                    is_default: false,
                    efforts: Vec::new(),
                    default_effort: None,
                }
            });
            if !entry.efforts.iter().any(|e| e == level) {
                entry.efforts.push(level.to_string());
            }
        } else if !map.contains_key(id) {
            order.push(id.to_string());
            map.insert(
                id.to_string(),
                AgentModelOption {
                    id: id.to_string(),
                    label: if raw_label.is_empty() {
                        id.to_string()
                    } else {
                        raw_label.to_string()
                    },
                    is_default: false,
                    efforts: Vec::new(),
                    default_effort: None,
                },
            );
        }
    }

    let mut out = vec![AgentModelOption {
        id: "".into(),
        label: "默认模型".into(),
        is_default: true,
        efforts: vec![
            "low".into(),
            "medium".into(),
            "high".into(),
            "xhigh".into(),
        ],
        default_effort: Some("medium".into()),
    }];

    for key in order {
        if let Some(mut item) = map.remove(&key) {
            if !item.efforts.is_empty() {
                sort_efforts_canonical(&mut item.efforts);
                item.default_effort = if item.efforts.iter().any(|e| e == "medium") {
                    Some("medium".into())
                } else if item.efforts.iter().any(|e| e == "high") {
                    Some("high".into())
                } else {
                    item.efforts.first().cloned()
                };
            }
            out.push(item);
        }
    }
    out
}

/// 将前端传入的 `(基础模型 ID, 推理强度)` 映射为 `agy` 实际可接受的 `(--model, --effort)` 参数。
pub fn resolve_agy_cli_model_args(
    model: Option<&str>,
    effort: Option<&str>,
    known_models: &[AgentModelOption],
) -> (Option<String>, Option<String>) {
    let m = model.map(str::trim).filter(|s| !s.is_empty());
    let e = effort.map(str::trim).filter(|s| !s.is_empty());

    let Some(base) = m else {
        return (None, e.map(|s| s.to_string()));
    };

    // 若已自带 effort 后缀，原样透传
    if split_effort_suffix(base).is_some() {
        return (Some(base.to_string()), None);
    }

    if let Some(opt) = known_models.iter().find(|o| o.id == base) {
        if !opt.efforts.is_empty() {
            let chosen = e
                .filter(|lv| opt.efforts.iter().any(|x| x == lv))
                .map(|s| s.to_string())
                .or_else(|| opt.default_effort.clone())
                .or_else(|| opt.efforts.first().cloned());
            if let Some(lv) = chosen {
                return (Some(format!("{}-{}", base, lv)), None);
            }
        }
        return (Some(base.to_string()), None);
    }

    (Some(base.to_string()), e.map(|s| s.to_string()))
}

pub(crate) fn discover_agy_models(bin: Option<&Path>, enriched_path: &str) -> (Option<String>, Vec<AgentModelOption>) {
    if let Ok(guard) = model_cache().lock() {
        if let Some(cached) = guard.get("agy") {
            return (cached.first().map(|m| m.id.clone()), cached.clone());
        }
    }

    let discovered = if let Some(exe) = bin {
        if let Ok(out) = Command::new(exe)
            .arg("models")
            .env("PATH", enriched_path)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
        {
            parse_agy_models_stdout(&String::from_utf8_lossy(&out.stdout))
        } else {
            parse_agy_models_stdout("")
        }
    } else {
        parse_agy_models_stdout("")
    };

    if let Ok(mut guard) = model_cache().lock() {
        guard.insert("agy".to_string(), discovered.clone());
    }
    (Some("".to_string()), discovered)
}

fn discover_codex_models() -> (Option<String>, Vec<AgentModelOption>) {
    let (default_m, default_effort) = parse_codex_config();
    let codex_efforts = vec![
        "low".to_string(),
        "medium".to_string(),
        "high".to_string(),
        "xhigh".to_string(),
    ];
    let eff_def = default_effort.or_else(|| Some("high".to_string()));
    let mut models = Vec::new();
    let mut seen = HashSet::new();

    if let Some(ref dm) = default_m {
        seen.insert(dm.clone());
        models.push(AgentModelOption {
            id: dm.clone(),
            label: format!("{} (配置默认)", dm),
            is_default: true,
            efforts: codex_efforts.clone(),
            default_effort: eff_def.clone(),
        });
    }
    for (id, label) in [
        ("gpt-5.4", "gpt-5.4"),
        ("gpt-5.3-codex", "gpt-5.3-codex"),
        ("o3", "o3"),
        ("o4-mini", "o4-mini"),
    ] {
        if seen.insert(id.to_string()) {
            models.push(AgentModelOption {
                id: id.to_string(),
                label: label.to_string(),
                is_default: default_m.is_none() && models.is_empty(),
                efforts: codex_efforts.clone(),
                default_effort: eff_def.clone(),
            });
        }
    }
    (default_m.or_else(|| models.first().map(|m| m.id.clone())), models)
}

fn discover_claude_models() -> (Option<String>, Vec<AgentModelOption>) {
    let claude_efforts = vec![
        "low".to_string(),
        "medium".to_string(),
        "high".to_string(),
        "xhigh".to_string(),
    ];
    let models = vec![
        AgentModelOption {
            id: "".to_string(),
            label: "默认模型 (CLI 配置)".to_string(),
            is_default: true,
            efforts: claude_efforts.clone(),
            default_effort: Some("medium".to_string()),
        },
        AgentModelOption {
            id: "sonnet".to_string(),
            label: "Claude Sonnet".to_string(),
            is_default: false,
            efforts: claude_efforts.clone(),
            default_effort: Some("medium".to_string()),
        },
        AgentModelOption {
            id: "opus".to_string(),
            label: "Claude Opus".to_string(),
            is_default: false,
            efforts: claude_efforts.clone(),
            default_effort: Some("high".to_string()),
        },
        AgentModelOption {
            id: "haiku".to_string(),
            label: "Claude Haiku".to_string(),
            is_default: false,
            efforts: vec![],
            default_effort: None,
        },
    ];
    (Some("".to_string()), models)
}

fn discover_gemini_models(bin: Option<&Path>, enriched_path: &str) -> (Option<String>, Vec<AgentModelOption>) {
    if let Ok(guard) = model_cache().lock() {
        if let Some(cached) = guard.get("gemini") {
            return (cached.first().map(|m| m.id.clone()), cached.clone());
        }
    }

    let mut discovered: Vec<AgentModelOption> = Vec::new();
    if let Some(exe) = bin {
        if let Ok(out) = Command::new(exe)
            .arg("--list-models")
            .env("PATH", enriched_path)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines() {
                if line.starts_with(' ') || line.trim().is_empty() || line.starts_with("Available") {
                    continue;
                }
                let trimmed = line.trim();
                if let Some((id_part, _)) = trimmed.split_once(' ') {
                    let id = id_part.trim();
                    if !id.is_empty() && !id.contains(':') {
                        let is_def = discovered.is_empty();
                        discovered.push(AgentModelOption {
                            id: id.to_string(),
                            label: if id == "auto" {
                                "auto (自动路由)".to_string()
                            } else {
                                id.to_string()
                            },
                            is_default: is_def,
                            efforts: vec![],
                            default_effort: None,
                        });
                    }
                }
            }
        }
    }

    if discovered.is_empty() {
        discovered = vec![
            AgentModelOption {
                id: "auto".into(),
                label: "auto (自动路由)".into(),
                is_default: true,
                efforts: vec![],
                default_effort: None,
            },
            AgentModelOption {
                id: "gemini-2.5-pro".into(),
                label: "gemini-2.5-pro".into(),
                is_default: false,
                efforts: vec![],
                default_effort: None,
            },
            AgentModelOption {
                id: "gemini-3.5-flash".into(),
                label: "gemini-3.5-flash".into(),
                is_default: false,
                efforts: vec![],
                default_effort: None,
            },
        ];
    }

    if let Ok(mut guard) = model_cache().lock() {
        guard.insert("gemini".to_string(), discovered.clone());
    }
    (discovered.first().map(|m| m.id.clone()), discovered)
}

fn discover_dsh_models() -> (Option<String>, Vec<AgentModelOption>) {
    let reason_efforts = vec!["low".to_string(), "medium".to_string(), "high".to_string()];
    let models = vec![
        AgentModelOption {
            id: "".to_string(),
            label: "默认模型".to_string(),
            is_default: true,
            efforts: reason_efforts.clone(),
            default_effort: Some("medium".to_string()),
        },
        AgentModelOption {
            id: "deepseek-flash".to_string(),
            label: "DeepSeek Flash".to_string(),
            is_default: false,
            efforts: vec![],
            default_effort: None,
        },
        AgentModelOption {
            id: "deepseek-chat".to_string(),
            label: "DeepSeek Chat".to_string(),
            is_default: false,
            efforts: vec![],
            default_effort: None,
        },
        AgentModelOption {
            id: "deepseek-reasoner".to_string(),
            label: "DeepSeek Reasoner".to_string(),
            is_default: false,
            efforts: reason_efforts,
            default_effort: Some("medium".to_string()),
        },
    ];
    (Some("".to_string()), models)
}

fn discover_opencode_models(bin: Option<&Path>, enriched_path: &str) -> (Option<String>, Vec<AgentModelOption>) {
    if let Ok(guard) = model_cache().lock() {
        if let Some(cached) = guard.get("opencode") {
            return (cached.first().map(|m| m.id.clone()), cached.clone());
        }
    }

    let mut discovered: Vec<AgentModelOption> = vec![AgentModelOption {
        id: "".into(),
        label: "默认模型 (OpenCode 配置)".into(),
        is_default: true,
        efforts: vec![],
        default_effort: None,
    }];
    if let Some(exe) = bin {
        if let Ok(out) = Command::new(exe)
            .arg("models")
            .env("PATH", enriched_path)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines().take(18) {
                let id = line.trim();
                if id.is_empty() || !id.contains('/') {
                    continue;
                }
                discovered.push(AgentModelOption {
                    id: id.to_string(),
                    label: id.to_string(),
                    is_default: false,
                    efforts: vec![],
                    default_effort: None,
                });
            }
        }
    }

    if let Ok(mut guard) = model_cache().lock() {
        guard.insert("opencode".to_string(), discovered.clone());
    }
    (Some("".to_string()), discovered)
}

fn check_local_auth(data_dir: &Path, provider: &str, installed: bool) -> (String, Option<String>) {
    if !installed {
        return ("missing".to_string(), Some("未在 PATH 中找到可执行文件".to_string()));
    }
    if has_saved_key(data_dir, provider) {
        return ("ready".to_string(), None);
    }
    let home = user_home_dir();
    match provider {
        "agy" => {
            let has_session = home
                .as_ref()
                .map(|h| {
                    h.join(".gemini").join("antigravity-unified-session").exists()
                        || h.join(".gemini").join("antigravity").is_dir()
                        || h.join(".gemini")
                            .join("antigravity-cli")
                            .join("settings.json")
                            .is_file()
                })
                .unwrap_or(false);
            if has_session {
                ("ready".to_string(), None)
            } else {
                (
                    "needs_auth".to_string(),
                    Some("请在终端执行 `agy login` 完成 Google / Antigravity 登录".to_string()),
                )
            }
        }
        "codex" => {
            let has_key = std::env::var("OPENAI_API_KEY")
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false);
            let has_auth = home
                .as_ref()
                .map(|h| h.join(".codex").join("auth.json").is_file())
                .unwrap_or(false);
            if has_key || has_auth {
                ("ready".to_string(), None)
            } else {
                ("needs_auth".to_string(), Some("请在终端执行 `codex login` 完成登录".to_string()))
            }
        }
        "claude" => {
            let has_key = std::env::var("ANTHROPIC_API_KEY")
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false);
            let has_dir = home
                .as_ref()
                .map(|h| h.join(".claude").join("settings.json").is_file() || h.join(".claude").join("sessions").is_dir())
                .unwrap_or(false);
            if has_key || has_dir {
                ("ready".to_string(), None)
            } else {
                ("needs_auth".to_string(), Some("请在终端执行 `claude auth login` 完成登录".to_string()))
            }
        }
        "gemini" => {
            let has_env = ["GEMINI_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GENAI_USE_GCA"]
                .iter()
                .any(|k| std::env::var(k).map(|v| !v.trim().is_empty()).unwrap_or(false));
            let has_oauth = home
                .as_ref()
                .map(|h| h.join(".gemini").join("oauth_creds.json").is_file())
                .unwrap_or(false);
            let has_settings_auth = home
                .as_ref()
                .and_then(|h| std::fs::read_to_string(h.join(".gemini").join("settings.json")).ok())
                .map(|s| s.contains("selectedType"))
                .unwrap_or(false);
            if has_env || has_oauth || has_settings_auth {
                ("ready".to_string(), None)
            } else {
                (
                    "needs_auth".to_string(),
                    Some("请在终端运行 `gemini` 完成 Google 登录，或设置 GEMINI_API_KEY".to_string()),
                )
            }
        }
        "dsh" => {
            let has_env = std::env::var("DEEPSEEK_API_KEY")
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false);
            let dsh_home = std::env::var_os("DSH_HOME")
                .map(PathBuf::from)
                .or_else(|| home.as_ref().map(|h| h.join(".dsh")));
            let has_dotenv = dsh_home
                .as_ref()
                .and_then(|d| std::fs::read_to_string(d.join(".env")).ok())
                .map(|s| {
                    s.lines().any(|l| {
                        let t = l.trim();
                        !t.starts_with('#')
                            && t.contains("_API_KEY=")
                            && t.split_once('=').map(|(_, v)| !v.trim().is_empty()).unwrap_or(false)
                    })
                })
                .unwrap_or(false);
            let has_patch = dsh_home
                .as_ref()
                .map(|d| d.join("cordis.patch.yml").is_file())
                .unwrap_or(false);
            if has_env || has_dotenv || has_patch {
                ("ready".to_string(), None)
            } else {
                (
                    "needs_auth".to_string(),
                    Some("请配置 DEEPSEEK_API_KEY（或运行 dsh web 完成配置）".to_string()),
                )
            }
        }
        "opencode" => {
            let has_auth = home
                .as_ref()
                .map(|h| {
                    h.join(".local")
                        .join("share")
                        .join("opencode")
                        .join("auth.json")
                        .is_file()
                })
                .unwrap_or(false);
            if has_auth {
                ("ready".to_string(), None)
            } else {
                ("unknown".to_string(), Some("可在终端执行 `opencode auth login` 配置凭据".to_string()))
            }
        }
        _ => ("ready".to_string(), None),
    }
}

pub fn detect_agent_providers(data_dir: &Path) -> Vec<AgentProviderInfo> {
    let enriched = build_enriched_path();

    let agy_bin = find_binary_in_path("agy", &enriched);
    let codex_bin = find_binary_in_path("codex", &enriched);
    let claude_bin = find_binary_in_path("claude", &enriched);
    let dsh_bin = find_binary_in_path("dsh", &enriched);
    let gemini_bin = find_binary_in_path("gemini", &enriched);
    let opencode_bin = find_binary_in_path("opencode", &enriched);

    let (agy_auth, agy_hint) = check_local_auth(data_dir, "agy", agy_bin.is_some());
    let (agy_def, agy_models) = discover_agy_models(agy_bin.as_deref(), &enriched);

    let (codex_auth, codex_hint) = check_local_auth(data_dir, "codex", codex_bin.is_some());
    let (codex_def, codex_models) = discover_codex_models();

    let (claude_auth, claude_hint) = check_local_auth(data_dir, "claude", claude_bin.is_some());
    let (claude_def, claude_models) = discover_claude_models();

    let (dsh_auth, dsh_hint) = check_local_auth(data_dir, "dsh", dsh_bin.is_some());
    let (dsh_def, dsh_models) = discover_dsh_models();

    let (gemini_auth, gemini_hint) = check_local_auth(data_dir, "gemini", gemini_bin.is_some());
    let (gemini_def, gemini_models) = discover_gemini_models(gemini_bin.as_deref(), &enriched);

    let (opencode_auth, opencode_hint) = check_local_auth(data_dir, "opencode", opencode_bin.is_some());
    let (opencode_def, opencode_models) = discover_opencode_models(opencode_bin.as_deref(), &enriched);

    vec![
        AgentProviderInfo {
            id: "agy".into(),
            name: "Antigravity CLI".into(),
            protocol: "acp".into(),
            installed: agy_bin.is_some(),
            binary_path: agy_bin.map(|p| p.to_string_lossy().to_string()),
            auth_state: agy_auth,
            auth_hint: agy_hint,
            default_model: agy_def,
            models: agy_models,
            supports_resume: true,
        },
        AgentProviderInfo {
            id: "codex".into(),
            name: "Codex CLI".into(),
            protocol: "native_jsonl".into(),
            installed: codex_bin.is_some(),
            binary_path: codex_bin.map(|p| p.to_string_lossy().to_string()),
            auth_state: codex_auth,
            auth_hint: codex_hint,
            default_model: codex_def,
            models: codex_models,
            supports_resume: true,
        },
        AgentProviderInfo {
            id: "dsh".into(),
            name: "DeepSeek Harness".into(),
            protocol: "acp".into(),
            installed: dsh_bin.is_some(),
            binary_path: dsh_bin.map(|p| p.to_string_lossy().to_string()),
            auth_state: dsh_auth,
            auth_hint: dsh_hint,
            default_model: dsh_def,
            models: dsh_models,
            supports_resume: true,
        },
        AgentProviderInfo {
            id: "claude".into(),
            name: "Claude Code".into(),
            protocol: "native_jsonl".into(),
            installed: claude_bin.is_some(),
            binary_path: claude_bin.map(|p| p.to_string_lossy().to_string()),
            auth_state: claude_auth,
            auth_hint: claude_hint,
            default_model: claude_def,
            models: claude_models,
            supports_resume: true,
        },
        AgentProviderInfo {
            id: "gemini".into(),
            name: "Gemini CLI".into(),
            protocol: "acp".into(),
            installed: gemini_bin.is_some(),
            binary_path: gemini_bin.map(|p| p.to_string_lossy().to_string()),
            auth_state: gemini_auth,
            auth_hint: gemini_hint,
            default_model: gemini_def,
            models: gemini_models,
            supports_resume: true,
        },
        AgentProviderInfo {
            id: "opencode".into(),
            name: "OpenCode".into(),
            protocol: "acp".into(),
            installed: opencode_bin.is_some(),
            binary_path: opencode_bin.map(|p| p.to_string_lossy().to_string()),
            auth_state: opencode_auth,
            auth_hint: opencode_hint,
            default_model: opencode_def,
            models: opencode_models,
            supports_resume: true,
        },
        AgentProviderInfo {
            id: "custom".into(),
            name: "自定义 CLI".into(),
            protocol: "custom".into(),
            installed: true,
            binary_path: None,
            auth_state: "ready".into(),
            auth_hint: None,
            default_model: None,
            models: vec![AgentModelOption {
                id: "".into(),
                label: "自定义命令".into(),
                is_default: true,
                efforts: vec![],
                default_effort: None,
            }],
            supports_resume: false,
        },
    ]
}

// ============================================================
// 真实连通性探针（ACP JSON-RPC 2.0 握手 + 最小端到端验证）
// ============================================================

fn wait_with_timeout(child: &mut std::process::Child, timeout: Duration) -> Option<std::process::ExitStatus> {
    let start = Instant::now();
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            return Some(status);
        }
        if start.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(80));
    }
}

/// 通过标准 ACP JSON-RPC 2.0 `initialize` 握手探测 ACP 原生 Agent（如 `gemini --acp`、`opencode acp`）。
fn probe_acp_handshake(bin: &Path, args: &[&str], enriched_path: &str) -> Result<(u64, String)> {
    let start = Instant::now();
    let mut child = Command::new(bin)
        .args(args)
        .env("PATH", enriched_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| anyhow!("无法启动 ACP 进程: {}", e))?;

    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientCapabilities": {},
            "clientInfo": { "name": "kerno", "version": "0.1.0" }
        }
    });

    if let Some(mut stdin) = child.stdin.take() {
        let _ = writeln!(stdin, "{}", init_req);
        let _ = stdin.flush();
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("ACP stdout 不可读"))?;
    let (tx, rx) = std::sync::mpsc::channel::<Option<String>>();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let res = match reader.read_line(&mut line) {
            Ok(n) if n > 0 => Some(line),
            _ => None,
        };
        let _ = tx.send(res);
    });

    let line_opt = rx.recv_timeout(Duration::from_secs(8)).ok().flatten();
    let _ = child.kill();
    let _ = child.wait();
    let latency = start.elapsed().as_millis() as u64;

    let Some(line) = line_opt else {
        return Err(anyhow!("ACP initialize 握手超时（8s）"));
    };
    let val: Value = serde_json::from_str(line.trim())
        .map_err(|e| anyhow!("ACP 返回非 JSON-RPC: {}", e))?;
    if let Some(res) = val.get("result") {
        let ver = res
            .get("protocolVersion")
            .and_then(|v| v.as_u64())
            .unwrap_or(1);
        let agent_name = res
            .get("agentInfo")
            .and_then(|a| a.get("name"))
            .and_then(|n| n.as_str())
            .unwrap_or("ACP Agent");
        return Ok((latency, format!("ACP v{} 握手成功 ({})", ver, agent_name)));
    }
    Err(anyhow!("ACP 握手返回异常: {}", truncate_chars(line.trim(), 120)))
}

pub fn probe_agent_provider(
    data_dir: &Path,
    provider: &str,
    model: Option<&str>,
) -> AgentProbeResult {
    let enriched = build_enriched_path();
    let start = Instant::now();

    match provider {
        "agy" => {
            let Some(bin) = find_binary_in_path("agy", &enriched) else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms: 0,
                    detail: "未安装 agy CLI".into(),
                };
            };
            let mut cmd = Command::new(&bin);
            cmd.args([
                "--output-format",
                "stream-json",
                "--mode",
                "plan",
                "--print-timeout",
                "22s",
            ]);
            let (_, agy_models) = discover_agy_models(Some(&bin), &enriched);
            let (resolved_model, resolved_effort) =
                resolve_agy_cli_model_args(model, Some("low"), &agy_models);
            if let Some(m) = resolved_model {
                cmd.args(["--model", &m]);
            }
            if let Some(ef) = resolved_effort {
                cmd.args(["--effort", &ef]);
            }
            cmd.args(["-p", "Reply with only OK"])
                .env("PATH", &enriched)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());

            let Ok(mut child) = cmd.spawn() else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms: start.elapsed().as_millis() as u64,
                    detail: "启动 agy 进程失败".into(),
                };
            };
            let stdout = child.stdout.take();
            let stderr = child.stderr.take();
            let out_handle = std::thread::spawn(move || {
                stdout
                    .map(|s| {
                        BufReader::new(s)
                            .lines()
                            .map_while(Result::ok)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            });
            let err_handle = std::thread::spawn(move || {
                stderr
                    .map(|s| {
                        BufReader::new(s)
                            .lines()
                            .map_while(Result::ok)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            });

            let status = wait_with_timeout(&mut child, Duration::from_secs(24));
            let out_lines = out_handle.join().unwrap_or_default();
            let err_lines = err_handle.join().unwrap_or_default();
            let latency_ms = start.elapsed().as_millis() as u64;

            let Some(st) = status else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms,
                    detail: "24s 响应超时".into(),
                };
            };

            let mut got_text = String::new();
            let mut got_err = None;
            for l in &out_lines {
                for p in parse_stream_line("agy", l) {
                    match p {
                        ParsedLine::Text(t) => got_text.push_str(&t),
                        ParsedLine::Error(e) => got_err = Some(e),
                        _ => {}
                    }
                }
            }
            if st.success() && got_err.is_none() && !got_text.trim().is_empty() {
                AgentProbeResult {
                    provider: provider.into(),
                    ok: true,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms,
                    detail: format!("实测通过 · 返回 “{}”", truncate_chars(got_text.trim(), 24)),
                }
            } else {
                let raw_err = got_err
                    .or_else(|| err_lines.last().cloned())
                    .unwrap_or_else(|| format!("exit {:?}", st.code()));
                let lower = raw_err.to_lowercase();
                AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: lower.contains("login") || lower.contains("auth"),
                    protocol: "acp".into(),
                    latency_ms,
                    detail: truncate_chars(&raw_err, 120),
                }
            }
        }
        "codex" => {
            let Some(bin) = find_binary_in_path("codex", &enriched) else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "native_jsonl".into(),
                    latency_ms: 0,
                    detail: "未安装 codex CLI".into(),
                };
            };
            let mut cmd = Command::new(&bin);
            cmd.args(["exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only"]);
            if let Some(m) = model.filter(|s| !s.trim().is_empty()) {
                cmd.args(["-m", m.trim()]);
            }
            cmd.arg("-")
                .env("PATH", &enriched)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            inject_saved_provider_env(&mut cmd, data_dir, "codex");

            let Ok(mut child) = cmd.spawn() else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "native_jsonl".into(),
                    latency_ms: start.elapsed().as_millis() as u64,
                    detail: "启动 codex 进程失败".into(),
                };
            };
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(b"Reply with only OK");
            }
            let stdout = child.stdout.take();
            let stderr = child.stderr.take();
            let out_handle = std::thread::spawn(move || {
                stdout
                    .map(|s| {
                        BufReader::new(s)
                            .lines()
                            .map_while(Result::ok)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            });
            let err_handle = std::thread::spawn(move || {
                stderr
                    .map(|s| {
                        BufReader::new(s)
                            .lines()
                            .map_while(Result::ok)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            });

            let status = wait_with_timeout(&mut child, Duration::from_secs(22));
            let out_lines = out_handle.join().unwrap_or_default();
            let err_lines = err_handle.join().unwrap_or_default();
            let latency_ms = start.elapsed().as_millis() as u64;

            let Some(st) = status else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "native_jsonl".into(),
                    latency_ms,
                    detail: "实测超时（22s），请检查网络或代理".into(),
                };
            };

            let mut got_text = String::new();
            let mut got_err = None;
            for l in &out_lines {
                for p in parse_stream_line("codex", l) {
                    match p {
                        ParsedLine::Text(t) => got_text.push_str(&t),
                        ParsedLine::Error(e) => got_err = Some(e),
                        _ => {}
                    }
                }
            }
            if st.success() && got_err.is_none() && !got_text.trim().is_empty() {
                AgentProbeResult {
                    provider: provider.into(),
                    ok: true,
                    auth_required: false,
                    protocol: "native_jsonl".into(),
                    latency_ms,
                    detail: format!("实测通过 · 返回 “{}”", truncate_chars(got_text.trim(), 24)),
                }
            } else {
                let reason = got_err
                    .or_else(|| err_lines.last().cloned())
                    .unwrap_or_else(|| format!("退出码 {:?}", st.code()));
                let auth_req = reason.to_lowercase().contains("login")
                    || reason.to_lowercase().contains("auth");
                AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: auth_req,
                    protocol: "native_jsonl".into(),
                    latency_ms,
                    detail: truncate_chars(&reason, 120),
                }
            }
        }
        "claude" => {
            let Some(bin) = find_binary_in_path("claude", &enriched) else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "native_jsonl".into(),
                    latency_ms: 0,
                    detail: "未安装 claude CLI".into(),
                };
            };
            let mut cmd = Command::new(&bin);
            cmd.args([
                "-p",
                "--output-format",
                "stream-json",
                "--verbose",
                "--strict-mcp-config",
                "--mcp-config",
                r#"{"mcpServers":{}}"#,
                "--no-session-persistence",
            ]);
            if let Some(m) = model.filter(|s| !s.trim().is_empty()) {
                cmd.args(["--model", m.trim()]);
            }
            cmd.env("PATH", &enriched)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            inject_saved_provider_env(&mut cmd, data_dir, "claude");

            let Ok(mut child) = cmd.spawn() else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "native_jsonl".into(),
                    latency_ms: start.elapsed().as_millis() as u64,
                    detail: "启动 claude 进程失败".into(),
                };
            };
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(b"Reply with only OK");
            }
            let stdout = child.stdout.take();
            let out_handle = std::thread::spawn(move || {
                stdout
                    .map(|s| {
                        BufReader::new(s)
                            .lines()
                            .map_while(Result::ok)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            });
            let status = wait_with_timeout(&mut child, Duration::from_secs(20));
            let out_lines = out_handle.join().unwrap_or_default();
            let latency_ms = start.elapsed().as_millis() as u64;

            let Some(st) = status else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "native_jsonl".into(),
                    latency_ms,
                    detail: "20s 响应超时，请检查本机 Anthropic 网络代理或终端执行 claude 验证".into(),
                };
            };
            let mut got_text = String::new();
            let mut got_err = None;
            for l in &out_lines {
                for p in parse_stream_line("claude", l) {
                    match p {
                        ParsedLine::Text(t) => got_text.push_str(&t),
                        ParsedLine::Error(e) => got_err = Some(e),
                        _ => {}
                    }
                }
            }
            if st.success() && got_err.is_none() && !got_text.trim().is_empty() {
                AgentProbeResult {
                    provider: provider.into(),
                    ok: true,
                    auth_required: false,
                    protocol: "native_jsonl".into(),
                    latency_ms,
                    detail: format!("实测通过 · 返回 “{}”", truncate_chars(got_text.trim(), 24)),
                }
            } else {
                let detail = got_err.unwrap_or_else(|| format!("未返回有效回复 (exit {:?})", st.code()));
                AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: detail.to_lowercase().contains("auth") || detail.to_lowercase().contains("login"),
                    protocol: "native_jsonl".into(),
                    latency_ms,
                    detail: truncate_chars(&detail, 120),
                }
            }
        }
        "gemini" => {
            let Some(bin) = find_binary_in_path("gemini", &enriched) else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms: 0,
                    detail: "未安装 gemini CLI".into(),
                };
            };
            let handshake = probe_acp_handshake(&bin, &["--acp"], &enriched);
            if let Err(e) = handshake {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms: start.elapsed().as_millis() as u64,
                    detail: e.to_string(),
                };
            }
            // 再做真实最小请求验证，避免个人 OAuth 已被服务端拒用时误报绿灯
            let mut cmd = Command::new(&bin);
            cmd.args([
                "-p",
                "Reply with only OK",
                "-o",
                "stream-json",
                "--skip-trust",
                "--approval-mode",
                "plan",
            ]);
            if let Some(m) = model.filter(|s| {
                let t = s.trim();
                !t.is_empty() && t != "auto"
            }) {
                cmd.args(["-m", m.trim()]);
            }
            cmd.env("PATH", &enriched)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            inject_saved_provider_env(&mut cmd, data_dir, "gemini");

            let Ok(mut child) = cmd.spawn() else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms: start.elapsed().as_millis() as u64,
                    detail: "启动 gemini 失败".into(),
                };
            };
            let stdout = child.stdout.take();
            let stderr = child.stderr.take();
            let out_handle = std::thread::spawn(move || {
                stdout
                    .map(|s| {
                        BufReader::new(s)
                            .lines()
                            .map_while(Result::ok)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            });
            let err_handle = std::thread::spawn(move || {
                stderr
                    .map(|s| {
                        BufReader::new(s)
                            .lines()
                            .map_while(Result::ok)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            });
            let status = wait_with_timeout(&mut child, Duration::from_secs(20));
            let out_lines = out_handle.join().unwrap_or_default();
            let err_lines = err_handle.join().unwrap_or_default();
            let latency_ms = start.elapsed().as_millis() as u64;

            let Some(st) = status else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms,
                    detail: "20s 响应超时".into(),
                };
            };
            let mut got_text = String::new();
            let mut got_err = None;
            for l in &out_lines {
                for p in parse_stream_line("gemini", l) {
                    match p {
                        ParsedLine::Text(t) => got_text.push_str(&t),
                        ParsedLine::Error(e) => got_err = Some(e),
                        _ => {}
                    }
                }
            }
            if st.success() && got_err.is_none() && !got_text.trim().is_empty() {
                AgentProbeResult {
                    provider: provider.into(),
                    ok: true,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms,
                    detail: format!(
                        "ACP & 模型实测通过 · 返回 “{}”",
                        truncate_chars(got_text.trim(), 24)
                    ),
                }
            } else {
                let raw_err = got_err
                    .or_else(|| {
                        err_lines
                            .iter()
                            .find(|l| {
                                let t = l.trim();
                                !t.is_empty() && !t.starts_with("Warning:")
                            })
                            .cloned()
                    })
                    .or_else(|| err_lines.last().cloned())
                    .unwrap_or_else(|| format!("exit {:?}", st.code()));
                let lower = raw_err.to_lowercase();
                AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: lower.contains("auth")
                        || lower.contains("login")
                        || lower.contains("no longer supported")
                        || lower.contains("google_cloud_project"),
                    protocol: "acp".into(),
                    latency_ms,
                    detail: truncate_chars(&raw_err, 120),
                }
            }
        }
        "dsh" => {
            let Some(bin) = find_binary_in_path("dsh", &enriched) else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms: 0,
                    detail: "未安装 dsh CLI（可执行 npm i -g @deepseek-ai/dsh@latest）".into(),
                };
            };
            let handshake = probe_acp_handshake(&bin, &["--profile", "acp"], &enriched);
            let acp_info = match handshake {
                Ok((_, info)) => info,
                Err(e) => {
                    return AgentProbeResult {
                        provider: provider.into(),
                        ok: false,
                        auth_required: false,
                        protocol: "acp".into(),
                        latency_ms: start.elapsed().as_millis() as u64,
                        detail: e.to_string(),
                    };
                }
            };
            let (auth_state, auth_hint) = check_local_auth(data_dir, "dsh", true);
            if auth_state == "needs_auth" {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: true,
                    protocol: "acp".into(),
                    latency_ms: start.elapsed().as_millis() as u64,
                    detail: format!(
                        "{}，但尚未配置凭据（{}）",
                        acp_info,
                        auth_hint.unwrap_or_else(|| "请配置 DEEPSEEK_API_KEY".into())
                    ),
                };
            }
            let mut cmd = Command::new(&bin);
            cmd.args([
                "--profile",
                "headless",
                "--json",
                "--permission-mode",
                "workspace-write",
                "--approval-policy",
                "never",
                "-",
            ])
            .env("PATH", &enriched)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
            inject_saved_provider_env(&mut cmd, data_dir, "dsh");

            let Ok(mut child) = cmd.spawn() else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms: start.elapsed().as_millis() as u64,
                    detail: "启动 dsh headless 进程失败".into(),
                };
            };
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(b"Reply with only OK");
            }
            let stdout = child.stdout.take();
            let stderr = child.stderr.take();
            let out_handle = std::thread::spawn(move || {
                stdout
                    .map(|s| {
                        BufReader::new(s)
                            .lines()
                            .map_while(Result::ok)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            });
            let err_handle = std::thread::spawn(move || {
                stderr
                    .map(|s| {
                        BufReader::new(s)
                            .lines()
                            .map_while(Result::ok)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            });

            let status = wait_with_timeout(&mut child, Duration::from_secs(20));
            let out_lines = out_handle.join().unwrap_or_default();
            let err_lines = err_handle.join().unwrap_or_default();
            let latency_ms = start.elapsed().as_millis() as u64;

            let Some(st) = status else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms,
                    detail: "20s 响应超时".into(),
                };
            };
            let mut got_text = String::new();
            let mut got_err = None;
            for l in &out_lines {
                for p in parse_stream_line("dsh", l) {
                    match p {
                        ParsedLine::Text(t) => got_text.push_str(&t),
                        ParsedLine::Error(e) => got_err = Some(e),
                        _ => {}
                    }
                }
            }
            if st.success() && got_err.is_none() && !got_text.trim().is_empty() {
                AgentProbeResult {
                    provider: provider.into(),
                    ok: true,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms,
                    detail: format!(
                        "ACP & 模型实测通过 · 返回 “{}”",
                        truncate_chars(got_text.trim(), 24)
                    ),
                }
            } else {
                let raw_err = got_err
                    .or_else(|| err_lines.last().cloned())
                    .unwrap_or_else(|| format!("exit {:?}", st.code()));
                let lower = raw_err.to_lowercase();
                AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: lower.contains("api_key")
                        || lower.contains("api key")
                        || lower.contains("auth")
                        || lower.contains("credential")
                        || lower.contains("unauthorized"),
                    protocol: "acp".into(),
                    latency_ms,
                    detail: truncate_chars(&raw_err, 120),
                }
            }
        }
        "opencode" => {
            let Some(bin) = find_binary_in_path("opencode", &enriched) else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms: 0,
                    detail: "未安装 opencode CLI".into(),
                };
            };
            let handshake = probe_acp_handshake(&bin, &["acp"], &enriched);
            if let Err(e) = handshake {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms: start.elapsed().as_millis() as u64,
                    detail: e.to_string(),
                };
            }
            // 再做一次最小模型调用验证证书与所选模型是否真正可连通
            let mut cmd = Command::new(&bin);
            cmd.args(["run", "--format", "json"]);
            if let Some(m) = model.filter(|s| !s.trim().is_empty()) {
                cmd.args(["-m", m.trim()]);
            }
            cmd.arg("Reply with only OK")
                .env("PATH", &enriched)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            inject_saved_provider_env(&mut cmd, data_dir, "opencode");

            let Ok(mut child) = cmd.spawn() else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms: start.elapsed().as_millis() as u64,
                    detail: "启动 opencode 失败".into(),
                };
            };
            let stdout = child.stdout.take();
            let out_handle = std::thread::spawn(move || {
                stdout
                    .map(|s| {
                        BufReader::new(s)
                            .lines()
                            .map_while(Result::ok)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            });
            let status = wait_with_timeout(&mut child, Duration::from_secs(18));
            let out_lines = out_handle.join().unwrap_or_default();
            let latency_ms = start.elapsed().as_millis() as u64;

            let Some(st) = status else {
                return AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms,
                    detail: "18s 响应超时".into(),
                };
            };
            let mut got_text = String::new();
            let mut got_err = None;
            for l in &out_lines {
                for p in parse_stream_line("opencode", l) {
                    match p {
                        ParsedLine::Text(t) => got_text.push_str(&t),
                        ParsedLine::Error(e) => got_err = Some(e),
                        _ => {}
                    }
                }
            }
            if st.success() && got_err.is_none() && !got_text.trim().is_empty() {
                AgentProbeResult {
                    provider: provider.into(),
                    ok: true,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms,
                    detail: format!("ACP & 模型实测通过 · 返回 “{}”", truncate_chars(got_text.trim(), 24)),
                }
            } else {
                AgentProbeResult {
                    provider: provider.into(),
                    ok: false,
                    auth_required: false,
                    protocol: "acp".into(),
                    latency_ms,
                    detail: truncate_chars(
                        &got_err.unwrap_or_else(|| format!("模型调用失败 (exit {:?})", st.code())),
                        120,
                    ),
                }
            }
        }
        _ => AgentProbeResult {
            provider: provider.into(),
            ok: true,
            auth_required: false,
            protocol: "custom".into(),
            latency_ms: 0,
            detail: "自定义 CLI 命令".into(),
        },
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folds_agy_models_and_resolves_reasoning_effort() {
        let sample = "\r⠋ Fetching available models...\rgemini-4-neon-high            Gemini Neon (High)\n\
gemini-4-neon-xhigh           Gemini Neon (XHigh)\n\
gemini-4-neon-medium          Gemini Neon (Medium)\n\
gemini-4-neon-low             Gemini Neon (Low)\n\
gemini-4-carbon-high          Gemini Carbon (High)\n\
gemini-4-carbon-low           Gemini Carbon (Low)\n\
gemini-pro-orchestrator-neon  Orchestrator (Neon)\n";

        let models = parse_agy_models_stdout(sample);
        // 默认模型 + Neon + Carbon + Orchestrator = 4 项（而不是 7 项）
        assert_eq!(models.len(), 4);
        let neon = models.iter().find(|m| m.id == "gemini-4-neon").unwrap();
        assert_eq!(neon.label, "Gemini Neon");
        assert_eq!(neon.efforts, vec!["low", "medium", "high", "xhigh"]);
        assert_eq!(neon.default_effort.as_deref(), Some("medium"));

        let carbon = models.iter().find(|m| m.id == "gemini-4-carbon").unwrap();
        assert_eq!(carbon.efforts, vec!["low", "high"]);

        let orch = models.iter().find(|m| m.id == "gemini-pro-orchestrator-neon").unwrap();
        assert!(orch.efforts.is_empty());

        // 基础模型 + 推理强度映射回真实 CLI 模型 ID
        assert_eq!(
            resolve_agy_cli_model_args(Some("gemini-4-neon"), Some("xhigh"), &models),
            (Some("gemini-4-neon-xhigh".to_string()), None)
        );
        // Carbon 不支持 xhigh，安全回退到 carbon 默认强度 high
        assert_eq!(
            resolve_agy_cli_model_args(Some("gemini-4-carbon"), Some("xhigh"), &models),
            (Some("gemini-4-carbon-high".to_string()), None)
        );
        // 默认模型 + 推理强度透传 --effort
        assert_eq!(
            resolve_agy_cli_model_args(Some(""), Some("high"), &models),
            (None, Some("high".to_string()))
        );
    }

}
