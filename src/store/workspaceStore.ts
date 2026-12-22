import { create } from 'zustand';
import { v7 as uuidv7 } from 'uuid';
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';
import type { ExternalChangePayload, NavItem, TrashItem } from '../../shared/types';
import { apiClient } from '../api/client';
import type { SaveStatus } from '../editor/syncController';
import { getMessages, type Locale } from '../i18n';

export type DropPlacement = 'before' | 'inside' | 'after';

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

interface WorkspaceState {
  navItems: NavItem[];
  activeId: string | null;
  activeType: 'page' | 'database';
  pageReloadKey: number;
  dbVersionMap: Record<string, number>;
  trashItems: TrashItem[];
  searchOpen: boolean;
  trashOpen: boolean;
  settingsOpen: boolean;
  theme: 'light' | 'dark';
  locale: Locale;
  fullWidth: boolean;
  tocOpen: boolean;
  saveStatus: SaveStatus;
  lastOpCount: number;
  toastMessage: string | null;
  flushHandler: (() => Promise<void>) | null;

  init: () => Promise<void>;
  refreshNav: () => Promise<void>;
  refreshTrash: () => Promise<void>;
  selectItem: (id: string, type?: 'page' | 'database') => Promise<void>;
  createPage: (parentId?: string | null) => Promise<string>;
  createDatabase: (parentId?: string | null) => Promise<string>;
  moveNavItem: (dragId: string, targetId: string | null, placement: DropPlacement) => Promise<void>;
  deleteItem: (id: string) => Promise<void>;
  restoreItem: (id: string) => Promise<void>;
  updatePageMeta: (id: string, title: string, icon: string) => Promise<void>;
  setSearchOpen: (open: boolean) => void;
  setTrashOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  toggleTheme: () => void;
  setLocale: (locale: Locale) => Promise<void>;
  toggleFullWidth: () => void;
  toggleToc: () => void;
  setSaveStatus: (status: SaveStatus, opCount?: number) => void;
  bumpDbVersion: (dbId: string) => void;
  showToast: (msg: string) => void;
  registerFlushHandler: (fn: (() => Promise<void>) | null) => void;
  flushActiveEditor: () => Promise<void>;
  handleExternalChange: (payload: ExternalChangePayload) => Promise<void>;
}

let toastTimer: number | null = null;

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  navItems: [],
  activeId: null,
  activeType: 'page',
  pageReloadKey: 0,
  dbVersionMap: {},
  trashItems: [],
  searchOpen: false,
  trashOpen: false,
  settingsOpen: false,
  theme: loadPref<'light' | 'dark'>('kerno:theme', 'light'),
  locale: loadPref<Locale>('kerno:locale', 'zh'),
  fullWidth: loadPref<string>('kerno:fullWidth', '0') === '1',
  tocOpen: loadPref<string>('kerno:tocOpen', '0') === '1',
  saveStatus: 'saved',
  lastOpCount: 0,
  toastMessage: null,
  flushHandler: null,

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
    if (get().activeId === id) return;
    await get().flushActiveEditor();
    const nav = get().navItems.find((n) => n.id === id);
    const resolvedType = explicitType ?? nav?.type ?? 'page';
    set({ activeId: id, activeType: resolvedType, saveStatus: 'saved' });
  },

  async createPage(parentId = null) {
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
        content: { title: t.untitledPage, icon: '📄' },
        plain_text: t.untitledPage,
        mentions: [],
      },
    ]);

    await get().refreshNav();
    set({ activeId: id, activeType: 'page', saveStatus: 'saved' });
    return id;
  },

  async createDatabase(parentId = null) {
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
        content: { title: t.newDatabase, icon: '🗂️' },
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
    set({ activeId: dbId, activeType: 'database', saveStatus: 'saved' });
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
    await get().flushActiveEditor();
    const target = get().navItems.find((n) => n.id === id);
    await apiClient.applyOps([{ op: 'soft_delete_block', id }]);
    await get().refreshNav();
    await get().refreshTrash();
    const activeId = get().activeId;
    if (activeId === id) {
      const next = get().navItems[0] ?? null;
      set({ activeId: next?.id ?? null, activeType: next?.type ?? 'page' });
    } else if (activeId && target?.page_id === activeId) {
      set((s) => ({ pageReloadKey: s.pageReloadKey + 1 }));
    }
  },

  async restoreItem(id) {
    await apiClient.applyOps([{ op: 'restore_block', id }]);
    await get().refreshNav();
    await get().refreshTrash();
    set((s) => ({ pageReloadKey: s.pageReloadKey + 1 }));
  },

  async updatePageMeta(id, title, icon) {
    set((state) => ({
      navItems: state.navItems.map((n) => (n.id === id ? { ...n, title: title || '无标题', icon } : n)),
    }));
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

  setSettingsOpen(open) {
    set({ settingsOpen: open });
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
