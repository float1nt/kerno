/** 轻量跨平台检测与快捷键显示格式化（macOS 展示 ⌘/⇧，Windows & Linux 展示 Ctrl+/Shift+） */

export function isMacOS(): boolean {
  if (typeof navigator === 'undefined') return true;
  const ua = navigator.userAgent || '';
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
    navigator.platform ||
    '';
  return /mac|iphone|ipad|ipod/i.test(platform) || /mac os x|macintosh/i.test(ua);
}

export function isWindows(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /windows|win32|win64/i.test(navigator.userAgent || navigator.platform || '');
}

export function formatShortcut(
  key: string,
  opts?: { shift?: boolean; alt?: boolean },
): string {
  const mac = isMacOS();
  if (mac) {
    return `⌘${opts?.alt ? '⌥' : ''}${opts?.shift ? '⇧' : ''}${key}`;
  }
  const parts = ['Ctrl'];
  if (opts?.alt) parts.push('Alt');
  if (opts?.shift) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}
