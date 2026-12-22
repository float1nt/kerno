import { useEffect, useState } from 'react';
import { Check, Copy, Cpu, Globe, HardDrive, Moon, Sun, Terminal, Trash2, X } from 'lucide-react';
import type { CliInfo, WorkspaceInfo } from '../../shared/types';
import { apiClient } from '../api/client';
import { useI18n } from '../i18n';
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
  const setLocale = useWorkspaceStore((s) => s.setLocale);
  const fullWidth = useWorkspaceStore((s) => s.fullWidth);
  const toggleFullWidth = useWorkspaceStore((s) => s.toggleFullWidth);
  const showToast = useWorkspaceStore((s) => s.showToast);
  const { locale, t } = useI18n();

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
      showToast(t.toastCopied);
      window.setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      showToast(t.toastCopyFailed);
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

  return (
    <div className="modal-backdrop" onClick={() => setOpen(false)}>
      <div className="schema-modal" style={{ width: 520 }} onClick={(e) => e.stopPropagation()}>
        <div className="schema-modal-header">
          <strong>{t.settingsModalTitle}</strong>
          <button type="button" className="search-close" onClick={() => setOpen(false)}>
            <X size={16} />
          </button>
        </div>

        <div className="schema-modal-body">
          <div className="settings-section">
            <div className="settings-section-title">
              <Globe size={13} /> {t.settingsAppearance}
            </div>
            <div className="settings-row">
              <div>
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
            <div className="settings-row">
              <div>
                <strong>{t.settingsTheme}</strong>
                <span>{t.settingsThemeSub}</span>
              </div>
              <button type="button" className="subtle-btn" onClick={toggleTheme}>
                {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
                {theme === 'dark' ? t.settingsSwitchLight : t.settingsSwitchDark}
              </button>
            </div>
            <div className="settings-row">
              <div>
                <strong>{t.settingsWidth}</strong>
                <span>{t.settingsWidthSub}</span>
              </div>
              <button type="button" className="subtle-btn" onClick={toggleFullWidth}>
                {fullWidth ? t.settingsWidthFullNow : t.settingsWidthStdNow}
              </button>
            </div>
          </div>

          <div className="settings-section">
            <div className="settings-section-title">
              <Cpu size={13} /> {t.settingsEngineTitle}
            </div>
            {info ? (
              <div className="storage-card">
                <div className="storage-line">
                  <span>{t.settingsRuntimeLabel}</span>
                  <strong>
                    {info.runtime === 'tauri' ? t.settingsRuntimeTauri : t.settingsRuntimeWeb}
                  </strong>
                </div>
                <div className="storage-line">
                  <span>{t.settingsDeviceLabel}</span>
                  <code>{info.device_id}</code>
                </div>
                <div className="storage-line">
                  <span>{t.settingsDbPathLabel}</span>
                  <code className="path-code">{info.db_path}</code>
                </div>
                <div className="storage-line">
                  <span>{t.settingsScaleLabel}</span>
                  <strong>
                    {t.settingsScaleVal(
                      info.page_count,
                      info.block_count,
                      formatBytes(info.db_size_bytes),
                    )}
                  </strong>
                </div>
                <div className="storage-line">
                  <span>{t.settingsAssetsLabel}</span>
                  <strong>{t.settingsAssetsVal(info.asset_count, formatBytes(info.asset_bytes))}</strong>
                </div>
              </div>
            ) : (
              <div className="schema-hint">{t.settingsLoadingInfo}</div>
            )}
          </div>

          {cliInfo && (
            <div className="settings-section">
              <div className="settings-section-title">
                <Terminal size={13} /> {t.settingsCliTitle}
              </div>
              <p className="schema-hint" style={{ margin: 0 }}>
                {t.settingsCliHint}
              </p>
              <div className="cli-cmd-box">
                <code className="cli-cmd-text">{cliInfo.install_cmd}</code>
                <button
                  type="button"
                  className="subtle-btn"
                  onClick={() => void copyCommand('install', cliInfo.install_cmd)}
                >
                  {copiedKey === 'install' ? <Check size={13} /> : <Copy size={13} />}
                  {copiedKey === 'install' ? t.settingsCopied : t.settingsCopyInstall}
                </button>
              </div>
              {cliInfo.is_dev_mode && (
                <p className="schema-hint" style={{ margin: 0 }}>
                  {t.settingsCliDevHint(cliInfo.data_dir)}
                </p>
              )}
            </div>
          )}

          <div className="settings-section">
            <div className="settings-section-title">
              <HardDrive size={13} /> {t.settingsGcTitle}
            </div>
            <p className="schema-hint" style={{ margin: 0 }}>
              {t.settingsGcHint}
            </p>
            <div className="gc-actions">
              <button
                type="button"
                className="subtle-btn"
                disabled={cleaning}
                onClick={() => void runGc(7)}
              >
                <Trash2 size={13} /> {t.settingsGcSafe}
              </button>
              <button
                type="button"
                className="subtle-btn danger-text-btn"
                disabled={cleaning}
                onClick={() => void runGc(0)}
              >
                <Trash2 size={13} /> {t.settingsGcAll}
              </button>
            </div>
          </div>
        </div>

        <div className="schema-modal-footer">
          <span className="schema-hint">{t.settingsFooterNote}</span>
          <button type="button" className="primary-btn" onClick={() => setOpen(false)}>
            {t.done}
          </button>
        </div>
      </div>
    </div>
  );
}
