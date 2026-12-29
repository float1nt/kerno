import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeftRight,
  Check,
  ChevronLeft,
  ChevronRight,
  CloudOff,
  Columns2,
  Maximize2,
  Minimize2,
  Moon,
  PanelLeft,
  Plus,
  Redo2,
  Save,
  Search,
  Sparkles,
  Star,
  Sun,
  TableOfContents,
  Undo2,
  X,
} from 'lucide-react';
import type { ExternalChangePayload } from '../shared/types';
import { isTauriRuntime } from './api/client';
import { useI18n } from './i18n';
import { ICON_SIZE } from './styles/tokens';
import { useWorkspaceStore, type PaneId } from './store/workspaceStore';
import { Sidebar } from './components/Sidebar';
import { SearchModal } from './components/SearchModal';
import { SettingsModal } from './components/SettingsModal';
import { ErrorBoundary } from './components/ErrorBoundary';
import { FindInPageBar } from './components/FindInPageBar';
import { PageEditor } from './editor/PageEditor';
import { DatabaseView } from './components/DatabaseView';
import { BlockIcon } from './components/icons/BlockIcon';
import { AgentDrawer } from './components/ai/AgentDrawer';
import { formatShortcut } from './utils/platform';

export function App() {
  const init = useWorkspaceStore((s) => s.init);
  const activeId = useWorkspaceStore((s) => s.activeId);
  const activeType = useWorkspaceStore((s) => s.activeType);
  const primaryId = useWorkspaceStore((s) => s.primaryId);
  const primaryType = useWorkspaceStore((s) => s.primaryType);
  const splitId = useWorkspaceStore((s) => s.splitId);
  const splitType = useWorkspaceStore((s) => s.splitType);
  const focusedPane = useWorkspaceStore((s) => s.focusedPane);
  const splitRatio = useWorkspaceStore((s) => s.splitRatio);
  const tabs = useWorkspaceStore((s) => s.tabs);
  const favoriteIds = useWorkspaceStore((s) => s.favoriteIds);
  const findInPageOpen = useWorkspaceStore((s) => s.findInPageOpen);
  const canGoBack = useWorkspaceStore((s) => s.backStack.length > 0);
  const canGoForward = useWorkspaceStore((s) => s.forwardStack.length > 0);
  const goBack = useWorkspaceStore((s) => s.goBack);
  const goForward = useWorkspaceStore((s) => s.goForward);
  const flushActiveEditor = useWorkspaceStore((s) => s.flushActiveEditor);
  const editorActions = useWorkspaceStore((s) => s.editorActions);
  const activeBreadcrumb = useWorkspaceStore((s) => s.activeBreadcrumb);
  const selectItem = useWorkspaceStore((s) => s.selectItem);
  const openTab = useWorkspaceStore((s) => s.openTab);
  const closeTab = useWorkspaceStore((s) => s.closeTab);
  const closeOtherTabs = useWorkspaceStore((s) => s.closeOtherTabs);
  const reorderTab = useWorkspaceStore((s) => s.reorderTab);
  const openInSplit = useWorkspaceStore((s) => s.openInSplit);
  const toggleSplitView = useWorkspaceStore((s) => s.toggleSplitView);
  const closeSplitPane = useWorkspaceStore((s) => s.closeSplitPane);
  const swapSplitPanes = useWorkspaceStore((s) => s.swapSplitPanes);
  const setFocusedPane = useWorkspaceStore((s) => s.setFocusedPane);
  const setSplitRatio = useWorkspaceStore((s) => s.setSplitRatio);
  const toggleFavorite = useWorkspaceStore((s) => s.toggleFavorite);
  const setFindInPageOpen = useWorkspaceStore((s) => s.setFindInPageOpen);
  const createPage = useWorkspaceStore((s) => s.createPage);
  const saveStatus = useWorkspaceStore((s) => s.saveStatus);
  const [savedFlash, setSavedFlash] = useState(false);
  const [splitResizing, setSplitResizing] = useState(false);
  const [tabMenu, setTabMenu] = useState<{
    tabId: string;
    tabType: 'page' | 'database';
    x: number;
    y: number;
  } | null>(null);
  const [dragVisual, setDragVisual] = useState<{
    source: 'tab' | 'pane';
    sourcePane?: PaneId;
    id: string;
    type: 'page' | 'database';
    label: string;
    icon: string;
    x: number;
    y: number;
  } | null>(null);
  const [splitDropSide, setSplitDropSide] = useState<'left' | 'right' | null>(null);
  const savedFlashTimerRef = useRef<number | null>(null);
  const splitShellRef = useRef<HTMLDivElement | null>(null);
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const suppressTabClickRef = useRef(false);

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

  useEffect(() => {
    if (!tabMenu) return;
    const close = () => setTabMenu(null);
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', close);
    };
  }, [tabMenu]);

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

  // 零丢字保护：窗口失焦/切换隐藏时静默 flush；Tauri 桌面端关闭窗口前强制 flush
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

  // 全局快捷键：Cmd+[ / ] 前进后退，Cmd+S 保存，Cmd+F 页内查找，Cmd+\ 侧边栏，Cmd+Shift+\ 左右分屏，Cmd+W 关闭标签，Cmd+J AI 协作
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
        } else if (!e.shiftKey && keyLower === 'f') {
          e.preventDefault();
          const sel = window.getSelection()?.toString().trim() ?? '';
          setFindInPageOpen(true, sel.length > 0 && sel.length <= 64 ? sel : undefined);
        } else if (e.shiftKey && e.key === '\\') {
          e.preventDefault();
          void toggleSplitView();
        } else if (!e.shiftKey && e.key === '\\') {
          e.preventDefault();
          toggleSidebar();
        } else if (!e.shiftKey && keyLower === 'w') {
          const st = useWorkspaceStore.getState();
          if (st.tabs.length > 1 && st.activeId) {
            e.preventDefault();
            void closeTab(st.activeId);
          }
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
  }, [
    activeType,
    aiDrawerOpen,
    aiEnabled,
    closeTab,
    editorActions,
    goBack,
    goForward,
    handleManualSave,
    setAiDrawerOpen,
    setFindInPageOpen,
    toggleSidebar,
    toggleSplitView,
  ]);

  const handleStartSplitResize = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const container = splitShellRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    setSplitResizing(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: MouseEvent) => {
      const ratio = (ev.clientX - rect.left) / Math.max(rect.width, 1);
      setSplitRatio(ratio);
    };
    const cleanup = () => {
      setSplitResizing(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  const resolveSplitSideAtPoint = useCallback(
    (
      clientX: number,
      clientY: number,
      dragId: string,
      source: 'tab' | 'pane',
      sourcePane?: PaneId,
    ): 'left' | 'right' | null => {
      const shell = splitShellRef.current;
      if (!shell) return null;
      const rect = shell.getBoundingClientRect();
      if (
        clientX < rect.left ||
        clientX > rect.right ||
        clientY < rect.top ||
        clientY > rect.bottom
      ) {
        return null;
      }
      const relX = (clientX - rect.left) / Math.max(rect.width, 1);
      const st = useWorkspaceStore.getState();

      if (source === 'pane' && st.splitId) {
        const targetSide: 'left' | 'right' = relX < st.splitRatio ? 'left' : 'right';
        if (
          (sourcePane === 'primary' && targetSide === 'left') ||
          (sourcePane === 'secondary' && targetSide === 'right')
        ) {
          return null;
        }
        return targetSide;
      }

      if (st.splitId) {
        const targetSide: 'left' | 'right' = relX < st.splitRatio ? 'left' : 'right';
        // 已经在该侧打开的页面不需要再提示落点
        if (targetSide === 'left' && dragId === st.primaryId) return null;
        if (targetSide === 'right' && dragId === st.splitId) return null;
        return targetSide;
      }

      // 未分屏时：绝不允许把当前页面自己跟自己分屏
      if (dragId === st.primaryId) {
        return null;
      }

      // 拖拽其他标签到当前页面任意位置直接分屏（左半→左侧分屏，右半→右侧分屏）
      return relX < 0.5 ? 'left' : 'right';
    },
    [],
  );

  const startWorkspaceDrag = useCallback(
    (
      e: React.PointerEvent,
      payload: {
        source: 'tab' | 'pane';
        sourcePane?: PaneId;
        id: string;
        type: 'page' | 'database';
        label: string;
        icon: string;
      },
    ) => {
      if (e.button !== 0) return;
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.closest('button')) return;

      const startX = e.clientX;
      const startY = e.clientY;
      let started = false;
      let currentSide: 'left' | 'right' | null = null;

      const onPointerMove = (ev: PointerEvent) => {
        if (!started) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
          started = true;
          suppressTabClickRef.current = true;
          window.getSelection()?.removeAllRanges();
          document.body.style.userSelect = 'none';
          document.body.style.cursor = 'grabbing';
        }

        setDragVisual({
          ...payload,
          x: ev.clientX,
          y: ev.clientY,
        });

        // 1. 标签栏内水平拖拽实时换位
        if (payload.source === 'tab' && tabsScrollRef.current) {
          const barRect = tabsScrollRef.current.getBoundingClientRect();
          const inTabStrip =
            ev.clientY >= barRect.top - 22 &&
            ev.clientY <= barRect.bottom + 14 &&
            ev.clientX >= barRect.left - 24 &&
            ev.clientX <= barRect.right + 24;

          if (inTabStrip) {
            if (currentSide !== null) {
              currentSide = null;
              setSplitDropSide(null);
            }
            const stTabs = useWorkspaceStore.getState().tabs;
            const curIdx = stTabs.findIndex((t) => t.id === payload.id);
            if (curIdx !== -1) {
              const nodes = Array.from(
                tabsScrollRef.current.querySelectorAll<HTMLElement>('[data-tab-id]'),
              );
              let nextIdx = curIdx;
              for (let i = 0; i < nodes.length; i++) {
                const r = nodes[i].getBoundingClientRect();
                const mid = r.left + r.width / 2;
                if (i < curIdx && ev.clientX < mid) {
                  nextIdx = i;
                  break;
                }
                if (i > curIdx && ev.clientX > mid) {
                  nextIdx = i;
                }
              }
              if (nextIdx !== curIdx) {
                reorderTab(payload.id, nextIdx);
              }
            }
            return;
          }
        }

        // 2. 拖入正文区域触发左/右分屏预览
        const nextSide = resolveSplitSideAtPoint(
          ev.clientX,
          ev.clientY,
          payload.id,
          payload.source,
          payload.sourcePane,
        );
        if (nextSide !== currentSide) {
          currentSide = nextSide;
          setSplitDropSide(nextSide);
        }
      };

      const finish = (cancelled: boolean) => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerCancel);
        window.removeEventListener('keydown', onEscape);

        if (started) {
          document.body.style.userSelect = '';
          document.body.style.cursor = '';
          setDragVisual(null);
          setSplitDropSide(null);
          window.setTimeout(() => {
            suppressTabClickRef.current = false;
          }, 0);

          if (!cancelled && currentSide) {
            if (payload.source === 'pane') {
              swapSplitPanes();
            } else {
              void openInSplit(payload.id, payload.type, currentSide);
            }
          }
        }
      };

      const onPointerUp = () => finish(false);
      const onPointerCancel = () => finish(true);
      const onEscape = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') finish(true);
      };

      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
      window.addEventListener('keydown', onEscape);
    },
    [openInSplit, reorderTab, resolveSplitSideAtPoint, swapSplitPanes],
  );

  const navById = new Map(navItems.map((n) => [n.id, n]));
  const activeNav = activeId ? navById.get(activeId) : undefined;
  const isFavorited = Boolean(activeId && favoriteIds.includes(activeId));

  const renderPane = (paneId: PaneId, itemId: string | null, itemType: 'page' | 'database') => {
    const isFocused = !splitId || focusedPane === paneId;
    const nav = itemId ? navById.get(itemId) : undefined;
    const paneTitle = nav?.title || (itemId === activeId ? activeBreadcrumb?.title : undefined) || 'Kerno';
    const paneIcon = nav?.icon || (itemId === activeId ? activeBreadcrumb?.icon : undefined) || '';

    return (
      <div
        className={`workspace-pane ${isFocused ? 'is-focused' : ''} ${splitId ? 'is-split' : ''}`}
        data-pane-focused={isFocused ? 'true' : 'false'}
        style={
          splitId
            ? {
                flexBasis:
                  paneId === 'primary'
                    ? `${(splitRatio * 100).toFixed(2)}%`
                    : `${((1 - splitRatio) * 100).toFixed(2)}%`,
              }
            : undefined
        }
        onMouseDown={() => {
          if (splitId && focusedPane !== paneId) {
            setFocusedPane(paneId);
          }
        }}
      >
        {splitId && (
          <div
            className="split-pane-header"
            onPointerDown={(e) => {
              if (!itemId) return;
              startWorkspaceDrag(e, {
                source: 'pane',
                sourcePane: paneId,
                id: itemId,
                type: itemType,
                label: paneTitle,
                icon: paneIcon,
              });
            }}
          >
            <div className="split-pane-title">
              <span className={`split-focus-dot ${isFocused ? 'active' : ''}`} />
              <BlockIcon icon={paneIcon} fallback={itemType} size={13} />
              <span>{paneTitle}</span>
            </div>
            <div className="split-pane-actions">
              {paneId === 'secondary' && (
                <button
                  type="button"
                  className="split-pane-btn"
                  title={locale === 'zh' ? '交换左右分屏' : 'Swap panes'}
                  onClick={(e) => {
                    e.stopPropagation();
                    swapSplitPanes();
                  }}
                >
                  <ArrowLeftRight size={12} />
                </button>
              )}
              <button
                type="button"
                className="split-pane-btn"
                title={locale === 'zh' ? '关闭此分屏' : 'Close pane'}
                onClick={(e) => {
                  e.stopPropagation();
                  void closeSplitPane(paneId);
                }}
              >
                <X size={13} />
              </button>
            </div>
          </div>
        )}

        <div className="workspace-pane-body">
          {!itemId ? (
            <div className="center-state">{t.emptyWorkspacePrompt}</div>
          ) : (
            <ErrorBoundary resetKey={`${paneId}:${itemId}:${itemType}`}>
              {itemType === 'database' ? (
                <DatabaseView key={`${paneId}:${itemId}`} dbId={itemId} paneId={paneId} />
              ) : (
                <PageEditor pageId={itemId} paneId={paneId} />
              )}
            </ErrorBoundary>
          )}
        </div>
      </div>
    );
  };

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
                    className={`topbar-icon-btn ${isFavorited ? 'is-fav' : ''}`}
                    title={
                      isFavorited
                        ? locale === 'zh'
                          ? '取消收藏'
                          : 'Remove favorite'
                        : locale === 'zh'
                          ? '收藏置顶'
                          : 'Add to favorites'
                    }
                    aria-label={locale === 'zh' ? '收藏' : 'Favorite'}
                    onClick={() => toggleFavorite(activeId)}
                  >
                    <Star size={15} fill={isFavorited ? 'currentColor' : 'none'} />
                  </button>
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
              <button
                type="button"
                className={`topbar-icon-btn ${findInPageOpen ? 'active' : ''}`}
                title={`${locale === 'zh' ? '页内查找' : 'Find in page'} (${formatShortcut('F')})`}
                aria-label={locale === 'zh' ? '页内查找' : 'Find in page'}
                onClick={() => setFindInPageOpen(!findInPageOpen)}
              >
                <Search size={15} />
              </button>
              <button
                type="button"
                className={`topbar-icon-btn ${splitId ? 'active' : ''}`}
                title={`${
                  splitId
                    ? locale === 'zh'
                      ? '关闭左右分屏'
                      : 'Close split view'
                    : locale === 'zh'
                      ? '开启左右分屏'
                      : 'Split view'
                } (${formatShortcut('\\', { shift: true })})`}
                aria-label={locale === 'zh' ? '左右分屏' : 'Split view'}
                onClick={() => void toggleSplitView()}
              >
                <Columns2 size={15} />
              </button>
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

        {/* 多标签页栏 */}
        {tabs.length > 0 && (
          <div className="workspace-tabs-bar" role="tablist">
            <div ref={tabsScrollRef} className="workspace-tabs-scroll">
              {tabs.map((tab) => {
                const nav = navById.get(tab.id);
                const label =
                  nav?.title ||
                  (tab.id === activeId ? activeBreadcrumb?.title : undefined) ||
                  t.untitledPage;
                const icon =
                  nav?.icon || (tab.id === activeId ? activeBreadcrumb?.icon : undefined) || '';
                const isActiveTab = activeId === tab.id;
                const isInLeftSplit = Boolean(splitId && primaryId === tab.id && splitId !== primaryId);
                const isInRightSplit = Boolean(splitId && splitId === tab.id);
                const isBeingDragged = dragVisual?.source === 'tab' && dragVisual.id === tab.id;

                return (
                  <div
                    key={tab.id}
                    data-tab-id={tab.id}
                    role="tab"
                    aria-selected={isActiveTab}
                    className={`workspace-tab ${isActiveTab ? 'active' : ''} ${
                      (isInRightSplit || isInLeftSplit) && !isActiveTab ? 'in-split' : ''
                    } ${isBeingDragged ? 'is-dragging' : ''}`}
                    title={label}
                    onPointerDown={(e) =>
                      startWorkspaceDrag(e, {
                        source: 'tab',
                        id: tab.id,
                        type: tab.type,
                        label,
                        icon,
                      })
                    }
                    onClick={() => {
                      if (suppressTabClickRef.current) return;
                      void openTab(tab.id, tab.type);
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1 && tabs.length > 1) {
                        e.preventDefault();
                        void closeTab(tab.id);
                      }
                    }}
                    onContextMenu={(e) => {
                      if (tabs.length <= 1 && !splitId && tab.id === primaryId) return;
                      e.preventDefault();
                      setTabMenu({
                        tabId: tab.id,
                        tabType: tab.type,
                        x: e.clientX,
                        y: e.clientY,
                      });
                    }}
                  >
                    <BlockIcon icon={icon} fallback={tab.type} size={13} />
                    <span className="workspace-tab-label">{label}</span>
                    {isInLeftSplit && (
                      <span className="workspace-tab-split-tag">
                        {locale === 'zh' ? '左' : 'L'}
                      </span>
                    )}
                    {isInRightSplit && (
                      <span className="workspace-tab-split-tag">
                        {locale === 'zh' ? '右' : 'R'}
                      </span>
                    )}
                    {tabs.length > 1 && (
                      <button
                        type="button"
                        className="workspace-tab-close"
                        aria-label="Close tab"
                        onClick={(e) => {
                          e.stopPropagation();
                          void closeTab(tab.id);
                        }}
                      >
                        <X size={11} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
            <button
              type="button"
              className="workspace-tab-add"
              title={t.newPage}
              aria-label={t.newPage}
              onClick={() => void createPage(null)}
            >
              <Plus size={13} />
            </button>
          </div>
        )}

        {tabMenu && (
          <div
            className="tab-context-menu"
            style={{ left: tabMenu.x, top: tabMenu.y }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            {(splitId ? tabMenu.tabId !== primaryId : tabMenu.tabId !== primaryId) && (
              <button
                type="button"
                className="tab-context-item"
                onClick={() => {
                  const { tabId, tabType } = tabMenu;
                  setTabMenu(null);
                  void openInSplit(tabId, tabType, 'left');
                }}
              >
                <Columns2 size={13} />
                <span>{locale === 'zh' ? '在左侧分屏打开' : 'Split left'}</span>
              </button>
            )}
            {(splitId ? tabMenu.tabId !== splitId : tabMenu.tabId !== primaryId) && (
              <button
                type="button"
                className="tab-context-item"
                onClick={() => {
                  const { tabId, tabType } = tabMenu;
                  setTabMenu(null);
                  void openInSplit(tabId, tabType, 'right');
                }}
              >
                <Columns2 size={13} />
                <span>{locale === 'zh' ? '在右侧分屏打开' : 'Split right'}</span>
              </button>
            )}
            {tabs.length > 1 && (
              <>
                <button
                  type="button"
                  className="tab-context-item"
                  onClick={() => {
                    const { tabId } = tabMenu;
                    setTabMenu(null);
                    void closeTab(tabId);
                  }}
                >
                  <X size={13} />
                  <span>{locale === 'zh' ? '关闭此标签' : 'Close tab'}</span>
                </button>
                <button
                  type="button"
                  className="tab-context-item"
                  onClick={() => {
                    const { tabId } = tabMenu;
                    setTabMenu(null);
                    closeOtherTabs(tabId);
                  }}
                >
                  <span>{locale === 'zh' ? '关闭其他标签' : 'Close other tabs'}</span>
                </button>
              </>
            )}
          </div>
        )}

        <div className="workspace-content">
          <FindInPageBar />

          <div
            ref={splitShellRef}
            className={`workspace-split-shell ${splitId ? 'is-split' : ''} ${
              splitResizing ? 'is-resizing' : ''
            }`}
            onDragOver={(e) => {
              if (!e.dataTransfer.types.includes('application/x-kerno-nav')) return;
              const draggingId = (window as unknown as { __kernoDragNavId?: string })
                .__kernoDragNavId;
              const rect = e.currentTarget.getBoundingClientRect();
              const relX = (e.clientX - rect.left) / Math.max(rect.width, 1);
              const side: 'left' | 'right' = splitId
                ? relX < splitRatio
                  ? 'left'
                  : 'right'
                : relX < 0.5
                  ? 'left'
                  : 'right';
              if (
                (!splitId && draggingId === primaryId) ||
                (splitId && side === 'left' && draggingId === primaryId) ||
                (splitId && side === 'right' && draggingId === splitId)
              ) {
                if (splitDropSide !== null) setSplitDropSide(null);
                return;
              }
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              if (splitDropSide !== side) setSplitDropSide(side);
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              setSplitDropSide(null);
            }}
            onDrop={(e) => {
              const raw = e.dataTransfer.getData('application/x-kerno-nav');
              if (!raw) return;
              e.preventDefault();
              const rect = e.currentTarget.getBoundingClientRect();
              const relX = (e.clientX - rect.left) / Math.max(rect.width, 1);
              const side: 'left' | 'right' = splitId
                ? relX < splitRatio
                  ? 'left'
                  : 'right'
                : relX < 0.5
                  ? 'left'
                  : 'right';
              setSplitDropSide(null);
              try {
                const parsed = JSON.parse(raw) as { id?: string; type?: 'page' | 'database' };
                if (parsed.id) {
                  void openInSplit(parsed.id, parsed.type, side);
                }
              } catch {}
            }}
          >
            {renderPane('primary', primaryId, primaryType)}
            {splitId && (
              <>
                <div
                  className={`split-resizer ${splitResizing ? 'active' : ''}`}
                  title={
                    locale === 'zh'
                      ? '拖拽调整分屏比例（双击恢复 50/50）'
                      : 'Drag to resize split (double-click to reset)'
                  }
                  onMouseDown={handleStartSplitResize}
                  onDoubleClick={() => setSplitRatio(0.5)}
                />
                {renderPane('secondary', splitId, splitType)}
              </>
            )}

            {splitDropSide && (
              <div
                className={`split-drop-overlay is-${splitDropSide}`}
                style={{
                  left:
                    splitDropSide === 'left'
                      ? '10px'
                      : splitId
                        ? `calc(${(splitRatio * 100).toFixed(2)}% + 8px)`
                        : 'calc(50% + 6px)',
                  width:
                    splitDropSide === 'left'
                      ? splitId
                        ? `calc(${(splitRatio * 100).toFixed(2)}% - 18px)`
                        : 'calc(50% - 16px)'
                      : splitId
                        ? `calc(${((1 - splitRatio) * 100).toFixed(2)}% - 18px)`
                        : 'calc(50% - 16px)',
                }}
              >
                <span className="split-drop-badge">
                  <Columns2 size={14} />
                  <span>
                    {dragVisual?.source === 'pane'
                      ? locale === 'zh'
                        ? '交换到此处'
                        : 'Swap here'
                      : splitDropSide === 'left'
                        ? splitId
                          ? locale === 'zh'
                            ? '打开到左侧'
                            : 'Open on left'
                          : locale === 'zh'
                            ? '左侧分屏'
                            : 'Split left'
                        : splitId
                          ? locale === 'zh'
                            ? '打开到右侧'
                            : 'Open on right'
                          : locale === 'zh'
                            ? '右侧分屏'
                            : 'Split right'}
                  </span>
                </span>
              </div>
            )}
          </div>
        </div>
      </main>

      {dragVisual &&
        createPortal(
          <div
            className="tab-drag-ghost"
            style={{ left: dragVisual.x + 12, top: dragVisual.y + 12 }}
          >
            <BlockIcon icon={dragVisual.icon} fallback={dragVisual.type} size={13} />
            <span>{dragVisual.label}</span>
          </div>,
          document.body,
        )}

      <AgentDrawer />
      <SearchModal />
      <SettingsModal />
      {toastMessage && <div className="toast-banner">{toastMessage}</div>}
    </div>
  );
}
