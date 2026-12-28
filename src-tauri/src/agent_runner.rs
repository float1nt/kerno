use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use crate::db::{query_max_op_seq, AppState};
use crate::hlc::format_agent_device_id;
use crate::markdown_io::parse_markdown_to_block_ops;
use crate::models::{
    AgentAffectedItem, AgentApiKeyStatus, AgentModelOption, AgentProbeResult, AgentProviderInfo,
    AgentRunChanges, AgentRunRecord, AgentRunRequest, AgentStreamEvent, AgentThreadDetail,
    AgentThreadSummary, ExternalChangePayload, InsertDraftResult, UndoAgentRunResult,
};
use crate::mutation_engine::{apply_ops_in_tx, apply_ops_with_device};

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

fn user_home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE").map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

/// 构造补齐后的跨平台 PATH：macOS GUI 进程默认不继承 Homebrew / ~/.local/bin，
/// 同时把当前 kerno 可执行文件目录前置，确保被拉起的外部 AI 永远可以直接调用 `kerno` CLI。
pub fn build_enriched_path() -> String {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut push_dir = |p: PathBuf| {
        if p.as_os_str().is_empty() {
            return;
        }
        let key = p.to_string_lossy().to_string();
        if seen.insert(key) {
            dirs.push(p);
        }
    };

    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            push_dir(parent.to_path_buf());
        }
    }

    #[cfg(unix)]
    {
        if let Some(h) = user_home_dir() {
            push_dir(h.join(".local").join("bin"));
            push_dir(h.join(".cargo").join("bin"));
            push_dir(h.join(".npm-global").join("bin"));
            push_dir(h.join(".volta").join("bin"));
            push_dir(h.join(".bun").join("bin"));
        }
        #[cfg(target_os = "macos")]
        {
            push_dir(PathBuf::from("/opt/homebrew/bin"));
            push_dir(PathBuf::from("/opt/homebrew/sbin"));
        }
        push_dir(PathBuf::from("/usr/local/bin"));
        push_dir(PathBuf::from("/usr/bin"));
        push_dir(PathBuf::from("/bin"));
    }

    #[cfg(windows)]
    {
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let base = PathBuf::from(local_app);
            push_dir(base.join("Kerno").join("bin"));
            push_dir(base.join("Kerno"));
        }
        if let Ok(appdata) = std::env::var("APPDATA") {
            push_dir(PathBuf::from(appdata).join("npm"));
        }
        if let Some(p) = user_home_dir() {
            push_dir(p.join(".cargo").join("bin"));
            push_dir(p.join(".local").join("bin"));
        }
    }

    if let Some(existing) = std::env::var_os("PATH") {
        for p in std::env::split_paths(&existing) {
            push_dir(p);
        }
    }

    std::env::join_paths(dirs)
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|_| std::env::var("PATH").unwrap_or_default())
}

fn find_binary_in_path(name: &str, enriched_path: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    let candidates = [
        format!("{}.exe", name),
        format!("{}.cmd", name),
        format!("{}.bat", name),
        name.to_string(),
    ];
    #[cfg(not(windows))]
    let candidates = [name.to_string()];

    for dir in std::env::split_paths(enriched_path) {
        for cand in &candidates {
            let full = dir.join(cand);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

// ============================================================
// 静态/本地配置级快速鉴权检测 & 动态模型发现（零卡顿）
// ============================================================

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

fn discover_agy_models(bin: Option<&Path>, enriched_path: &str) -> (Option<String>, Vec<AgentModelOption>) {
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

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
struct StoredProviderSecret {
    #[serde(default)]
    api_key: String,
    #[serde(default)]
    base_url: Option<String>,
}

fn provider_env_spec(provider: &str) -> Option<(&'static str, Option<&'static str>)> {
    match provider {
        "dsh" => Some(("DEEPSEEK_API_KEY", Some("DEEPSEEK_BASE_URL"))),
        "gemini" => Some(("GEMINI_API_KEY", None)),
        "codex" => Some(("OPENAI_API_KEY", Some("OPENAI_BASE_URL"))),
        "claude" => Some(("ANTHROPIC_API_KEY", Some("ANTHROPIC_BASE_URL"))),
        "opencode" => Some(("OPENAI_API_KEY", Some("OPENAI_BASE_URL"))),
        _ => None,
    }
}

fn secrets_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join("agent_secrets.json")
}

fn load_saved_secrets(data_dir: &Path) -> HashMap<String, StoredProviderSecret> {
    let path = secrets_file_path(data_dir);
    let Ok(raw) = std::fs::read_to_string(path) else {
        return HashMap::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn write_private_file(path: &Path, content: &str) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, content)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn write_saved_secrets(
    data_dir: &Path,
    map: &HashMap<String, StoredProviderSecret>,
) -> Result<()> {
    let path = secrets_file_path(data_dir);
    let body = serde_json::to_string_pretty(map)?;
    write_private_file(&path, &body)
}

pub fn mask_api_key(key: &str) -> String {
    let chars: Vec<char> = key.trim().chars().collect();
    if chars.len() <= 8 {
        return "••••••••".to_string();
    }
    let head: String = chars.iter().take(4).collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{}••••{}", head, tail)
}

fn dsh_dotenv_path() -> Option<PathBuf> {
    let dir = std::env::var_os("DSH_HOME")
        .map(PathBuf::from)
        .or_else(|| user_home_dir().map(|h| h.join(".dsh")))?;
    Some(dir.join(".env"))
}

fn read_dotenv_var(path: &Path, key: &str) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim() == key {
                let val = v.trim().trim_matches('"').trim_matches('\'');
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

fn sync_dsh_dotenv(api_key: Option<&str>, base_url: Option<&str>) {
    let Some(env_path) = dsh_dotenv_path() else {
        return;
    };
    let existing = std::fs::read_to_string(&env_path).unwrap_or_default();
    let mut lines: Vec<String> = existing
        .lines()
        .filter(|l| {
            let t = l.trim();
            !t.starts_with("DEEPSEEK_API_KEY=") && !t.starts_with("DEEPSEEK_BASE_URL=")
        })
        .map(|s| s.to_string())
        .collect();

    if let Some(k) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
        lines.push(format!("DEEPSEEK_API_KEY={}", k));
    }
    if let Some(u) = base_url.map(str::trim).filter(|s| !s.is_empty()) {
        lines.push(format!("DEEPSEEK_BASE_URL={}", u));
    }
    let body = if lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", lines.join("\n"))
    };
    let _ = write_private_file(&env_path, &body);
}

fn build_api_key_status(
    provider: &str,
    secrets: &HashMap<String, StoredProviderSecret>,
) -> Option<AgentApiKeyStatus> {
    let (env_var, base_url_env) = provider_env_spec(provider)?;
    if let Some(sec) = secrets.get(provider) {
        if !sec.api_key.trim().is_empty() {
            return Some(AgentApiKeyStatus {
                provider: provider.to_string(),
                env_var: env_var.to_string(),
                base_url_env_var: base_url_env.map(|s| s.to_string()),
                configured: true,
                masked_key: Some(mask_api_key(&sec.api_key)),
                base_url: sec.base_url.clone(),
                source: "kerno".to_string(),
            });
        }
    }
    if let Ok(env_val) = std::env::var(env_var) {
        if !env_val.trim().is_empty() {
            let base_val = base_url_env
                .and_then(|k| std::env::var(k).ok())
                .filter(|v| !v.trim().is_empty());
            return Some(AgentApiKeyStatus {
                provider: provider.to_string(),
                env_var: env_var.to_string(),
                base_url_env_var: base_url_env.map(|s| s.to_string()),
                configured: true,
                masked_key: Some(mask_api_key(&env_val)),
                base_url: base_val,
                source: "env".to_string(),
            });
        }
    }
    if provider == "dsh" {
        if let Some(env_path) = dsh_dotenv_path() {
            if let Some(val) = read_dotenv_var(&env_path, "DEEPSEEK_API_KEY") {
                let base_val = read_dotenv_var(&env_path, "DEEPSEEK_BASE_URL");
                return Some(AgentApiKeyStatus {
                    provider: provider.to_string(),
                    env_var: env_var.to_string(),
                    base_url_env_var: base_url_env.map(|s| s.to_string()),
                    configured: true,
                    masked_key: Some(mask_api_key(&val)),
                    base_url: base_val,
                    source: "dotenv".to_string(),
                });
            }
        }
    }
    Some(AgentApiKeyStatus {
        provider: provider.to_string(),
        env_var: env_var.to_string(),
        base_url_env_var: base_url_env.map(|s| s.to_string()),
        configured: false,
        masked_key: None,
        base_url: secrets.get(provider).and_then(|s| s.base_url.clone()),
        source: "none".to_string(),
    })
}

pub fn get_agent_api_keys_status(data_dir: &Path) -> Vec<AgentApiKeyStatus> {
    let secrets = load_saved_secrets(data_dir);
    ["dsh", "gemini", "codex", "claude", "opencode"]
        .iter()
        .filter_map(|p| build_api_key_status(p, &secrets))
        .collect()
}

pub fn save_agent_api_key(
    data_dir: &Path,
    provider: &str,
    api_key: Option<&str>,
    base_url: Option<&str>,
) -> Result<AgentApiKeyStatus> {
    if provider_env_spec(provider).is_none() {
        return Err(anyhow!("该引擎不需要单独配置 API Key: {}", provider));
    }
    let mut secrets = load_saved_secrets(data_dir);
    let clean_url = base_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    match api_key {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                secrets.remove(provider);
                if provider == "dsh" {
                    sync_dsh_dotenv(None, None);
                }
            } else {
                secrets.insert(
                    provider.to_string(),
                    StoredProviderSecret {
                        api_key: trimmed.to_string(),
                        base_url: clean_url.clone(),
                    },
                );
                if provider == "dsh" {
                    sync_dsh_dotenv(Some(trimmed), clean_url.as_deref());
                }
            }
        }
        None => {
            if let Some(existing) = secrets.get_mut(provider) {
                existing.base_url = clean_url.clone();
                if provider == "dsh" {
                    sync_dsh_dotenv(Some(&existing.api_key), clean_url.as_deref());
                }
            }
        }
    }

    write_saved_secrets(data_dir, &secrets)?;
    build_api_key_status(provider, &secrets).ok_or_else(|| anyhow!("无法读取凭据状态"))
}

fn inject_saved_provider_env(cmd: &mut Command, data_dir: &Path, provider: &str) {
    let secrets = load_saved_secrets(data_dir);
    if provider == "opencode" {
        // OpenCode 支持多厂商模型，把用户已在 Kerno 中配置好的各厂商 Key 一并注入
        for p in ["dsh", "gemini", "codex", "claude", "opencode"] {
            if let (Some((env_k, base_k)), Some(sec)) = (provider_env_spec(p), secrets.get(p)) {
                if !sec.api_key.trim().is_empty() {
                    cmd.env(env_k, sec.api_key.trim());
                }
                if let (Some(bk), Some(u)) = (base_k, sec.base_url.as_deref()) {
                    if !u.trim().is_empty() {
                        cmd.env(bk, u.trim());
                    }
                }
            }
        }
        return;
    }
    if let (Some((env_k, base_k)), Some(sec)) =
        (provider_env_spec(provider), secrets.get(provider))
    {
        if !sec.api_key.trim().is_empty() {
            cmd.env(env_k, sec.api_key.trim());
        }
        if let (Some(bk), Some(u)) = (base_k, sec.base_url.as_deref()) {
            if !u.trim().is_empty() {
                cmd.env(bk, u.trim());
            }
        }
    }
}

fn has_saved_key(data_dir: &Path, provider: &str) -> bool {
    load_saved_secrets(data_dir)
        .get(provider)
        .map(|s| !s.api_key.trim().is_empty())
        .unwrap_or(false)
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

fn resolve_kerno_cli_cmd() -> String {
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

fn truncate_chars(s: &str, max_chars: usize) -> String {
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
pub fn collect_run_changes(
    conn: &Connection,
    before_seq: i64,
    expected_device_id: Option<&str>,
) -> Result<(i64, AgentRunChanges)> {
    let after_seq = query_max_op_seq(conn)?;
    let Some(target_device) = expected_device_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok((
            after_seq,
            AgentRunChanges {
                tx_ids: vec![],
                op_count: 0,
                affected_items: vec![],
            },
        ));
    };
    if after_seq <= before_seq {
        return Ok((
            after_seq,
            AgentRunChanges {
                tx_ids: vec![],
                op_count: 0,
                affected_items: vec![],
            },
        ));
    }

    let mut tx_ids: Vec<String> = Vec::new();
    let mut seen_tx: HashSet<String> = HashSet::new();
    let mut op_count: usize = 0;
    let mut container_ids: HashSet<String> = HashSet::new();

    {
        let mut stmt = conn.prepare(
            "SELECT o.tx_id, o.entity_id, o.payload, b.page_id, b.type, b.parent_id, p.type
             FROM op_log o
             LEFT JOIN blocks b ON b.id = o.entity_id
             LEFT JOIN blocks p ON p.id = b.parent_id
             WHERE o.seq > ?1 AND o.seq <= ?2 AND o.device_id = ?3
             ORDER BY o.seq ASC",
        )?;
        let rows = stmt.query_map(params![before_seq, after_seq, target_device], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, Option<String>>(6)?,
            ))
        })?;

        for row in rows {
            let (tx_id, entity_id, payload_str, b_page_id, b_type, b_parent_id, p_type) = row?;
            op_count += 1;
            if seen_tx.insert(tx_id.clone()) {
                tx_ids.push(tx_id);
            }
            if let Some(pid) = b_page_id {
                container_ids.insert(pid);
            }
            if b_type.as_deref() == Some("database") || b_type.as_deref() == Some("page") {
                container_ids.insert(entity_id.clone());
            }
            if p_type.as_deref() == Some("database") {
                if let Some(dbid) = b_parent_id {
                    container_ids.insert(dbid);
                }
            }
            if let Ok(val) = serde_json::from_str::<Value>(&payload_str) {
                for key in ["page_id", "db_id"] {
                    if let Some(id) = val.get(key).and_then(|v| v.as_str()) {
                        container_ids.insert(id.to_string());
                    }
                }
            }
        }
    }

    let mut affected_items: Vec<AgentAffectedItem> = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT id, type, content, plain_text FROM blocks
             WHERE id = ?1 AND type IN ('page', 'database')",
        )?;
        for cid in container_ids {
            if let Ok((id, btype, content_str, plain_text)) = stmt.query_row(params![cid], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            }) {
                let c: Value = serde_json::from_str(&content_str).unwrap_or(Value::Null);
                let title = c
                    .get("title")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&plain_text)
                    .to_string();
                let icon = c
                    .get("icon")
                    .and_then(|v| v.as_str())
                    .unwrap_or(if btype == "database" {
                        "icon:database"
                    } else {
                        "icon:file-text"
                    })
                    .to_string();
                affected_items.push(AgentAffectedItem {
                    id,
                    title: if title.is_empty() {
                        "无标题".to_string()
                    } else {
                        title
                    },
                    icon,
                    item_type: btype,
                });
            }
        }
    }
    affected_items.sort_by(|a, b| a.title.cmp(&b.title));

    Ok((
        after_seq,
        AgentRunChanges {
            tx_ids,
            op_count,
            affected_items,
        },
    ))
}

/// 在单一 SQLite 写事务内完成：
/// 1) 逐笔核验事务归属（必须全部来自 `<host>.agent_<run_id>`，拒绝旧版无法核实或混入其他来源的事务）；
/// 2) 冲突保护（检查目标在 AI 写入后是否被后续修改，以及拟删除父块下是否存在用户新增子块）；
/// 3) 校验全通过后按逆序原子执行全部逆操作，绝不出现部分回滚。
pub fn undo_agent_run_txs(
    state: &AppState,
    run_id: &str,
    tx_ids: &[String],
) -> Result<UndoAgentRunResult> {
    let expected_device_id = format_agent_device_id(&state.device_id, run_id)
        .ok_or_else(|| anyhow!("缺少合法的 AI 运行标识，无法核实事务来源，已拒绝批量撤销"))?;

    let mut ordered_tx_ids: Vec<String> = Vec::new();
    let mut tx_id_set: HashSet<String> = HashSet::new();
    for tid in tx_ids {
        let clean = tid.trim();
        if !clean.is_empty() && tx_id_set.insert(clean.to_string()) {
            ordered_tx_ids.push(clean.to_string());
        }
    }
    if ordered_tx_ids.is_empty() {
        return Err(anyhow!("未提供可撤销的事务列表"));
    }

    let mut conn = state
        .write_conn
        .lock()
        .map_err(|e| anyhow!(e.to_string()))?;
    let mut clk = state.clock.lock().map_err(|e| anyhow!(e.to_string()))?;

    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;

    let mut max_seq_by_entity: HashMap<(String, String), i64> = HashMap::new();
    let mut per_tx_inverse_ops: Vec<(String, Vec<crate::models::MutationOp>)> = Vec::new();
    let mut blocks_to_soft_delete: HashSet<String> = HashSet::new();

    {
        let mut stmt = tx.prepare(
            "SELECT seq, device_id, entity_type, entity_id, inverse_payload
             FROM op_log
             WHERE tx_id = ?1
             ORDER BY seq ASC",
        )?;

        for tid in &ordered_tx_ids {
            let rows = stmt.query_map(params![tid], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            })?;

            let mut row_count = 0usize;
            let mut tx_inverses: Vec<crate::models::MutationOp> = Vec::new();

            for row in rows {
                let (seq, dev_id, entity_type, entity_id, inv_json) = row?;
                row_count += 1;
                if dev_id != expected_device_id {
                    return Err(anyhow!(
                        "无法核实事务 {} 的 AI 来源（来源标记为 {}，非本次运行），已拒绝批量撤销",
                        tid,
                        dev_id
                    ));
                }
                let entry = max_seq_by_entity
                    .entry((entity_type, entity_id))
                    .or_insert(seq);
                if seq > *entry {
                    *entry = seq;
                }
                if let Some(inv_str) = inv_json {
                    let op: crate::models::MutationOp = serde_json::from_str(&inv_str)?;
                    if let crate::models::MutationOp::SoftDeleteBlock { ref id } = op {
                        blocks_to_soft_delete.insert(id.clone());
                    }
                    tx_inverses.push(op);
                }
            }

            if row_count == 0 {
                return Err(anyhow!("事务 {} 不存在或无法核实来源，已拒绝批量撤销", tid));
            }
            tx_inverses.reverse();
            per_tx_inverse_ops.push((tid.clone(), tx_inverses));
        }
    }

    // 冲突检测 A：任意被本次 AI 修改过的实体，若在其后存在不在本次撤销列表内的 op_log 写入，则整批拒绝撤销
    {
        let mut conflict_stmt = tx.prepare(
            "SELECT tx_id, device_id FROM op_log
             WHERE seq > ?1 AND entity_type = ?2 AND entity_id = ?3
             ORDER BY seq ASC",
        )?;
        for ((entity_type, entity_id), max_seq) in &max_seq_by_entity {
            let rows = conflict_stmt.query_map(params![max_seq, entity_type, entity_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            for row in rows {
                let (later_tx, _later_dev) = row?;
                if !tx_id_set.contains(&later_tx) {
                    return Err(anyhow!(
                        "检测到 {}（{}）在 AI 修改后已被后续编辑，为保护你的新内容已中止本次批量撤销",
                        entity_type,
                        entity_id
                    ));
                }
            }
        }
    }

    // 冲突检测 B：若撤销会软删除 AI 新建的父块，检查其下是否存在并非由本次 AI 创建的新增存活子块
    if !blocks_to_soft_delete.is_empty() {
        let mut desc_stmt = tx.prepare(
            "WITH RECURSIVE sub(id) AS (
                 SELECT id FROM blocks WHERE parent_id = ?1 AND deleted_at IS NULL
                 UNION ALL
                 SELECT b.id FROM blocks b JOIN sub s ON b.parent_id = s.id WHERE b.deleted_at IS NULL
             )
             SELECT id FROM sub",
        )?;
        for del_id in &blocks_to_soft_delete {
            let rows = desc_stmt.query_map(params![del_id], |r| r.get::<_, String>(0))?;
            for row in rows {
                let desc_id = row?;
                if !blocks_to_soft_delete.contains(&desc_id) {
                    return Err(anyhow!(
                        "检测到你在 AI 新建的块（{}）下新增了子内容（{}），为防止连带误删已中止撤销",
                        del_id,
                        desc_id
                    ));
                }
            }
        }
    }

    // 全部校验通过：在同一写事务内按逆序执行全部逆操作
    let mut all_inverse_ops: Vec<crate::models::MutationOp> = Vec::new();
    let mut undone_tx_count: usize = 0;
    for (_tid, ops) in per_tx_inverse_ops.into_iter().rev() {
        if !ops.is_empty() {
            undone_tx_count += 1;
            all_inverse_ops.extend(ops);
        }
    }

    let reverted_ops = all_inverse_ops.len();
    if !all_inverse_ops.is_empty() {
        apply_ops_in_tx(&tx, &mut clk, &all_inverse_ops, false, None)?;
    }

    tx.commit()?;
    state.record_local_op_seq(&conn);
    Ok(UndoAgentRunResult {
        undone_tx_count,
        reverted_ops,
    })
}

/// 将 AI 产出的 Markdown 草稿追加到目标页面末尾，并使用 `<host>.agent_<run_id>` 标记来源，
/// 使草稿可独立核验并随本次运行安全撤销，同时不改变后续普通桌面写入的设备标识。
pub fn append_markdown_draft(
    state: &AppState,
    page_id: &str,
    markdown: &str,
    run_id: &str,
) -> Result<InsertDraftResult> {
    let agent_device_id = format_agent_device_id(&state.device_id, run_id)
        .ok_or_else(|| anyhow!("无效的 AI 运行标识，无法写入草稿"))?;

    let mut conn = state
        .write_conn
        .lock()
        .map_err(|e| anyhow!(e.to_string()))?;
    let mut clk = state.clock.lock().map_err(|e| anyhow!(e.to_string()))?;

    let last_rank: Option<String> = conn
        .query_row(
            "SELECT rank FROM blocks
             WHERE parent_id = ?1 AND deleted_at IS NULL
             ORDER BY rank DESC LIMIT 1",
            params![page_id],
            |r| r.get(0),
        )
        .ok();

    let ops = parse_markdown_to_block_ops(
        &conn,
        page_id,
        page_id,
        markdown,
        last_rank.as_deref(),
    )?;
    if ops.is_empty() {
        return Err(anyhow!("草稿内容为空，未生成可插入块"));
    }
    let block_count = ops.len();
    let res = apply_ops_with_device(&mut conn, &mut clk, &ops, true, Some(&agent_device_id))?;
    state.record_local_op_seq(&conn);
    Ok(InsertDraftResult {
        tx_id: res.tx_id,
        block_count,
    })
}

fn build_provider_command(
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
                },
            )),
            Err(_) => (
                before_seq,
                AgentRunChanges {
                    tx_ids: vec![],
                    op_count: 0,
                    affected_items: vec![],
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

pub fn list_agent_threads(conn: &Connection) -> Result<Vec<AgentThreadSummary>> {
    let mut stmt = conn.prepare(
        "SELECT t.id, t.title, t.provider, t.model, t.effort, t.session_id,
                t.target_id, t.target_type, t.target_title, t.created_at, t.updated_at,
                (SELECT COUNT(*) FROM agent_runs r WHERE r.thread_id = t.id) AS run_count,
                COALESCE(
                    (SELECT CASE WHEN LENGTH(TRIM(r.text)) > 0 THEN r.text ELSE r.prompt END
                     FROM agent_runs r
                     WHERE r.thread_id = t.id
                     ORDER BY r.created_at DESC
                     LIMIT 1),
                    ''
                ) AS last_preview
         FROM agent_threads t
         ORDER BY t.updated_at DESC
         LIMIT 100",
    )?;

    let rows = stmt.query_map([], |r| {
        let preview_raw: String = r.get(12)?;
        let preview = preview_raw
            .replace('\n', " ")
            .chars()
            .take(120)
            .collect::<String>();
        Ok(AgentThreadSummary {
            id: r.get(0)?,
            title: r.get(1)?,
            provider: r.get(2)?,
            model: r.get(3)?,
            effort: r.get(4)?,
            session_id: r.get(5)?,
            target_id: r.get(6)?,
            target_type: r.get(7)?,
            target_title: r.get(8)?,
            created_at: r.get(9)?,
            updated_at: r.get(10)?,
            run_count: r.get::<_, i64>(11)?.max(0) as usize,
            last_preview: preview,
        })
    })?;

    let mut out = Vec::new();
    for item in rows {
        out.push(item?);
    }
    Ok(out)
}

pub fn load_agent_thread(
    conn: &Connection,
    thread_id: &str,
) -> Result<Option<AgentThreadDetail>> {
    let thread_opt: Option<AgentThreadSummary> = conn
        .query_row(
            "SELECT id, title, provider, model, effort, session_id,
                    target_id, target_type, target_title, created_at, updated_at
             FROM agent_threads
             WHERE id = ?1",
            params![thread_id],
            |r| {
                Ok(AgentThreadSummary {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    provider: r.get(2)?,
                    model: r.get(3)?,
                    effort: r.get(4)?,
                    session_id: r.get(5)?,
                    target_id: r.get(6)?,
                    target_type: r.get(7)?,
                    target_title: r.get(8)?,
                    created_at: r.get(9)?,
                    updated_at: r.get(10)?,
                    run_count: 0,
                    last_preview: String::new(),
                })
            },
        )
        .optional()?;

    let Some(mut thread) = thread_opt else {
        return Ok(None);
    };

    let mut stmt = conn.prepare(
        "SELECT id, provider, provider_label, model_label, mode, prompt,
                target_id, target_type, target_title, selected_text, status, text,
                tools_json, errors_json, stderr_json, changes_json,
                undone, inserted, exit_code, created_at, updated_at
         FROM agent_runs
         WHERE thread_id = ?1
         ORDER BY created_at ASC",
    )?;

    let run_rows = stmt.query_map(params![thread_id], |r| {
        let tools_str: String = r.get(12)?;
        let errors_str: String = r.get(13)?;
        let stderr_str: String = r.get(14)?;
        let changes_str: Option<String> = r.get(15)?;
        Ok(AgentRunRecord {
            id: r.get(0)?,
            provider: r.get(1)?,
            provider_label: r.get(2)?,
            model_label: r.get(3)?,
            mode: r.get(4)?,
            prompt: r.get(5)?,
            target_id: r.get(6)?,
            target_type: r.get(7)?,
            target_title: r.get(8)?,
            selected_text: r.get(9)?,
            status: r.get(10)?,
            text: r.get(11)?,
            tools: serde_json::from_str(&tools_str).unwrap_or_default(),
            errors: serde_json::from_str(&errors_str).unwrap_or_default(),
            stderr_lines: serde_json::from_str(&stderr_str).unwrap_or_default(),
            changes: changes_str
                .as_deref()
                .and_then(|s| serde_json::from_str::<AgentRunChanges>(s).ok()),
            undone: r.get::<_, i64>(16)? != 0,
            inserted: r.get::<_, i64>(17)? != 0,
            exit_code: r.get(18)?,
            created_at: r.get(19)?,
            updated_at: r.get(20)?,
        })
    })?;

    let mut runs = Vec::new();
    for item in run_rows {
        runs.push(item?);
    }
    thread.run_count = runs.len();
    if let Some(last) = runs.last() {
        let raw = if last.text.trim().is_empty() {
            &last.prompt
        } else {
            &last.text
        };
        thread.last_preview = raw.replace('\n', " ").chars().take(120).collect();
    }

    Ok(Some(AgentThreadDetail { thread, runs }))
}

pub fn save_agent_thread_snapshot(
    conn: &mut Connection,
    thread: &AgentThreadSummary,
    runs: &[AgentRunRecord],
) -> Result<()> {
    let now = Utc::now().timestamp_millis();
    let created_at = if thread.created_at > 0 {
        thread.created_at
    } else {
        now
    };
    let updated_at = if thread.updated_at > 0 {
        thread.updated_at
    } else {
        now
    };

    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO agent_threads(
            id, title, provider, model, effort, session_id,
            target_id, target_type, target_title, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            provider = excluded.provider,
            model = excluded.model,
            effort = excluded.effort,
            session_id = excluded.session_id,
            target_id = excluded.target_id,
            target_type = excluded.target_type,
            target_title = excluded.target_title,
            updated_at = excluded.updated_at",
        params![
            thread.id,
            thread.title,
            thread.provider,
            thread.model,
            thread.effort,
            thread.session_id,
            thread.target_id,
            thread.target_type,
            thread.target_title,
            created_at,
            updated_at,
        ],
    )?;

    for (idx, run) in runs.iter().enumerate() {
        let r_created = if run.created_at > 0 {
            run.created_at
        } else {
            created_at + idx as i64
        };
        let r_updated = if run.updated_at > 0 {
            run.updated_at
        } else {
            now
        };
        let tools_json = serde_json::to_string(&run.tools).unwrap_or_else(|_| "[]".into());
        let errors_json = serde_json::to_string(&run.errors).unwrap_or_else(|_| "[]".into());
        let stderr_json = serde_json::to_string(&run.stderr_lines).unwrap_or_else(|_| "[]".into());
        let changes_json = run
            .changes
            .as_ref()
            .and_then(|c| serde_json::to_string(c).ok());

        tx.execute(
            "INSERT INTO agent_runs(
                id, thread_id, provider, provider_label, model_label, mode, prompt,
                target_id, target_type, target_title, selected_text, status, text,
                tools_json, errors_json, stderr_json, changes_json,
                undone, inserted, exit_code, created_at, updated_at
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                ?8, ?9, ?10, ?11, ?12, ?13,
                ?14, ?15, ?16, ?17,
                ?18, ?19, ?20, ?21, ?22
             )
             ON CONFLICT(id) DO UPDATE SET
                status = excluded.status,
                text = excluded.text,
                tools_json = excluded.tools_json,
                errors_json = excluded.errors_json,
                stderr_json = excluded.stderr_json,
                changes_json = excluded.changes_json,
                undone = excluded.undone,
                inserted = excluded.inserted,
                exit_code = excluded.exit_code,
                updated_at = excluded.updated_at",
            params![
                run.id,
                thread.id,
                run.provider,
                run.provider_label,
                run.model_label,
                run.mode,
                run.prompt,
                run.target_id,
                run.target_type,
                run.target_title,
                run.selected_text,
                run.status,
                run.text,
                tools_json,
                errors_json,
                stderr_json,
                changes_json,
                if run.undone { 1_i64 } else { 0_i64 },
                if run.inserted { 1_i64 } else { 0_i64 },
                run.exit_code,
                r_created,
                r_updated,
            ],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub fn delete_agent_thread(conn: &Connection, thread_id: &str) -> Result<()> {
    conn.execute("DELETE FROM agent_threads WHERE id = ?1", params![thread_id])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_app_state;
    use crate::models::MutationOp;
    use serde_json::json;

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

    #[test]
    fn collects_run_changes_and_undoes_entire_ai_session() {
        let tmp = std::env::temp_dir().join(format!("kerno-agent-test-{}", Uuid::now_v7()));
        let state = open_app_state(&tmp, true).expect("open state");

        let before_seq = {
            let conn = state.read_conn.lock().unwrap();
            query_max_op_seq(&conn).unwrap()
        };

        let run_id = "run_basic_01";
        let agent_dev = format_agent_device_id(&state.device_id, run_id).unwrap();
        let new_page_id = Uuid::now_v7().to_string();
        let para_id = Uuid::now_v7().to_string();
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[
                    MutationOp::UpsertBlock {
                        id: new_page_id.clone(),
                        parent_id: None,
                        page_id: new_page_id.clone(),
                        block_type: "page".to_string(),
                        rank: "z0".to_string(),
                        content: json!({ "title": "AI 生成架构页", "icon": "icon:sparkles" }),
                        plain_text: "AI 生成架构页".to_string(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: para_id.clone(),
                        parent_id: Some(new_page_id.clone()),
                        page_id: new_page_id.clone(),
                        block_type: "paragraph".to_string(),
                        rank: "a0".to_string(),
                        content: json!({ "inlineContent": [{ "type": "text", "text": "测试正文" }] }),
                        plain_text: "测试正文".to_string(),
                        mentions: vec![],
                    },
                ],
                true,
                Some(&agent_dev),
            )
            .unwrap();
        }

        let (after_seq, changes) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before_seq, Some(&agent_dev)).unwrap()
        };
        assert!(after_seq > before_seq);
        assert_eq!(changes.tx_ids.len(), 1);
        assert_eq!(changes.op_count, 2);

        let undone = undo_agent_run_txs(&state, run_id, &changes.tx_ids).unwrap();
        assert_eq!(undone.undone_tx_count, 1);
        assert!(undone.reverted_ops >= 2);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn isolates_three_way_concurrent_writes_and_protects_subsequent_edits() {
        use crate::hlc::host_of_device_id;
        use crate::models::MutationOp;
        use crate::query_engine::search_fts;

        let tmp = std::env::temp_dir().join(format!("kerno-undo-audit-{}", Uuid::now_v7()));
        let state = crate::db::open_app_state(&tmp, false).unwrap();

        // 1) 核对宿主机标识兼容性（与 beta host_of_device_id 一致）及 open_cli_state 环境变量读取
        let run1 = "run_alpha_001";
        let run2 = "run_alpha_002";
        let dev_run1 = format_agent_device_id(&state.device_id, run1).unwrap();
        let dev_run2 = format_agent_device_id(&state.device_id, run2).unwrap();
        assert_eq!(host_of_device_id(&dev_run1), host_of_device_id(&state.device_id));
        let other_host_dev = format_agent_device_id("otherhost9999", run1).unwrap();
        assert_ne!(host_of_device_id(&other_host_dev), host_of_device_id(&state.device_id));
        assert!(format_agent_device_id(&state.device_id, "bad.run.id").is_none());

        std::env::set_var("KERNO_AGENT_RUN_ID", run1);
        let cli_state = crate::db::open_cli_state(&tmp, false, false).unwrap();
        std::env::remove_var("KERNO_AGENT_RUN_ID");
        assert_eq!(cli_state.device_id, dev_run1);
        drop(cli_state);

        // 准备三张既有页面 A / B / C
        let page_a = Uuid::now_v7().to_string();
        let page_b = Uuid::now_v7().to_string();
        let page_c = Uuid::now_v7().to_string();
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[
                    MutationOp::UpsertBlock {
                        id: page_a.clone(),
                        parent_id: None,
                        page_id: page_a.clone(),
                        block_type: "page".into(),
                        rank: "a0".into(),
                        content: json!({ "title": "页面A" }),
                        plain_text: "页面A".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: page_b.clone(),
                        parent_id: None,
                        page_id: page_b.clone(),
                        block_type: "page".into(),
                        rank: "a1".into(),
                        content: json!({ "title": "页面B" }),
                        plain_text: "页面B".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: page_c.clone(),
                        parent_id: None,
                        page_id: page_c.clone(),
                        block_type: "page".into(),
                        rank: "a2".into(),
                        content: json!({ "title": "页面C" }),
                        plain_text: "页面C".into(),
                        mentions: vec![],
                    },
                ],
                true,
                None,
            )
            .unwrap();
        }

        // 场景 1 & 2：三方交错提交（AI run1 改 A、用户手改 B、另一 CLI 改 C、同宿主机 AI run2 改 C）
        let before_seq = {
            let conn = state.read_conn.lock().unwrap();
            query_max_op_seq(&conn).unwrap()
        };
        let blk_a = Uuid::now_v7().to_string();
        let blk_b = Uuid::now_v7().to_string();
        let blk_c_cli = Uuid::now_v7().to_string();
        let blk_c_run2 = Uuid::now_v7().to_string();
        let tx_user_b: String;
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();

            // AI run1 -> A
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: blk_a.clone(),
                    parent_id: Some(page_a.clone()),
                    page_id: page_a.clone(),
                    block_type: "paragraph".into(),
                    rank: "a0".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "AI独有写入A" }] }),
                    plain_text: "AI独有写入A".into(),
                    mentions: vec![],
                }],
                true,
                Some(&dev_run1),
            )
            .unwrap();

            // 用户桌面端 -> B
            tx_user_b = apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: blk_b.clone(),
                    parent_id: Some(page_b.clone()),
                    page_id: page_b.clone(),
                    block_type: "paragraph".into(),
                    rank: "a0".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "用户手写关键结论B" }] }),
                    plain_text: "用户手写关键结论B".into(),
                    mentions: vec![],
                }],
                true,
                None,
            )
            .unwrap()
            .tx_id;

            // 普通外部 CLI -> C
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: blk_c_cli.clone(),
                    parent_id: Some(page_c.clone()),
                    page_id: page_c.clone(),
                    block_type: "paragraph".into(),
                    rank: "a0".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "普通CLI同步日志C" }] }),
                    plain_text: "普通CLI同步日志C".into(),
                    mentions: vec![],
                }],
                true,
                Some("cli_deadbeef"),
            )
            .unwrap();

            // 同宿主机另一次 AI run2 -> C
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: blk_c_run2.clone(),
                    parent_id: Some(page_c.clone()),
                    page_id: page_c.clone(),
                    block_type: "paragraph".into(),
                    rank: "a1".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "第二次AI运行内容" }] }),
                    plain_text: "第二次AI运行内容".into(),
                    mentions: vec![],
                }],
                true,
                Some(&dev_run2),
            )
            .unwrap();
        }

        // 缺失标识时不扩大查询范围
        let (_, empty_changes) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before_seq, None).unwrap()
        };
        assert!(empty_changes.tx_ids.is_empty());

        // run1 只归集 A，run2 只归集 C
        let (_, ch1) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before_seq, Some(&dev_run1)).unwrap()
        };
        assert_eq!(ch1.tx_ids.len(), 1);
        assert_eq!(ch1.affected_items.len(), 1);
        assert_eq!(ch1.affected_items[0].id, page_a);

        let (_, ch2) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before_seq, Some(&dev_run2)).unwrap()
        };
        assert_eq!(ch2.tx_ids.len(), 1);
        assert_eq!(ch2.affected_items.len(), 1);
        assert_eq!(ch2.affected_items[0].id, page_c);

        // 场景 5：混入他人事务应直接拒绝整批撤销
        let mut tampered = ch1.tx_ids.clone();
        tampered.push(tx_user_b.clone());
        assert!(undo_agent_run_txs(&state, run1, &tampered).is_err());

        // 正常撤销 run1：仅 A 恢复，B、C 及 run2 和 FTS 检索全部完整保留
        let u1 = undo_agent_run_txs(&state, run1, &ch1.tx_ids).unwrap();
        assert_eq!(u1.undone_tx_count, 1);
        {
            let conn = state.read_conn.lock().unwrap();
            assert!(search_fts(&conn, "AI独有写入A", 10).unwrap().is_empty());
            assert_eq!(search_fts(&conn, "用户手写关键结论B", 10).unwrap().len(), 1);
            assert_eq!(search_fts(&conn, "普通CLI同步日志C", 10).unwrap().len(), 1);
            assert_eq!(search_fts(&conn, "第二次AI运行内容", 10).unwrap().len(), 1);
        }

        // 场景 3：AI 改多块，随后用户编辑其中一块 -> 整批拒绝撤销，其他块也不得被部分回滚
        let run3 = "run_conflict_003";
        let dev_run3 = format_agent_device_id(&state.device_id, run3).unwrap();
        let before3 = {
            let conn = state.read_conn.lock().unwrap();
            query_max_op_seq(&conn).unwrap()
        };
        let blk_k1 = Uuid::now_v7().to_string();
        let blk_k2 = Uuid::now_v7().to_string();
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[
                    MutationOp::UpsertBlock {
                        id: blk_k1.clone(),
                        parent_id: Some(page_a.clone()),
                        page_id: page_a.clone(),
                        block_type: "paragraph".into(),
                        rank: "b0".into(),
                        content: json!({ "inlineContent": [{ "type": "text", "text": "AI块1" }] }),
                        plain_text: "AI块1".into(),
                        mentions: vec![],
                    },
                    MutationOp::UpsertBlock {
                        id: blk_k2.clone(),
                        parent_id: Some(page_a.clone()),
                        page_id: page_a.clone(),
                        block_type: "paragraph".into(),
                        rank: "b1".into(),
                        content: json!({ "inlineContent": [{ "type": "text", "text": "AI块2" }] }),
                        plain_text: "AI块2".into(),
                        mentions: vec![],
                    },
                ],
                true,
                Some(&dev_run3),
            )
            .unwrap();
            // 用户随后修改 blk_k2
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: blk_k2.clone(),
                    parent_id: Some(page_a.clone()),
                    page_id: page_a.clone(),
                    block_type: "paragraph".into(),
                    rank: "b1".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "用户改写后的块2" }] }),
                    plain_text: "用户改写后的块2".into(),
                    mentions: vec![],
                }],
                true,
                None,
            )
            .unwrap();
        }
        let (_, ch3) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before3, Some(&dev_run3)).unwrap()
        };
        assert!(undo_agent_run_txs(&state, run3, &ch3.tx_ids).is_err());
        // 核验 blk_k1 与用户改写的 blk_k2 均未被部分回滚
        {
            let conn = state.read_conn.lock().unwrap();
            let alive_k1: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM blocks WHERE id = ?1 AND deleted_at IS NULL",
                    params![blk_k1],
                    |r| r.get(0),
                )
                .unwrap();
            let text_k2: String = conn
                .query_row(
                    "SELECT plain_text FROM blocks WHERE id = ?1 AND deleted_at IS NULL",
                    params![blk_k2],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(alive_k1, 1);
            assert_eq!(text_k2, "用户改写后的块2");
        }

        // 场景 3b：用户在 AI 新建父块下新增子块 -> 拒绝连带删除
        let run3b = "run_child_conflict";
        let dev_run3b = format_agent_device_id(&state.device_id, run3b).unwrap();
        let before3b = {
            let conn = state.read_conn.lock().unwrap();
            query_max_op_seq(&conn).unwrap()
        };
        let ai_parent = Uuid::now_v7().to_string();
        let user_child = Uuid::now_v7().to_string();
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: ai_parent.clone(),
                    parent_id: Some(page_a.clone()),
                    page_id: page_a.clone(),
                    block_type: "toggle".into(),
                    rank: "c0".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "AI折叠父块" }] }),
                    plain_text: "AI折叠父块".into(),
                    mentions: vec![],
                }],
                true,
                Some(&dev_run3b),
            )
            .unwrap();
            // 用户在其下新增子块
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: user_child.clone(),
                    parent_id: Some(ai_parent.clone()),
                    page_id: page_a.clone(),
                    block_type: "paragraph".into(),
                    rank: "a0".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "用户新增子块" }] }),
                    plain_text: "用户新增子块".into(),
                    mentions: vec![],
                }],
                true,
                None,
            )
            .unwrap();
        }
        let (_, ch3b) = {
            let conn = state.read_conn.lock().unwrap();
            collect_run_changes(&conn, before3b, Some(&dev_run3b)).unwrap()
        };
        assert!(undo_agent_run_txs(&state, run3b, &ch3b.tx_ids).is_err());

        // 场景 4：插入 AI 草稿后正常编辑其他页面 -> 草稿归属可核验并安全撤销，普通编辑保留
        let run4 = "run_draft_004";
        let draft = append_markdown_draft(&state, &page_a, "草稿段落内容XYZ", run4).unwrap();
        assert!(draft.block_count >= 1);
        // 随后普通桌面编辑页面 B
        let normal_b = Uuid::now_v7().to_string();
        {
            let mut conn = state.write_conn.lock().unwrap();
            let mut clk = state.clock.lock().unwrap();
            apply_ops_with_device(
                &mut conn,
                &mut clk,
                &[MutationOp::UpsertBlock {
                    id: normal_b.clone(),
                    parent_id: Some(page_b.clone()),
                    page_id: page_b.clone(),
                    block_type: "paragraph".into(),
                    rank: "z9".into(),
                    content: json!({ "inlineContent": [{ "type": "text", "text": "草稿后的普通编辑" }] }),
                    plain_text: "草稿后的普通编辑".into(),
                    mentions: vec![],
                }],
                true,
                None,
            )
            .unwrap();
        }
        let u4 = undo_agent_run_txs(&state, run4, &[draft.tx_id]).unwrap();
        assert_eq!(u4.undone_tx_count, 1);
        {
            let conn = state.read_conn.lock().unwrap();
            assert!(search_fts(&conn, "草稿段落内容XYZ", 10).unwrap().is_empty());
            assert_eq!(search_fts(&conn, "草稿后的普通编辑", 10).unwrap().len(), 1);
        }

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn saves_masks_and_clears_api_keys_in_isolated_dir() {
        let tmp = std::env::temp_dir().join(format!("kerno-secret-test-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&tmp).unwrap();

        assert_eq!(mask_api_key("sk-1234567890abcd"), "sk-1••••abcd");
        let saved = save_agent_api_key(
            &tmp,
            "gemini",
            Some("AIzaSyTestKey9876"),
            None,
        )
        .unwrap();
        assert!(saved.configured);
        assert_eq!(saved.source, "kerno");
        assert_eq!(saved.masked_key.as_deref(), Some("AIza••••9876"));
        assert!(has_saved_key(&tmp, "gemini"));

        let cleared = save_agent_api_key(&tmp, "gemini", Some(""), None).unwrap();
        assert!(!has_saved_key(&tmp, "gemini"));
        if std::env::var("GEMINI_API_KEY").unwrap_or_default().is_empty() {
            assert!(!cleared.configured);
        }

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn persists_lists_loads_and_deletes_agent_threads() {
        let tmp = std::env::temp_dir().join(format!("kerno-thread-test-{}", Uuid::now_v7()));
        let state = crate::db::open_app_state(&tmp, false).unwrap();

        let thread = AgentThreadSummary {
            id: "thr-1".into(),
            title: "润色架构文档".into(),
            provider: "agy".into(),
            model: "gemini-3-pro".into(),
            effort: "high".into(),
            session_id: Some("sess-xyz".into()),
            target_id: Some("page-1".into()),
            target_type: "page".into(),
            target_title: "用户识别架构".into(),
            created_at: 1000,
            updated_at: 2000,
            run_count: 1,
            last_preview: String::new(),
        };
        let run = AgentRunRecord {
            id: "run-1".into(),
            provider: "agy".into(),
            provider_label: "Antigravity".into(),
            model_label: "Gemini 3 Pro · 高".into(),
            mode: "edit".into(),
            prompt: "帮我优化这一节".into(),
            target_id: Some("page-1".into()),
            target_type: "page".into(),
            target_title: "用户识别架构".into(),
            selected_text: None,
            status: "done".into(),
            text: "已完成润色并写入。".into(),
            tools: vec!["kerno page append".into()],
            errors: vec![],
            stderr_lines: vec![],
            changes: None,
            undone: false,
            inserted: false,
            exit_code: Some(0),
            created_at: 1000,
            updated_at: 2000,
        };

        {
            let mut conn = state.write_conn.lock().unwrap();
            save_agent_thread_snapshot(&mut conn, &thread, &[run]).unwrap();
        }

        let listed = {
            let conn = state.read_conn.lock().unwrap();
            list_agent_threads(&conn).unwrap()
        };
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "thr-1");
        assert_eq!(listed[0].run_count, 1);
        assert!(listed[0].last_preview.contains("已完成润色"));

        let loaded = {
            let conn = state.read_conn.lock().unwrap();
            load_agent_thread(&conn, "thr-1").unwrap().unwrap()
        };
        assert_eq!(loaded.thread.session_id.as_deref(), Some("sess-xyz"));
        assert_eq!(loaded.runs.len(), 1);
        assert_eq!(loaded.runs[0].tools, vec!["kerno page append"]);

        {
            let conn = state.write_conn.lock().unwrap();
            delete_agent_thread(&conn, "thr-1").unwrap();
        }
        let after = {
            let conn = state.read_conn.lock().unwrap();
            list_agent_threads(&conn).unwrap()
        };
        assert!(after.is_empty());

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
