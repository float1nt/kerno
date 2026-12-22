use chrono::Utc;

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
        let ms = now_ms.unwrap_or_else(|| Utc::now().timestamp_millis());
        if ms > self.last_ms {
            self.last_ms = ms;
            self.counter = 0;
        } else {
            self.counter = self.counter.saturating_add(1).min(9999);
        }
        format!("{:013}-{:04}-{}", self.last_ms, self.counter, self.device_id)
    }
}
