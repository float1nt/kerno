import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  CloudOff,
  Maximize2,
  Minimize2,
  Moon,
  PanelLeft,
  Redo2,
  Save,
  Sparkles,
  Sun,
  TableOfContents,
  Undo2,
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
import { BlockIcon } from './components/icons/BlockIcon';
import { AgentDrawer } from './components/ai/AgentDrawer';
import { formatShortcut } from './utils/platform';

export function App() {
  const init = useWorkspaceStore((s) => s.init);
  const activeId = useWorkspaceStore((s) => s.activeId);
  const activeType = useWorkspaceStore((s) => s.activeType);
  const canGoBack = useWorkspaceStore((s) => s.backStack.length > 0);
  const canGoForward = useWorkspaceStore((s) => s.forwardStack.length > 0);
  const goBack = useWorkspaceStore((s) => s.goBack);
  const goForward = useWorkspaceStore((s) => s.goForward);
  const flushActiveEditor = useWorkspaceStore((s) => s.flushActiveEditor);
  const editorActions = useWorkspaceStore((s) => s.editorActions);
  const activeBreadcrumb = useWorkspaceStore((s) => s.activeBreadcrumb);
  const selectItem = useWorkspaceStore((s) => s.selectItem);
  const saveStatus = useWorkspaceStore((s) => s.saveStatus);
  const [savedFlash, setSavedFlash] = useState(false);
  const savedFlashTimerRef = useRef<number | null>(null);

  const handleManualSave = useCallback(async () => {
    await flushActiveEditor();
    setSavedFlash(true);
    if (savedFlashTimerRef.current !== null) {
      window.clearTimeout(savedFlashTimerRef.current);
    }
    savedFlashTimerRef.current = window.setTimeout(() => {
      setSavedFlash(false);
      savedFlashTimerRef.current = null;
    }, 1200);
  }, [flushActiveEditor]);

  useEffect(() => {
    return () => {
      if (savedFlashTimerRef.current !== null) {
        window.clearTimeout(savedFlashTimerRef.current);
      }
    };
  }, []);
  const navItems = useWorkspaceStore((s) => s.navItems);
  const toastMessage = useWorkspaceStore((s) => s.toastMessage);
  const theme = useWorkspaceStore((s) => s.theme);
  const fullWidth = useWorkspaceStore((s) => s.fullWidth);
  const tocOpen = useWorkspaceStore((s) => s.tocOpen);
  const sidebarOpen = useWorkspaceStore((s) => s.sidebarOpen);
  const toggleTheme = useWorkspaceStore((s) => s.toggleTheme);
  const toggleFullWidth = useWorkspaceStore((s) => s.toggleFullWidth);
  const toggleToc = useWorkspaceStore((s) => s.toggleToc);
  const toggleSidebar = useWorkspaceStore((s) => s.toggleSidebar);
  const aiEnabled = useWorkspaceStore((s) => s.aiEnabled);
  const aiDrawerOpen = useWorkspaceStore((s) => s.aiDrawerOpen);
  const setAiDrawerOpen = useWorkspaceStore((s) => s.setAiDrawerOpen);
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

  // 全局快捷键：Cmd+[ / Alt+← 后退，Cmd+] / Alt+→ 前进，Cmd+S 立即落盘，数据库视图支持 Cmd+Z / Cmd+Shift+Z；并支持鼠标侧键前进/后退
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inEditableInput =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        Boolean(target?.isContentEditable);

      if ((e.metaKey || e.ctrlKey) && !e.altKey) {
        const keyLower = e.key.toLowerCase();
        if (!e.shiftKey && e.key === '[') {
          e.preventDefault();
          void goBack();
        } else if (!e.shiftKey && e.key === ']') {
          e.preventDefault();
          void goForward();
        } else if (!e.shiftKey && keyLower === 's') {
          e.preventDefault();
          void handleManualSave();
        } else if (!e.shiftKey && e.key === '\\') {
          e.preventDefault();
          toggleSidebar();
        } else if (!e.shiftKey && keyLower === 'j' && aiEnabled) {
          e.preventDefault();
          const sel = window.getSelection()?.toString().trim() ?? '';
          if (aiDrawerOpen && !sel) {
            setAiDrawerOpen(false);
          } else {
            setAiDrawerOpen(true, sel || undefined);
          }
        } else if (activeType === 'database' && !inEditableInput && keyLower === 'z') {
          e.preventDefault();
          if (e.shiftKey) {
            editorActions?.redo();
          } else {
            editorActions?.undo();
          }
        } else if (activeType === 'database' && !inEditableInput && !e.shiftKey && keyLower === 'y') {
          e.preventDefault();
          editorActions?.redo();
        }
      } else if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          void goBack();
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          void goForward();
        }
      }
    };
    const onMouseUp = (e: MouseEvent) => {
      if (e.button === 3) {
        e.preventDefault();
        void goBack();
      } else if (e.button === 4) {
        e.preventDefault();
        void goForward();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [activeType, aiDrawerOpen, aiEnabled, editorActions, goBack, goForward, handleManualSave, setAiDrawerOpen, toggleSidebar]);

  const activeNav = navItems.find((n) => n.id === activeId);

  return (
    <div className="app-shell">
      <Sidebar />

      <main className="main-pane">
        <header className="topbar">
          <div className="topbar-left">
            <div className="topbar-nav-history">
              <button
                type="button"
                className={`topbar-icon-btn ${sidebarOpen ? '' : 'active'}`}
                title={sidebarOpen ? t.sidebarHide : t.sidebarShow}
                aria-label={sidebarOpen ? t.sidebarHide : t.sidebarShow}
                onClick={toggleSidebar}
              >
                <PanelLeft size={ICON_SIZE.md} />
              </button>
              <button
                type="button"
                className="topbar-icon-btn"
                disabled={!canGoBack}
                title={t.navBack}
                aria-label={t.navBack}
                onClick={() => void goBack()}
              >
                <ChevronLeft size={ICON_SIZE.md} />
              </button>
              <button
                type="button"
                className="topbar-icon-btn"
                disabled={!canGoForward}
                title={t.navForward}
                aria-label={t.navForward}
                onClick={() => void goForward()}
              >
                <ChevronRight size={ICON_SIZE.md} />
              </button>
            </div>

            <div className="topbar-breadcrumb">
              {activeBreadcrumb ? (
                <>
                  {activeBreadcrumb.parent && (
                    <>
                      <button
                        type="button"
                        className="breadcrumb-parent-btn"
                        onClick={() => void selectItem(activeBreadcrumb.parent!.id, 'database')}
                      >
                        <BlockIcon icon={activeBreadcrumb.parent.icon} fallback="database" size={14} />
                        <span>{activeBreadcrumb.parent.title}</span>
                      </button>
                      <span className="breadcrumb-sep">/</span>
                    </>
                  )}
                  <BlockIcon icon={activeBreadcrumb.icon} fallback="page" size={14} />
                  <span>{activeBreadcrumb.title}</span>
                </>
              ) : activeNav ? (
                <>
                  <BlockIcon icon={activeNav.icon} fallback={activeNav.type} size={14} />
                  <span>{activeNav.title}</span>
                </>
              ) : (
                <span>Kerno</span>
              )}
            </div>
          </div>

          <div className="topbar-right-group">
            {saveStatus === 'error' && (
              <div className="topbar-status">
                <span className="status-pill error">
                  <CloudOff size={ICON_SIZE.xs} /> {t.statusError}
                </span>
              </div>
            )}

            <div className="topbar-tools">
              {activeId && (
                <>
                  <button
                    type="button"
                    className="topbar-icon-btn"
                    disabled={!editorActions?.canUndo}
                    title={t.editorUndo}
                    aria-label={t.editorUndo}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => editorActions?.undo()}
                  >
                    <Undo2 size={ICON_SIZE.md} />
                  </button>
                  <button
                    type="button"
                    className="topbar-icon-btn"
                    disabled={!editorActions?.canRedo}
                    title={t.editorRedo}
                    aria-label={t.editorRedo}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => editorActions?.redo()}
                  >
                    <Redo2 size={ICON_SIZE.md} />
                  </button>
                  <button
                    type="button"
                    className={`topbar-icon-btn ${savedFlash || saveStatus === 'dirty' ? 'active' : ''}`}
                    title={savedFlash ? t.statusSaved : t.editorSave}
                    aria-label={t.editorSave}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void handleManualSave()}
                  >
                    {savedFlash ? <Check size={ICON_SIZE.md} /> : <Save size={ICON_SIZE.md} />}
                  </button>
                  <span className="toolbar-divider" aria-hidden="true" />
                </>
              )}
              {activeType === 'page' && (
                <button
                  type="button"
                  className={`topbar-icon-btn ${tocOpen ? 'active' : ''}`}
                  title={tocOpen ? t.tocHide : t.tocShow}
                  aria-label={tocOpen ? t.tocHide : t.tocShow}
                  onClick={toggleToc}
                >
                  <TableOfContents size={ICON_SIZE.md} />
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
              {aiEnabled && (
                <>
                  <span className="toolbar-divider" aria-hidden="true" />
                  <button
                    type="button"
                    className={`topbar-icon-btn ${aiDrawerOpen ? 'active' : ''}`}
                    title={`AI 协作 (${formatShortcut('J')})`}
                    aria-label="AI 协作"
                    onClick={() => {
                      const sel = window.getSelection()?.toString().trim() ?? '';
                      setAiDrawerOpen(!aiDrawerOpen, sel || undefined);
                    }}
                  >
                    <Sparkles size={ICON_SIZE.md} />
                  </button>
                </>
              )}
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

      <AgentDrawer />
      <SearchModal />
      <SettingsModal />
      {toastMessage && <div className="toast-banner">{toastMessage}</div>}
    </div>
  );
}
