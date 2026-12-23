import { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  HardDrive,
  Maximize2,
  Minimize2,
  Moon,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type { AgentProviderInfo, CliInfo, WorkspaceInfo } from '../../shared/types';
import { apiClient } from '../api/client';
import { useI18n } from '../i18n';
import { formatShortcut } from '../utils/platform';
import { ICON_SIZE } from '../styles/tokens';
import { useWorkspaceStore } from '../store/workspaceStore';
import { KernoSelect } from './ui/KernoSelect';

type SettingsTab = 'appearance' | 'ai' | 'storage' | 'cli';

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
  const aiEnabled = useWorkspaceStore((s) => s.aiEnabled);
  const setAiEnabled = useWorkspaceStore((s) => s.setAiEnabled);
  const aiProvider = useWorkspaceStore((s) => s.aiProvider);
  const setAiProvider = useWorkspaceStore((s) => s.setAiProvider);
  const aiMode = useWorkspaceStore((s) => s.aiMode);
  const setAiMode = useWorkspaceStore((s) => s.setAiMode);
  const aiModel = useWorkspaceStore((s) => s.aiModel);
  const setAiModel = useWorkspaceStore((s) => s.setAiModel);
  const aiCustomCommand = useWorkspaceStore((s) => s.aiCustomCommand);
  const setAiCustomCommand = useWorkspaceStore((s) => s.setAiCustomCommand);
  const showToast = useWorkspaceStore((s) => s.showToast);
  const { locale, t } = useI18n();

  const [activeTab, setActiveTab] = useState<SettingsTab>('appearance');
  const [info, setInfo] = useState<WorkspaceInfo | null>(null);
  const [cliInfo, setCliInfo] = useState<CliInfo | null>(null);
  const [agentProviders, setAgentProviders] = useState<AgentProviderInfo[]>([]);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [cleaning, setCleaning] = useState(false);

  const loadInfo = async () => {
    try {
      const [wsInfo, cInfo, providers] = await Promise.all([
        apiClient.getWorkspaceInfo(),
        apiClient.getCliInfo(),
        apiClient.detectAgentProviders(),
      ]);
      setInfo(wsInfo);
      setCliInfo(cInfo);
      setAgentProviders(providers);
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
    { id: 'ai', label: locale === 'zh' ? 'AI 协作' : 'AI Dispatch', icon: Sparkles },
    { id: 'storage', label: t.settingsTabStorage, icon: HardDrive },
    { id: 'cli', label: t.settingsTabCli, icon: Terminal },
  ];

  const tabMeta: Record<SettingsTab, { title: string; sub: string }> = {
    appearance: { title: t.settingsTabAppearance, sub: t.settingsAppearanceSub },
    ai: {
      title: locale === 'zh' ? '外部 AI 协作（Alpha）' : 'External AI Dispatch (Alpha)',
      sub:
        locale === 'zh'
          ? '直接调度本机已登录的外部 AI CLI 修改 Kerno，也可随时切回纯净轻量模式'
          : 'Dispatch local AI CLIs directly from Kerno, or toggle off for pure Lite mode',
    },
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

            {activeTab === 'ai' && (
              <>
                <div className="settings-card">
                  <div className="settings-row">
                    <div className="settings-row-info">
                      <div className="settings-row-title">
                        {locale === 'zh' ? '版本模式' : 'Edition Mode'}
                      </div>
                      <div className="settings-row-desc">
                        {locale === 'zh'
                          ? '关闭后立即隐藏全部 AI 入口，恢复纯净轻量版界面'
                          : 'Disable to hide all AI entry points and run in pure Lite mode'}
                      </div>
                    </div>
                    <div className="lang-segmented">
                      <button
                        type="button"
                        className={`lang-seg-btn ${aiEnabled ? 'active' : ''}`}
                        onClick={() => setAiEnabled(true)}
                      >
                        <Sparkles size={ICON_SIZE.xs} />
                        <span>{locale === 'zh' ? 'AI 协作版' : 'AI Edition'}</span>
                      </button>
                      <button
                        type="button"
                        className={`lang-seg-btn ${!aiEnabled ? 'active' : ''}`}
                        onClick={() => setAiEnabled(false)}
                      >
                        <span>{locale === 'zh' ? '轻量纯享' : 'Lite Mode'}</span>
                      </button>
                    </div>
                  </div>

                  <div className="settings-row">
                    <div className="settings-row-info">
                      <div className="settings-row-title">
                        {locale === 'zh' ? '默认外部 AI 引擎' : 'Default External CLI'}
                      </div>
                      <div className="settings-row-desc">
                        {locale === 'zh'
                          ? `快捷键 ${formatShortcut('J')} 唤起 AI 协作抽屉`
                          : `Press ${formatShortcut('J')} to open AI drawer`}
                      </div>
                    </div>
                    <KernoSelect
                      variant="inline"
                      value={aiProvider}
                      options={[
                        { value: 'auto', label: locale === 'zh' ? '自动选择首个已安装 CLI' : 'Auto detect' },
                        ...agentProviders.map((p) => ({
                          value: p.id,
                          label: p.installed ? p.name : `${p.name} (${locale === 'zh' ? '未安装' : 'missing'})`,
                        })),
                      ]}
                      onChange={setAiProvider}
                    />
                  </div>

                  <div className="settings-row">
                    <div className="settings-row-info">
                      <div className="settings-row-title">
                        {locale === 'zh' ? '默认执行模式' : 'Default Execution Mode'}
                      </div>
                      <div className="settings-row-desc">
                        {locale === 'zh'
                          ? '直接改库会记录 op_log 水位并支持一键整次撤销'
                          : 'Auto Edit tracks op_log watermark for 1-click full undo'}
                      </div>
                    </div>
                    <div className="lang-segmented">
                      <button
                        type="button"
                        className={`lang-seg-btn ${aiMode === 'edit' ? 'active' : ''}`}
                        onClick={() => setAiMode('edit')}
                      >
                        {locale === 'zh' ? '直接改库' : 'Auto Edit'}
                      </button>
                      <button
                        type="button"
                        className={`lang-seg-btn ${aiMode === 'readonly' ? 'active' : ''}`}
                        onClick={() => setAiMode('readonly')}
                      >
                        {locale === 'zh' ? '只读建议' : 'Read-Only'}
                      </button>
                    </div>
                  </div>

                  <div className="settings-row">
                    <div className="settings-row-info">
                      <div className="settings-row-title">
                        {locale === 'zh' ? '模型覆盖（可选）' : 'Model Override (optional)'}
                      </div>
                      <div className="settings-row-desc">
                        {locale === 'zh'
                          ? '留空则沿用各外部 CLI 自身的默认模型配置'
                          : 'Leave empty to use each CLI default model'}
                      </div>
                    </div>
                    <input
                      type="text"
                      className="settings-text-input"
                      placeholder="e.g. sonnet / o3 / gemini-2.5-pro"
                      value={aiModel}
                      onChange={(e) => setAiModel(e.target.value)}
                    />
                  </div>

                  {aiProvider === 'custom' && (
                    <div className="settings-row">
                      <div className="settings-row-info">
                        <div className="settings-row-title">
                          {locale === 'zh' ? '自定义 CLI 命令' : 'Custom CLI Command'}
                        </div>
                        <div className="settings-row-desc">
                          {locale === 'zh'
                            ? 'Kerno 会通过 stdin 传入完整提示词，并注入 KERNO_DATA_DIR 环境变量'
                            : 'Prompt is passed via stdin with KERNO_DATA_DIR set'}
                        </div>
                      </div>
                      <input
                        type="text"
                        className="settings-text-input"
                        placeholder="my-agent --stdin"
                        value={aiCustomCommand}
                        onChange={(e) => setAiCustomCommand(e.target.value)}
                      />
                    </div>
                  )}
                </div>

                <div className="settings-sub-block">
                  <div className="settings-sub-head">
                    <div className="settings-sub-label">
                      {locale === 'zh' ? '本机外部 AI CLI 探测状态' : 'Detected Local AI CLIs'}
                    </div>
                    <button type="button" className="ghost-btn" onClick={() => void loadInfo()}>
                      <RefreshCw size={12} />
                      <span>{locale === 'zh' ? '重新探测' : 'Rescan'}</span>
                    </button>
                  </div>
                  <div className="agent-provider-status-list">
                    {agentProviders
                      .filter((p) => p.id !== 'custom')
                      .map((p) => (
                        <div key={p.id} className="agent-provider-status-row">
                          <span
                            className={`agent-provider-dot ${p.installed ? 'ok' : 'missing'}`}
                          />
                          <strong>{p.name}</strong>
                          <span className="agent-provider-path">
                            {p.installed
                              ? p.binary_path
                              : locale === 'zh'
                                ? '未在 PATH 中检测到'
                                : 'Not found in PATH'}
                          </span>
                        </div>
                      ))}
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
