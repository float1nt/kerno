import { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  HardDrive,
  Maximize2,
  Minimize2,
  Moon,
  SlidersHorizontal,
  Sun,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type { CliInfo, WorkspaceInfo } from '../../shared/types';
import { apiClient } from '../api/client';
import { useI18n } from '../i18n';
import { formatShortcut } from '../utils/platform';
import { ICON_SIZE } from '../styles/tokens';
import { useWorkspaceStore } from '../store/workspaceStore';

type SettingsTab = 'appearance' | 'storage' | 'cli';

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
  const setLocale = useWorkspaceStore((s) => s.setLocale);
  const fullWidth = useWorkspaceStore((s) => s.fullWidth);
  const toggleFullWidth = useWorkspaceStore((s) => s.toggleFullWidth);
  const showToast = useWorkspaceStore((s) => s.showToast);
  const { locale, t } = useI18n();

  const [activeTab, setActiveTab] = useState<SettingsTab>('appearance');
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

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      showToast(t.toastCopied);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
    } catch {
      showToast(t.toastCopyFailed);
    }
  };

  useEffect(() => {
    if (open) void loadInfo();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, setOpen]);

  if (!open) return null;

  const runGc = async (graceDays: number) => {
    setCleaning(true);
    try {
      const res = await apiClient.gcAssets(graceDays);
      showToast(
        res.deleted_count > 0
          ? t.settingsGcToastCleaned(res.deleted_count, formatBytes(res.freed_bytes))
          : t.settingsGcToastNone(res.scanned),
      );
      await loadInfo();
    } catch (err) {
      showToast(t.settingsGcToastErr(err instanceof Error ? err.message : String(err)));
    } finally {
      setCleaning(false);
    }
  };

  const tabs: Array<{ id: SettingsTab; label: string; icon: typeof SlidersHorizontal }> = [
    { id: 'appearance', label: t.settingsTabAppearance, icon: SlidersHorizontal },
    { id: 'storage', label: t.settingsTabStorage, icon: HardDrive },
    { id: 'cli', label: t.settingsTabCli, icon: Terminal },
  ];

  const tabMeta: Record<SettingsTab, { title: string; sub: string }> = {
    appearance: { title: t.settingsTabAppearance, sub: t.settingsAppearanceSub },
    storage: { title: t.settingsTabStorage, sub: t.settingsStorageSub },
    cli: { title: t.settingsTabCli, sub: t.settingsCliSub },
  };

  const quickCliSample = 'kerno tree && kerno search "看板" --json';

  return (
    <div className="modal-backdrop settings-backdrop" onClick={() => setOpen(false)}>
      <div className="settings-shell" onClick={(e) => e.stopPropagation()}>
        {/* 左侧导航栏 */}
        <aside className="settings-rail">
          <div className="settings-rail-title">{t.settingsModalTitle}</div>
          <nav className="settings-rail-nav">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  className={`settings-rail-item ${isActive ? 'active' : ''}`}
                  onClick={() => setActiveTab(tab.id)}
                >
                  <Icon size={ICON_SIZE.sm} />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="settings-rail-footer">
            <span className="settings-status-dot" />
            <span>{t.settingsFooterNote}</span>
          </div>
        </aside>

        {/* 右侧内容工作区 */}
        <section className="settings-content">
          <header className="settings-content-header">
            <div>
              <h2>{tabMeta[activeTab].title}</h2>
              <p>{tabMeta[activeTab].sub}</p>
            </div>
            <button
              type="button"
              className="search-close"
              aria-label="Close"
              onClick={() => setOpen(false)}
            >
              <X size={ICON_SIZE.md} />
            </button>
          </header>

          <div className="settings-content-body">
            {activeTab === 'appearance' && (
              <>
                <div className="settings-group-card">
                  <div className="settings-item-row">
                    <div className="settings-item-info">
                      <strong>{t.settingsLanguage}</strong>
                      <span>{t.settingsLanguageSub}</span>
                    </div>
                    <div className="lang-segmented" role="group" aria-label={t.settingsLanguage}>
                      <button
                        type="button"
                        className={`lang-seg-btn ${locale === 'zh' ? 'active' : ''}`}
                        onClick={() => void setLocale('zh')}
                      >
                        {t.langZh}
                      </button>
                      <button
                        type="button"
                        className={`lang-seg-btn ${locale === 'en' ? 'active' : ''}`}
                        onClick={() => void setLocale('en')}
                      >
                        {t.langEn}
                      </button>
                    </div>
                  </div>

                  <div className="settings-item-row">
                    <div className="settings-item-info">
                      <strong>{t.settingsTheme}</strong>
                      <span>{t.settingsThemeSub}</span>
                    </div>
                    <div className="lang-segmented" role="group" aria-label={t.settingsTheme}>
                      <button
                        type="button"
                        className={`lang-seg-btn ${theme === 'light' ? 'active' : ''}`}
                        onClick={() => {
                          if (theme !== 'light') toggleTheme();
                        }}
                      >
                        <Sun size={ICON_SIZE.xs} />
                        <span>{t.settingsThemeLight}</span>
                      </button>
                      <button
                        type="button"
                        className={`lang-seg-btn ${theme === 'dark' ? 'active' : ''}`}
                        onClick={() => {
                          if (theme !== 'dark') toggleTheme();
                        }}
                      >
                        <Moon size={ICON_SIZE.xs} />
                        <span>{t.settingsThemeDark}</span>
                      </button>
                    </div>
                  </div>

                  <div className="settings-item-row">
                    <div className="settings-item-info">
                      <strong>{t.settingsWidth}</strong>
                      <span>{t.settingsWidthSub}</span>
                    </div>
                    <div className="lang-segmented" role="group" aria-label={t.settingsWidth}>
                      <button
                        type="button"
                        className={`lang-seg-btn ${!fullWidth ? 'active' : ''}`}
                        onClick={() => {
                          if (fullWidth) toggleFullWidth();
                        }}
                      >
                        <Minimize2 size={ICON_SIZE.xs} />
                        <span>{t.settingsWidthStd}</span>
                      </button>
                      <button
                        type="button"
                        className={`lang-seg-btn ${fullWidth ? 'active' : ''}`}
                        onClick={() => {
                          if (!fullWidth) toggleFullWidth();
                        }}
                      >
                        <Maximize2 size={ICON_SIZE.xs} />
                        <span>{t.settingsWidthFull}</span>
                      </button>
                    </div>
                  </div>
                </div>

                <div className="settings-sub-block">
                  <div className="settings-sub-label">{t.settingsShortcutsTitle}</div>
                  <div className="settings-shortcuts-grid">
                    <div className="shortcut-chip">
                      <span>{t.globalSearch.replace('...', '')}</span>
                      <kbd className="kbd-key">{formatShortcut('K')}</kbd>
                    </div>
                    <div className="shortcut-chip">
                      <span>{t.editorSave.split(' ')[0]}</span>
                      <kbd className="kbd-key">{formatShortcut('S')}</kbd>
                    </div>
                    <div className="shortcut-chip">
                      <span>
                        {t.navBack.split(' ')[0]} / {t.navForward.split(' ')[0]}
                      </span>
                      <span className="shortcut-keys">
                        <kbd className="kbd-key">{formatShortcut('[')}</kbd>
                        <kbd className="kbd-key">{formatShortcut(']')}</kbd>
                      </span>
                    </div>
                    <div className="shortcut-chip">
                      <span>
                        {t.editorUndo.split(' ')[0]} / {t.editorRedo.split(' ')[0]}
                      </span>
                      <span className="shortcut-keys">
                        <kbd className="kbd-key">{formatShortcut('Z')}</kbd>
                        <kbd className="kbd-key">{formatShortcut('Z', { shift: true })}</kbd>
                      </span>
                    </div>
                  </div>
                </div>
              </>
            )}

            {activeTab === 'storage' && (
              <>
                {info ? (
                  <>
                    <div className="settings-metrics-grid">
                      <div className="settings-metric-card">
                        <span className="settings-metric-label">{t.settingsMetricPages}</span>
                        <strong className="settings-metric-value">{info.page_count}</strong>
                      </div>
                      <div className="settings-metric-card">
                        <span className="settings-metric-label">{t.settingsMetricBlocks}</span>
                        <strong className="settings-metric-value">{info.block_count}</strong>
                      </div>
                      <div className="settings-metric-card">
                        <span className="settings-metric-label">{t.settingsMetricDbSize}</span>
                        <strong className="settings-metric-value">
                          {formatBytes(info.db_size_bytes)}
                        </strong>
                      </div>
                    </div>

                    <div className="settings-group-card">
                      <div className="settings-meta-row">
                        <span>{t.settingsRuntimeLabel}</span>
                        <strong className="settings-runtime-pill">
                          <span className="settings-status-dot" />
                          {info.runtime === 'tauri' ? t.settingsRuntimeTauri : t.settingsRuntimeWeb}
                        </strong>
                      </div>
                      <div className="settings-meta-row">
                        <span>{t.settingsDeviceLabel}</span>
                        <code className="settings-mono-val">{info.device_id}</code>
                      </div>
                      <div className="settings-meta-row">
                        <span>{t.settingsDbPathLabel}</span>
                        <div className="settings-path-wrap">
                          <code className="settings-mono-val path-ellipsis" title={info.db_path}>
                            {info.db_path}
                          </code>
                          <button
                            type="button"
                            className="ghost-btn icon-btn square"
                            title={t.toastCopied}
                            onClick={() => void copyText('dbPath', info.db_path)}
                          >
                            {copiedKey === 'dbPath' ? (
                              <Check size={ICON_SIZE.xs} />
                            ) : (
                              <Copy size={ICON_SIZE.xs} />
                            )}
                          </button>
                        </div>
                      </div>
                      <div className="settings-meta-row">
                        <span>{t.settingsAssetsLabel}</span>
                        <span className="settings-mono-val">
                          {t.settingsAssetsVal(info.asset_count, formatBytes(info.asset_bytes))}
                        </span>
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="schema-hint">{t.settingsLoadingInfo}</div>
                )}

                <div className="settings-sub-block">
                  <div className="settings-sub-label">{t.settingsGcTitle}</div>
                  <div className="settings-gc-card">
                    <p>{t.settingsGcHint}</p>
                    <div className="gc-actions">
                      <button
                        type="button"
                        className="subtle-btn"
                        disabled={cleaning}
                        onClick={() => void runGc(7)}
                      >
                        <Trash2 size={ICON_SIZE.sm} /> {t.settingsGcSafe}
                      </button>
                      <button
                        type="button"
                        className="subtle-btn danger-text-btn"
                        disabled={cleaning}
                        onClick={() => void runGc(0)}
                      >
                        <Trash2 size={ICON_SIZE.sm} /> {t.settingsGcAll}
                      </button>
                    </div>
                  </div>
                </div>
              </>
            )}

            {activeTab === 'cli' && (
              <>
                <div className="settings-cli-badge">
                  <span className="settings-status-dot" />
                  <span>{t.settingsCliReadyBadge}</span>
                </div>

                {cliInfo ? (
                  <div className="settings-terminal-card">
                    <div className="settings-terminal-head">
                      <span>Shell</span>
                      <button
                        type="button"
                        className="ghost-btn"
                        onClick={() => void copyText('install', cliInfo.install_cmd)}
                      >
                        {copiedKey === 'install' ? (
                          <Check size={ICON_SIZE.xs} />
                        ) : (
                          <Copy size={ICON_SIZE.xs} />
                        )}
                        <span>
                          {copiedKey === 'install' ? t.settingsCopied : t.settingsCopyInstall}
                        </span>
                      </button>
                    </div>
                    <pre className="settings-terminal-code">
                      <code>{cliInfo.install_cmd}</code>
                    </pre>
                  </div>
                ) : (
                  <div className="schema-hint">{t.settingsLoadingInfo}</div>
                )}

                {cliInfo?.is_dev_mode && (
                  <p className="schema-hint" style={{ margin: 0 }}>
                    {t.settingsCliDevHint(cliInfo.data_dir)}
                  </p>
                )}

                <div className="settings-sub-block">
                  <div className="settings-sub-label">{t.settingsCliExamplesTitle}</div>
                  <div className="settings-terminal-card">
                    <div className="settings-terminal-head">
                      <span>Quick Start</span>
                      <button
                        type="button"
                        className="ghost-btn"
                        onClick={() => void copyText('quick', quickCliSample)}
                      >
                        {copiedKey === 'quick' ? (
                          <Check size={ICON_SIZE.xs} />
                        ) : (
                          <Copy size={ICON_SIZE.xs} />
                        )}
                        <span>{copiedKey === 'quick' ? t.settingsCopied : 'Copy'}</span>
                      </button>
                    </div>
                    <pre className="settings-terminal-code">
                      <code>{quickCliSample}</code>
                    </pre>
                  </div>
                </div>
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
