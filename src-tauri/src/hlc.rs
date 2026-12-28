use chrono::Utc;

/// 从 device_id 解析归属宿主机 ID（与 beta 分支同步语义严格对齐）：
/// - 桌面端：`a3e0df1f8989` -> `a3e0df1f8989`
/// - CLI 进程：`a3e0df1f8989.cli_9f2a` -> `a3e0df1f8989`
/// - AI 运行：`a3e0df1f8989.agent_<run_id>` -> `a3e0df1f8989`
pub fn host_of_device_id(device_id: &str) -> &str {
    device_id.split('.').next().unwrap_or(device_id)
}

/// 严格校验 `KERNO_AGENT_RUN_ID`：仅允许 1..=64 位 ASCII `[A-Za-z0-9_-]`，禁止包含 `.` 以免破坏宿主机切分。
pub fn validate_agent_run_id(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return None;
    }
    if trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        Some(trimmed)
    } else {
        None
    }
}

/// 构造兼容 beta 同步协议的 AI 运行设备标识：`<host_device_id>.agent_<run_id>`
pub fn format_agent_device_id(host_device_id: &str, run_id: &str) -> Option<String> {
    let valid_run = validate_agent_run_id(run_id)?;
    let host = host_of_device_id(host_device_id).trim();
    if host.is_empty() {
        return None;
    }
    Some(format!("{}.agent_{}", host, valid_run))
}

/// 混合逻辑时钟（HLC），格式："{unix_ms:013}-{counter:04}-{device_id}"
/// 与 TypeScript 端完全一致，字典序严格等价于全序。
pub struct HlcClock {
    pub device_id: String,
    last_ms: i64,
    counter: u16,
}

impl HlcClock {
    pub fn new(device_id: String, initial_hlc: Option<&str>) -> Self {
        let mut last_ms = 0;
        let mut counter = 0;
        if let Some(hlc) = initial_hlc {
            let parts: Vec<&str> = hlc.split('-').collect();
            if parts.len() >= 2 {
                if let Ok(ms) = parts[0].parse::<i64>() {
                    last_ms = ms;
                }
                if let Ok(cnt) = parts[1].parse::<u16>() {
                    counter = cnt;
                }
            }
        }
        Self {
            device_id,
            last_ms,
            counter,
        }
    }

    /// 跨进程时钟对齐：观察外部进程（如 CLI / Desktop）已落盘的 HLC，确保后续生成的 HLC 严格单调递增
    pub fn observe(&mut self, remote_hlc: &str) {
        let parts: Vec<&str> = remote_hlc.split('-').collect();
        if parts.len() < 2 {
            return;
        }
        let Ok(remote_ms) = parts[0].parse::<i64>() else {
            return;
        };
        let remote_cnt = parts[1].parse::<u16>().unwrap_or(0);
        if remote_ms > self.last_ms {
            self.last_ms = remote_ms;
            self.counter = remote_cnt;
        } else if remote_ms == self.last_ms && remote_cnt > self.counter {
            self.counter = remote_cnt;
        }
    }

    pub fn next(&mut self, now_ms: Option<i64>) -> String {
        let dev = self.device_id.clone();
        self.next_with_device(now_ms, &dev)
    }

    /// 推进同一单调时钟但为本次事件写入指定 device_id（用于桌面代写 AI 草稿时不破坏主时钟单调性）
    pub fn next_with_device(&mut self, now_ms: Option<i64>, device_id: &str) -> String {
        let ms = now_ms.unwrap_or_else(|| Utc::now().timestamp_millis());
        if ms > self.last_ms {
            self.last_ms = ms;
            self.counter = 0;
        } else {
            self.counter = self.counter.saturating_add(1).min(9999);
        }
        format!("{:013}-{:04}-{}", self.last_ms, self.counter, device_id)
    }
}
