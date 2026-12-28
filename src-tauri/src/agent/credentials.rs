use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{anyhow, Result};
use crate::models::AgentApiKeyStatus;

pub(crate) fn user_home_dir() -> Option<PathBuf> {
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

pub(crate) fn find_binary_in_path(name: &str, enriched_path: &str) -> Option<PathBuf> {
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

pub(crate) fn dsh_dotenv_path() -> Option<PathBuf> {
    let dir = std::env::var_os("DSH_HOME")
        .map(PathBuf::from)
        .or_else(|| user_home_dir().map(|h| h.join(".dsh")))?;
    Some(dir.join(".env"))
}

pub(crate) fn read_dotenv_var(path: &Path, key: &str) -> Option<String> {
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

pub(crate) fn inject_saved_provider_env(cmd: &mut Command, data_dir: &Path, provider: &str) {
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

pub(crate) fn has_saved_key(data_dir: &Path, provider: &str) -> bool {
    load_saved_secrets(data_dir)
        .get(provider)
        .map(|s| !s.api_key.trim().is_empty())
        .unwrap_or(false)
}


#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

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

}
