import { useEffect } from 'react';
import {
  CheckCircle2,
  CloudOff,
  ListTree,
  Loader2,
  Maximize2,
  Minimize2,
  Moon,
  Sun,
} from 'lucide-react';
import type { ExternalChangePayload } from '../shared/types';
import { isTauriRuntime } from './api/client';
import { useI18n } from './i18n';
import { ICON_SIZE } from './styles/tokens';
import { useWorkspaceStore } from './store/workspaceStore';
import { Sidebar } from './components/Sidebar';
import { SearchModal } from './components/SearchModal';
import { SettingsModal } from './components/SettingsModal';
import { ErrorBoundary } from './components/ErrorBoundary';
import { PageEditor } from './editor/PageEditor';
import { DatabaseView } from './components/DatabaseView';

export function App() {
  const init = useWorkspaceStore((s) => s.init);
  const activeId = useWorkspaceStore((s) => s.activeId);
  const activeType = useWorkspaceStore((s) => s.activeType);
  const saveStatus = useWorkspaceStore((s) => s.saveStatus);
  const navItems = useWorkspaceStore((s) => s.navItems);
  const toastMessage = useWorkspaceStore((s) => s.toastMessage);
  const theme = useWorkspaceStore((s) => s.theme);
  const fullWidth = useWorkspaceStore((s) => s.fullWidth);
  const tocOpen = useWorkspaceStore((s) => s.tocOpen);
  const toggleTheme = useWorkspaceStore((s) => s.toggleTheme);
  const toggleFullWidth = useWorkspaceStore((s) => s.toggleFullWidth);
  const toggleToc = useWorkspaceStore((s) => s.toggleToc);
  const { locale, t } = useI18n();

  useEffect(() => {
    void init();
  }, [init]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
    document.title = t.appTitle;
  }, [locale, t.appTitle]);

  // 零丢字保护：窗口失焦/切换隐藏时静默 flush；Tauri 桌面端关闭窗口前强制 flush（带重入锁 + 3s 超时保底）
  useEffect(() => {
    const onBlurOrHide = () => {
      if (document.visibilityState === 'hidden' || !document.hasFocus()) {
        void useWorkspaceStore.getState().flushActiveEditor();
      }
    };
    window.addEventListener('blur', onBlurOrHide);
    document.addEventListener('visibilitychange', onBlurOrHide);

    let unlistenClose: (() => void) | null = null;
    let unlistenExternal: (() => void) | null = null;
    if (isTauriRuntime()) {
      void import('@tauri-apps/api/window').then(async ({ getCurrentWindow }) => {
        const win = getCurrentWindow();
        let closing = false;
        unlistenClose = await win.onCloseRequested(async (event) => {
          if (closing) return;
          closing = true;
          event.preventDefault();
          try {
            await Promise.race([
              useWorkspaceStore.getState().flushActiveEditor(),
              new Promise((r) => setTimeout(r, 3000)),
            ]);
          } finally {
            await win.destroy();
          }
        });
      });

      void import('@tauri-apps/api/event').then(async ({ listen }) => {
        unlistenExternal = await listen<ExternalChangePayload>(
          'kerno://external-change',
          (event) => {
            void useWorkspaceStore.getState().handleExternalChange(event.payload);
          },
        );
      });
    }

    return () => {
      window.removeEventListener('blur', onBlurOrHide);
      document.removeEventListener('visibilitychange', onBlurOrHide);
      unlistenClose?.();
      unlistenExternal?.();
    };
  }, []);

  const activeNav = navItems.find((n) => n.id === activeId);

  return (
    <div className="app-shell">
      <Sidebar />

      <main className="main-pane">
        <header className="topbar">
          <div className="topbar-breadcrumb">
            {activeNav ? (
              <>
                <span>{activeNav.icon}</span>
                <span>{activeNav.title}</span>
              </>
            ) : (
              <span>Kerno</span>
            )}
          </div>

          <div className="topbar-right-group">
            <div className="topbar-status">
              {saveStatus === 'saving' && (
                <span className="status-pill saving">
                  <Loader2 size={12} className="spin" /> {t.statusSaving}
                </span>
              )}
              {saveStatus === 'dirty' && (
                <span className="status-pill dirty">{t.statusDirty}</span>
              )}
              {saveStatus === 'saved' && (
                <span className="status-pill saved">
                  <CheckCircle2 size={12} /> {t.statusSaved}
                </span>
              )}
              {saveStatus === 'error' && (
                <span className="status-pill error">
                  <CloudOff size={12} /> {t.statusError}
                </span>
              )}
            </div>

            <div className="topbar-tools">
              {activeType === 'page' && (
                <button
                  type="button"
                  className={`topbar-icon-btn ${tocOpen ? 'active' : ''}`}
                  title={tocOpen ? t.tocHide : t.tocShow}
                  onClick={toggleToc}
                >
                  <ListTree size={ICON_SIZE.md} />
                </button>
              )}
              <button
                type="button"
                className={`topbar-icon-btn ${fullWidth ? 'active' : ''}`}
                title={fullWidth ? t.widthStandard : t.widthFull}
                onClick={toggleFullWidth}
              >
                {fullWidth ? <Minimize2 size={ICON_SIZE.md} /> : <Maximize2 size={ICON_SIZE.md} />}
              </button>
              <button
                type="button"
                className="topbar-icon-btn"
                title={theme === 'dark' ? t.themeLight : t.themeDark}
                onClick={toggleTheme}
              >
                {theme === 'dark' ? <Sun size={ICON_SIZE.md} /> : <Moon size={ICON_SIZE.md} />}
              </button>
            </div>
          </div>
        </header>

        <div className="workspace-content">
          {!activeId ? (
            <div className="center-state">{t.emptyWorkspacePrompt}</div>
          ) : (
            <ErrorBoundary resetKey={`${activeId}:${activeType}`}>
              {activeType === 'database' ? (
                <DatabaseView key={activeId} dbId={activeId} />
              ) : (
                <PageEditor pageId={activeId} />
              )}
            </ErrorBoundary>
          )}
        </div>
      </main>

      <SearchModal />
      <SettingsModal />
      {toastMessage && <div className="toast-banner">{toastMessage}</div>}
    </div>
  );
}
