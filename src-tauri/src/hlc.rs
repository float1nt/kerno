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
