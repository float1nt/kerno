/**
 * 混合逻辑时钟（HLC）
 * 格式："{unix_ms_13}-{counter_4}-{device_id}"
 * 字符串字典序严格等价于时间先后序，为未来无中心 WebDAV/S3 分片同步提供确定性 LWW 合并键。
 */
export class HlcClock {
  private lastMs = 0;
  private counter = 0;

  constructor(
    public readonly deviceId: string,
    initialHlc?: string | null,
  ) {
    if (initialHlc) {
      const parts = initialHlc.split('-');
      if (parts.length >= 2) {
        const ms = Number(parts[0]);
        const cnt = Number(parts[1]);
        if (Number.isFinite(ms)) this.lastMs = ms;
        if (Number.isFinite(cnt)) this.counter = cnt;
      }
    }
  }

  public next(nowMs: number = Date.now()): string {
    if (nowMs > this.lastMs) {
      this.lastMs = nowMs;
      this.counter = 0;
    } else {
      this.counter = Math.min(this.counter + 1, 9999);
    }
    const msStr = String(this.lastMs).padStart(13, '0');
    const cntStr = String(this.counter).padStart(4, '0');
    return `${msStr}-${cntStr}-${this.deviceId}`;
  }
}
