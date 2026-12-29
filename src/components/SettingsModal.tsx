import { useEffect, useState } from 'react';
import {
  Activity,
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  FolderUp,
  HardDrive,
  KeyRound,
  Loader2,
  Maximize2,
  Minimize2,
  Moon,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  AgentApiKeyStatus,
  AgentProviderInfo,
  CliInfo,
  WorkspaceInfo,
} from '../../shared/types';
import { apiClient } from '../api/client';
import { useI18n } from '../i18n';
import { formatShortcut } from '../utils/platform';
import { ICON_SIZE } from '../styles/tokens';
import { useWorkspaceStore } from '../store/workspaceStore';
import {
  getProviderMonogram,
  getProviderVisualStatus,
  protocolBadgeLabel,
  shortProviderName,
} from './ai/ModelSelectorPopover';

type SettingsTab = 'appearance' | 'ai' | 'storage' | 'cli';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function SettingsModal() {
  const open = useWorkspaceStore((s) => s.settingsOpen);
  const setOpen = useWorkspaceStore((s) => s.setSettingsOpen);
  const activeTab = useWorkspaceStore((s) => s.settingsTab);
  const setActiveTab = useWorkspaceStore((s) => s.setSettingsTab);
  const theme = useWorkspaceStore((s) => s.theme);
  const toggleTheme = useWorkspaceStore((s) => s.toggleTheme);
  const setLocale = useWorkspaceStore((s) => s.setLocale);
  const fullWidth = useWorkspaceStore((s) => s.fullWidth);
  const toggleFullWidth = useWorkspaceStore((s) => s.toggleFullWidth);
  const aiEnabled = useWorkspaceStore((s) => s.aiEnabled);
  const setAiEnabled = useWorkspaceStore((s) => s.setAiEnabled);
  const aiMode = useWorkspaceStore((s) => s.aiMode);
  const setAiMode = useWorkspaceStore((s) => s.setAiMode);
  const aiCustomCommand = useWorkspaceStore((s) => s.aiCustomCommand);
  const setAiCustomCommand = useWorkspaceStore((s) => s.setAiCustomCommand);
  const aiProbeResults = useWorkspaceStore((s) => s.aiProbeResults);
  const setAiProbeResult = useWorkspaceStore((s) => s.setAiProbeResult);
  const showToast = useWorkspaceStore((s) => s.showToast);
  const flushActiveEditor = useWorkspaceStore((s) => s.flushActiveEditor);
  const discardPendingEditors = useWorkspaceStore((s) => s.discardPendingEditors);
  const resetAfterWorkspaceRestore = useWorkspaceStore((s) => s.resetAfterWorkspaceRestore);
  const { locale, t } = useI18n();

  const [info, setInfo] = useState<WorkspaceInfo | null>(null);
  const [cliInfo, setCliInfo] = useState<CliInfo | null>(null);
  const [agentProviders, setAgentProviders] = useState<AgentProviderInfo[]>([]);
  const [apiKeyStatuses, setApiKeyStatuses] = useState<Record<string, AgentApiKeyStatus>>({});
  const [editingKeyProvider, setEditingKeyProvider] = useState<string | null>(null);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [baseUrlDraft, setBaseUrlDraft] = useState('');
  const [showKeyPlain, setShowKeyPlain] = useState(false);
  const [savingKeyId, setSavingKeyId] = useState<string | null>(null);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const [exporting, setExporting] = useState(false);

  const loadInfo = async () => {
    try {
      const [wsInfo, cInfo, providers, keyStatuses] = await Promise.all([
        apiClient.getWorkspaceInfo(),
        apiClient.getCliInfo(),
        apiClient.detectAgentProviders(),
        apiClient.getAgentApiKeysStatus(),
      ]);
      setInfo(wsInfo);
      setCliInfo(cInfo);
      setAgentProviders(providers);
      const map: Record<string, AgentApiKeyStatus> = {};
      for (const k of keyStatuses) map[k.provider] = k;
      setApiKeyStatuses(map);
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

  const openKeyEditor = (providerId: string) => {
    if (editingKeyProvider === providerId) {
      setEditingKeyProvider(null);
      return;
    }
    const existing = apiKeyStatuses[providerId];
    setEditingKeyProvider(providerId);
    setApiKeyDraft('');
    setBaseUrlDraft(existing?.base_url ?? '');
    setShowKeyPlain(false);
  };

  const handleSaveApiKey = async (p: AgentProviderInfo, runProbeAfter: boolean) => {
    const trimmedKey = apiKeyDraft.trim();
    const existing = apiKeyStatuses[p.id];
    if (!trimmedKey && !existing?.configured) {
      showToast(locale === 'zh' ? '请先粘贴 API Key' : 'Please enter an API key');
      return;
    }
    setSavingKeyId(p.id);
    try {
      const updated = await apiClient.saveAgentApiKey(
        p.id,
        trimmedKey ? trimmedKey : null,
        baseUrlDraft.trim() || null,
      );
      setApiKeyStatuses((prev) => ({ ...prev, [p.id]: updated }));
      setEditingKeyProvider(null);
      setApiKeyDraft('');
      await loadInfo();
      showToast(
        locale === 'zh'
          ? `已安全保存 ${shortProviderName(p.id, p.name)} API Key`
          : `Saved ${shortProviderName(p.id, p.name)} API key`,
      );
      if (runProbeAfter && p.installed) {
        await probeProvider(p);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingKeyId(null);
    }
  };

  const handleClearApiKey = async (p: AgentProviderInfo) => {
    setSavingKeyId(p.id);
    try {
      const updated = await apiClient.saveAgentApiKey(p.id, '', null);
      setApiKeyStatuses((prev) => ({ ...prev, [p.id]: updated }));
      setEditingKeyProvider(null);
      setApiKeyDraft('');
      setBaseUrlDraft('');
      await loadInfo();
      showToast(
        locale === 'zh'
          ? `已清除 ${shortProviderName(p.id, p.name)} 在 Kerno 中保存的 API Key`
          : `Cleared saved API key for ${shortProviderName(p.id, p.name)}`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingKeyId(null);
    }
  };

  const probeProvider = async (p: AgentProviderInfo) => {
    if (probingId) return;
    setProbingId(p.id);
    try {
      const res = await apiClient.probeAgentProvider(p.id, p.default_model);
      setAiProbeResult(p.id, res);
      showToast(`${shortProviderName(p.id, p.name)}：${res.detail}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setProbingId(null);
    }
  };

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

  const handleExportMarkdownDir = async () => {
    setExporting(true);
    try {
      if (!(await flushActiveEditor())) return;
      const res = await apiClient.exportMarkdownDirectory();
      if (res) {
        showToast(t.toastMdExported(res.page_count, res.database_count, res.asset_count, res.export_dir));
      }
    } catch (err) {
      showToast(t.toastExportFailed(err instanceof Error ? err.message : String(err)));
    } finally {
      setExporting(false);
    }
  };

  const handleExportJson = async () => {
    setExporting(true);
    try {
      if (!(await flushActiveEditor())) return;
      const payload = (await apiClient.exportWorkspace()) as {
        scope?: { missing_assets_count?: number };
      };
      const savedPath = await apiClient.saveTextExport(
        `kerno-backup-${new Date().toISOString().slice(0, 10)}.json`,
        'json',
        JSON.stringify(payload, null, 2),
        'application/json',
      );
      if (savedPath) {
        const missingCount = payload?.scope?.missing_assets_count ?? 0;
        if (missingCount > 0) {
          showToast(
            locale === 'zh'
              ? `已导出备份 → ${savedPath}（注意：有 ${missingCount} 个附件缺失或超限，已记录在 missing_assets）`
              : `Backup exported → ${savedPath} (Warning: ${missingCount} asset(s) missing or over limit, see missing_assets)`,
          );
        } else {
          showToast(`${t.toastJsonExported} → ${savedPath}`);
        }
      }
    } catch (err) {
      showToast(t.toastExportFailed(err instanceof Error ? err.message : String(err)));
    } finally {
      setExporting(false);
    }
  };

  const handleRestoreJson = async () => {
    const confirmed = window.confirm(
      locale === 'zh'
        ? '从 JSON 备份恢复将覆盖当前工作区的全部页面、数据库、属性与附件，并重置撤销历史与 AI 会话记录。确认继续吗？'
        : 'Restoring from a JSON backup will replace all pages, databases, properties, and assets, and reset undo & AI history. Continue?',
    );
    if (!confirmed) return;
    setExporting(true);
    try {
      // 先尽量冲刷当前在途编辑；若仍失败则仅在用户确认丢弃旧草稿后中止旧定时器，防止旧窗口写回覆盖新工作区
      const flushed = await flushActiveEditor();
      if (!flushed) {
        const discardConfirmed = window.confirm(
          locale === 'zh'
            ? '当前有未保存的编辑未能落盘，继续恢复将丢弃这些未保存修改。确认继续吗？'
            : 'Some edits failed to save. Continuing restore will discard them. Continue?',
        );
        if (!discardConfirmed) return;
      }
      discardPendingEditors();
      const summary = await apiClient.restoreWorkspaceJson();
      if (summary) {
        await resetAfterWorkspaceRestore();
        await loadInfo();
        showToast(
          locale === 'zh'
            ? `恢复完成：${summary.blocks} 个块、${summary.property_values} 条属性值、${summary.database_views} 个视图、${summary.assets} 个附件`
            : `Restored ${summary.blocks} blocks, ${summary.property_values} values, ${summary.database_views} views, ${summary.assets} assets`,
        );
      } else {
        // 用户取消了文件选择，重载当前活动窗格恢复编辑器控制器的挂载状态
        useWorkspaceStore.setState((s) => ({
          pageReloadKey: s.pageReloadKey + 1,
          paneReloadKey: {
            primary: s.paneReloadKey.primary + 1,
            secondary: s.paneReloadKey.secondary + 1,
          },
        }));
      }
    } catch (err) {
      showToast(
        locale === 'zh'
          ? `恢复失败：${err instanceof Error ? err.message : String(err)}`
          : `Restore failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      useWorkspaceStore.setState((s) => ({
        pageReloadKey: s.pageReloadKey + 1,
        paneReloadKey: {
          primary: s.paneReloadKey.primary + 1,
          secondary: s.paneReloadKey.secondary + 1,
        },
      }));
    } finally {
      setExporting(false);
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
  const listedProviders = agentProviders.filter((p) => p.id !== 'custom');
  const readyProviderCount = listedProviders.filter((p) => {
    const st = getProviderVisualStatus(p, aiProbeResults[p.id], locale);
    return st.tone === 'verified' || st.tone === 'ready';
  }).length;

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
                  <Icon size={ICON_SIZE.sm} className="settings-rail-ic" />
                  <span>{tab.label}</span>
                  {tab.id === 'ai' && aiEnabled && (
                    <span className="settings-rail-pill">Alpha</span>
                  )}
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
            <div className="settings-header-copy">
              <h2>{tabMeta[activeTab].title}</h2>
              <p>{tabMeta[activeTab].sub}</p>
            </div>
            <button
              type="button"
              className="settings-close-btn"
              aria-label="Close"
              onClick={() => setOpen(false)}
            >
              <X size={ICON_SIZE.md} />
            </button>
          </header>

          <div className="settings-content-body">
            {activeTab === 'appearance' && (
              <>
                <div className="settings-section">
                  <div className="settings-section-head">
                    <span className="settings-sub-label">
                      {locale === 'zh' ? '界面与阅读' : 'Interface & Reading'}
                    </span>
                  </div>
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
                </div>

                <div className="settings-section">
                  <div className="settings-section-head">
                    <span className="settings-sub-label">{t.settingsShortcutsTitle}</span>
                  </div>
                  <div className="settings-shortcuts-grid">
                    <div className="shortcut-chip">
                      <span>{t.globalSearch.replace('...', '')}</span>
                      <kbd className="kbd-key">{formatShortcut('K')}</kbd>
                    </div>
                    <div className="shortcut-chip">
                      <span>{locale === 'zh' ? '页内查找' : 'Find in Page'}</span>
                      <kbd className="kbd-key">{formatShortcut('F')}</kbd>
                    </div>
                    <div className="shortcut-chip">
                      <span>{locale === 'zh' ? '折叠 / 展开侧边栏' : 'Toggle Sidebar'}</span>
                      <kbd className="kbd-key">{formatShortcut('\\')}</kbd>
                    </div>
                    <div className="shortcut-chip">
                      <span>{locale === 'zh' ? '开启 / 关闭左右分屏' : 'Toggle Split View'}</span>
                      <kbd className="kbd-key">{formatShortcut('\\', { shift: true })}</kbd>
                    </div>
                    <div className="shortcut-chip">
                      <span>{locale === 'zh' ? '打开 / 收起 AI 协作' : 'Toggle AI Panel'}</span>
                      <kbd className="kbd-key">{formatShortcut('J')}</kbd>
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
                <div className="settings-section">
                  <div className="settings-section-head">
                    <span className="settings-sub-label">
                      {locale === 'zh' ? '协作偏好' : 'Preferences'}
                    </span>
                  </div>
                  <div className="settings-group-card">
                    <div className="settings-item-row">
                      <div className="settings-item-info">
                        <strong>{locale === 'zh' ? '版本模式' : 'Edition Mode'}</strong>
                        <span>
                          {locale === 'zh'
                            ? `切回轻量纯享将隐藏所有 AI 入口，保留纯本地笔记体验（${formatShortcut('J')}）`
                            : `Hide all AI entry points to run in pure Lite mode (${formatShortcut('J')})`}
                        </span>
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

                    <div className="settings-item-row">
                      <div className="settings-item-info">
                        <strong>{locale === 'zh' ? '默认执行模式' : 'Default Mode'}</strong>
                        <span>
                          {locale === 'zh'
                            ? '自动改库自动记录事务水位，完成后支持一键整次撤销'
                            : 'Auto Edit tracks op_log watermark for 1-click atomic undo'}
                        </span>
                      </div>
                      <div className="lang-segmented">
                        <button
                          type="button"
                          className={`lang-seg-btn ${aiMode === 'edit' ? 'active' : ''}`}
                          onClick={() => setAiMode('edit')}
                        >
                          {locale === 'zh' ? '自动改库' : 'Auto Edit'}
                        </button>
                        <button
                          type="button"
                          className={`lang-seg-btn ${aiMode === 'readonly' ? 'active' : ''}`}
                          onClick={() => setAiMode('readonly')}
                        >
                          {locale === 'zh' ? '仅建议' : 'Read-Only'}
                        </button>
                      </div>
                    </div>

                    <div className="settings-item-row is-stacked">
                      <div className="settings-item-info">
                        <strong>
                          {locale === 'zh' ? '自定义 CLI 命令（可选）' : 'Custom CLI Command'}
                        </strong>
                        <span>
                          {locale === 'zh'
                            ? '当面板选择「自定义 CLI」时调用；stdin 传入指令并自动注入 KERNO_DATA_DIR'
                            : 'Invoked when Custom CLI is selected; receives prompt on stdin with KERNO_DATA_DIR'}
                        </span>
                      </div>
                      <input
                        type="text"
                        className="settings-text-input full-width"
                        spellCheck={false}
                        placeholder="my-agent --stdin"
                        value={aiCustomCommand}
                        onChange={(e) => setAiCustomCommand(e.target.value)}
                      />
                    </div>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-section-head">
                    <div className="settings-section-title-group">
                      <span className="settings-sub-label">
                        {locale === 'zh' ? '本机 AI 引擎与凭据' : 'Local AI Engines & Credentials'}
                      </span>
                      {listedProviders.length > 0 && (
                        <span className="settings-count-pill">
                          {locale === 'zh'
                            ? `已就绪 ${readyProviderCount}/${listedProviders.length}`
                            : `${readyProviderCount}/${listedProviders.length} ready`}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="settings-inline-action"
                      onClick={() => void loadInfo()}
                    >
                      <RefreshCw size={12} />
                      <span>{locale === 'zh' ? '重新扫描' : 'Rescan'}</span>
                    </button>
                  </div>

                  <div className="settings-group-card agent-provider-group">
                    {listedProviders.map((p) => {
                      const status = getProviderVisualStatus(p, aiProbeResults[p.id], locale);
                      const proto = protocolBadgeLabel(p.protocol);
                      const keyMeta = apiKeyStatuses[p.id];
                      const isEditingKey = editingKeyProvider === p.id;
                      const secondaryText =
                        status.detail ||
                        (p.installed
                          ? (p.binary_path ?? '')
                          : locale === 'zh'
                            ? '未在 PATH 中检测到该命令行工具'
                            : 'Not found in PATH');

                      return (
                        <div
                          key={p.id}
                          className={`agent-provider-item ${isEditingKey ? 'is-expanded' : ''}`}
                        >
                          <div className="agent-provider-main-row">
                            <span className={`agent-brand-badge brand-${p.id}`}>
                              {getProviderMonogram(p.id)}
                            </span>

                            <div className="agent-provider-copy">
                              <div className="agent-provider-head">
                                <strong className="agent-provider-name">{p.name}</strong>
                                {proto && <span className="agent-proto-pill">{proto}</span>}
                                <span className={`agent-status-chip is-${status.tone}`}>
                                  <span className={`agent-status-dot is-${status.tone}`} />
                                  <span>{status.label}</span>
                                </span>
                              </div>
                              <div className="agent-provider-sub">
                                <span className="agent-provider-detail" title={secondaryText}>
                                  {secondaryText}
                                </span>
                                {keyMeta?.configured && keyMeta.masked_key && (
                                  <code className="agent-apikey-badge" title={keyMeta.env_var}>
                                    {keyMeta.masked_key}
                                  </code>
                                )}
                                {p.installed && p.default_model && (
                                  <code className="agent-provider-model-chip">
                                    {p.default_model}
                                  </code>
                                )}
                              </div>
                            </div>

                            <div className="agent-provider-row-actions">
                              {keyMeta && (
                                <button
                                  type="button"
                                  className={`agent-action-btn ${
                                    keyMeta.configured ? 'has-key' : ''
                                  } ${isEditingKey ? 'active' : ''}`}
                                  title={
                                    keyMeta.configured && keyMeta.masked_key
                                      ? `${keyMeta.env_var}: ${keyMeta.masked_key}`
                                      : locale === 'zh'
                                        ? `配置 ${keyMeta.env_var}`
                                        : `Configure ${keyMeta.env_var}`
                                  }
                                  onClick={() => openKeyEditor(p.id)}
                                >
                                  <KeyRound size={12} />
                                  <span>
                                    {keyMeta.configured
                                      ? locale === 'zh'
                                        ? '已配 Key'
                                        : 'Key set'
                                      : 'API Key'}
                                  </span>
                                </button>
                              )}
                              {p.installed && (
                                <button
                                  type="button"
                                  className="agent-action-btn"
                                  disabled={Boolean(probingId)}
                                  onClick={() => void probeProvider(p)}
                                >
                                  {probingId === p.id ? (
                                    <Loader2 size={12} className="spin" />
                                  ) : (
                                    <Activity size={12} />
                                  )}
                                  <span>{locale === 'zh' ? '实测' : 'Test'}</span>
                                </button>
                              )}
                            </div>
                          </div>

                          {isEditingKey && keyMeta && (
                            <div className="agent-apikey-tray">
                              <div
                                className={`agent-apikey-grid ${
                                  keyMeta.base_url_env_var ? 'two-col' : ''
                                }`}
                              >
                                <div className="agent-apikey-field">
                                  <label className="agent-apikey-label">
                                    <span>{keyMeta.env_var}</span>
                                    {keyMeta.configured && keyMeta.masked_key && (
                                      <span className="agent-apikey-cur">{keyMeta.masked_key}</span>
                                    )}
                                  </label>
                                  <div className="agent-apikey-input-wrap">
                                    <input
                                      type={showKeyPlain ? 'text' : 'password'}
                                      className="agent-apikey-input"
                                      autoComplete="off"
                                      spellCheck={false}
                                      placeholder={
                                        keyMeta.configured
                                          ? locale === 'zh'
                                            ? '输入新 Key 替换（留空则保留现有）'
                                            : 'Enter new key to replace'
                                          : 'sk-...'
                                      }
                                      value={apiKeyDraft}
                                      onChange={(e) => setApiKeyDraft(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                          e.preventDefault();
                                          void handleSaveApiKey(p, true);
                                        }
                                      }}
                                    />
                                    <button
                                      type="button"
                                      className="agent-apikey-eye"
                                      title={showKeyPlain ? '隐藏' : '显示'}
                                      onClick={() => setShowKeyPlain((v) => !v)}
                                    >
                                      {showKeyPlain ? <EyeOff size={13} /> : <Eye size={13} />}
                                    </button>
                                  </div>
                                </div>

                                {keyMeta.base_url_env_var && (
                                  <div className="agent-apikey-field">
                                    <label className="agent-apikey-label">
                                      <span>{keyMeta.base_url_env_var}</span>
                                      <span className="agent-apikey-cur">
                                        {locale === 'zh' ? '可选' : 'Optional'}
                                      </span>
                                    </label>
                                    <input
                                      type="text"
                                      className="agent-apikey-input standalone"
                                      spellCheck={false}
                                      placeholder={
                                        p.id === 'dsh'
                                          ? 'https://api.deepseek.com'
                                          : 'https://...'
                                      }
                                      value={baseUrlDraft}
                                      onChange={(e) => setBaseUrlDraft(e.target.value)}
                                    />
                                  </div>
                                )}
                              </div>

                              <div className="agent-apikey-footer">
                                <span className="agent-apikey-security-note">
                                  <ShieldCheck size={13} />
                                  <span>
                                    {p.id === 'dsh'
                                      ? locale === 'zh'
                                        ? '仅存本机 0600 私有文件并同步 ~/.dsh/.env'
                                        : 'Stored locally (0600) & synced to ~/.dsh/.env'
                                      : locale === 'zh'
                                        ? '仅存本机 0600 私有文件，不上传任何服务器'
                                        : 'Stored locally (0600), never uploaded'}
                                  </span>
                                </span>
                                <div className="agent-apikey-actions">
                                  {keyMeta.source === 'kerno' && (
                                    <button
                                      type="button"
                                      className="settings-inline-action danger"
                                      disabled={savingKeyId === p.id}
                                      onClick={() => void handleClearApiKey(p)}
                                    >
                                      {locale === 'zh' ? '清除' : 'Clear'}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="settings-inline-action"
                                    disabled={savingKeyId === p.id}
                                    onClick={() => setEditingKeyProvider(null)}
                                  >
                                    {locale === 'zh' ? '取消' : 'Cancel'}
                                  </button>
                                  <button
                                    type="button"
                                    className="agent-apikey-save-btn"
                                    disabled={savingKeyId === p.id}
                                    onClick={() => void handleSaveApiKey(p, true)}
                                  >
                                    {savingKeyId === p.id ? (
                                      <Loader2 size={12} className="spin" />
                                    ) : (
                                      <Check size={12} />
                                    )}
                                    <span>
                                      {locale === 'zh' ? '保存并实测' : 'Save & Test'}
                                    </span>
                                  </button>
                                </div>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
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

                    <div className="settings-section">
                      <div className="settings-section-head">
                        <span className="settings-sub-label">
                          {locale === 'zh' ? '本地数据库信息' : 'Local Database'}
                        </span>
                      </div>
                      <div className="settings-group-card">
                        <div className="settings-meta-row">
                          <span>{t.settingsRuntimeLabel}</span>
                          <strong className="settings-runtime-pill">
                            <span className="settings-status-dot" />
                            {info.runtime === 'tauri'
                              ? t.settingsRuntimeTauri
                              : t.settingsRuntimeWeb}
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
                    </div>
                  </>
                ) : (
                  <div className="schema-hint">{t.settingsLoadingInfo}</div>
                )}

                <div className="settings-section">
                  <div className="settings-section-head">
                    <span className="settings-sub-label">
                      {locale === 'zh' ? '工作区备份' : 'Workspace Backup'}
                    </span>
                  </div>
                  <div className="settings-group-card">
                    <div className="settings-meta-row">
                      <span>{t.exportMdTitle}</span>
                      <button
                        type="button"
                        className="subtle-btn"
                        disabled={exporting}
                        onClick={() => void handleExportMarkdownDir()}
                      >
                        <FolderUp size={ICON_SIZE.sm} />
                        {locale === 'zh' ? '导出' : 'Export'}
                      </button>
                    </div>
                    <div className="settings-meta-row">
                      <span>{t.exportJsonTitle}</span>
                      <div className="gc-actions">
                        <button
                          type="button"
                          className="subtle-btn"
                          disabled={exporting}
                          onClick={() => void handleExportJson()}
                        >
                          <Upload size={ICON_SIZE.sm} />
                          {locale === 'zh' ? '导出' : 'Export'}
                        </button>
                        <button
                          type="button"
                          className="subtle-btn"
                          disabled={exporting}
                          onClick={() => void handleRestoreJson()}
                        >
                          <Download size={ICON_SIZE.sm} />
                          {locale === 'zh' ? '恢复' : 'Restore'}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-section-head">
                    <span className="settings-sub-label">{t.settingsGcTitle}</span>
                  </div>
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
                  <div className="settings-section">
                    <div className="settings-section-head">
                      <span className="settings-sub-label">
                        {locale === 'zh' ? '安装全局 CLI' : 'Install Global CLI'}
                      </span>
                    </div>
                    <div className="settings-terminal-card">
                      <div className="settings-terminal-head">
                        <span>Shell</span>
                        <button
                          type="button"
                          className="settings-inline-action"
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
                  </div>
                ) : (
                  <div className="schema-hint">{t.settingsLoadingInfo}</div>
                )}

                {cliInfo?.is_dev_mode && (
                  <p className="schema-hint" style={{ margin: 0 }}>
                    {t.settingsCliDevHint(cliInfo.data_dir)}
                  </p>
                )}

                <div className="settings-section">
                  <div className="settings-section-head">
                    <span className="settings-sub-label">{t.settingsCliExamplesTitle}</span>
                  </div>
                  <div className="settings-terminal-card">
                    <div className="settings-terminal-head">
                      <span>Quick Start</span>
                      <button
                        type="button"
                        className="settings-inline-action"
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
