import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpDown,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Filter,
  Link2,
  Plus,
  Redo2,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { v7 as uuidv7 } from 'uuid';
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';
import type {
  BoardQueryResult,
  DatabaseView,
  FilterNode,
  HydratedRow,
  MutationOp,
  PropertyDef,
  PropertyValueInput,
  PropType,
  SortRule,
  ViewQueryResult,
} from '../../../shared/types';
import { apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { ICON_SIZE } from '../../styles/tokens';
import { useWorkspaceStore } from '../../store/workspaceStore';
import { KernoSelect } from '../ui/KernoSelect';
import { BlockIcon } from '../icons/BlockIcon';
import { IconPicker } from '../icons/IconPicker';
import { ViewTabsBar } from './ViewTabsBar';
import { FilterBuilder } from './FilterBuilder';
import { PropertySchemaModal } from './PropertySchemaModal';
import { TableView } from './views/TableView';
import { BoardView } from './views/BoardView';
import { buildUtcMonthGrid, CalendarView } from './views/CalendarView';

export type DatabaseHostMode = 'page' | 'inline' | 'linked';

interface DatabaseHostProps {
  dbId: string;
  mode?: DatabaseHostMode;
  paneId?: 'primary' | 'secondary';
  initialViewId?: string | null;
  onActiveViewChange?: (viewId: string) => void;
  onRemoveBlock?: () => void;
}

const EMPTY_COLUMN_WIDTHS: Record<string, number> = {};

function countFilterRules(filter: FilterNode | null | undefined): number {
  if (!filter) return 0;
  if (filter.kind === 'rule') return 1;
  return filter.children.reduce((acc, c) => acc + countFilterRules(c), 0);
}

export function DatabaseHost({
  dbId,
  mode = 'page',
  paneId = 'primary',
  initialViewId = null,
  onActiveViewChange,
  onRemoveBlock,
}: DatabaseHostProps) {
  const focusedPane = useWorkspaceStore((s) => s.focusedPane);
  const isFocusedPane = focusedPane === paneId;
  const selectItem = useWorkspaceStore((s) => s.selectItem);
  const deleteItem = useWorkspaceStore((s) => s.deleteItem);
  const showToast = useWorkspaceStore((s) => s.showToast);
  const updatePageMeta = useWorkspaceStore((s) => s.updatePageMeta);
  const registerFlushHandler = useWorkspaceStore((s) => s.registerFlushHandler);
  const registerEditorActions = useWorkspaceStore((s) => s.registerEditorActions);
  const bumpDbVersion = useWorkspaceStore((s) => s.bumpDbVersion);
  const dbVersion = useWorkspaceStore((s) => s.dbVersionMap[dbId] ?? 0);
  const { locale, t } = useI18n();

  const [tableData, setTableData] = useState<ViewQueryResult | null>(null);
  const [boardData, setBoardData] = useState<BoardQueryResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);

  const [activeViewId, setActiveViewId] = useState<string>(initialViewId ?? '');
  const [views, setViews] = useState<DatabaseView[]>([]);
  const [propertyDefs, setPropertyDefs] = useState<PropertyDef[]>([]);
  const [dbTitle, setDbTitle] = useState('');
  const [dbIcon, setDbIcon] = useState('icon:database:blue');
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const dbIconBtnRef = useRef<HTMLButtonElement | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  // 当前视图投影状态（持久化到 database_views.config）
  const [filterOpen, setFilterOpen] = useState(false);
  const [undoStack, setUndoStack] = useState<Array<{ txId: string; ops: MutationOp[] }>>([]);
  const [redoStack, setRedoStack] = useState<MutationOp[][]>([]);
  const undoStackRef = useRef<Array<{ txId: string; ops: MutationOp[] }>>([]);
  const redoStackRef = useRef<MutationOp[][]>([]);
  const historyBusyRef = useRef(false);
  const [schemaModal, setSchemaModal] = useState<{
    open: boolean;
    editing: PropertyDef | null;
    initialRank?: string;
  }>({
    open: false,
    editing: null,
  });

  // 日历月份状态（UTC）
  const nowUtc = new Date();
  const [calYear, setCalYear] = useState(nowUtc.getUTCFullYear());
  const [calMonth, setCalMonth] = useState(nowUtc.getUTCMonth());

  // 视图配置防抖落盘：按闭包捕获的 viewSnapshot 写入，防切换 Tab 串写；
  // 同时记录 pending / inFlight 快照，防止 1ms 返回的 fetchData 用旧数据库视图覆盖刚点的排序/筛选状态（“点两次才生效”Bug）
  const pendingViewSaveRef = useRef<{ timer: number; snapshot: DatabaseView } | null>(null);
  const inFlightViewSaveRef = useRef<DatabaseView | null>(null);

  const mergeServerViews = useCallback((serverViews: DatabaseView[]) => {
    const localOverride = pendingViewSaveRef.current?.snapshot ?? inFlightViewSaveRef.current;
    if (!localOverride) return serverViews;
    return serverViews.map((v) => (v.id === localOverride.id ? localOverride : v));
  }, []);

  const persistViewSnapshot = useCallback(async (v: DatabaseView) => {
    inFlightViewSaveRef.current = v;
    try {
      await apiClient.applyOps(
        [
          {
            op: 'upsert_view',
            id: v.id,
            db_id: v.db_id,
            name: v.name,
            view_type: v.view_type,
            config: v.config,
            rank: v.rank,
          },
        ],
        false,
      );
    } finally {
      if (inFlightViewSaveRef.current === v) {
        inFlightViewSaveRef.current = null;
      }
    }
  }, []);

  const flushPendingViewSave = useCallback(async () => {
    const pending = pendingViewSaveRef.current;
    if (!pending) return;
    window.clearTimeout(pending.timer);
    pendingViewSaveRef.current = null;
    await persistViewSnapshot(pending.snapshot);
  }, [persistViewSnapshot]);

  const scheduleSaveView = useCallback(
    (snapshot: DatabaseView) => {
      if (pendingViewSaveRef.current) {
        window.clearTimeout(pendingViewSaveRef.current.timer);
      }
      const timer = window.setTimeout(() => {
        pendingViewSaveRef.current = null;
        void persistViewSnapshot(snapshot);
      }, 250);
      pendingViewSaveRef.current = { timer, snapshot };
    },
    [persistViewSnapshot],
  );

  useEffect(() => {
    return () => {
      void flushPendingViewSave();
    };
  }, [flushPendingViewSave]);

  const activeView = views.find((v) => v.id === activeViewId) ?? views[0] ?? null;
  const activeViewType = activeView?.view_type ?? 'table';
  const filterKey = JSON.stringify(activeView?.config.filter ?? null);
  const sortsKey = JSON.stringify(activeView?.config.sorts ?? []);
  const activeFilter = useMemo<FilterNode | null>(
    () => JSON.parse(filterKey) as FilterNode | null,
    [filterKey],
  );
  const activeSorts = useMemo<SortRule[]>(
    () => JSON.parse(sortsKey) as SortRule[],
    [sortsKey],
  );

  const selectProps = propertyDefs.filter((p) => p.prop_type === 'select');
  const dateProps = propertyDefs.filter((p) => p.prop_type === 'date');
  const resolvedGroupPropId =
    activeView?.config.group_by && selectProps.some((p) => p.id === activeView.config.group_by)
      ? activeView.config.group_by
      : (selectProps[0]?.id ?? '');
  const resolvedDatePropId =
    activeView?.config.date_prop_id && dateProps.some((p) => p.id === activeView.config.date_prop_id)
      ? activeView.config.date_prop_id
      : (dateProps[0]?.id ?? '');

  const [tableLimit, setTableLimit] = useState(100);
  const [boardPerColLimit, setBoardPerColLimit] = useState(30);
  const [calendarLimit, setCalendarLimit] = useState(300);
  const [loadingMore, setLoadingMore] = useState(false);
  const [autoFocusRowId, setAutoFocusRowId] = useState<string | null>(null);

  // 切换数据库或视图时重置分页上限
  useEffect(() => {
    setTableLimit(100);
    setBoardPerColLimit(30);
    setCalendarLimit(300);
  }, [dbId, activeViewId]);

  /** 拉取当前视图数据（按原始字符串 key 稳定依赖，彻底杜绝 setViews 触发无限重查抖动） */
  const fetchData = useCallback(
    async (retryCount = 0) => {
      try {
        setNotFound(false);

        const curViewType = activeViewType;

        if (curViewType === 'board' && resolvedGroupPropId) {
          const res = await apiClient.queryBoardView({
            db_id: dbId,
            group_prop_id: resolvedGroupPropId,
            filter: activeFilter,
            sorts: activeSorts,
            per_column_limit: boardPerColLimit,
          });
          setBoardData(res);
          setTableData(null);
          setViews(mergeServerViews(res.views));
          setPropertyDefs(res.property_defs);
          setDbTitle(String((res.db.content as { title?: string }).title || res.db.plain_text || ''));
          setDbIcon(String((res.db.content as { icon?: string }).icon || 'icon:database:blue'));
          if (!activeViewId && res.views[0]) setActiveViewId(res.views[0].id);
          setLoading(false);
          setLoadingMore(false);
          return;
        }

        // Calendar 视图自动拼合 DateOverlap 区间条件
        let effectiveFilter = activeFilter;
        if (curViewType === 'calendar' && resolvedDatePropId) {
          const { gridStartMs, gridEndMs } = buildUtcMonthGrid(calYear, calMonth);
          const rangeRule: FilterNode = {
            kind: 'rule',
            rule: {
              prop_id: resolvedDatePropId,
              op: 'date_overlap',
              value: { start: gridStartMs, end: gridEndMs },
            },
          };
          effectiveFilter = activeFilter
            ? { kind: 'group', op: 'and', children: [activeFilter, rangeRule] }
            : rangeRule;
        }

        const res = await apiClient.queryDatabaseView({
          db_id: dbId,
          filter: effectiveFilter,
          sorts: activeSorts,
          limit: curViewType === 'calendar' ? calendarLimit : tableLimit,
          offset: 0,
        });

        setTableData(res);
        setBoardData(null);
        setViews(mergeServerViews(res.views));
        setPropertyDefs(res.property_defs);
        setDbTitle(String((res.db.content as { title?: string }).title || res.db.plain_text || ''));
        setDbIcon(String((res.db.content as { icon?: string }).icon || '🗂️'));

        if ((!activeViewId || !res.views.some((v) => v.id === activeViewId)) && res.views[0]) {
          setActiveViewId(res.views[0].id);
        }
        setLoading(false);
        setLoadingMore(false);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('Database not found') && retryCount < 4) {
          window.setTimeout(() => void fetchData(retryCount + 1), 180);
          return;
        }
        if (msg.includes('Database not found')) {
          setNotFound(true);
        }
        setLoading(false);
        setLoadingMore(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      dbId,
      activeViewType,
      filterKey,
      sortsKey,
      resolvedGroupPropId,
      resolvedDatePropId,
      calYear,
      calMonth,
      mergeServerViews,
      tableLimit,
      boardPerColLimit,
      calendarLimit,
    ],
  );

  useEffect(() => {
    void fetchData(0);
  }, [fetchData, dbVersion]);

  const mutateDb = async (ops: MutationOp[], pushUndo = true) => {
    const res = await apiClient.applyOps(ops, pushUndo);
    if (pushUndo) {
      const nextUndo = [...undoStackRef.current.slice(-29), { txId: res.tx_id, ops }];
      undoStackRef.current = nextUndo;
      redoStackRef.current = [];
      setUndoStack(nextUndo);
      setRedoStack([]);
    }
    bumpDbVersion(dbId);
  };

  const handleUndo = useCallback(async () => {
    if (historyBusyRef.current) return;
    const last = undoStackRef.current[undoStackRef.current.length - 1];
    if (!last) return;
    historyBusyRef.current = true;
    try {
      await apiClient.undoTx(last.txId);
      const nextUndo = undoStackRef.current.slice(0, -1);
      const nextRedo = [...redoStackRef.current.slice(-29), last.ops];
      undoStackRef.current = nextUndo;
      redoStackRef.current = nextRedo;
      setUndoStack(nextUndo);
      setRedoStack(nextRedo);
      bumpDbVersion(dbId);
    } finally {
      historyBusyRef.current = false;
    }
  }, [bumpDbVersion, dbId]);

  const handleRedo = useCallback(async () => {
    if (historyBusyRef.current) return;
    const ops = redoStackRef.current[redoStackRef.current.length - 1];
    if (!ops) return;
    historyBusyRef.current = true;
    try {
      const res = await apiClient.applyOps(ops, true);
      const nextRedo = redoStackRef.current.slice(0, -1);
      const nextUndo = [...undoStackRef.current.slice(-29), { txId: res.tx_id, ops }];
      redoStackRef.current = nextRedo;
      undoStackRef.current = nextUndo;
      setRedoStack(nextRedo);
      setUndoStack(nextUndo);
      bumpDbVersion(dbId);
    } finally {
      historyBusyRef.current = false;
    }
  }, [bumpDbVersion, dbId]);

  // 全页数据库挂载时，向顶栏注册统一的撤销 / 重做 / 立即保存能力（与 Page 页面保持一致）
  const isEmbedded = mode === 'inline' || mode === 'linked';

  useEffect(() => {
    if (isEmbedded || !isFocusedPane) return;
    registerEditorActions({
      undo: () => void handleUndo(),
      redo: () => void handleRedo(),
      canUndo: undoStack.length > 0,
      canRedo: redoStack.length > 0,
    });
  }, [
    isEmbedded,
    isFocusedPane,
    undoStack.length,
    redoStack.length,
    handleUndo,
    handleRedo,
    registerEditorActions,
  ]);

  useEffect(() => {
    if (isEmbedded) return;
    registerFlushHandler(async () => {
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement) {
        activeEl.blur();
        await new Promise((r) => window.setTimeout(r, 30));
      }
      await flushPendingViewSave();
    }, paneId);
    return () => {
      registerFlushHandler(null, paneId);
      if (isFocusedPane) {
        registerEditorActions(null);
      }
    };
  }, [
    isEmbedded,
    isFocusedPane,
    paneId,
    flushPendingViewSave,
    registerFlushHandler,
    registerEditorActions,
  ]);

  const updateActiveViewConfig = (patch: Partial<DatabaseView['config']>) => {
    if (!activeView) return;
    const updated: DatabaseView = {
      ...activeView,
      config: { ...activeView.config, ...patch },
    };
    setViews((prev) => prev.map((v) => (v.id === updated.id ? updated : v)));
    scheduleSaveView(updated);
  };

  const handleSelectView = async (viewId: string) => {
    if (viewId === activeViewId) return;
    await flushPendingViewSave();
    setActiveViewId(viewId);
    onActiveViewChange?.(viewId);
  };

  const handleCreateView = async (viewType: 'table' | 'board' | 'calendar') => {
    await flushPendingViewSave();
    const sorted = [...views].sort((a, b) => (a.rank < b.rank ? -1 : 1));
    const lastRank = sorted.length > 0 ? sorted[sorted.length - 1].rank : null;
    const newId = uuidv7();
    const labelMap = {
      table: t.defaultTableView,
      board: t.defaultBoardView,
      calendar: t.defaultCalendarView,
    };
    const config: Record<string, unknown> = { sorts: [] };
    if (viewType === 'board' && selectProps[0]) config.group_by = selectProps[0].id;
    if (viewType === 'calendar' && dateProps[0]) config.date_prop_id = dateProps[0].id;

    await apiClient.applyOps(
      [
        {
          op: 'upsert_view',
          id: newId,
          db_id: dbId,
          name: labelMap[viewType],
          view_type: viewType,
          config,
          rank: generateKeyBetween(lastRank, null),
        },
      ],
      false,
    );
    setActiveViewId(newId);
    onActiveViewChange?.(newId);
    bumpDbVersion(dbId);
  };

  const handleRenameView = async (view: DatabaseView, newName: string) => {
    const updated = { ...view, name: newName };
    setViews((prev) => prev.map((v) => (v.id === view.id ? updated : v)));
    await apiClient.applyOps(
      [
        {
          op: 'upsert_view',
          id: view.id,
          db_id: view.db_id,
          name: newName,
          view_type: view.view_type,
          config: view.config,
          rank: view.rank,
        },
      ],
      false,
    );
  };

  const handleDeleteView = async (viewId: string) => {
    if (views.length <= 1) return;
    await flushPendingViewSave();
    await apiClient.applyOps([{ op: 'delete_view', id: viewId }], false);
    const remaining = views.filter((v) => v.id !== viewId);
    if (remaining[0]) {
      setActiveViewId(remaining[0].id);
      onActiveViewChange?.(remaining[0].id);
    }
    bumpDbVersion(dbId);
  };

  const handleAddRow = async (initialProp?: { prop_id: string; value: PropertyValueInput }, rank?: string) => {
    const existingRanks = (tableData?.rows ?? []).map((r) => r.block.rank).sort();
    const finalRank =
      rank ?? generateKeyBetween(existingRanks.length > 0 ? existingRanks[existingRanks.length - 1] : null, null);
    const rowId = uuidv7();
    const ops: MutationOp[] = [
      {
        op: 'upsert_block',
        id: rowId,
        parent_id: dbId,
        page_id: dbId,
        type: 'page',
        rank: finalRank,
        content: { title: t.defaultNewRow, icon: 'icon:file-text' },
        plain_text: t.defaultNewRow,
        mentions: [],
      },
    ];
    if (initialProp) {
      ops.push({
        op: 'set_property_value',
        block_id: rowId,
        db_id: dbId,
        prop_id: initialProp.prop_id,
        value: initialProp.value,
      });
    }
    setAutoFocusRowId(rowId);
    await mutateDb(ops, true);
    return rowId;
  };

  const handleDuplicateRows = async (targetRows: HydratedRow[]) => {
    if (targetRows.length === 0) return;
    const allRows = tableData?.rows ?? [];
    const ops: MutationOp[] = [];

    let ranks: string[];
    if (targetRows.length === 1 && activeSorts.length === 0) {
      const idx = allRows.findIndex((r) => r.block.id === targetRows[0].block.id);
      const curRank = targetRows[0].block.rank;
      const nextRank = idx >= 0 ? (allRows[idx + 1]?.block.rank ?? null) : null;
      let r: string;
      try {
        r = nextRank && curRank < nextRank
          ? generateKeyBetween(curRank, nextRank)
          : generateKeyBetween(allRows[allRows.length - 1]?.block.rank ?? null, null);
      } catch {
        r = generateKeyBetween(allRows[allRows.length - 1]?.block.rank ?? null, null);
      }
      ranks = [r];
    } else {
      const sortedRanks = allRows.map((r) => r.block.rank).sort();
      const lastRank = sortedRanks.length > 0 ? sortedRanks[sortedRanks.length - 1] : null;
      ranks = generateNKeysBetween(lastRank, null, targetRows.length);
    }

    targetRows.forEach((orig, idx) => {
      const newId = uuidv7();
      const title = String((orig.block.content as { title?: string }).title || orig.block.plain_text || t.untitled);
      const icon = String((orig.block.content as { icon?: string }).icon || 'icon:file-text');
      ops.push({
        op: 'upsert_block',
        id: newId,
        parent_id: dbId,
        page_id: dbId,
        type: 'page',
        rank: ranks[idx],
        content: { ...orig.block.content, title, icon },
        plain_text: title,
        mentions: [],
      });

      for (const prop of propertyDefs) {
        const cell = orig.properties[prop.id];
        if (!cell) continue;
        if (prop.prop_type === 'relation') {
          if (cell.relations.length > 0) {
            const relRanks = generateNKeysBetween(null, null, cell.relations.length);
            ops.push({
              op: 'set_relation_links',
              source_id: newId,
              prop_id: prop.id,
              targets: cell.relations.map((rel, i) => ({ target_id: rel.target_id, rank: relRanks[i] })),
            });
          }
        } else if (prop.prop_type === 'multi_select') {
          if (cell.multi.length > 0) {
            ops.push({
              op: 'set_property_value',
              block_id: newId,
              db_id: dbId,
              prop_id: prop.id,
              value: { kind: 'multi_select', val: cell.multi },
            });
          }
        } else if (prop.prop_type === 'date') {
          if (cell.num !== null && cell.num !== undefined) {
            ops.push({
              op: 'set_property_value',
              block_id: newId,
              db_id: dbId,
              prop_id: prop.id,
              value: { kind: 'date', val: { start_ms: cell.num, end_ms: cell.date_end ?? cell.num } },
            });
          }
        } else if (prop.prop_type === 'checkbox') {
          if (cell.num === 1) {
            ops.push({
              op: 'set_property_value',
              block_id: newId,
              db_id: dbId,
              prop_id: prop.id,
              value: { kind: 'checkbox', val: true },
            });
          }
        } else if (prop.prop_type === 'number') {
          if (cell.num !== null && cell.num !== undefined) {
            ops.push({
              op: 'set_property_value',
              block_id: newId,
              db_id: dbId,
              prop_id: prop.id,
              value: { kind: 'number', val: cell.num },
            });
          }
        } else if (cell.text) {
          ops.push({
            op: 'set_property_value',
            block_id: newId,
            db_id: dbId,
            prop_id: prop.id,
            value: { kind: 'text', val: cell.text },
          });
        }
      }
    });

    await mutateDb(ops, true);
  };

  const handleDeleteRows = async (ids: string[]) => {
    if (ids.length === 0) return;
    await mutateDb(
      ids.map((id) => ({ op: 'soft_delete_block' as const, id })),
      true,
    );
  };

  const handleSaveProperty = async (prop: {
    id: string;
    name: string;
    prop_type: PropType;
    config: Record<string, unknown>;
    rank: string;
  }) => {
    await mutateDb(
      [
        {
          op: 'upsert_property_def',
          id: prop.id,
          db_id: dbId,
          name: prop.name,
          prop_type: prop.prop_type,
          config: prop.config,
          rank: prop.rank,
        },
      ],
      false,
    );
  };

  const handleDeleteProperty = async (propId: string) => {
    // 删列级联清除该列数据，不可撤销，故 pushUndo = false
    await mutateDb([{ op: 'delete_property_def', id: propId }], false);
  };

  const handleQuickCreateSelectProp = async () => {
    const propId = `p_${uuidv7()}`;
    const lastRank = propertyDefs.length > 0 ? propertyDefs[propertyDefs.length - 1].rank : null;
    await handleSaveProperty({
      id: propId,
      name: t.defaultPropStatus,
      prop_type: 'select',
      config: {
        options: [
          { id: `opt_${uuidv7().slice(-8)}`, label: t.defaultOptTodo, color: '#e5e7eb' },
          { id: `opt_${uuidv7().slice(-8)}`, label: t.defaultOptDoing, color: '#dbeafe' },
          { id: `opt_${uuidv7().slice(-8)}`, label: t.defaultOptDone, color: '#dcfce7' },
        ],
      },
      rank: generateKeyBetween(lastRank, null),
    });
    updateActiveViewConfig({ group_by: propId });
  };

  const handleQuickCreateDateProp = async () => {
    const propId = `p_${uuidv7()}`;
    const lastRank = propertyDefs.length > 0 ? propertyDefs[propertyDefs.length - 1].rank : null;
    await handleSaveProperty({
      id: propId,
      name: t.defaultPropDate,
      prop_type: 'date',
      config: {},
      rank: generateKeyBetween(lastRank, null),
    });
    updateActiveViewConfig({ date_prop_id: propId });
  };

  if (notFound) {
    return (
      <div className="db-inline-missing" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <span>⚠️ {t.dbDeleted}</span>
        {onRemoveBlock && (
          <button type="button" className="subtle-btn danger-text-btn" onClick={onRemoveBlock}>
            <Trash2 size={12} /> {t.dbRemoveMissing}
          </button>
        )}
      </div>
    );
  }

  if (loading && !tableData && !boardData) {
    return <div className="db-loading-box">{t.dbLoading}</div>;
  }

  const dbBlock = tableData?.db ?? boardData?.db;
  const filterRuleCount = countFilterRules(activeFilter);

  const body = (
    <div className={isEmbedded ? 'db-embedded-shell' : 'db-container'}>
      {/* 头部标题区 */}
      {isEmbedded ? (
        <div className="db-embedded-header">
          <button
            type="button"
            className="db-collapse-btn"
            onClick={() => setCollapsed((v) => !v)}
            title={collapsed ? t.dbExpand : t.dbCollapse}
          >
            {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          </button>
          <button
            ref={dbIconBtnRef}
            type="button"
            className="db-embedded-icon-btn"
            disabled={mode === 'linked'}
            title={mode === 'linked' ? undefined : t.changeIcon}
            onClick={() => {
              if (mode !== 'linked') setIconPickerOpen((v) => !v);
            }}
          >
            <BlockIcon icon={dbIcon} fallback="database" size={16} />
          </button>
          {mode === 'linked' && (
            <span className="linked-view-tag" title={t.dbLinkedTooltip}>
              <Link2 size={11} /> {t.dbLinkedBadge}
            </span>
          )}
          <input
            className="db-embedded-title"
            value={dbTitle}
            readOnly={mode === 'linked'}
            onChange={(e) => {
              const v = e.target.value;
              setDbTitle(v);
              void updatePageMeta(dbId, v, dbIcon);
            }}
            onBlur={() => {
              if (!dbBlock || mode === 'linked') return;
              void apiClient.applyOps(
                [
                  {
                    op: 'upsert_block',
                    id: dbBlock.id,
                    parent_id: dbBlock.parent_id,
                    page_id: dbBlock.page_id,
                    type: 'database',
                    rank: dbBlock.rank,
                    content: { ...dbBlock.content, title: dbTitle || t.untitledDb },
                    plain_text: dbTitle || t.untitledDb,
                    mentions: [],
                  },
                ],
                false,
              );
            }}
          />
          <button
            type="button"
            className="ghost-btn"
            title={t.dbOpenFullTooltip}
            onClick={() => void selectItem(dbId, 'database')}
          >
            <ExternalLink size={ICON_SIZE.sm} /> {t.dbOpenFull}
          </button>
          {onRemoveBlock && (
            <button
              type="button"
              className="ghost-btn danger-text-btn"
              title={mode === 'linked' ? t.dbRemoveLinkedTooltip : t.dbDeleteInlineTooltip}
              onClick={() => {
                onRemoveBlock();
                showToast(mode === 'linked' ? t.toastLinkedViewRemoved : t.toastMovedToTrash);
              }}
            >
              {mode === 'linked' ? <X size={ICON_SIZE.sm} /> : <Trash2 size={ICON_SIZE.sm} />}
              {mode === 'linked' ? t.dbRemoveLinked : t.dbDeleteInline}
            </button>
          )}
        </div>
      ) : (
        <div className="page-header" style={{ marginBottom: 12 }}>
          <div className="db-title-row">
            <button
              ref={dbIconBtnRef}
              type="button"
              className="page-icon-btn"
              title={t.changeIcon}
              aria-label={t.changeIcon}
              onClick={() => setIconPickerOpen((v) => !v)}
            >
              <BlockIcon icon={dbIcon} fallback="database" size={24} badge />
            </button>
            <input
              className="page-title-input"
              value={dbTitle}
              onChange={(e) => {
                const v = e.target.value;
                setDbTitle(v);
                void updatePageMeta(dbId, v, dbIcon);
              }}
              onBlur={() => {
                if (!dbBlock) return;
                void apiClient.applyOps(
                  [
                    {
                      op: 'upsert_block',
                      id: dbBlock.id,
                      parent_id: dbBlock.parent_id,
                      page_id: dbBlock.page_id,
                      type: 'database',
                      rank: dbBlock.rank,
                      content: { ...dbBlock.content, title: dbTitle || t.untitledDb },
                      plain_text: dbTitle || t.untitledDb,
                      mentions: [],
                    },
                  ],
                  false,
                );
              }}
            />
            <button
              type="button"
              className="ghost-btn danger-text-btn"
              title={t.dbDeleteInlineTooltip}
              onClick={() => {
                void deleteItem(dbId);
                showToast(t.toastMovedToTrash);
              }}
            >
              <Trash2 size={ICON_SIZE.sm} /> {t.dbDeleteInline}
            </button>
          </div>
        </div>
      )}

      {!collapsed && (
        <>
          {/* 多视图 Tab + 工具栏 */}
          <div className="db-controls-bar">
            <ViewTabsBar
              views={views}
              activeViewId={activeView?.id ?? ''}
              onSelect={(id) => void handleSelectView(id)}
              onCreate={handleCreateView}
              onRename={handleRenameView}
              onDelete={handleDeleteView}
            />

            <div className="db-toolbar-right">
              {/* Board 分组列选择 / Calendar 日期列选择 */}
              {activeView?.view_type === 'board' && selectProps.length > 1 && (
                <KernoSelect
                  variant="inline"
                  className="db-select-filter"
                  title={t.dbGroupByTitle}
                  value={resolvedGroupPropId}
                  options={selectProps.map((p) => ({ value: p.id, label: t.dbGroupByOpt(p.name) }))}
                  onChange={(v) => updateActiveViewConfig({ group_by: v })}
                />
              )}

              {activeView?.view_type === 'calendar' && dateProps.length > 1 && (
                <KernoSelect
                  variant="inline"
                  className="db-select-filter"
                  title={t.dbDateFieldTitle}
                  value={resolvedDatePropId}
                  options={dateProps.map((p) => ({ value: p.id, label: t.dbDateFieldOpt(p.name) }))}
                  onChange={(v) => updateActiveViewConfig({ date_prop_id: v })}
                />
              )}

              <button
                type="button"
                className={`ghost-btn ${filterOpen || filterRuleCount > 0 ? 'is-active' : ''}`}
                onClick={() => setFilterOpen((v) => !v)}
              >
                <Filter size={ICON_SIZE.sm} />
                <span>{t.dbFilter}</span>
                {filterRuleCount > 0 && <span className="btn-count-badge">{filterRuleCount}</span>}
              </button>

              {activeSorts.length > 0 && (
                <button
                  type="button"
                  className="ghost-btn is-active"
                  title={t.dbClearSortTooltip}
                  onClick={() => updateActiveViewConfig({ sorts: [] })}
                >
                  <ArrowUpDown size={ICON_SIZE.sm} />
                  <span>{t.dbClearSort}</span>
                  <X size={ICON_SIZE.xs} className="btn-clear-x" />
                </button>
              )}

              {isEmbedded && undoStack.length > 0 && (
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() => void handleUndo()}
                  title={t.dbUndoTooltip}
                >
                  <Undo2 size={ICON_SIZE.sm} />
                  <span>{t.dbUndoShort}</span>
                  <span className="btn-count-badge">{undoStack.length}</span>
                </button>
              )}

              {isEmbedded && redoStack.length > 0 && (
                <button
                  type="button"
                  className="ghost-btn icon-btn square"
                  onClick={() => void handleRedo()}
                  title={t.editorRedo}
                  aria-label={t.editorRedo}
                >
                  <Redo2 size={ICON_SIZE.sm} />
                </button>
              )}

              <button
                type="button"
                className="ghost-btn"
                onClick={() => setSchemaModal({ open: true, editing: null })}
              >
                <Plus size={ICON_SIZE.sm} />
                <span>{t.dbAddCol}</span>
              </button>

              <span className="toolbar-divider" aria-hidden="true" />

              <button type="button" className="primary-btn" onClick={() => void handleAddRow()}>
                <Plus size={ICON_SIZE.sm} />
                <span>{t.dbNewRow}</span>
              </button>
            </div>
          </div>

          {/* 可视化多条件筛选栏 */}
          {filterOpen && (
            <FilterBuilder
              propertyDefs={propertyDefs}
              filter={activeFilter}
              onChange={(nextFilter) => updateActiveViewConfig({ filter: nextFilter })}
            />
          )}

          {/* 视图内容投影区 */}
          {activeView?.view_type === 'board' ? (
            !resolvedGroupPropId ? (
              <div className="view-empty-guide">
                <p>{t.dbBoardNeedSelect}</p>
                <button
                  type="button"
                  className="primary-btn"
                  onClick={() => void handleQuickCreateSelectProp()}
                >
                  <Plus size={14} /> {t.dbBoardCreateSelect}
                </button>
              </div>
            ) : (
              <BoardView
                columns={boardData?.columns ?? []}
                propertyDefs={propertyDefs}
                groupPropId={resolvedGroupPropId}
                sorts={activeSorts}
                onMoveCard={async (blockId, targetOptionId, newRank) => {
                  const ops: MutationOp[] = [
                    {
                      op: 'set_property_value',
                      block_id: blockId,
                      db_id: dbId,
                      prop_id: resolvedGroupPropId,
                      value: targetOptionId
                        ? { kind: 'text', val: targetOptionId }
                        : { kind: 'empty' },
                    },
                  ];
                  if (newRank) {
                    ops.push({
                      op: 'move_block',
                      id: blockId,
                      new_parent_id: dbId,
                      new_page_id: dbId,
                      new_rank: newRank,
                    });
                  }
                  await mutateDb(ops, true);
                }}
                onAddCardInColumn={async (targetOptionId, rank) => {
                  await handleAddRow(
                    targetOptionId
                      ? {
                          prop_id: resolvedGroupPropId,
                          value: { kind: 'text', val: targetOptionId },
                        }
                      : undefined,
                    rank,
                  );
                }}
                onDeleteRow={(id) => void mutateDb([{ op: 'soft_delete_block', id }], true)}
              />
            )
          ) : activeView?.view_type === 'calendar' ? (
            !resolvedDatePropId ? (
              <div className="view-empty-guide">
                <p>{t.dbCalendarNeedDate}</p>
                <button
                  type="button"
                  className="primary-btn"
                  onClick={() => void handleQuickCreateDateProp()}
                >
                  <Plus size={14} /> {t.dbCalendarCreateDate}
                </button>
              </div>
            ) : (
              <CalendarView
                year={calYear}
                monthIndex={calMonth}
                datePropId={resolvedDatePropId}
                rows={tableData?.rows ?? []}
                onChangeMonth={(y, m) => {
                  setCalYear(y);
                  setCalMonth(m);
                }}
                onAddEventOnDate={async (utcMs) => {
                  await handleAddRow({
                    prop_id: resolvedDatePropId,
                    value: { kind: 'date', val: { start_ms: utcMs, end_ms: utcMs } },
                  });
                }}
              />
            )
          ) : (
            <TableView
              propertyDefs={propertyDefs}
              rows={tableData?.rows ?? []}
              sorts={activeSorts}
              columnWidths={activeView?.config.column_widths ?? EMPTY_COLUMN_WIDTHS}
              autoFocusRowId={autoFocusRowId}
              onAutoFocusHandled={() => setAutoFocusRowId(null)}
              onUpdateColumnWidths={(column_widths) => updateActiveViewConfig({ column_widths })}
              onSetSort={(propId, dir) =>
                updateActiveViewConfig({ sorts: dir ? [{ prop_id: propId, dir }] : [] })
              }
              onInsertRow={(rank) => void handleAddRow(undefined, rank)}
              onDuplicateRows={(targetRows) => void handleDuplicateRows(targetRows)}
              onUpdateRowTitle={(row: HydratedRow, newTitle: string) =>
                void mutateDb(
                  [
                    {
                      op: 'upsert_block',
                      id: row.block.id,
                      parent_id: row.block.parent_id,
                      page_id: row.block.page_id,
                      type: 'page',
                      rank: row.block.rank,
                      content: { ...row.block.content, title: newTitle },
                      plain_text: newTitle,
                      mentions: [],
                    },
                  ],
                  true,
                )
              }
              onUpdateCell={(blockId, propId, val) =>
                void mutateDb(
                  [{ op: 'set_property_value', block_id: blockId, db_id: dbId, prop_id: propId, value: val }],
                  true,
                )
              }
              onBatchUpdateCells={(blockIds, propId, val) =>
                void mutateDb(
                  blockIds.map((block_id) => ({
                    op: 'set_property_value' as const,
                    block_id,
                    db_id: dbId,
                    prop_id: propId,
                    value: val,
                  })),
                  true,
                )
              }
              onUpdateRelations={(blockId, propId, targets) =>
                void mutateDb(
                  [{ op: 'set_relation_links', source_id: blockId, prop_id: propId, targets }],
                  true,
                )
              }
              onDeleteRows={(ids) => void handleDeleteRows(ids)}
              onAddProperty={(initialRank) => setSchemaModal({ open: true, editing: null, initialRank })}
              onEditProperty={(prop) => setSchemaModal({ open: true, editing: prop })}
              onDeleteProperty={(propId) => void handleDeleteProperty(propId)}
            />
          )}

          {activeViewType === 'board' &&
            boardData &&
            boardData.columns.some((c) => c.rows.length < c.total) && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 10,
                  padding: '10px 0 4px',
                  fontSize: 12,
                  color: 'var(--text-muted)',
                }}
              >
                <span>
                  {locale === 'zh'
                    ? `每列当前最多显示 ${boardPerColLimit} 条`
                    : `Showing up to ${boardPerColLimit} cards per column`}
                </span>
                <button
                  type="button"
                  className="subtle-btn"
                  disabled={loadingMore}
                  onClick={() => {
                    setLoadingMore(true);
                    setBoardPerColLimit((n) => n + 30);
                  }}
                >
                  {loadingMore
                    ? locale === 'zh'
                      ? '加载中…'
                      : 'Loading…'
                    : locale === 'zh'
                      ? '加载更多'
                      : 'Load more'}
                </button>
              </div>
            )}

          {activeViewType !== 'board' &&
            tableData &&
            tableData.rows.length < tableData.total && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 10,
                  padding: '10px 0 4px',
                  fontSize: 12,
                  color: 'var(--text-muted)',
                }}
              >
                <span>
                  {locale === 'zh'
                    ? `已加载 ${tableData.rows.length} / ${tableData.total} 条`
                    : `Showing ${tableData.rows.length} of ${tableData.total}`}
                </span>
                <button
                  type="button"
                  className="subtle-btn"
                  disabled={loadingMore}
                  onClick={() => {
                    setLoadingMore(true);
                    if (activeViewType === 'calendar') {
                      setCalendarLimit((n) => n + 300);
                    } else {
                      setTableLimit((n) => n + 100);
                    }
                  }}
                >
                  {loadingMore
                    ? locale === 'zh'
                      ? '加载中…'
                      : 'Loading…'
                    : locale === 'zh'
                      ? '加载更多'
                      : 'Load more'}
                </button>
              </div>
            )}
        </>
      )}

      <IconPicker
        open={iconPickerOpen}
        anchorEl={dbIconBtnRef.current}
        value={dbIcon}
        fallback="database"
        onSelect={(nextIcon) => {
          setDbIcon(nextIcon);
          void updatePageMeta(dbId, dbTitle || t.untitledDb, nextIcon);
          if (!dbBlock || mode === 'linked') return;
          void apiClient.applyOps(
            [
              {
                op: 'upsert_block',
                id: dbBlock.id,
                parent_id: dbBlock.parent_id,
                page_id: dbBlock.page_id,
                type: 'database',
                rank: dbBlock.rank,
                content: { ...dbBlock.content, title: dbTitle || t.untitledDb, icon: nextIcon },
                plain_text: dbTitle || t.untitledDb,
                mentions: [],
              },
            ],
            false,
          );
        }}
        onClose={() => setIconPickerOpen(false)}
      />

      {schemaModal.open && (
        <PropertySchemaModal
          dbId={dbId}
          existingProps={propertyDefs}
          editingProp={schemaModal.editing}
          initialRank={schemaModal.initialRank}
          onClose={() => setSchemaModal({ open: false, editing: null })}
          onSave={handleSaveProperty}
          onDelete={handleDeleteProperty}
        />
      )}
    </div>
  );

  return isEmbedded ? body : <div className="page-scroll">{body}</div>;
}
