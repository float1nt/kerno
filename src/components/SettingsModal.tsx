import { useEffect, useState } from 'react';
import { Check, Copy, Cpu, HardDrive, Moon, Sun, Terminal, Trash2, X } from 'lucide-react';
import type { CliInfo, WorkspaceInfo } from '../../shared/types';
import { apiClient } from '../api/client';
import { useWorkspaceStore } from '../store/workspaceStore';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function SettingsModal() {
  const open = useWorkspaceStore((s) => s.settingsOpen);
  const setOpen = useWorkspaceStore((s) => s.setSettingsOpen);
  const theme = useWorkspaceStore((s) => s.theme);
  const toggleTheme = useWorkspaceStore((s) => s.toggleTheme);
  const fullWidth = useWorkspaceStore((s) => s.fullWidth);
  const toggleFullWidth = useWorkspaceStore((s) => s.toggleFullWidth);
  const showToast = useWorkspaceStore((s) => s.showToast);

  const [info, setInfo] = useState<WorkspaceInfo | null>(null);
  const [cliInfo, setCliInfo] = useState<CliInfo | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [cleaning, setCleaning] = useState(false);

  const loadInfo = async () => {
    try {
      const [wsInfo, cInfo] = await Promise.all([
        apiClient.getWorkspaceInfo(),
        apiClient.getCliInfo(),
      ]);
      setInfo(wsInfo);
      setCliInfo(cInfo);
    } catch (err) {
      console.error(err);
    }
  };

  const copyCommand = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      showToast('已复制到剪贴板');
      window.setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      showToast('复制失败，请手动选中复制');
    }
  };

  useEffect(() => {
    if (open) void loadInfo();
  }, [open]);

  if (!open) return null;

  const runGc = async (graceDays: number) => {
    setCleaning(true);
    try {
      const res = await apiClient.gcAssets(graceDays);
      showToast(
        res.deleted_count > 0
          ? `已清理 ${res.deleted_count} 个孤儿附件，释放 ${formatBytes(res.freed_bytes)}`
          : `扫描 ${res.scanned} 个附件，无符合清理条件的孤儿文件`,
      );
      await loadInfo();
    } catch (err) {
      showToast(`清理失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCleaning(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => setOpen(false)}>
      <div className="schema-modal" style={{ width: 500 }} onClick={(e) => e.stopPropagation()}>
        <div className="schema-modal-header">
          <strong>Kerno 设置与本地存储</strong>
          <button type="button" className="search-close" onClick={() => setOpen(false)}>
            <X size={16} />
          </button>
        </div>

        <div className="schema-modal-body">
          <div className="settings-section">
            <div className="settings-section-title">外观与排版</div>
            <div className="settings-row">
              <div>
                <strong>界面主题</strong>
                <span>浅色 / 暗黑模式（同步适配块编辑器与多视图数据库）</span>
              </div>
              <button type="button" className="subtle-btn" onClick={toggleTheme}>
                {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
                {theme === 'dark' ? '切换浅色' : '切换暗黑'}
              </button>
            </div>
            <div className="settings-row">
              <div>
                <strong>页面默认宽度</strong>
                <span>宽表格/看板建议使用全宽模式</span>
              </div>
              <button type="button" className="subtle-btn" onClick={toggleFullWidth}>
                {fullWidth ? '当前：全宽' : '当前：标准 (780px)'}
              </button>
            </div>
          </div>

          <div className="settings-section">
            <div className="settings-section-title">
              <Cpu size={13} /> 本地引擎与存储状态
            </div>
            {info ? (
              <div className="storage-card">
                <div className="storage-line">
                  <span>运行内核</span>
                  <strong>
                    {info.runtime === 'tauri' ? 'Tauri v2 Native (Rust + rusqlite)' : 'Web Local (Node SQLite)'}
                  </strong>
                </div>
                <div className="storage-line">
                  <span>设备标识</span>
                  <code>{info.device_id}</code>
                </div>
                <div className="storage-line">
                  <span>数据库文件</span>
                  <code className="path-code">{info.db_path}</code>
                </div>
                <div className="storage-line">
                  <span>数据规模</span>
                  <strong>
                    {info.page_count} 页面/数据库 · {info.block_count} 块 · {formatBytes(info.db_size_bytes)}
                  </strong>
                </div>
                <div className="storage-line">
                  <span>附件目录</span>
                  <strong>
                    {info.asset_count} 个去重文件 · {formatBytes(info.asset_bytes)}
                  </strong>
                </div>
              </div>
            ) : (
              <div className="schema-hint">正在读取存储信息...</div>
            )}
          </div>

          {cliInfo && (
            <div className="settings-section">
              <div className="settings-section-title">
                <Terminal size={13} /> 命令行工具（CLI）与 AI Agent 接入
              </div>
              <p className="schema-hint" style={{ margin: 0 }}>
                同一二进制内置无头 CLI（无 MCP 上下文税，支持 `--json` / `--stdin` 与实时联动刷新）。
              </p>
              <div className="cli-cmd-box">
                <code className="cli-cmd-text">{cliInfo.install_cmd}</code>
                <button
                  type="button"
                  className="subtle-btn"
                  onClick={() => void copyCommand('install', cliInfo.install_cmd)}
                >
                  {copiedKey === 'install' ? <Check size={13} /> : <Copy size={13} />}
                  {copiedKey === 'install' ? '已复制' : '复制安装'}
                </button>
              </div>
              {cliInfo.is_dev_mode && (
                <p className="schema-hint" style={{ margin: 0 }}>
                  开发态提示：若使用 Release 版 CLI 访问当前开发库，请附加{' '}
                  <code>KERNO_DATA_DIR="{cliInfo.data_dir}"</code>。
                </p>
              )}
            </div>
          )}

          <div className="settings-section">
            <div className="settings-section-title">
              <HardDrive size={13} /> 附件垃圾回收（GC）
            </div>
            <p className="schema-hint" style={{ margin: 0 }}>
              扫描未被引用的孤儿附件（自动保护回收站中仍被引用的图片，防止恢复时缺图）。
            </p>
            <div className="gc-actions">
              <button
                type="button"
                className="subtle-btn"
                disabled={cleaning}
                onClick={() => void runGc(7)}
              >
                <Trash2 size={13} /> 安全清理（7 天前孤儿）
              </button>
              <button
                type="button"
                className="subtle-btn danger-text-btn"
                disabled={cleaning}
                onClick={() => void runGc(0)}
              >
                <Trash2 size={13} /> 立即清理全部孤儿
              </button>
            </div>
          </div>
        </div>

        <div className="schema-modal-footer">
          <span className="schema-hint">Kerno v0.1 · Local-First</span>
          <button type="button" className="primary-btn" onClick={() => setOpen(false)}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
