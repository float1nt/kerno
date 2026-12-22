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
import { useWorkspaceStore } from './store/workspaceStore';
import { Sidebar } from './components/Sidebar';
import { SearchModal } from './components/SearchModal';
import { SettingsModal } from './components/SettingsModal';
import { PageEditor } from './editor/PageEditor';
import { DatabaseView } from './components/DatabaseView';

export function App() {
  const init = useWorkspaceStore((s) => s.init);
  const activeId = useWorkspaceStore((s) => s.activeId);
  const activeType = useWorkspaceStore((s) => s.activeType);
  const saveStatus = useWorkspaceStore((s) => s.saveStatus);
  const lastOpCount = useWorkspaceStore((s) => s.lastOpCount);
  const navItems = useWorkspaceStore((s) => s.navItems);
  const toastMessage = useWorkspaceStore((s) => s.toastMessage);
  const theme = useWorkspaceStore((s) => s.theme);
  const fullWidth = useWorkspaceStore((s) => s.fullWidth);
  const tocOpen = useWorkspaceStore((s) => s.tocOpen);
  const toggleTheme = useWorkspaceStore((s) => s.toggleTheme);
  const toggleFullWidth = useWorkspaceStore((s) => s.toggleFullWidth);
  const toggleToc = useWorkspaceStore((s) => s.toggleToc);

  useEffect(() => {
    void init();
  }, [init]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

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
                  <Loader2 size={12} className="spin" /> 事务落盘中...
                </span>
              )}
              {saveStatus === 'dirty' && (
                <span className="status-pill dirty">待同步（150ms 防抖）</span>
              )}
              {saveStatus === 'saved' && (
                <span className="status-pill saved">
                  <CheckCircle2 size={12} /> 已存入本地 SQLite
                  {lastOpCount > 0 ? ` (${lastOpCount} ops)` : ''}
                </span>
              )}
              {saveStatus === 'error' && (
                <span className="status-pill error">
                  <CloudOff size={12} /> 落盘失败，保留快照重试中
                </span>
              )}
            </div>

            <div className="topbar-tools">
              {activeType === 'page' && (
                <button
                  type="button"
                  className={`topbar-icon-btn ${tocOpen ? 'active' : ''}`}
                  title={tocOpen ? '收起页面大纲 (TOC)' : '展开页面大纲 (TOC)'}
                  onClick={toggleToc}
                >
                  <ListTree size={15} />
                </button>
              )}
              <button
                type="button"
                className={`topbar-icon-btn ${fullWidth ? 'active' : ''}`}
                title={fullWidth ? '切换标准页宽' : '切换全宽模式'}
                onClick={toggleFullWidth}
              >
                {fullWidth ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </button>
              <button
                type="button"
                className="topbar-icon-btn"
                title={theme === 'dark' ? '切换浅色模式' : '切换暗黑模式'}
                onClick={toggleTheme}
              >
                {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
              </button>
            </div>
          </div>
        </header>

        <div className="workspace-content">
          {!activeId ? (
            <div className="center-state">点击左侧新建一个页面或数据库开始使用</div>
          ) : activeType === 'database' ? (
            <DatabaseView key={activeId} dbId={activeId} />
          ) : (
            <PageEditor pageId={activeId} />
          )}
        </div>
      </main>

      <SearchModal />
      <SettingsModal />
      {toastMessage && <div className="toast-banner">{toastMessage}</div>}
    </div>
  );
}
