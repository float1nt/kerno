import { create } from 'zustand';
import { v7 as uuidv7 } from 'uuid';
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';
import type {
  AgentMode,
  AgentProbeResult,
  ExternalChangePayload,
  NavItem,
  TrashItem,
} from '../../shared/types';
import { apiClient } from '../api/client';
import type { SaveStatus } from '../editor/syncController';
import { getMessages, type Locale } from '../i18n';

export type DropPlacement = 'before' | 'inside' | 'after';
export type PaneId = 'primary' | 'secondary';

export interface HistoryEntry {
  id: string;
  type: 'page' | 'database';
}

export interface WorkspaceTab {
  id: string;
  type: 'page' | 'database';
}

const MAX_HISTORY = 100;
const MAX_TABS = 24;

function appendHistory(stack: HistoryEntry[], entry: HistoryEntry): HistoryEntry[] {
  if (stack.length > 0 && stack[stack.length - 1].id === entry.id) {
    return stack;
  }
  const next = [...stack, entry];
  return next.length > MAX_HISTORY ? next.slice(next.length - MAX_HISTORY) : next;
}

function upsertTabList(tabs: WorkspaceTab[], entry: WorkspaceTab): WorkspaceTab[] {
  const existing = tabs.find((t) => t.id === entry.id);
  if (existing) {
    return existing.type === entry.type
      ? tabs
      : tabs.map((t) => (t.id === entry.id ? entry : t));
  }
  const next = [...tabs, entry];
  return next.length > MAX_TABS ? next.slice(next.length - MAX_TABS) : next;
}

function persistJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function loadJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function collectSubtreeIds(navItems: NavItem[], rootId: string): Set<string> {
  const out = new Set<string>([rootId]);
  for (const item of navItems) {
    if (isDescendantInNav(navItems, rootId, item.id)) {
      out.add(item.id);
    }
  }
  return out;
}

function isDescendantInNav(navItems: NavItem[], ancestorId: string, candidateId: string): boolean {
  const map = new Map(navItems.map((n) => [n.id, n]));
  let cur: string | null = candidateId;
  const guard = new Set<string>();
  while (cur) {
    if (cur === ancestorId) return true;
    if (guard.has(cur)) break;
    guard.add(cur);
    cur = map.get(cur)?.nav_parent_id ?? null;
  }
  return false;
}

function loadPref<T extends string>(key: string, fallback: T): T {
  try {
    return (localStorage.getItem(key) as T) || fallback;
  } catch {
    return fallback;
  }
}

export interface BreadcrumbOverride {
  icon: string;
  title: string;
  parent?: { id: string; icon: string; title: string };
}

export interface EditorActionHandle {
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  replaceSelection?: (originalText: string, replacementMd: string) => boolean;
}

export interface PendingBlockAnchor {
  pageId: string;
  blockId: string;
  nonce: number;
}

interface WorkspaceState {
  navItems: NavItem[];
  activeId: string | null;
  activeType: 'page' | 'database';
  primaryId: string | null;
  primaryType: 'page' | 'database';
  splitId: string | null;
  splitType: 'page' | 'database';
  focusedPane: PaneId;
  splitRatio: number;
  tabs: WorkspaceTab[];
  favoriteIds: string[];
  findInPageOpen: boolean;
  findInPageSeed: string;
  backStack: HistoryEntry[];
  forwardStack: HistoryEntry[];
  deletedIds: Set<string>;
  pageReloadKey: number;
  paneReloadKey: Record<PaneId, number>;
  pendingBlockAnchor: PendingBlockAnchor | null;
  dbVersionMap: Record<string, number>;
  trashItems: TrashItem[];
  searchOpen: boolean;
  trashOpen: boolean;
  settingsOpen: boolean;
  settingsTab: 'appearance' | 'ai' | 'storage' | 'cli';
  theme: 'light' | 'dark';
  locale: Locale;
  fullWidth: boolean;
  tocOpen: boolean;
  sidebarOpen: boolean;
  sidebarWidth: number;
  aiEnabled: boolean;
  aiDrawerOpen: boolean;
  aiProvider: string;
  aiMode: AgentMode;
  aiModel: string;
  aiEffort: string;
  aiCustomCommand: string;
  aiSelectedText: string;
  aiWorkingDirs: Record<string, string>;
  aiProbeResults: Record<string, AgentProbeResult>;
  saveStatus: SaveStatus;
  paneSaveStatus: Record<PaneId, SaveStatus>;
  lastOpCount: number;
  toastMessage: string | null;
  flushHandlers: Record<string, () => Promise<void>>;
  pendingCheckers: Record<string, () => boolean>;
  discardHandlers: Record<string, () => void>;
  editorActions: EditorActionHandle | null;
  activeBreadcrumb: BreadcrumbOverride | null;

  init: () => Promise<void>;
  resetAfterWorkspaceRestore: () => Promise<void>;
  discardPendingEditors: () => void;
  refreshNav: () => Promise<void>;
  refreshTrash: () => Promise<void>;
  selectItem: (id: string, type?: 'page' | 'database') => Promise<void>;
  navigateToBlock: (pageId: string, blockId: string, type?: 'page' | 'database') => Promise<void>;
  clearPendingBlockAnchor: (nonce: number) => void;
  openTab: (
    id: string,
    type?: 'page' | 'database',
    opts?: { targetPane?: PaneId; background?: boolean },
  ) => Promise<void>;
  closeTab: (id: string) => Promise<void>;
  closeOtherTabs: (keepId: string) => void;
  reorderTab: (dragId: string, targetIndex: number) => void;
  openInSplit: (
    id: string,
    type?: 'page' | 'database',
    side?: 'left' | 'right',
  ) => Promise<void>;
  toggleSplitView: () => Promise<void>;
  closeSplitView: () => Promise<void>;
  closeSplitPane: (pane: PaneId) => Promise<void>;
  swapSplitPanes: () => Promise<void>;
  setFocusedPane: (pane: PaneId) => void;
  setSplitRatio: (ratio: number) => void;
  toggleFavorite: (id: string) => void;
  setFindInPageOpen: (open: boolean, seed?: string) => void;
  goBack: () => Promise<void>;
  goForward: () => Promise<void>;
  notifyContainersDeleted: (ids: string[]) => void;
  notifyContainersRestored: (ids: string[]) => void;
  recoverFromMissingPage: (missingId: string) => Promise<void>;
  createPage: (parentId?: string | null) => Promise<string>;
  createDatabase: (parentId?: string | null) => Promise<string>;
  moveNavItem: (dragId: string, targetId: string | null, placement: DropPlacement) => Promise<void>;
  deleteItem: (id: string) => Promise<void>;
  restoreItem: (id: string) => Promise<void>;
  updatePageMeta: (id: string, title: string, icon: string) => Promise<void>;
  updateItemIcon: (id: string, nextIcon: string) => Promise<void>;
  setSearchOpen: (open: boolean) => void;
  setTrashOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean, tab?: 'appearance' | 'ai' | 'storage' | 'cli') => void;
  setSettingsTab: (tab: 'appearance' | 'ai' | 'storage' | 'cli') => void;
  toggleTheme: () => void;
  setLocale: (locale: Locale) => Promise<void>;
  toggleFullWidth: () => void;
  toggleToc: () => void;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setAiEnabled: (enabled: boolean) => void;
  setAiDrawerOpen: (open: boolean, selectedText?: string) => void;
  setAiProvider: (provider: string) => void;
  setAiMode: (mode: AgentMode) => void;
  setAiModel: (model: string) => void;
  setAiEffort: (effort: string) => void;
  selectAiProviderAndModel: (provider: string, model: string, effort?: string) => void;
  setAiCustomCommand: (cmd: string) => void;
  setAiSelectedText: (text: string) => void;
  setAiWorkingDir: (targetId: string, dir: string) => void;
  setAiProbeResult: (provider: string, res: AgentProbeResult) => void;
  setSaveStatus: (status: SaveStatus, opCount?: number, paneId?: PaneId) => void;
  bumpDbVersion: (dbId: string) => void;
  showToast: (msg: string) => void;
  registerFlushHandler: (
    fn: (() => Promise<void>) | null,
    paneKey?: string,
    hasPending?: () => boolean,
  ) => void;
  registerDiscardHandler: (fn: (() => void) | null, paneKey?: string) => void;
  registerEditorActions: (actions: EditorActionHandle | null) => void;
  setActiveBreadcrumb: (crumb: BreadcrumbOverride | null) => void;
  flushActiveEditor: () => Promise<boolean>;
  handleExternalChange: (payload: ExternalChangePayload) => Promise<void>;
}

function deriveGlobalSaveStatus(
  paneStatus: Record<PaneId, SaveStatus>,
  hasSplit: boolean,
  focusedPane: PaneId,
): SaveStatus {
  if (paneStatus.primary === 'error' || (hasSplit && paneStatus.secondary === 'error')) {
    return 'error';
  }
  const active = hasSplit ? paneStatus[focusedPane] : paneStatus.primary;
  if (active === 'saving' || active === 'dirty') return active;
  if (hasSplit) {
    const other: PaneId = focusedPane === 'primary' ? 'secondary' : 'primary';
    if (paneStatus[other] === 'saving' || paneStatus[other] === 'dirty') {
      return paneStatus[other];
    }
  }
  return 'saved';
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  navItems: [],
  activeId: null,
  activeType: 'page',
  primaryId: null,
  primaryType: 'page',
  splitId: null,
  splitType: 'page',
  focusedPane: 'primary',
  splitRatio: (() => {
    const raw = Number(loadPref<string>('kerno:splitRatio', '0.5'));
    return Number.isFinite(raw) ? Math.min(0.72, Math.max(0.28, raw)) : 0.5;
  })(),
  tabs: loadJson<WorkspaceTab[]>('kerno:tabs', []),
  favoriteIds: loadJson<string[]>('kerno:favoriteIds', []),
  findInPageOpen: false,
  findInPageSeed: '',
  backStack: [],
  forwardStack: [],
  deletedIds: new Set<string>(),
  pageReloadKey: 0,
  paneReloadKey: { primary: 0, secondary: 0 },
  pendingBlockAnchor: null,
  dbVersionMap: {},
  trashItems: [],
  searchOpen: false,
  trashOpen: false,
  settingsOpen: false,
  settingsTab: 'appearance',
  theme: loadPref<'light' | 'dark'>('kerno:theme', 'light'),
  locale: loadPref<Locale>('kerno:locale', 'zh'),
  fullWidth: loadPref<string>('kerno:fullWidth', '0') === '1',
  tocOpen: loadPref<string>('kerno:tocOpen', '0') === '1',
  sidebarOpen: loadPref<string>('kerno:sidebarOpen', '1') !== '0',
  sidebarWidth: (() => {
    const raw = Number(loadPref<string>('kerno:sidebarWidth', '260'));
    return Number.isFinite(raw) ? Math.min(420, Math.max(200, Math.round(raw))) : 260;
  })(),
  aiEnabled: loadPref<string>('kerno:aiEnabled', '1') !== '0',
  aiDrawerOpen: false,
  aiProvider: loadPref<string>('kerno:aiProvider', 'auto'),
  aiMode: loadPref<AgentMode>('kerno:aiMode', 'edit'),
  aiModel: loadPref<string>('kerno:aiModel', ''),
  aiEffort: loadPref<string>('kerno:aiEffort', ''),
  aiCustomCommand: loadPref<string>('kerno:aiCustomCommand', ''),
  aiSelectedText: '',
  aiWorkingDirs: loadJson<Record<string, string>>('kerno:aiWorkingDirs', {}),
  aiProbeResults: {},
  saveStatus: 'saved',
  paneSaveStatus: { primary: 'saved', secondary: 'saved' },
  lastOpCount: 0,
  toastMessage: null,
  flushHandlers: {},
  pendingCheckers: {},
  discardHandlers: {},
  editorActions: null,
  activeBreadcrumb: null,

  async init() {
    const navItems = await apiClient.getNavTree();
    const navMap = new Map(navItems.map((n) => [n.id, n]));
    const first = navItems[0] ?? null;

    const savedTabs = get().tabs.filter((t) => navMap.has(t.id));
    const savedFavs = get().favoriteIds.filter((id) => navMap.has(id));
    const lastActiveId = loadPref<string>('kerno:lastActiveId', '');
    const initialItem =
      (lastActiveId && navMap.get(lastActiveId)) ||
      (savedTabs[0] && navMap.get(savedTabs[0].id)) ||
      first;

    const initialTabs = initialItem
      ? upsertTabList(savedTabs, { id: initialItem.id, type: initialItem.type })
      : savedTabs;

    persistJson('kerno:tabs', initialTabs);
    persistJson('kerno:favoriteIds', savedFavs);

    set({
      navItems,
      tabs: initialTabs,
      favoriteIds: savedFavs,
      primaryId: initialItem?.id ?? null,
      primaryType: initialItem?.type ?? 'page',
      activeId: initialItem?.id ?? null,
      activeType: initialItem?.type ?? 'page',
      splitId: null,
      focusedPane: 'primary',
    });
  },

  discardPendingEditors() {
    const handlers = Object.values(get().discardHandlers);
    for (const fn of handlers) {
      try {
        fn();
      } catch {}
    }
    set({
      flushHandlers: {},
      pendingCheckers: {},
      discardHandlers: {},
      paneSaveStatus: { primary: 'saved', secondary: 'saved' },
      saveStatus: 'saved',
    });
  },

  async resetAfterWorkspaceRestore() {
    get().discardPendingEditors();
    try {
      localStorage.removeItem('kerno:tabs');
      localStorage.removeItem('kerno:favoriteIds');
      localStorage.removeItem('kerno:lastActiveId');
      localStorage.removeItem('kerno:lastAgentThreadId');
    } catch {}

    set((s) => {
      const nextDbVersions: Record<string, number> = {};
      for (const dbId of Object.keys(s.dbVersionMap)) {
        nextDbVersions[dbId] = (s.dbVersionMap[dbId] ?? 0) + 1;
      }
      return {
        deletedIds: new Set<string>(),
        backStack: [],
        forwardStack: [],
        tabs: [],
        favoriteIds: [],
        splitId: null,
        focusedPane: 'primary',
        activeBreadcrumb: null,
        editorActions: null,
        flushHandlers: {},
        pendingCheckers: {},
        discardHandlers: {},
        paneSaveStatus: { primary: 'saved', secondary: 'saved' },
        saveStatus: 'saved',
        pageReloadKey: s.pageReloadKey + 1,
        pendingBlockAnchor: null,
        paneReloadKey: {
          primary: (s.paneReloadKey.primary ?? 0) + 1,
          secondary: (s.paneReloadKey.secondary ?? 0) + 1,
        },
        dbVersionMap: nextDbVersions,
      };
    });

    await get().init();
    await get().refreshTrash();

    set((s) => {
      const nextDbVersions = { ...s.dbVersionMap };
      for (const item of s.navItems) {
        if (item.type === 'database') {
          nextDbVersions[item.id] = (nextDbVersions[item.id] ?? 0) + 1;
        }
      }
      return { dbVersionMap: nextDbVersions };
    });

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('kerno:workspace-restored'));
    }
  },

  async refreshNav() {
    const navItems = await apiClient.getNavTree();
    set({ navItems });
  },

  async refreshTrash() {
    const trashItems = await apiClient.getTrash();
    set({ trashItems });
  },

  async selectItem(id, explicitType) {
    await get().openTab(id, explicitType);
  },

  async navigateToBlock(pageId, blockId, explicitType) {
    const nonce = Date.now() + Math.random();
    if (blockId && blockId !== pageId) {
      set({ pendingBlockAnchor: { pageId, blockId, nonce } });
    } else {
      set({ pendingBlockAnchor: null });
    }
    await get().openTab(pageId, explicitType);
  },

  clearPendingBlockAnchor(nonce) {
    set((s) => (s.pendingBlockAnchor?.nonce === nonce ? { pendingBlockAnchor: null } : {}));
  },

  async openTab(id, explicitType, opts) {
    if (get().deletedIds.has(id)) return;
    const curState = get();
    const targetPane: PaneId =
      opts?.targetPane ?? (curState.splitId ? curState.focusedPane : 'primary');
    const currentPaneId = targetPane === 'secondary' ? curState.splitId : curState.primaryId;
    const currentPaneType = targetPane === 'secondary' ? curState.splitType : curState.primaryType;

    const nav = curState.navItems.find((n) => n.id === id);
    const resolvedType = explicitType ?? nav?.type ?? 'page';

    // 仅在后台新增标签（如中键/Cmd+点击），不切换当前焦点
    if (opts?.background) {
      set((s) => {
        const nextTabs = upsertTabList(s.tabs, { id, type: resolvedType });
        persistJson('kerno:tabs', nextTabs);
        return { tabs: nextTabs };
      });
      return;
    }

    // 分屏模式下，避免同一页面在左右两屏同时打开：若已在另一侧打开则直接聚焦该侧
    if (curState.splitId && !opts?.background) {
      if (id === curState.primaryId && curState.focusedPane !== 'primary') {
        get().setFocusedPane('primary');
        return;
      }
      if (id === curState.splitId && curState.focusedPane !== 'secondary') {
        get().setFocusedPane('secondary');
        return;
      }
    }

    if (currentPaneId === id && curState.focusedPane === targetPane && curState.activeId === id) {
      set((s) => {
        const nextTabs = upsertTabList(s.tabs, { id, type: resolvedType });
        persistJson('kerno:tabs', nextTabs);
        return { tabs: nextTabs };
      });
      return;
    }

    if (!(await get().flushActiveEditor())) return;
    if (get().deletedIds.has(id)) return;

    try {
      localStorage.setItem('kerno:lastActiveId', id);
    } catch {}

    set((s) => {
      const nextTabs = upsertTabList(s.tabs, { id, type: resolvedType });
      persistJson('kerno:tabs', nextTabs);

      const patch: Partial<WorkspaceState> = {
        tabs: nextTabs,
        activeId: id,
        activeType: resolvedType,
        focusedPane: targetPane,
        saveStatus: 'saved',
        backStack:
          currentPaneId && currentPaneId !== id && !s.deletedIds.has(currentPaneId)
            ? appendHistory(s.backStack, { id: currentPaneId, type: currentPaneType })
            : s.backStack,
        forwardStack: [],
      };

      if (targetPane === 'secondary') {
        patch.splitId = id;
        patch.splitType = resolvedType;
      } else {
        patch.primaryId = id;
        patch.primaryType = resolvedType;
      }

      return patch;
    });
  },

  async closeTab(id) {
    const cur = get();
    const idx = cur.tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;

    if (!(await cur.flushActiveEditor())) return;

    set((s) => {
      const nextTabs = s.tabs.filter((t) => t.id !== id);
      persistJson('kerno:tabs', nextTabs);

      const fallbackTab =
        nextTabs[Math.min(idx, nextTabs.length - 1)] ??
        (s.navItems[0] ? { id: s.navItems[0].id, type: s.navItems[0].type } : null);

      let nextPrimaryId = s.primaryId;
      let nextPrimaryType = s.primaryType;
      let nextSplitId = s.splitId;
      let nextSplitType = s.splitType;
      let nextFocused = s.focusedPane;

      if (nextSplitId === id) {
        nextSplitId = null;
        nextFocused = 'primary';
      }

      if (nextPrimaryId === id) {
        if (nextSplitId) {
          // 右侧分屏升格为主屏
          nextPrimaryId = nextSplitId;
          nextPrimaryType = nextSplitType;
          nextSplitId = null;
          nextFocused = 'primary';
        } else {
          nextPrimaryId = fallbackTab?.id ?? null;
          nextPrimaryType = fallbackTab?.type ?? 'page';
        }
      }

      const finalTabs =
        nextTabs.length === 0 && nextPrimaryId
          ? [{ id: nextPrimaryId, type: nextPrimaryType }]
          : nextTabs;
      persistJson('kerno:tabs', finalTabs);

      const nextActiveId = nextFocused === 'secondary' && nextSplitId ? nextSplitId : nextPrimaryId;
      const nextActiveType =
        nextFocused === 'secondary' && nextSplitId ? nextSplitType : nextPrimaryType;

      return {
        tabs: finalTabs,
        primaryId: nextPrimaryId,
        primaryType: nextPrimaryType,
        splitId: nextSplitId,
        splitType: nextSplitType,
        focusedPane: nextFocused,
        activeId: nextActiveId,
        activeType: nextActiveType,
        saveStatus: 'saved',
      };
    });
  },

  closeOtherTabs(keepId) {
    set((s) => {
      const keep = s.tabs.find((t) => t.id === keepId);
      if (!keep) return {};
      const nextTabs = [keep];
      persistJson('kerno:tabs', nextTabs);
      return {
        tabs: nextTabs,
        primaryId: keep.id,
        primaryType: keep.type,
        splitId: null,
        focusedPane: 'primary',
        activeId: keep.id,
        activeType: keep.type,
      };
    });
  },

  reorderTab(dragId, targetIndex) {
    set((s) => {
      const fromIdx = s.tabs.findIndex((t) => t.id === dragId);
      if (fromIdx === -1) return {};
      const clampedTarget = Math.max(0, Math.min(targetIndex, s.tabs.length - 1));
      if (fromIdx === clampedTarget) return {};
      const nextTabs = [...s.tabs];
      const [moved] = nextTabs.splice(fromIdx, 1);
      nextTabs.splice(clampedTarget, 0, moved);
      persistJson('kerno:tabs', nextTabs);
      return { tabs: nextTabs };
    });
  },

  async openInSplit(id, explicitType, side = 'right') {
    if (get().deletedIds.has(id)) return;
    const pre = get();
    // 禁止将当前唯一页面与自身分屏
    if (!pre.splitId && pre.primaryId === id) {
      return;
    }
    // 已在目标侧打开时只需聚焦该侧
    if (pre.splitId && side === 'left' && pre.primaryId === id) {
      pre.setFocusedPane('primary');
      return;
    }
    if (pre.splitId && side === 'right' && pre.splitId === id) {
      pre.setFocusedPane('secondary');
      return;
    }

    if (!(await get().flushActiveEditor())) return;
    const cur = get();
    const nav = cur.navItems.find((n) => n.id === id);
    const resolvedType = explicitType ?? nav?.type ?? 'page';

    set((s) => {
      if (!s.splitId && s.primaryId === id) return {};
      const nextTabs = upsertTabList(s.tabs, { id, type: resolvedType });
      persistJson('kerno:tabs', nextTabs);

      if (side === 'left') {
        if (s.splitId) {
          // 已处于分屏：把右侧分屏拖到左侧时互换
          if (s.splitId === id && s.primaryId && s.primaryId !== id) {
            return {
              tabs: nextTabs,
              primaryId: s.splitId,
              primaryType: s.splitType,
              splitId: s.primaryId,
              splitType: s.primaryType,
              focusedPane: 'primary',
              activeId: s.splitId,
              activeType: s.splitType,
              saveStatus: 'saved',
            };
          }
          return {
            tabs: nextTabs,
            primaryId: id,
            primaryType: resolvedType,
            focusedPane: 'primary',
            activeId: id,
            activeType: resolvedType,
            saveStatus: 'saved',
          };
        }
        // 未分屏时拖到左侧：新页面放左屏，当前页面退到右屏
        if (!s.primaryId) {
          return {
            tabs: nextTabs,
            primaryId: id,
            primaryType: resolvedType,
            focusedPane: 'primary',
            activeId: id,
            activeType: resolvedType,
            saveStatus: 'saved',
          };
        }
        return {
          tabs: nextTabs,
          primaryId: id,
          primaryType: resolvedType,
          splitId: s.primaryId,
          splitType: s.primaryType,
          focusedPane: 'primary',
          activeId: id,
          activeType: resolvedType,
          saveStatus: 'saved',
        };
      }

      // side === 'right'
      if (s.splitId && s.primaryId === id && s.splitId !== id) {
        // 已处于分屏：把左侧分屏拖到右侧时互换
        return {
          tabs: nextTabs,
          primaryId: s.splitId,
          primaryType: s.splitType,
          splitId: s.primaryId,
          splitType: s.primaryType,
          focusedPane: 'secondary',
          activeId: s.primaryId,
          activeType: s.primaryType,
          saveStatus: 'saved',
        };
      }

      return {
        tabs: nextTabs,
        splitId: id,
        splitType: resolvedType,
        focusedPane: 'secondary',
        activeId: id,
        activeType: resolvedType,
        saveStatus: 'saved',
      };
    });
  },

  async toggleSplitView() {
    const cur = get();
    if (cur.splitId) {
      await cur.closeSplitView();
      return;
    }
    // 只选择与当前主屏不同的页面/数据库进行分屏，绝不与自身重复分屏
    const otherTab = cur.tabs.find((t) => t.id !== cur.primaryId);
    const otherNav = cur.navItems.find((n) => n.id !== cur.primaryId);
    const target = otherTab
      ? { id: otherTab.id, type: otherTab.type }
      : otherNav
        ? { id: otherNav.id, type: otherNav.type }
        : null;
    if (!target) {
      cur.showToast(
        cur.locale === 'zh'
          ? '需要至少两个不同页面才能开启分屏'
          : 'Create or open another page to split',
      );
      return;
    }
    await cur.openInSplit(target.id, target.type, 'right');
  },

  async closeSplitView() {
    await get().closeSplitPane('secondary');
  },

  async closeSplitPane(pane) {
    if (!get().splitId) return;
    if (!(await get().flushActiveEditor())) return;
    set((s) => {
      if (!s.splitId) return {};
      if (pane === 'primary') {
        const nextPaneStatus: Record<PaneId, SaveStatus> = {
          primary: s.paneSaveStatus.secondary,
          secondary: 'saved',
        };
        return {
          primaryId: s.splitId,
          primaryType: s.splitType,
          splitId: null,
          focusedPane: 'primary',
          activeId: s.splitId,
          activeType: s.splitType,
          paneSaveStatus: nextPaneStatus,
          saveStatus: deriveGlobalSaveStatus(nextPaneStatus, false, 'primary'),
        };
      }
      const nextPaneStatus: Record<PaneId, SaveStatus> = {
        primary: s.paneSaveStatus.primary,
        secondary: 'saved',
      };
      return {
        splitId: null,
        focusedPane: 'primary',
        activeId: s.primaryId,
        activeType: s.primaryType,
        paneSaveStatus: nextPaneStatus,
        saveStatus: deriveGlobalSaveStatus(nextPaneStatus, false, 'primary'),
      };
    });
  },

  async swapSplitPanes() {
    if (!get().splitId || !get().primaryId) return;
    if (!(await get().flushActiveEditor())) return;
    set((s) => {
      if (!s.splitId || !s.primaryId) return {};
      const nextPrimaryId = s.splitId;
      const nextPrimaryType = s.splitType;
      const nextSplitId = s.primaryId;
      const nextSplitType = s.primaryType;
      const nextFocused: PaneId = s.focusedPane === 'primary' ? 'secondary' : 'primary';
      const nextPaneStatus: Record<PaneId, SaveStatus> = {
        primary: s.paneSaveStatus.secondary,
        secondary: s.paneSaveStatus.primary,
      };
      return {
        primaryId: nextPrimaryId,
        primaryType: nextPrimaryType,
        splitId: nextSplitId,
        splitType: nextSplitType,
        focusedPane: nextFocused,
        activeId: nextFocused === 'primary' ? nextPrimaryId : nextSplitId,
        activeType: nextFocused === 'primary' ? nextPrimaryType : nextSplitType,
        paneSaveStatus: nextPaneStatus,
        saveStatus: deriveGlobalSaveStatus(nextPaneStatus, true, nextFocused),
      };
    });
  },

  setFocusedPane(pane) {
    set((s) => {
      if (pane === 'secondary' && !s.splitId) return {};
      if (s.focusedPane === pane) return {};
      const nextId = pane === 'secondary' ? s.splitId : s.primaryId;
      const nextType = pane === 'secondary' ? s.splitType : s.primaryType;
      return {
        focusedPane: pane,
        activeId: nextId,
        activeType: nextType,
        activeBreadcrumb: null,
      };
    });
  },

  setSplitRatio(ratio) {
    const clamped = Math.min(0.72, Math.max(0.28, ratio));
    try {
      localStorage.setItem('kerno:splitRatio', String(clamped));
    } catch {}
    set({ splitRatio: clamped });
  },

  toggleFavorite(id) {
    set((s) => {
      const exists = s.favoriteIds.includes(id);
      const next = exists ? s.favoriteIds.filter((x) => x !== id) : [id, ...s.favoriteIds];
      persistJson('kerno:favoriteIds', next);
      return { favoriteIds: next };
    });
  },

  setFindInPageOpen(open, seed) {
    set((s) => ({
      findInPageOpen: open,
      findInPageSeed: seed !== undefined ? seed : open ? s.findInPageSeed : '',
    }));
  },

  async goBack() {
    const state = get();
    if (state.backStack.length === 0) return;
    if (!(await state.flushActiveEditor())) return;

    const cur = get();
    const stack = [...cur.backStack];
    let target: HistoryEntry | undefined;
    while (stack.length > 0) {
      const candidate = stack.pop()!;
      if (candidate.id !== cur.activeId && !cur.deletedIds.has(candidate.id)) {
        target = candidate;
        break;
      }
    }
    if (!target) {
      set({ backStack: [] });
      return;
    }

    const nav = cur.navItems.find((n) => n.id === target!.id);
    const resolvedType = nav?.type ?? target!.type;
    set((s) => {
      const nextTabs = upsertTabList(s.tabs, { id: target!.id, type: resolvedType });
      persistJson('kerno:tabs', nextTabs);
      const nextForward =
        s.activeId && !s.deletedIds.has(s.activeId)
          ? appendHistory(s.forwardStack, { id: s.activeId, type: s.activeType })
          : s.forwardStack;

      // 分屏模式下与 openTab 共用同一去重规则：若目标已在另一侧打开，直接聚焦该侧，绝不左右重复显示同一页面
      if (s.splitId) {
        if (s.focusedPane === 'primary' && target!.id === s.splitId) {
          return {
            tabs: nextTabs,
            focusedPane: 'secondary',
            activeId: s.splitId,
            activeType: s.splitType,
            activeBreadcrumb: null,
            backStack: stack,
            forwardStack: nextForward,
          };
        }
        if (s.focusedPane === 'secondary' && target!.id === s.primaryId) {
          return {
            tabs: nextTabs,
            focusedPane: 'primary',
            activeId: s.primaryId,
            activeType: s.primaryType,
            activeBreadcrumb: null,
            backStack: stack,
            forwardStack: nextForward,
          };
        }
      }

      const patch: Partial<WorkspaceState> = {
        tabs: nextTabs,
        activeId: target!.id,
        activeType: resolvedType,
        backStack: stack,
        forwardStack: nextForward,
      };
      if (s.splitId && s.focusedPane === 'secondary') {
        patch.splitId = target!.id;
        patch.splitType = resolvedType;
      } else {
        patch.primaryId = target!.id;
        patch.primaryType = resolvedType;
      }
      return patch;
    });
  },

  async goForward() {
    const state = get();
    if (state.forwardStack.length === 0) return;
    if (!(await state.flushActiveEditor())) return;

    const cur = get();
    const stack = [...cur.forwardStack];
    let target: HistoryEntry | undefined;
    while (stack.length > 0) {
      const candidate = stack.pop()!;
      if (candidate.id !== cur.activeId && !cur.deletedIds.has(candidate.id)) {
        target = candidate;
        break;
      }
    }
    if (!target) {
      set({ forwardStack: [] });
      return;
    }

    const nav = cur.navItems.find((n) => n.id === target!.id);
    const resolvedType = nav?.type ?? target!.type;
    set((s) => {
      const nextTabs = upsertTabList(s.tabs, { id: target!.id, type: resolvedType });
      persistJson('kerno:tabs', nextTabs);
      const nextBack =
        s.activeId && !s.deletedIds.has(s.activeId)
          ? appendHistory(s.backStack, { id: s.activeId, type: s.activeType })
          : s.backStack;

      if (s.splitId) {
        if (s.focusedPane === 'primary' && target!.id === s.splitId) {
          return {
            tabs: nextTabs,
            focusedPane: 'secondary',
            activeId: s.splitId,
            activeType: s.splitType,
            activeBreadcrumb: null,
            forwardStack: stack,
            backStack: nextBack,
          };
        }
        if (s.focusedPane === 'secondary' && target!.id === s.primaryId) {
          return {
            tabs: nextTabs,
            focusedPane: 'primary',
            activeId: s.primaryId,
            activeType: s.primaryType,
            activeBreadcrumb: null,
            forwardStack: stack,
            backStack: nextBack,
          };
        }
      }

      const patch: Partial<WorkspaceState> = {
        tabs: nextTabs,
        activeId: target!.id,
        activeType: resolvedType,
        forwardStack: stack,
        backStack: nextBack,
      };
      if (s.splitId && s.focusedPane === 'secondary') {
        patch.splitId = target!.id;
        patch.splitType = resolvedType;
      } else {
        patch.primaryId = target!.id;
        patch.primaryType = resolvedType;
      }
      return patch;
    });
  },

  notifyContainersDeleted(ids) {
    if (ids.length === 0) return;
    set((s) => {
      const removed = new Set<string>();
      for (const id of ids) {
        for (const sub of collectSubtreeIds(s.navItems, id)) {
          removed.add(sub);
        }
      }
      const nextDeleted = new Set(s.deletedIds);
      for (const id of removed) nextDeleted.add(id);
      const nextTabs = s.tabs.filter((t) => !removed.has(t.id));
      const nextFavs = s.favoriteIds.filter((id) => !removed.has(id));
      persistJson('kerno:tabs', nextTabs);
      persistJson('kerno:favoriteIds', nextFavs);
      return {
        deletedIds: nextDeleted,
        navItems: s.navItems.filter((n) => !removed.has(n.id)),
        tabs: nextTabs,
        favoriteIds: nextFavs,
        splitId: s.splitId && removed.has(s.splitId) ? null : s.splitId,
        backStack: s.backStack.filter((h) => !removed.has(h.id)),
        forwardStack: s.forwardStack.filter((h) => !removed.has(h.id)),
      };
    });
  },

  notifyContainersRestored(ids) {
    if (ids.length === 0) return;
    set((s) => {
      const nextDeleted = new Set(s.deletedIds);
      for (const id of ids) nextDeleted.delete(id);
      return { deletedIds: nextDeleted };
    });
  },

  async recoverFromMissingPage(missingId) {
    const nextDeleted = new Set(get().deletedIds);
    nextDeleted.add(missingId);
    set((s) => {
      const nextTabs = s.tabs.filter((t) => t.id !== missingId);
      const nextFavs = s.favoriteIds.filter((id) => id !== missingId);
      persistJson('kerno:tabs', nextTabs);
      persistJson('kerno:favoriteIds', nextFavs);
      return {
        deletedIds: nextDeleted,
        tabs: nextTabs,
        favoriteIds: nextFavs,
        backStack: s.backStack.filter((h) => h.id !== missingId),
        forwardStack: s.forwardStack.filter((h) => h.id !== missingId),
      };
    });

    await get().refreshNav();
    const cur = get();
    if (cur.splitId === missingId) {
      set({ splitId: null, focusedPane: 'primary', activeId: cur.primaryId, activeType: cur.primaryType });
    }
    if (cur.primaryId !== missingId && cur.activeId !== missingId) return;

    const navMap = new Map(cur.navItems.map((n) => [n.id, n]));
    const remainingBack = [...cur.backStack];
    let fallback: HistoryEntry | null = null;
    while (remainingBack.length > 0) {
      const candidate = remainingBack.pop()!;
      const nav = navMap.get(candidate.id);
      if (nav) {
        fallback = { id: nav.id, type: nav.type };
        break;
      }
    }
    if (!fallback && cur.navItems[0]) {
      fallback = { id: cur.navItems[0].id, type: cur.navItems[0].type };
    }

    const nextTabs = fallback ? upsertTabList(cur.tabs, fallback) : cur.tabs;
    persistJson('kerno:tabs', nextTabs);
    set({
      tabs: nextTabs,
      primaryId: fallback?.id ?? null,
      primaryType: fallback?.type ?? 'page',
      activeId: fallback?.id ?? null,
      activeType: fallback?.type ?? 'page',
      focusedPane: 'primary',
      backStack: remainingBack,
      saveStatus: 'saved',
    });
    const t = getMessages(cur.locale);
    cur.showToast(t.toastPageDeletedRedirect);
  },

  async createPage(parentId = null) {
    if (!(await get().flushActiveEditor())) return '';
    const t = getMessages(get().locale);
    const siblings = get()
      .navItems.filter((n) => n.nav_parent_id === parentId)
      .sort((a, b) => (a.rank < b.rank ? -1 : 1));
    const lastRank = siblings.length > 0 ? siblings[siblings.length - 1].rank : null;
    const rank = generateKeyBetween(lastRank, null);
    const id = uuidv7();

    await apiClient.applyOps([
      {
        op: 'upsert_block',
        id,
        parent_id: parentId,
        page_id: parentId ?? id,
        type: 'page',
        rank,
        content: { title: t.untitledPage, icon: 'icon:file-text' },
        plain_text: t.untitledPage,
        mentions: [],
      },
    ]);

    await get().refreshNav();
    await get().openTab(id, 'page');
    return id;
  },

  async createDatabase(parentId = null) {
    if (!(await get().flushActiveEditor())) return '';
    const t = getMessages(get().locale);
    const siblings = get()
      .navItems.filter((n) => n.nav_parent_id === parentId)
      .sort((a, b) => (a.rank < b.rank ? -1 : 1));
    const lastRank = siblings.length > 0 ? siblings[siblings.length - 1].rank : null;
    const rank = generateKeyBetween(lastRank, null);
    const dbId = uuidv7();
    const pStatus = `p_${uuidv7()}`;
    const pPriority = `p_${uuidv7()}`;
    const pTags = `p_${uuidv7()}`;
    const [rp1, rp2, rp3] = generateNKeysBetween(null, null, 3);
    const [rv1] = generateNKeysBetween(null, null, 1);

    await apiClient.applyOps([
      {
        op: 'upsert_block',
        id: dbId,
        parent_id: parentId,
        page_id: parentId ?? dbId,
        type: 'database',
        rank,
        content: { title: t.newDatabase, icon: 'icon:database:blue' },
        plain_text: t.newDatabase,
        mentions: [],
      },
      {
        op: 'upsert_property_def',
        id: pStatus,
        db_id: dbId,
        name: t.defaultPropStatus,
        prop_type: 'select',
        config: {
          options: [
            { id: 'opt_todo', label: t.defaultOptTodo, color: '#e5e7eb' },
            { id: 'opt_doing', label: t.defaultOptDoing, color: '#dbeafe' },
            { id: 'opt_done', label: t.defaultOptDone, color: '#dcfce7' },
          ],
        },
        rank: rp1,
      },
      {
        op: 'upsert_property_def',
        id: pPriority,
        db_id: dbId,
        name: t.defaultPropPriority,
        prop_type: 'number',
        config: {},
        rank: rp2,
      },
      {
        op: 'upsert_property_def',
        id: pTags,
        db_id: dbId,
        name: t.defaultPropTags,
        prop_type: 'multi_select',
        config: {
          options: [
            { id: 'tag_work', label: t.defaultTagWork, color: '#ede9fe' },
            { id: 'tag_life', label: t.defaultTagLife, color: '#ffedd5' },
          ],
        },
        rank: rp3,
      },
      {
        op: 'upsert_view',
        id: uuidv7(),
        db_id: dbId,
        name: t.defaultTableView,
        view_type: 'table',
        config: { sorts: [] },
        rank: rv1,
      },
    ]);

    await get().refreshNav();
    await get().openTab(dbId, 'database');
    return dbId;
  },

  async moveNavItem(dragId, targetId, placement) {
    const navItems = get().navItems;
    const dragged = navItems.find((n) => n.id === dragId);
    if (!dragged) return;

    if (targetId === dragId) return;
    if (targetId && isDescendantInNav(navItems, dragId, targetId)) {
      get().showToast('不能将页面移动到其自身子页面下');
      return;
    }

    let newParentId: string | null = null;
    if (targetId === null) {
      newParentId = null;
    } else {
      const target = navItems.find((n) => n.id === targetId);
      if (!target) return;
      if (placement === 'inside') {
        if (target.type === 'database') return;
        newParentId = target.id;
      } else {
        newParentId = target.nav_parent_id;
      }
    }

    const fullSiblings = navItems
      .filter((n) => n.nav_parent_id === newParentId)
      .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
    const siblingsWithoutDrag = fullSiblings.filter((n) => n.id !== dragId);

    let insertIdx = siblingsWithoutDrag.length;
    if (targetId !== null && placement !== 'inside') {
      const targetIdx = siblingsWithoutDrag.findIndex((n) => n.id === targetId);
      if (targetIdx === -1) return;
      insertIdx = placement === 'before' ? targetIdx : targetIdx + 1;
    }

    if (dragged.nav_parent_id === newParentId && dragged.parent_id === newParentId) {
      const oldIdx = fullSiblings.findIndex((n) => n.id === dragId);
      if (oldIdx === insertIdx) return;
    }

    const prevRank = insertIdx > 0 ? siblingsWithoutDrag[insertIdx - 1].rank : null;
    const nextRank =
      insertIdx < siblingsWithoutDrag.length ? siblingsWithoutDrag[insertIdx].rank : null;
    const newRank = generateKeyBetween(prevRank, nextRank);
    const newPageId = newParentId === null ? dragId : newParentId;
    const oldPageId = dragged.page_id;

    if (!(await get().flushActiveEditor())) return;

    await apiClient.applyOps([
      {
        op: 'move_block',
        id: dragId,
        new_parent_id: newParentId,
        new_page_id: newPageId,
        new_rank: newRank,
      },
    ]);

    await get().refreshNav();

    const { primaryId, splitId } = get();
    const reloadPrimary = Boolean(primaryId && (oldPageId === primaryId || newPageId === primaryId));
    const reloadSecondary = Boolean(splitId && (oldPageId === splitId || newPageId === splitId));
    if (reloadPrimary || reloadSecondary) {
      set((s) => ({
        pageReloadKey: s.pageReloadKey + 1,
        pendingBlockAnchor: null,
        paneReloadKey: {
          primary: s.paneReloadKey.primary + (reloadPrimary ? 1 : 0),
          secondary: s.paneReloadKey.secondary + (reloadSecondary ? 1 : 0),
        },
      }));
    }
  },

  async deleteItem(id) {
    const beforeNav = get().navItems;
    const target = beforeNav.find((n) => n.id === id);
    const subtreeIds = collectSubtreeIds(beforeNav, id);
    const parentId = target?.nav_parent_id ?? null;

    const initialActiveId = get().activeId;
    if (initialActiveId && !subtreeIds.has(initialActiveId)) {
      if (!(await get().flushActiveEditor())) return;
    }

    set((s) => {
      const nextDeleted = new Set(s.deletedIds);
      for (const sid of subtreeIds) nextDeleted.add(sid);
      const nextTabs = s.tabs.filter((t) => !subtreeIds.has(t.id));
      const nextFavs = s.favoriteIds.filter((fid) => !subtreeIds.has(fid));
      persistJson('kerno:tabs', nextTabs);
      persistJson('kerno:favoriteIds', nextFavs);
      return {
        deletedIds: nextDeleted,
        tabs: nextTabs,
        favoriteIds: nextFavs,
        splitId: s.splitId && subtreeIds.has(s.splitId) ? null : s.splitId,
        backStack: s.backStack.filter((h) => !subtreeIds.has(h.id)),
        forwardStack: s.forwardStack.filter((h) => !subtreeIds.has(h.id)),
      };
    });

    await apiClient.applyOps([{ op: 'soft_delete_block', id }]);
    await get().refreshNav();
    await get().refreshTrash();

    const cur = get();
    const needsPrimaryFallback = !cur.primaryId || subtreeIds.has(cur.primaryId);
    if (needsPrimaryFallback) {
      const navMap = new Map(cur.navItems.map((n) => [n.id, n]));
      let next: HistoryEntry | null = null;
      let nextBack = [...cur.backStack];

      if (parentId && navMap.has(parentId)) {
        const p = navMap.get(parentId)!;
        next = { id: p.id, type: p.type };
      } else {
        while (nextBack.length > 0) {
          const cand = nextBack.pop()!;
          const found = navMap.get(cand.id);
          if (found) {
            next = { id: found.id, type: found.type };
            break;
          }
        }
        if (!next && cur.navItems[0]) {
          next = { id: cur.navItems[0].id, type: cur.navItems[0].type };
        }
      }

      const nextTabs = next ? upsertTabList(cur.tabs, next) : cur.tabs;
      persistJson('kerno:tabs', nextTabs);
      set({
        tabs: nextTabs,
        primaryId: next?.id ?? null,
        primaryType: next?.type ?? 'page',
        activeId: next?.id ?? null,
        activeType: next?.type ?? 'page',
        focusedPane: 'primary',
        backStack: nextBack,
        saveStatus: 'saved',
      });
    } else {
      if (cur.activeId && subtreeIds.has(cur.activeId)) {
        set({
          activeId: cur.primaryId,
          activeType: cur.primaryType,
          focusedPane: 'primary',
        });
      }
      const reloadPrimary = Boolean(
        cur.primaryId &&
          (target?.page_id === cur.primaryId || target?.nav_parent_id === cur.primaryId),
      );
      const reloadSecondary = Boolean(
        cur.splitId &&
          (target?.page_id === cur.splitId || target?.nav_parent_id === cur.splitId),
      );
      if (reloadPrimary || reloadSecondary) {
        set((s) => ({
          pageReloadKey: s.pageReloadKey + 1,
          paneReloadKey: {
            primary: s.paneReloadKey.primary + (reloadPrimary ? 1 : 0),
            secondary: s.paneReloadKey.secondary + (reloadSecondary ? 1 : 0),
          },
        }));
      }
    }
  },

  async restoreItem(id) {
    await apiClient.applyOps([{ op: 'restore_block', id }]);
    await get().refreshNav();
    await get().refreshTrash();
    const cur = get();
    const restored = cur.navItems.find((n) => n.id === id);
    const affectsPane = (pane: PaneId, pageId: string | null) => {
      if (!pageId) return false;
      const isTarget =
        pageId === id ||
        restored?.nav_parent_id === pageId ||
        restored?.page_id === pageId;
      if (!isTarget) return false;
      const hasPending = Boolean(cur.pendingCheckers[pane]?.());
      return cur.paneSaveStatus[pane] === 'saved' && !hasPending;
    };
    const reloadPrimary = affectsPane('primary', cur.primaryType === 'page' ? cur.primaryId : null);
    const reloadSecondary = affectsPane(
      'secondary',
      cur.splitId && cur.splitType === 'page' ? cur.splitId : null,
    );
    set((s) => {
      const liveIds = new Set(s.navItems.map((n) => n.id));
      const nextDeleted = new Set(s.deletedIds);
      nextDeleted.delete(id);
      for (const liveId of liveIds) nextDeleted.delete(liveId);
      return {
        deletedIds: nextDeleted,
        pageReloadKey: reloadPrimary || reloadSecondary ? s.pageReloadKey + 1 : s.pageReloadKey,
        paneReloadKey: {
          primary: s.paneReloadKey.primary + (reloadPrimary ? 1 : 0),
          secondary: s.paneReloadKey.secondary + (reloadSecondary ? 1 : 0),
        },
      };
    });
  },

  async updatePageMeta(id, title, icon) {
    set((state) => ({
      navItems: state.navItems.map((n) =>
        n.id === id ? { ...n, title: title || '无标题', icon } : n,
      ),
    }));
  },

  async updateItemIcon(id, nextIcon) {
    const existingNav = get().navItems.find((n) => n.id === id);
    set((state) => ({
      navItems: state.navItems.map((n) => (n.id === id ? { ...n, icon: nextIcon } : n)),
      activeBreadcrumb:
        state.activeBreadcrumb && state.activeId === id
          ? { ...state.activeBreadcrumb, icon: nextIcon }
          : state.activeBreadcrumb,
    }));
    try {
      const bundle = await apiClient.loadPage(id);
      const blk = bundle.page;
      await apiClient.applyOps(
        [
          {
            op: 'upsert_block',
            id: blk.id,
            parent_id: blk.parent_id,
            page_id: blk.page_id,
            type: blk.type,
            rank: blk.rank,
            content: { ...blk.content, icon: nextIcon },
            plain_text: blk.plain_text,
            mentions: [],
          },
        ],
        false,
      );
      if (existingNav?.type === 'database') {
        get().bumpDbVersion(id);
      }
    } catch (err) {
      console.error('[updateItemIcon] failed:', err);
      await get().refreshNav();
    }
  },

  setSearchOpen(open) {
    if (open) {
      void get().flushActiveEditor();
    }
    set({ searchOpen: open });
  },

  setTrashOpen(open) {
    if (open) {
      void get().refreshTrash();
    }
    set({ trashOpen: open });
  },

  setSettingsOpen(open, tab) {
    set((s) => ({
      settingsOpen: open,
      settingsTab: tab ?? s.settingsTab,
    }));
  },

  setSettingsTab(tab) {
    set({ settingsTab: tab });
  },

  toggleTheme() {
    const next = get().theme === 'dark' ? 'light' : 'dark';
    try {
      localStorage.setItem('kerno:theme', next);
    } catch {}
    set({ theme: next });
  },

  async setLocale(nextLocale) {
    if (get().locale === nextLocale) return;
    if (!(await get().flushActiveEditor())) return;
    try {
      localStorage.setItem('kerno:locale', nextLocale);
    } catch {}
    set({ locale: nextLocale });
  },

  toggleFullWidth() {
    const next = !get().fullWidth;
    try {
      localStorage.setItem('kerno:fullWidth', next ? '1' : '0');
    } catch {}
    set({ fullWidth: next });
  },

  toggleToc() {
    const next = !get().tocOpen;
    try {
      localStorage.setItem('kerno:tocOpen', next ? '1' : '0');
    } catch {}
    set({ tocOpen: next });
  },

  toggleSidebar() {
    const next = !get().sidebarOpen;
    try {
      localStorage.setItem('kerno:sidebarOpen', next ? '1' : '0');
    } catch {}
    set({ sidebarOpen: next });
  },

  setSidebarOpen(open) {
    try {
      localStorage.setItem('kerno:sidebarOpen', open ? '1' : '0');
    } catch {}
    set({ sidebarOpen: open });
  },

  setSidebarWidth(width) {
    const clamped = Math.min(420, Math.max(200, Math.round(width)));
    try {
      localStorage.setItem('kerno:sidebarWidth', String(clamped));
    } catch {}
    set({ sidebarWidth: clamped });
  },

  setAiEnabled(enabled) {
    try {
      localStorage.setItem('kerno:aiEnabled', enabled ? '1' : '0');
    } catch {}
    set((s) => ({ aiEnabled: enabled, aiDrawerOpen: enabled ? s.aiDrawerOpen : false }));
  },

  setAiDrawerOpen(open, selectedText) {
    set((s) => ({
      aiDrawerOpen: s.aiEnabled ? open : false,
      aiSelectedText: selectedText !== undefined ? selectedText : s.aiSelectedText,
    }));
  },

  setAiProvider(provider) {
    try {
      localStorage.setItem('kerno:aiProvider', provider);
    } catch {}
    set({ aiProvider: provider });
  },

  setAiMode(mode) {
    try {
      localStorage.setItem('kerno:aiMode', mode);
    } catch {}
    set({ aiMode: mode });
  },

  setAiModel(model) {
    try {
      localStorage.setItem('kerno:aiModel', model);
    } catch {}
    set({ aiModel: model });
  },

  setAiEffort(effort) {
    try {
      localStorage.setItem('kerno:aiEffort', effort);
    } catch {}
    set({ aiEffort: effort });
  },

  selectAiProviderAndModel(provider, model, effort) {
    try {
      localStorage.setItem('kerno:aiProvider', provider);
      localStorage.setItem('kerno:aiModel', model);
      if (effort !== undefined) localStorage.setItem('kerno:aiEffort', effort);
    } catch {}
    set((s) => ({
      aiProvider: provider,
      aiModel: model,
      aiEffort: effort !== undefined ? effort : s.aiEffort,
    }));
  },

  setAiCustomCommand(cmd) {
    try {
      localStorage.setItem('kerno:aiCustomCommand', cmd);
    } catch {}
    set({ aiCustomCommand: cmd });
  },

  setAiSelectedText(text) {
    set({ aiSelectedText: text });
  },

  setAiWorkingDir(targetId, dir) {
    set((s) => {
      const next = { ...s.aiWorkingDirs };
      if (dir.trim()) next[targetId] = dir.trim();
      else delete next[targetId];
      persistJson('kerno:aiWorkingDirs', next);
      return { aiWorkingDirs: next };
    });
  },

  setAiProbeResult(provider, res) {
    set((s) => ({
      aiProbeResults: {
        ...s.aiProbeResults,
        [provider]: res,
      },
    }));
  },

  setSaveStatus(status, opCount, paneId) {
    set((s) => {
      const targetPane: PaneId = paneId ?? (s.splitId ? s.focusedPane : 'primary');
      const nextPaneStatus: Record<PaneId, SaveStatus> = {
        ...s.paneSaveStatus,
        [targetPane]: status,
      };
      return {
        paneSaveStatus: nextPaneStatus,
        saveStatus: deriveGlobalSaveStatus(nextPaneStatus, Boolean(s.splitId), s.focusedPane),
        lastOpCount: opCount !== undefined ? opCount : s.lastOpCount,
      };
    });
  },

  bumpDbVersion(dbId) {
    set((s) => ({
      dbVersionMap: {
        ...s.dbVersionMap,
        [dbId]: (s.dbVersionMap[dbId] ?? 0) + 1,
      },
    }));
  },

  showToast(msg) {
    if (toastTimer !== null) clearTimeout(toastTimer);
    set({ toastMessage: msg });
    toastTimer = setTimeout(() => {
      set({ toastMessage: null });
      toastTimer = null;
    }, 4000);
  },

  registerFlushHandler(fn, paneKey = 'primary', hasPending) {
    set((s) => {
      const next = { ...s.flushHandlers };
      const nextCheckers = { ...s.pendingCheckers };
      if (fn) {
        next[paneKey] = fn;
        if (hasPending) nextCheckers[paneKey] = hasPending;
        else delete nextCheckers[paneKey];
      } else {
        delete next[paneKey];
        delete nextCheckers[paneKey];
      }
      return { flushHandlers: next, pendingCheckers: nextCheckers };
    });
  },

  registerDiscardHandler(fn, paneKey = 'primary') {
    set((s) => {
      const next = { ...s.discardHandlers };
      if (fn) next[paneKey] = fn;
      else delete next[paneKey];
      return { discardHandlers: next };
    });
  },

  registerEditorActions(actions) {
    set({ editorActions: actions });
  },

  setActiveBreadcrumb(crumb) {
    set({ activeBreadcrumb: crumb });
  },

  async flushActiveEditor() {
    const MAX_CONVERGENCE_PASSES = 6;
    for (let pass = 0; pass < MAX_CONVERGENCE_PASSES; pass++) {
      const handlers = Object.values(get().flushHandlers);
      if (handlers.length === 0) return true;
      const results = await Promise.allSettled(handlers.map((fn) => fn()));
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) {
        const st = get();
        st.showToast(getMessages(st.locale).statusError);
        return false;
      }

      // 分屏下如果某侧写盘较慢，等待期间另一侧可能又产生了新编辑，必须确认全部窗格收敛后再放行
      const st = get();
      const anyCheckerPending = Object.values(st.pendingCheckers).some((check) => {
        try {
          return check();
        } catch {
          return false;
        }
      });
      const activePaneKeys: PaneId[] = st.splitId ? ['primary', 'secondary'] : ['primary'];
      const anyPaneBusy = activePaneKeys.some(
        (p) => st.paneSaveStatus[p] === 'dirty' || st.paneSaveStatus[p] === 'saving',
      );
      if (!anyCheckerPending && !anyPaneBusy) {
        return true;
      }
    }

    const st = get();
    st.showToast(getMessages(st.locale).statusError);
    return false;
  },

  async handleExternalChange(payload) {
    await get().refreshNav();
    if (get().trashOpen) {
      await get().refreshTrash();
    }

    const state = get();
    const dbsToBump = payload.full_reload
      ? state.navItems.filter((n) => n.type === 'database').map((n) => n.id)
      : payload.affected_db_ids;

    if (dbsToBump.length > 0) {
      set((s) => {
        const next = { ...s.dbVersionMap };
        for (const dbId of dbsToBump) {
          next[dbId] = (next[dbId] ?? 0) + 1;
        }
        return { dbVersionMap: next };
      });
    }

    // 分屏下按窗格严格隔离外部变更重载：只重载受影响且本窗格已保存的页面，绝不冲掉另一窗格未落盘草稿
    const panes: Array<{ pane: PaneId; pageId: string | null }> = [
      { pane: 'primary', pageId: state.primaryType === 'page' ? state.primaryId : null },
      {
        pane: 'secondary',
        pageId: state.splitId && state.splitType === 'page' ? state.splitId : null,
      },
    ];

    const panesToReload: PaneId[] = [];
    let hasConflict = false;

    for (const { pane, pageId } of panes) {
      if (!pageId) continue;
      const isAffected = payload.full_reload || payload.affected_page_ids.includes(pageId);
      if (!isAffected) continue;
      if (state.paneSaveStatus[pane] === 'saved') {
        panesToReload.push(pane);
      } else {
        hasConflict = true;
      }
    }

    const t = getMessages(state.locale);
    if (panesToReload.length > 0) {
      set((s) => {
        const nextPaneReload = { ...s.paneReloadKey };
        for (const p of panesToReload) {
          nextPaneReload[p] = (nextPaneReload[p] ?? 0) + 1;
        }
        return {
          paneReloadKey: nextPaneReload,
          pageReloadKey: s.pageReloadKey + 1,
        };
      });
      state.showToast(hasConflict ? t.toastExternalConflict : t.toastExternalSync);
    } else if (hasConflict) {
      state.showToast(t.toastExternalConflict);
    }
  },
}));
