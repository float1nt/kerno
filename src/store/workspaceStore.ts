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

export interface HistoryEntry {
  id: string;
  type: 'page' | 'database';
}

const MAX_HISTORY = 100;

function appendHistory(stack: HistoryEntry[], entry: HistoryEntry): HistoryEntry[] {
  if (stack.length > 0 && stack[stack.length - 1].id === entry.id) {
    return stack;
  }
  const next = [...stack, entry];
  return next.length > MAX_HISTORY ? next.slice(next.length - MAX_HISTORY) : next;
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
}

interface WorkspaceState {
  navItems: NavItem[];
  activeId: string | null;
  activeType: 'page' | 'database';
  backStack: HistoryEntry[];
  forwardStack: HistoryEntry[];
  deletedIds: Set<string>;
  pageReloadKey: number;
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
  lastOpCount: number;
  toastMessage: string | null;
  flushHandler: (() => Promise<void>) | null;
  editorActions: EditorActionHandle | null;
  activeBreadcrumb: BreadcrumbOverride | null;

  init: () => Promise<void>;
  refreshNav: () => Promise<void>;
  refreshTrash: () => Promise<void>;
  selectItem: (id: string, type?: 'page' | 'database') => Promise<void>;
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
  setSaveStatus: (status: SaveStatus, opCount?: number) => void;
  bumpDbVersion: (dbId: string) => void;
  showToast: (msg: string) => void;
  registerFlushHandler: (fn: (() => Promise<void>) | null) => void;
  registerEditorActions: (actions: EditorActionHandle | null) => void;
  setActiveBreadcrumb: (crumb: BreadcrumbOverride | null) => void;
  flushActiveEditor: () => Promise<void>;
  handleExternalChange: (payload: ExternalChangePayload) => Promise<void>;
}

let toastTimer: number | null = null;

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  navItems: [],
  activeId: null,
  activeType: 'page',
  backStack: [],
  forwardStack: [],
  deletedIds: new Set<string>(),
  pageReloadKey: 0,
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
  aiWorkingDirs: (() => {
    try {
      const raw = localStorage.getItem('kerno:aiWorkingDirs');
      return raw ? (JSON.parse(raw) as Record<string, string>) : {};
    } catch {
      return {};
    }
  })(),
  aiProbeResults: {},
  saveStatus: 'saved',
  lastOpCount: 0,
  toastMessage: null,
  flushHandler: null,
  editorActions: null,
  activeBreadcrumb: null,

  async init() {
    const navItems = await apiClient.getNavTree();
    const first = navItems[0] ?? null;
    set({
      navItems,
      activeId: first?.id ?? null,
      activeType: first?.type ?? 'page',
    });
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
    if (get().activeId === id || get().deletedIds.has(id)) return;
    const prevId = get().activeId;
    const prevType = get().activeType;
    await get().flushActiveEditor();
    // 防止在正文刚删掉子页面块后 150ms 窗口内误点该子页面导致 Page not found
    if (get().deletedIds.has(id)) return;
    const nav = get().navItems.find((n) => n.id === id);
    const resolvedType = explicitType ?? nav?.type ?? 'page';
    set((s) => ({
      activeId: id,
      activeType: resolvedType,
      saveStatus: 'saved',
      backStack:
        prevId && prevId !== id && !s.deletedIds.has(prevId)
          ? appendHistory(s.backStack, { id: prevId, type: prevType })
          : s.backStack,
      forwardStack: [],
    }));
  },

  async goBack() {
    const state = get();
    if (state.backStack.length === 0) return;
    await state.flushActiveEditor();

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
    set((s) => ({
      activeId: target!.id,
      activeType: nav?.type ?? target!.type,
      saveStatus: 'saved',
      backStack: stack,
      forwardStack:
        s.activeId && !s.deletedIds.has(s.activeId)
          ? appendHistory(s.forwardStack, { id: s.activeId, type: s.activeType })
          : s.forwardStack,
    }));
  },

  async goForward() {
    const state = get();
    if (state.forwardStack.length === 0) return;
    await state.flushActiveEditor();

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
    set((s) => ({
      activeId: target!.id,
      activeType: nav?.type ?? target!.type,
      saveStatus: 'saved',
      forwardStack: stack,
      backStack:
        s.activeId && !s.deletedIds.has(s.activeId)
          ? appendHistory(s.backStack, { id: s.activeId, type: s.activeType })
          : s.backStack,
    }));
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
      return {
        deletedIds: nextDeleted,
        navItems: s.navItems.filter((n) => !removed.has(n.id)),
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
    set((s) => ({
      deletedIds: nextDeleted,
      backStack: s.backStack.filter((h) => h.id !== missingId),
      forwardStack: s.forwardStack.filter((h) => h.id !== missingId),
    }));

    await get().refreshNav();
    const cur = get();
    if (cur.activeId !== missingId) return;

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

    set({
      activeId: fallback?.id ?? null,
      activeType: fallback?.type ?? 'page',
      backStack: remainingBack,
      saveStatus: 'saved',
    });
    const t = getMessages(cur.locale);
    cur.showToast(t.toastPageDeletedRedirect);
  },

  async createPage(parentId = null) {
    const prevId = get().activeId;
    const prevType = get().activeType;
    await get().flushActiveEditor();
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
    set((s) => ({
      activeId: id,
      activeType: 'page',
      saveStatus: 'saved',
      backStack:
        prevId && prevId !== id && !s.deletedIds.has(prevId)
          ? appendHistory(s.backStack, { id: prevId, type: prevType })
          : s.backStack,
      forwardStack: [],
    }));
    return id;
  },

  async createDatabase(parentId = null) {
    const prevId = get().activeId;
    const prevType = get().activeType;
    await get().flushActiveEditor();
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
    set((s) => ({
      activeId: dbId,
      activeType: 'database',
      saveStatus: 'saved',
      backStack:
        prevId && prevId !== dbId && !s.deletedIds.has(prevId)
          ? appendHistory(s.backStack, { id: prevId, type: prevType })
          : s.backStack,
      forwardStack: [],
    }));
    return dbId;
  },

  /**
   * 侧边栏拖拽重排与跨级移动（完整遵守审计 4 条安全边界规则）
   */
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
        if (target.type === 'database') return; // 禁止拖入数据库
        newParentId = target.id;
      } else {
        newParentId = target.nav_parent_id;
      }
    }

    // 计算目标同级列表时，先剔除 dragId，杜绝 rank >= rank 碰撞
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

    // 若同父级且原地未动，直接零写入返回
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

    // 落盘前先 flush 当前编辑器，防止丢字
    await get().flushActiveEditor();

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

    // 若拖出或拖入当前正在编辑页面的 page_id 边界，强制重载编辑器以防旧 Baseline 回写
    const activeId = get().activeId;
    if (activeId && (oldPageId === activeId || newPageId === activeId)) {
      set((s) => ({ pageReloadKey: s.pageReloadKey + 1 }));
    }
  },

  async deleteItem(id) {
    const beforeNav = get().navItems;
    const target = beforeNav.find((n) => n.id === id);
    const subtreeIds = collectSubtreeIds(beforeNav, id);
    const parentId = target?.nav_parent_id ?? null;

    // 仅在当前编辑页不属于待删除子树时才 flush，避免对即将删除的页面回写
    const initialActiveId = get().activeId;
    if (initialActiveId && !subtreeIds.has(initialActiveId)) {
      await get().flushActiveEditor();
    }

    set((s) => {
      const nextDeleted = new Set(s.deletedIds);
      for (const sid of subtreeIds) nextDeleted.add(sid);
      return {
        deletedIds: nextDeleted,
        backStack: s.backStack.filter((h) => !subtreeIds.has(h.id)),
        forwardStack: s.forwardStack.filter((h) => !subtreeIds.has(h.id)),
      };
    });

    await apiClient.applyOps([{ op: 'soft_delete_block', id }]);
    await get().refreshNav();
    await get().refreshTrash();

    const cur = get();
    const activeId = cur.activeId;
    if (activeId && subtreeIds.has(activeId)) {
      const navMap = new Map(cur.navItems.map((n) => [n.id, n]));
      let next: HistoryEntry | null = null;
      let nextBack = [...cur.backStack];

      // 优先回到父页面（删除子页面后体验最自然），其次历史栈最近有效页，最后工作区首项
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

      set({
        activeId: next?.id ?? null,
        activeType: next?.type ?? 'page',
        backStack: nextBack,
        saveStatus: 'saved',
      });
    } else if (activeId && (target?.page_id === activeId || target?.nav_parent_id === activeId)) {
      set((s) => ({ pageReloadKey: s.pageReloadKey + 1 }));
    }
  },

  async restoreItem(id) {
    await apiClient.applyOps([{ op: 'restore_block', id }]);
    await get().refreshNav();
    await get().refreshTrash();
    set((s) => {
      const liveIds = new Set(s.navItems.map((n) => n.id));
      const nextDeleted = new Set(s.deletedIds);
      nextDeleted.delete(id);
      for (const liveId of liveIds) nextDeleted.delete(liveId);
      return {
        deletedIds: nextDeleted,
        pageReloadKey: s.pageReloadKey + 1,
      };
    });
  },

  async updatePageMeta(id, title, icon) {
    set((state) => ({
      navItems: state.navItems.map((n) => (n.id === id ? { ...n, title: title || '无标题', icon } : n)),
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
    // 切换语言前先落盘当前编辑器草稿，避免 BlockNote 重载词典时丢失输入
    await get().flushActiveEditor();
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
      try {
        localStorage.setItem('kerno:aiWorkingDirs', JSON.stringify(next));
      } catch {}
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

  setSaveStatus(status, opCount) {
    set((s) => ({
      saveStatus: status,
      lastOpCount: opCount !== undefined ? opCount : s.lastOpCount,
    }));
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
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    set({ toastMessage: msg });
    toastTimer = window.setTimeout(() => {
      set({ toastMessage: null });
      toastTimer = null;
    }, 4000);
  },

  registerFlushHandler(fn) {
    set({ flushHandler: fn });
  },

  registerEditorActions(actions) {
    set({ editorActions: actions });
  },

  setActiveBreadcrumb(crumb) {
    set({ activeBreadcrumb: crumb });
  },

  async flushActiveEditor() {
    const fn = get().flushHandler;
    if (fn) {
      await fn();
    }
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

    const activeId = state.activeId;
    const t = getMessages(state.locale);
    if (
      activeId &&
      state.activeType === 'page' &&
      (payload.full_reload || payload.affected_page_ids.includes(activeId))
    ) {
      if (state.saveStatus === 'saved') {
        set((s) => ({ pageReloadKey: s.pageReloadKey + 1 }));
        state.showToast(t.toastExternalSync);
      } else {
        state.showToast(t.toastExternalConflict);
      }
    }
  },
}));
