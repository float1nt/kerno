import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlignLeft,
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpRight,
  ArrowUpToLine,
  Calendar,
  Check,
  CheckSquare,
  CircleChevronDown,
  Columns2,
  Copy,
  Eraser,
  ExternalLink,
  FileText,
  Hash,
  Link2,
  Maximize2,
  Minus,
  Pencil,
  Plus,
  RotateCcw,
  Settings2,
  Tags,
  Trash2,
  X,
} from 'lucide-react';
import { generateKeyBetween } from 'fractional-indexing';
import type {
  HydratedRow,
  PropertyDef,
  PropertyValueInput,
  PropType,
  SortRule,
} from '../../../../shared/types';
import { useI18n } from '../../../i18n';
import { ICON_SIZE } from '../../../styles/tokens';
import { useWorkspaceStore } from '../../../store/workspaceStore';
import { msToUtcDateStr, PropertyCell } from '../PropertyCell';

const ADD_COL_WIDTH = 44;
const MAX_COL_WIDTH = 720;

function getDefaultColWidth(prop: PropertyDef | null): number {
  if (!prop) return 240; // $title
  switch (prop.prop_type) {
    case 'checkbox':
      return 88;
    case 'number':
      return 100;
    case 'select': {
      const longestOpt = (prop.config.options ?? []).reduce((max, o) => {
        let units = 0;
        for (const ch of o.label) units += ch.charCodeAt(0) > 255 ? 12.5 : 7.2;
        return Math.max(max, Math.ceil(units + 44));
      }, 128);
      return Math.min(220, Math.max(128, longestOpt));
    }
    case 'multi_select':
      return 204;
    case 'date':
      return 224;
    case 'url':
      return 188;
    case 'relation':
      return 180;
    default:
      return 156;
  }
}

function getMinColWidth(prop: PropertyDef | null): number {
  if (!prop) return 120;
  switch (prop.prop_type) {
    case 'checkbox':
      return 68;
    case 'number':
      return 72;
    case 'select':
      return 84;
    case 'date':
      return 104;
    default:
      return 84;
  }
}

let measureCtx: CanvasRenderingContext2D | null = null;
function measureTextPx(
  text: string,
  font = '13px Inter, -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
): number {
  if (!text) return 0;
  if (!measureCtx && typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    measureCtx = canvas.getContext('2d');
  }
  if (!measureCtx) return text.length * 8;
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}

function measureAutoFitWidth(
  colKey: string,
  prop: PropertyDef | null,
  rows: HydratedRow[],
  headerLabel: string,
): number {
  const minW = getMinColWidth(prop);
  let maxW =
    measureTextPx(
      headerLabel,
      '500 12px Inter, -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
    ) + 52;

  for (const row of rows) {
    let w = 0;
    if (!prop || colKey === '$title') {
      const title = String(
        (row.block.content as { title?: string }).title || row.block.plain_text || '',
      );
      w = measureTextPx(title) + 34;
    } else {
      const cell = row.properties[prop.id];
      switch (prop.prop_type) {
        case 'checkbox':
          w = 72;
          break;
        case 'number':
          w =
            measureTextPx(cell?.num !== null && cell?.num !== undefined ? String(cell.num) : '') +
            28;
          break;
        case 'select': {
          const opt = (prop.config.options ?? []).find((o) => o.id === cell?.text);
          w = measureTextPx(opt?.label ?? '—') + 46;
          break;
        }
        case 'multi_select': {
          const opts = prop.config.options ?? [];
          w = opts.reduce((acc, o) => acc + measureTextPx(o.label) + 22, 24);
          break;
        }
        case 'date': {
          const hasEnd =
            cell?.date_end !== null && cell?.date_end !== undefined && cell.date_end !== cell.num;
          const startStr = msToUtcDateStr(cell?.num);
          w = !startStr ? 124 : hasEnd ? 248 : 148;
          break;
        }
        case 'relation': {
          const rels = cell?.relations ?? [];
          w = rels.reduce((acc, r) => acc + measureTextPx(r.target_title || '') + 36, 48);
          break;
        }
        case 'url':
          w = measureTextPx(cell?.text ?? '') + 42;
          break;
        default:
          w = measureTextPx(cell?.text ?? '') + 28;
          break;
      }
    }
    if (w > maxW) maxW = w;
  }

  return Math.round(Math.max(minW, Math.min(520, maxW)));
}

function hasCellValue(row: HydratedRow, prop: PropertyDef | null): boolean {
  if (!prop) return false;
  const cell = row.properties[prop.id];
  if (!cell) return false;
  switch (prop.prop_type) {
    case 'relation':
      return cell.relations.length > 0;
    case 'multi_select':
      return cell.multi.length > 0;
    case 'checkbox':
      return cell.num === 1;
    case 'number':
    case 'date':
      return cell.num !== null && cell.num !== undefined;
    default:
      return Boolean(cell.text && cell.text.length > 0);
  }
}

function PropTypeIcon({ type }: { type: PropType | 'title' }) {
  const size = 13;
  switch (type) {
    case 'title':
      return <FileText size={size} className="th-prop-icon" />;
    case 'number':
      return <Hash size={size} className="th-prop-icon" />;
    case 'select':
      return <CircleChevronDown size={size} className="th-prop-icon" />;
    case 'multi_select':
      return <Tags size={size} className="th-prop-icon" />;
    case 'date':
      return <Calendar size={size} className="th-prop-icon" />;
    case 'checkbox':
      return <CheckSquare size={size} className="th-prop-icon" />;
    case 'url':
      return <Link2 size={size} className="th-prop-icon" />;
    case 'relation':
      return <ArrowUpRight size={size} className="th-prop-icon" />;
    default:
      return <AlignLeft size={size} className="th-prop-icon" />;
  }
}

interface TableViewProps {
  propertyDefs: PropertyDef[];
  rows: HydratedRow[];
  sorts: SortRule[];
  columnWidths: Record<string, number>;
  autoFocusRowId?: string | null;
  onAutoFocusHandled?: () => void;
  onUpdateColumnWidths: (widths: Record<string, number>) => void;
  onSetSort: (propId: string, dir: 'asc' | 'desc' | null) => void;
  onInsertRow: (rank?: string) => void;
  onDuplicateRows: (rows: HydratedRow[]) => void;
  onUpdateRowTitle: (row: HydratedRow, newTitle: string) => void;
  onUpdateCell: (blockId: string, propId: string, val: PropertyValueInput) => void;
  onBatchUpdateCells?: (blockIds: string[], propId: string, val: PropertyValueInput) => void;
  onUpdateRelations: (
    blockId: string,
    propId: string,
    targets: Array<{ target_id: string; rank: string }>,
  ) => void;
  onDeleteRows: (blockIds: string[]) => void;
  onAddProperty: (initialRank?: string) => void;
  onEditProperty: (prop: PropertyDef) => void;
  onDeleteProperty: (propId: string) => void;
}

type TableMenuState =
  | {
      kind: 'column';
      x: number;
      y: number;
      propId: string; // '$title' 或具体列 id
      prop: PropertyDef | null;
      colIndex: number; // -1 for $title, 0..N-1 for propertyDefs
    }
  | {
      kind: 'row';
      x: number;
      y: number;
      rowIndex: number;
      row: HydratedRow;
      prop: PropertyDef | null; // 右键落在某属性列单元格时可提供「清除单元格」
    };

export function TableView({
  propertyDefs,
  rows,
  sorts,
  columnWidths,
  autoFocusRowId,
  onAutoFocusHandled,
  onUpdateColumnWidths,
  onSetSort,
  onInsertRow,
  onDuplicateRows,
  onUpdateRowTitle,
  onUpdateCell,
  onBatchUpdateCells,
  onUpdateRelations,
  onDeleteRows,
  onAddProperty,
  onEditProperty,
  onDeleteProperty,
}: TableViewProps) {
  const selectItem = useWorkspaceStore((s) => s.selectItem);
  const openInSplit = useWorkspaceStore((s) => s.openInSplit);
  const { locale, t } = useI18n();
  const [hoveredRowId, setHoveredRowId] = useState<string | null>(null);
  const [headerHovered, setHeaderHovered] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const lastClickedRowIdxRef = useRef<number | null>(null);
  const [batchEditOpen, setBatchEditOpen] = useState(false);
  const [batchPropId, setBatchPropId] = useState<string>('');
  const [batchTextVal, setBatchTextVal] = useState('');
  const [batchDateVal, setBatchDateVal] = useState('');
  const [batchMultiVals, setBatchMultiVals] = useState<string[]>([]);
  const skipNextBlurCommitRef = useRef<string | null>(null);

  const [menu, setMenu] = useState<TableMenuState | null>(null);
  const [confirmColId, setConfirmColId] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const [dockCenterX, setDockCenterX] = useState<number | null>(null);
  const [gutterMetrics, setGutterMetrics] = useState<{
    header: { top: number; height: number } | null;
    rows: Array<{ id: string; rowIndex: number; top: number; height: number }>;
  }>({ header: null, rows: [] });

  // 列宽拖拽状态（拖拽期间仅更新本地 draftWidths，松手一次性写入视图配置）
  const [draftWidths, setDraftWidths] = useState<Record<string, number>>({});
  const [resizingColId, setResizingColId] = useState<string | null>(null);
  const [hoverResizeColId, setHoverResizeColId] = useState<string | null>(null);
  const justResizedAtRef = useRef<number>(0);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const columnWidthsRef = useRef(columnWidths);
  columnWidthsRef.current = columnWidths;

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
    };
  }, []);

  // 新建记录后自动聚焦到标题输入框并选中默认文本，支持连续键盘录入
  useEffect(() => {
    if (!autoFocusRowId) return;
    const rowEl = tableRef.current?.querySelector(
      `tbody tr[data-row-id="${CSS.escape(autoFocusRowId)}"] .title-cell input`,
    ) as HTMLInputElement | null;
    if (!rowEl) return;
    rowEl.focus();
    rowEl.select();
    onAutoFocusHandled?.();
  }, [autoFocusRowId, rows, onAutoFocusHandled]);

  const batchEditableProps = propertyDefs.filter(
    (p) => p.prop_type !== 'relation' && p.prop_type !== 'rollup' && p.prop_type !== 'formula',
  );
  const activeBatchProp =
    batchEditableProps.find((p) => p.id === batchPropId) ?? batchEditableProps[0] ?? null;

  useEffect(() => {
    if (selectedIds.size === 0) setBatchEditOpen(false);
  }, [selectedIds.size]);

  const focusCellAt = (targetRowIdx: number, targetColIdx: number) => {
    const targetRow = rows[targetRowIdx];
    if (!targetRow || !tableRef.current) return;
    const tr = tableRef.current.querySelector(
      `tbody tr[data-row-id="${CSS.escape(targetRow.block.id)}"]`,
    );
    if (!tr) return;
    const tds = tr.querySelectorAll('td');
    const td = tds[targetColIdx];
    if (!td) return;
    const focusable = td.querySelector<HTMLElement>(
      'input:not([type="hidden"]), select, button, [tabindex="0"]',
    );
    if (focusable) {
      focusable.focus();
      if (focusable instanceof HTMLInputElement && focusable.type !== 'checkbox') {
        focusable.select();
      }
    }
  };

  const handleCellGridKeyDown = (
    e: React.KeyboardEvent,
    rowIndex: number,
    colIndex: number,
  ) => {
    if (e.nativeEvent.isComposing) return;
    const totalCols = propertyDefs.length + 1; // 0 = title, 1..N = props
    if (e.key === 'Tab') {
      e.preventDefault();
      const delta = e.shiftKey ? -1 : 1;
      let nextCol = colIndex + delta;
      let nextRow = rowIndex;
      if (nextCol >= totalCols) {
        nextCol = 0;
        nextRow += 1;
      } else if (nextCol < 0) {
        nextCol = totalCols - 1;
        nextRow -= 1;
      }
      if (nextRow >= 0 && nextRow < rows.length) {
        if (document.activeElement instanceof HTMLInputElement) {
          document.activeElement.blur();
        }
        window.requestAnimationFrame(() => focusCellAt(nextRow, nextCol));
      }
    } else if (e.key === 'Enter' && colIndex > 0) {
      if (e.target instanceof HTMLInputElement && e.target.type !== 'checkbox') {
        e.preventDefault();
        e.target.blur();
        if (rowIndex + 1 < rows.length) {
          window.requestAnimationFrame(() => focusCellAt(rowIndex + 1, colIndex));
        }
      }
    }
  };

  // 行集合变更时自动清理已不存在的选中 ID
  useEffect(() => {
    const validIds = new Set(rows.map((r) => r.block.id));
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [rows]);

  // Esc 在无菜单打开时清除多选
  useEffect(() => {
    if (selectedIds.size === 0 || menu) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedIds(new Set());
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [selectedIds.size, menu]);

  // 同步表格外左侧悬浮多选框与每一行的垂直位置（Notion 风格，不占用表格内部列宽）
  useLayoutEffect(() => {
    const tableEl = tableRef.current;
    if (!tableEl) return;
    const measure = () => {
      const theadTr = tableEl.querySelector('thead tr') as HTMLElement | null;
      const header = theadTr ? { top: theadTr.offsetTop + 1, height: theadTr.offsetHeight } : null;
      const rowEls = tableEl.querySelectorAll<HTMLElement>('tbody tr[data-row-id]');
      const measuredRows: Array<{ id: string; rowIndex: number; top: number; height: number }> = [];
      rowEls.forEach((tr, idx) => {
        const id = tr.dataset.rowId;
        if (!id) return;
        measuredRows.push({ id, rowIndex: idx, top: tr.offsetTop + 1, height: tr.offsetHeight });
      });
      setGutterMetrics({ header, rows: measuredRows });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(tableEl);
    return () => ro.disconnect();
  }, [rows, propertyDefs.length, columnWidths, draftWidths]);

  // 底部悬浮批量操作胶囊：按当前表格视觉中心水平居中，杜绝表格跳动
  useLayoutEffect(() => {
    if (selectedIds.size === 0) {
      setDockCenterX(null);
      return;
    }
    const updateCenter = () => {
      const rect = shellRef.current?.getBoundingClientRect();
      if (!rect) return;
      const raw = rect.left + rect.width / 2;
      setDockCenterX(Math.max(180, Math.min(window.innerWidth - 180, raw)));
    };
    updateCenter();
    window.addEventListener('resize', updateCenter);
    return () => window.removeEventListener('resize', updateCenter);
  }, [selectedIds.size]);

  const closeMenu = () => {
    setMenu(null);
    setConfirmColId(null);
  };

  useLayoutEffect(() => {
    if (!menu) {
      setMenuPos(null);
      return;
    }
    const el = menuRef.current;
    const w = el?.offsetWidth ?? 216;
    const h = el?.offsetHeight ?? 260;
    const left = Math.max(8, Math.min(menu.x, window.innerWidth - w - 8));
    const top = Math.max(8, Math.min(menu.y, window.innerHeight - h - 8));
    setMenuPos({ left, top });
  }, [menu, confirmColId]);

  useEffect(() => {
    if (!menu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      closeMenu();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMenu();
      }
    };
    const onScroll = () => closeMenu();
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [menu]);

  const getColWidth = (colKey: string, prop: PropertyDef | null): number => {
    const raw = draftWidths[colKey] ?? columnWidths[colKey] ?? getDefaultColWidth(prop);
    const minW = getMinColWidth(prop);
    return Math.round(
      Math.max(minW, Math.min(MAX_COL_WIDTH, Number.isFinite(raw) ? raw : getDefaultColWidth(prop))),
    );
  };

  const startResize = (e: React.MouseEvent, colKey: string, prop: PropertyDef | null) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    closeMenu();

    const cellEl = (e.currentTarget as HTMLElement).closest('th, td') as HTMLElement | null;
    const measured = cellEl ? Math.round(cellEl.getBoundingClientRect().width) : 0;
    const startWidth = measured > 0 ? measured : getColWidth(colKey, prop);
    const startX = e.clientX;
    const minW = getMinColWidth(prop);
    let latestWidth = startWidth;

    setResizingColId(colKey);
    document.body.classList.add('is-col-resizing');

    const onMouseMove = (ev: MouseEvent) => {
      const nextW = Math.round(
        Math.max(minW, Math.min(MAX_COL_WIDTH, startWidth + (ev.clientX - startX))),
      );
      if (nextW === latestWidth) return;
      latestWidth = nextW;
      setDraftWidths((prev) => (prev[colKey] === nextW ? prev : { ...prev, [colKey]: nextW }));
    };

    const cleanup = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('blur', onMouseUp);
      document.body.classList.remove('is-col-resizing');
      resizeCleanupRef.current = null;
    };

    const onMouseUp = () => {
      cleanup();
      justResizedAtRef.current = Date.now();
      setResizingColId(null);
      setDraftWidths((prev) => {
        if (!(colKey in prev)) return prev;
        const next = { ...prev };
        delete next[colKey];
        return next;
      });
      if (Math.abs(latestWidth - startWidth) >= 1 || columnWidthsRef.current[colKey] !== latestWidth) {
        onUpdateColumnWidths({ ...columnWidthsRef.current, [colKey]: latestWidth });
      }
    };

    resizeCleanupRef.current?.();
    resizeCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('blur', onMouseUp);
  };

  const applyAutoFitCol = (colKey: string, prop: PropertyDef | null, headerLabel: string) => {
    const fitted = measureAutoFitWidth(colKey, prop, rows, headerLabel);
    onUpdateColumnWidths({ ...columnWidthsRef.current, [colKey]: fitted });
  };

  const handleAutoFitCol = (
    e: React.MouseEvent,
    colKey: string,
    prop: PropertyDef | null,
    headerLabel: string,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    justResizedAtRef.current = Date.now();
    applyAutoFitCol(colKey, prop, headerLabel);
  };

  const handleResetColWidth = (colKey: string) => {
    if (!(colKey in columnWidthsRef.current)) return;
    const next = { ...columnWidthsRef.current };
    delete next[colKey];
    onUpdateColumnWidths(next);
  };

  const computeInsertRowRank = (rowIndex: number, pos: 'above' | 'below'): string | undefined => {
    if (sorts.length > 0) return undefined;
    const cur = rows[rowIndex]?.block.rank;
    if (!cur) return undefined;
    const prev = pos === 'above' ? (rows[rowIndex - 1]?.block.rank ?? null) : cur;
    const next = pos === 'above' ? cur : (rows[rowIndex + 1]?.block.rank ?? null);
    if (prev && next && prev >= next) return undefined;
    try {
      return generateKeyBetween(prev, next);
    } catch {
      return undefined;
    }
  };

  const computeInsertColRightRank = (colIndex: number): string | undefined => {
    const prev = colIndex >= 0 ? (propertyDefs[colIndex]?.rank ?? null) : null;
    const next = propertyDefs[colIndex + 1]?.rank ?? null;
    if (prev && next && prev >= next) return undefined;
    try {
      return generateKeyBetween(prev, next);
    } catch {
      return undefined;
    }
  };

  const openColumnMenuAt = (
    x: number,
    y: number,
    propId: string,
    prop: PropertyDef | null,
    colIndex: number,
  ) => {
    setConfirmColId(null);
    setMenu({ kind: 'column', x, y, propId, prop, colIndex });
  };

  const handleHeaderClick = (
    e: React.MouseEvent<HTMLTableCellElement>,
    propId: string,
    prop: PropertyDef | null,
    colIndex: number,
  ) => {
    if (Date.now() - justResizedAtRef.current < 200) return;
    if (menu?.kind === 'column' && menu.propId === propId) {
      closeMenu();
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    openColumnMenuAt(rect.left, rect.bottom + 4, propId, prop, colIndex);
  };

  const handleHeaderContextMenu = (
    e: React.MouseEvent,
    propId: string,
    prop: PropertyDef | null,
    colIndex: number,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    openColumnMenuAt(e.clientX, e.clientY, propId, prop, colIndex);
  };

  const openRowMenu = (
    e: React.MouseEvent,
    rowIndex: number,
    row: HydratedRow,
    prop: PropertyDef | null,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setConfirmColId(null);
    setMenu({ kind: 'row', x: e.clientX, y: e.clientY, rowIndex, row, prop });
  };

  const toggleRowSelect = (rowIndex: number, rowId: string, shiftKey: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (shiftKey && lastClickedRowIdxRef.current !== null && lastClickedRowIdxRef.current !== rowIndex) {
        const [start, end] =
          lastClickedRowIdxRef.current < rowIndex
            ? [lastClickedRowIdxRef.current, rowIndex]
            : [rowIndex, lastClickedRowIdxRef.current];
        const shouldSelect = !prev.has(rowId);
        for (let i = start; i <= end; i += 1) {
          const id = rows[i]?.block.id;
          if (!id) continue;
          if (shouldSelect) next.add(id);
          else next.delete(id);
        }
      } else if (next.has(rowId)) {
        next.delete(rowId);
      } else {
        next.add(rowId);
      }
      return next;
    });
    lastClickedRowIdxRef.current = rowIndex;
  };

  const allSelected = rows.length > 0 && selectedIds.size === rows.length;
  const someSelected = selectedIds.size > 0 && selectedIds.size < rows.length;
  const hasSelection = selectedIds.size > 0;
  const selectedRows = rows.filter((r) => selectedIds.has(r.block.id));

  const toggleSelectAll = () => {
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(rows.map((r) => r.block.id)));
    }
  };

  const activeColMenuId = menu?.kind === 'column' ? menu.propId : null;
  const activeRowMenuId = menu?.kind === 'row' ? menu.row.block.id : null;
  const highlightedResizeColId = resizingColId ?? hoverResizeColId;

  const titleColWidth = getColWidth('$title', null);
  const propColWidths = propertyDefs.map((p) => getColWidth(p.id, p));
  const totalTableWidth =
    titleColWidth +
    propColWidths.reduce((acc, w) => acc + w, 0) +
    ADD_COL_WIDTH;

  const renderResizeHandle = (
    colKey: string,
    prop: PropertyDef | null,
    headerLabel: string,
    isHeader: boolean,
  ) => {
    const active = highlightedResizeColId === colKey;
    return (
      <div
        role="separator"
        aria-orientation="vertical"
        className={`col-resize-handle ${isHeader ? 'is-header' : 'is-cell'} ${active ? 'is-active' : ''}`}
        title={isHeader ? t.colResizeTooltip : undefined}
        onMouseDown={(e) => startResize(e, colKey, prop)}
        onDoubleClick={(e) => handleAutoFitCol(e, colKey, prop, headerLabel)}
        onClick={(e) => e.stopPropagation()}
        onMouseEnter={() => setHoverResizeColId(colKey)}
        onMouseLeave={() => setHoverResizeColId((cur) => (cur === colKey ? null : cur))}
      />
    );
  };

  const activeSortForMenuCol =
    menu?.kind === 'column' ? sorts.find((s) => s.prop_id === menu.propId) ?? null : null;

  const isMultiRowMenu =
    menu?.kind === 'row' && selectedIds.size > 1 && selectedIds.has(menu.row.block.id);

  return (
    <div
      ref={shellRef}
      className="db-table-shell"
      onMouseLeave={() => {
        setHoveredRowId(null);
        setHeaderHovered(false);
      }}
    >
      {/* Notion 风格外置左侧悬浮多选轨道：平时完全隐身，悬停或进入多选时贴合行左缘浮现 */}
      <div className="db-gutter-rail">
        {gutterMetrics.header && rows.length > 0 && (
          <div
            className="db-gutter-slot"
            style={{ top: gutterMetrics.header.top, height: gutterMetrics.header.height }}
            onMouseEnter={() => {
              setHeaderHovered(true);
              setHoveredRowId(null);
            }}
            onClick={(e) => {
              e.stopPropagation();
              toggleSelectAll();
            }}
          >
            <button
              type="button"
              role="checkbox"
              aria-checked={allSelected ? true : someSelected ? 'mixed' : false}
              title={t.tableSelectAll}
              className={`kerno-check ${allSelected ? 'is-checked' : someSelected ? 'is-mixed' : ''} ${hasSelection || headerHovered ? 'is-visible' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                toggleSelectAll();
              }}
            >
              {allSelected ? (
                <Check size={11} strokeWidth={3} />
              ) : someSelected ? (
                <Minus size={11} strokeWidth={3} />
              ) : null}
            </button>
          </div>
        )}
        {gutterMetrics.rows.map((box) => {
          const isSelected = selectedIds.has(box.id);
          const visible = isSelected || hoveredRowId === box.id || hasSelection;
          return (
            <div
              key={box.id}
              className="db-gutter-slot"
              style={{ top: box.top, height: box.height }}
              onMouseEnter={() => {
                setHoveredRowId(box.id);
                setHeaderHovered(false);
              }}
              onClick={(e) => {
                e.stopPropagation();
                toggleRowSelect(box.rowIndex, box.id, e.shiftKey);
              }}
            >
              <button
                type="button"
                role="checkbox"
                aria-checked={isSelected}
                className={`kerno-check ${isSelected ? 'is-checked' : ''} ${visible ? 'is-visible' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleRowSelect(box.rowIndex, box.id, e.shiftKey);
                }}
              >
                {isSelected && <Check size={11} strokeWidth={3} />}
              </button>
            </div>
          );
        })}
      </div>

      <div className={`db-table-wrap ${hasSelection ? 'has-selection' : ''}`}>
        <table
          ref={tableRef}
          className={`db-table ${resizingColId ? 'is-resizing' : ''}`}
          style={{ width: totalTableWidth, minWidth: '100%' }}
        >
          <colgroup>
            <col style={{ width: titleColWidth }} />
            {propertyDefs.map((prop, idx) => (
              <col key={prop.id} style={{ width: propColWidths[idx] }} />
            ))}
            <col className="db-col-action" />
          </colgroup>
          <thead
            onMouseEnter={() => {
              setHeaderHovered(true);
              setHoveredRowId(null);
            }}
          >
            <tr>
              <th
                onClick={(e) => handleHeaderClick(e, '$title', null, -1)}
                onContextMenu={(e) => handleHeaderContextMenu(e, '$title', null, -1)}
                className={`sortable-th ${activeColMenuId === '$title' ? 'ctx-active' : ''}`}
              >
                <div className="th-inner">
                  <PropTypeIcon type="title" />
                  <span className="th-label">{t.colTitle}</span>
                  <SortIndicator sorts={sorts} propId="$title" />
                </div>
                {renderResizeHandle('$title', null, t.colTitle, true)}
              </th>
              {propertyDefs.map((prop, colIndex) => (
                <th
                  key={prop.id}
                  className={`sortable-th ${activeColMenuId === prop.id ? 'ctx-active' : ''}`}
                  onClick={(e) => handleHeaderClick(e, prop.id, prop, colIndex)}
                  onContextMenu={(e) => handleHeaderContextMenu(e, prop.id, prop, colIndex)}
                >
                  <div className="th-inner">
                    <PropTypeIcon type={prop.prop_type} />
                    <span className="th-label">{prop.name}</span>
                    <SortIndicator sorts={sorts} propId={prop.id} />
                  </div>
                  {renderResizeHandle(prop.id, prop, prop.name, true)}
                </th>
              ))}
              <th className="th-action-col">
                <button
                  type="button"
                  className="th-add-prop-btn"
                  title={t.colAddTooltip}
                  onClick={() => onAddProperty()}
                >
                  <Plus size={14} />
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => {
              const isHovered = hoveredRowId === row.block.id;
              const isSelected = selectedIds.has(row.block.id);
              const isCtxRow = activeRowMenuId === row.block.id;
              return (
                <tr
                  key={row.block.id}
                  data-row-id={row.block.id}
                  className={`${isCtxRow ? 'ctx-active-row' : ''} ${isSelected ? 'is-selected-row' : ''}`.trim() || undefined}
                  onMouseEnter={() => {
                    setHoveredRowId(row.block.id);
                    setHeaderHovered(false);
                  }}
                >
                  <td
                    className="title-cell"
                    onContextMenu={(e) => openRowMenu(e, rowIndex, row, null)}
                  >
                    <div className="title-cell-inner">
                      <input
                        key={`${row.block.id}:title:${row.block.plain_text}`}
                        className="cell-text-input"
                        defaultValue={String(
                          (row.block.content as { title?: string }).title || row.block.plain_text,
                        )}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing) return;
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            skipNextBlurCommitRef.current = row.block.id;
                            e.currentTarget.value = String(
                              (row.block.content as { title?: string }).title || row.block.plain_text,
                            );
                            e.currentTarget.blur();
                            return;
                          }
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            const v = e.currentTarget.value.trim();
                            if (v !== row.block.plain_text) {
                              onUpdateRowTitle(row, v || t.untitled);
                            }
                            skipNextBlurCommitRef.current = row.block.id;
                            e.currentTarget.blur();
                            if (rowIndex + 1 < rows.length) {
                              window.requestAnimationFrame(() => focusCellAt(rowIndex + 1, 0));
                            } else {
                              onInsertRow();
                            }
                            return;
                          }
                          handleCellGridKeyDown(e, rowIndex, 0);
                        }}
                        onBlur={(e) => {
                          if (skipNextBlurCommitRef.current === row.block.id) {
                            skipNextBlurCommitRef.current = null;
                            return;
                          }
                          const v = e.target.value.trim();
                          if (v !== row.block.plain_text) {
                            onUpdateRowTitle(row, v || t.untitled);
                          }
                        }}
                      />
                      {isHovered && (
                        <div className="row-hover-actions">
                          <button
                            type="button"
                            className="open-row-btn"
                            title={locale === 'zh' ? '在右侧预览' : 'Preview on right'}
                            aria-label={locale === 'zh' ? '在右侧预览' : 'Preview on right'}
                            onClick={() => void openInSplit(row.block.id, 'page', 'right')}
                          >
                            <Columns2 size={12} />
                          </button>
                          <button
                            type="button"
                            className="open-row-btn"
                            title={t.openRowTooltip}
                            onClick={() => void selectItem(row.block.id, 'page')}
                          >
                            <ExternalLink size={12} /> {t.openRow}
                          </button>
                        </div>
                      )}
                    </div>
                    {renderResizeHandle('$title', null, t.colTitle, false)}
                  </td>

                  {propertyDefs.map((prop, propIdx) => (
                    <td
                      key={prop.id}
                      className={prop.prop_type === 'relation' ? 'td-relation' : undefined}
                      onContextMenu={(e) => openRowMenu(e, rowIndex, row, prop)}
                      onKeyDown={(e) => handleCellGridKeyDown(e, rowIndex, propIdx + 1)}
                    >
                      <PropertyCell
                        prop={prop}
                        row={row}
                        onCommit={(val) => onUpdateCell(row.block.id, prop.id, val)}
                        onCommitRelations={(targets) =>
                          onUpdateRelations(row.block.id, prop.id, targets)
                        }
                      />
                      {renderResizeHandle(prop.id, prop, prop.name, false)}
                    </td>
                  ))}

                  <td
                    className="td-action-col"
                    onContextMenu={(e) => openRowMenu(e, rowIndex, row, null)}
                  />
                </tr>
              );
            })}
            {rows.length === 0 && (
              <tr>
                <td colSpan={propertyDefs.length + 2} className="empty-table-row">
                  {t.tableEmpty}
                </td>
              </tr>
            )}
            <tr
              className="db-add-row-tr"
              onMouseEnter={() => {
                setHoveredRowId(null);
                setHeaderHovered(false);
              }}
            >
              <td colSpan={propertyDefs.length + 2} className="db-add-row-td">
                <button
                  type="button"
                  className="db-add-row-btn"
                  onClick={() => onInsertRow()}
                >
                  <Plus size={13} />
                  <span>{t.tableAddRow}</span>
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      {hasSelection &&
        createPortal(
          <div
            className="db-selection-dock"
            role="toolbar"
            aria-label={t.tableSelectedCount(selectedIds.size)}
            style={dockCenterX !== null ? { left: dockCenterX } : undefined}
          >
            <span className="db-selection-dock-count">
              <span className="db-selection-dock-badge">{selectedIds.size}</span>
              <span>{t.tableSelectedLabel}</span>
            </span>
            <span className="db-selection-dock-sep" />
            {onBatchUpdateCells && batchEditableProps.length > 0 && (
              <div className="db-batch-edit-anchor">
                <button
                  type="button"
                  className={`db-dock-btn ${batchEditOpen ? 'is-active' : ''}`}
                  onClick={() => {
                    if (!batchEditOpen && activeBatchProp) {
                      setBatchPropId(activeBatchProp.id);
                      setBatchTextVal('');
                      setBatchDateVal('');
                      setBatchMultiVals([]);
                    }
                    setBatchEditOpen((v) => !v);
                  }}
                >
                  <Pencil size={13} />
                  <span>{locale === 'zh' ? '编辑属性' : 'Edit property'}</span>
                </button>
                {batchEditOpen && activeBatchProp && (
                  <div
                    className="db-batch-popover"
                    onMouseDown={(e) => e.stopPropagation()}
                  >
                    <div className="db-batch-popover-head">
                      <select
                        className="db-batch-prop-select"
                        value={activeBatchProp.id}
                        onChange={(e) => {
                          setBatchPropId(e.target.value);
                          setBatchTextVal('');
                          setBatchDateVal('');
                          setBatchMultiVals([]);
                        }}
                      >
                        {batchEditableProps.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="db-batch-clear-btn"
                        onClick={() => {
                          onBatchUpdateCells(Array.from(selectedIds), activeBatchProp.id, {
                            kind: 'empty',
                          });
                          setBatchEditOpen(false);
                        }}
                      >
                        {locale === 'zh' ? '清空' : 'Clear'}
                      </button>
                    </div>

                    {activeBatchProp.prop_type === 'select' && (
                      <div className="db-batch-options">
                        {(activeBatchProp.config.options ?? []).map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            className="db-batch-opt-chip"
                            onClick={() => {
                              onBatchUpdateCells(Array.from(selectedIds), activeBatchProp.id, {
                                kind: 'text',
                                val: opt.id,
                              });
                              setBatchEditOpen(false);
                            }}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    )}

                    {activeBatchProp.prop_type === 'multi_select' && (
                      <div className="db-batch-body">
                        <div className="db-batch-options">
                          {(activeBatchProp.config.options ?? []).map((opt) => {
                            const active = batchMultiVals.includes(opt.id);
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                className={`db-batch-opt-chip ${active ? 'is-selected' : ''}`}
                                onClick={() =>
                                  setBatchMultiVals((prev) =>
                                    prev.includes(opt.id)
                                      ? prev.filter((x) => x !== opt.id)
                                      : [...prev, opt.id],
                                  )
                                }
                              >
                                {active && <Check size={11} />}
                                <span>{opt.label}</span>
                              </button>
                            );
                          })}
                        </div>
                        <button
                          type="button"
                          className="db-batch-apply-btn"
                          onClick={() => {
                            onBatchUpdateCells(Array.from(selectedIds), activeBatchProp.id, {
                              kind: 'multi_select',
                              val: batchMultiVals,
                            });
                            setBatchEditOpen(false);
                          }}
                        >
                          {locale === 'zh'
                            ? `应用到 ${selectedIds.size} 条`
                            : `Apply to ${selectedIds.size}`}
                        </button>
                      </div>
                    )}

                    {activeBatchProp.prop_type === 'checkbox' && (
                      <div className="db-batch-options">
                        <button
                          type="button"
                          className="db-batch-opt-chip"
                          onClick={() => {
                            onBatchUpdateCells(Array.from(selectedIds), activeBatchProp.id, {
                              kind: 'checkbox',
                              val: true,
                            });
                            setBatchEditOpen(false);
                          }}
                        >
                          {locale === 'zh' ? '全部勾选' : 'Check all'}
                        </button>
                        <button
                          type="button"
                          className="db-batch-opt-chip"
                          onClick={() => {
                            onBatchUpdateCells(Array.from(selectedIds), activeBatchProp.id, {
                              kind: 'checkbox',
                              val: false,
                            });
                            setBatchEditOpen(false);
                          }}
                        >
                          {locale === 'zh' ? '取消勾选' : 'Uncheck all'}
                        </button>
                      </div>
                    )}

                    {activeBatchProp.prop_type === 'date' && (
                      <div className="db-batch-inline-form">
                        <input
                          type="date"
                          className="db-batch-input"
                          value={batchDateVal}
                          onChange={(e) => setBatchDateVal(e.target.value)}
                        />
                        <button
                          type="button"
                          className="db-batch-apply-btn"
                          disabled={!batchDateVal}
                          onClick={() => {
                            const [y, m, d] = batchDateVal.split('-').map(Number);
                            if (y && m && d) {
                              const ms = Date.UTC(y, m - 1, d);
                              onBatchUpdateCells(Array.from(selectedIds), activeBatchProp.id, {
                                kind: 'date',
                                val: { start_ms: ms, end_ms: null },
                              });
                              setBatchEditOpen(false);
                            }
                          }}
                        >
                          {locale === 'zh' ? '应用' : 'Apply'}
                        </button>
                      </div>
                    )}

                    {(activeBatchProp.prop_type === 'text' ||
                      activeBatchProp.prop_type === 'url' ||
                      activeBatchProp.prop_type === 'number') && (
                      <div className="db-batch-inline-form">
                        <input
                          type={activeBatchProp.prop_type === 'number' ? 'number' : 'text'}
                          className="db-batch-input"
                          placeholder={locale === 'zh' ? '输入目标值…' : 'Enter value…'}
                          value={batchTextVal}
                          onChange={(e) => setBatchTextVal(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              if (activeBatchProp.prop_type === 'number') {
                                const num = Number(batchTextVal);
                                if (Number.isFinite(num) && batchTextVal.trim() !== '') {
                                  onBatchUpdateCells(Array.from(selectedIds), activeBatchProp.id, {
                                    kind: 'number',
                                    val: num,
                                  });
                                  setBatchEditOpen(false);
                                }
                              } else {
                                onBatchUpdateCells(Array.from(selectedIds), activeBatchProp.id, {
                                  kind: 'text',
                                  val: batchTextVal,
                                });
                                setBatchEditOpen(false);
                              }
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="db-batch-apply-btn"
                          onClick={() => {
                            if (activeBatchProp.prop_type === 'number') {
                              const num = Number(batchTextVal);
                              if (!Number.isFinite(num) || batchTextVal.trim() === '') return;
                              onBatchUpdateCells(Array.from(selectedIds), activeBatchProp.id, {
                                kind: 'number',
                                val: num,
                              });
                            } else {
                              onBatchUpdateCells(Array.from(selectedIds), activeBatchProp.id, {
                                kind: 'text',
                                val: batchTextVal,
                              });
                            }
                            setBatchEditOpen(false);
                          }}
                        >
                          {locale === 'zh' ? '应用' : 'Apply'}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            <button
              type="button"
              className="db-dock-btn"
              onClick={() => {
                onDuplicateRows(selectedRows);
                setSelectedIds(new Set());
              }}
            >
              <Copy size={13} />
              <span>{t.tableBatchDuplicate}</span>
            </button>
            <button
              type="button"
              className="db-dock-btn is-danger"
              onClick={() => {
                onDeleteRows(Array.from(selectedIds));
                setSelectedIds(new Set());
              }}
            >
              <Trash2 size={13} />
              <span>{t.tableBatchDelete}</span>
            </button>
            <span className="db-selection-dock-sep" />
            <button
              type="button"
              className="db-dock-close"
              onClick={() => setSelectedIds(new Set())}
              title={`${t.tableClearSelection} (Esc)`}
            >
              <X size={14} />
            </button>
          </div>,
          document.body,
        )}

      {menu &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            className="kerno-ctx-menu"
            style={{
              left: menuPos?.left ?? menu.x,
              top: menuPos?.top ?? menu.y,
            }}
            onContextMenu={(e) => e.preventDefault()}
          >
            {menu.kind === 'column' ? (
              <>
                <div className="kerno-ctx-header">
                  <PropTypeIcon type={menu.prop ? menu.prop.prop_type : 'title'} />
                  <span className="kerno-ctx-header-name">
                    {menu.prop ? menu.prop.name : t.colTitle}
                  </span>
                  <span className="kerno-ctx-header-type">
                    {menu.prop ? t.propTypes[menu.prop.prop_type] : t.colTypeTitle}
                  </span>
                </div>

                {menu.prop && (
                  <>
                    <button
                      type="button"
                      className="kerno-ctx-item"
                      onClick={() => {
                        const p = menu.prop!;
                        closeMenu();
                        onEditProperty(p);
                      }}
                    >
                      <Settings2 size={ICON_SIZE.sm} />
                      <span>{t.ctxEditProp}</span>
                    </button>
                    <div className="kerno-ctx-divider" />
                  </>
                )}

                <button
                  type="button"
                  className={`kerno-ctx-item ${activeSortForMenuCol?.dir === 'asc' ? 'is-active' : ''}`}
                  onClick={() => {
                    onSetSort(
                      menu.propId,
                      activeSortForMenuCol?.dir === 'asc' ? null : 'asc',
                    );
                    closeMenu();
                  }}
                >
                  <ArrowUp size={ICON_SIZE.sm} />
                  <span>{t.ctxSortAsc}</span>
                  {activeSortForMenuCol?.dir === 'asc' && (
                    <Check size={13} className="kerno-ctx-check" />
                  )}
                </button>
                <button
                  type="button"
                  className={`kerno-ctx-item ${activeSortForMenuCol?.dir === 'desc' ? 'is-active' : ''}`}
                  onClick={() => {
                    onSetSort(
                      menu.propId,
                      activeSortForMenuCol?.dir === 'desc' ? null : 'desc',
                    );
                    closeMenu();
                  }}
                >
                  <ArrowDown size={ICON_SIZE.sm} />
                  <span>{t.ctxSortDesc}</span>
                  {activeSortForMenuCol?.dir === 'desc' && (
                    <Check size={13} className="kerno-ctx-check" />
                  )}
                </button>

                <div className="kerno-ctx-divider" />
                <button
                  type="button"
                  className="kerno-ctx-item"
                  onClick={() => {
                    const rank = computeInsertColRightRank(menu.colIndex);
                    closeMenu();
                    onAddProperty(rank);
                  }}
                >
                  <Plus size={ICON_SIZE.sm} />
                  <span>{t.ctxInsertColRight}</span>
                </button>
                <button
                  type="button"
                  className="kerno-ctx-item"
                  onClick={() => {
                    const key = menu.propId;
                    const p = menu.prop;
                    const label = p ? p.name : t.colTitle;
                    closeMenu();
                    applyAutoFitCol(key, p, label);
                  }}
                >
                  <Maximize2 size={ICON_SIZE.sm} />
                  <span>{t.ctxAutoFitCol}</span>
                </button>
                {columnWidths[menu.propId] !== undefined && (
                  <button
                    type="button"
                    className="kerno-ctx-item"
                    onClick={() => {
                      const key = menu.propId;
                      closeMenu();
                      handleResetColWidth(key);
                    }}
                  >
                    <RotateCcw size={ICON_SIZE.sm} />
                    <span>{t.ctxResetColWidth}</span>
                  </button>
                )}

                {menu.prop && (
                  <>
                    <div className="kerno-ctx-divider" />
                    <button
                      type="button"
                      className={`kerno-ctx-item is-danger ${confirmColId === menu.prop.id ? 'is-confirming' : ''}`}
                      onClick={() => {
                        const p = menu.prop!;
                        if (confirmColId === p.id) {
                          closeMenu();
                          onDeleteProperty(p.id);
                        } else {
                          setConfirmColId(p.id);
                        }
                      }}
                    >
                      <Trash2 size={ICON_SIZE.sm} />
                      <span>
                        {confirmColId === menu.prop.id
                          ? t.ctxConfirmDeleteProp
                          : t.ctxDeleteProp}
                      </span>
                    </button>
                  </>
                )}
              </>
            ) : isMultiRowMenu ? (
              <>
                <button
                  type="button"
                  className="kerno-ctx-item"
                  onClick={() => {
                    const targets = selectedRows;
                    closeMenu();
                    onDuplicateRows(targets);
                    setSelectedIds(new Set());
                  }}
                >
                  <Copy size={ICON_SIZE.sm} />
                  <span>{t.ctxDuplicateSelected(selectedRows.length)}</span>
                </button>
                <div className="kerno-ctx-divider" />
                <button
                  type="button"
                  className="kerno-ctx-item is-danger"
                  onClick={() => {
                    const ids = Array.from(selectedIds);
                    closeMenu();
                    onDeleteRows(ids);
                    setSelectedIds(new Set());
                  }}
                >
                  <Trash2 size={ICON_SIZE.sm} />
                  <span>{t.ctxDeleteSelected(idsCount(selectedIds))}</span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="kerno-ctx-item"
                  onClick={() => {
                    const id = menu.row.block.id;
                    closeMenu();
                    void selectItem(id, 'page');
                  }}
                >
                  <ExternalLink size={ICON_SIZE.sm} />
                  <span>{t.ctxOpenRow}</span>
                </button>
                <button
                  type="button"
                  className="kerno-ctx-item"
                  onClick={() => {
                    const id = menu.row.block.id;
                    closeMenu();
                    void openInSplit(id, 'page', 'right');
                  }}
                >
                  <Columns2 size={ICON_SIZE.sm} />
                  <span>{locale === 'zh' ? '在右侧预览' : 'Preview on right'}</span>
                </button>
                <button
                  type="button"
                  className="kerno-ctx-item"
                  onClick={() => {
                    const r = menu.row;
                    closeMenu();
                    onDuplicateRows([r]);
                  }}
                >
                  <Copy size={ICON_SIZE.sm} />
                  <span>{t.ctxDuplicateRow}</span>
                </button>

                <div className="kerno-ctx-divider" />
                <button
                  type="button"
                  className="kerno-ctx-item"
                  onClick={() => {
                    const rank = computeInsertRowRank(menu.rowIndex, 'above');
                    closeMenu();
                    onInsertRow(rank);
                  }}
                >
                  <ArrowUpToLine size={ICON_SIZE.sm} />
                  <span>{t.ctxInsertRowAbove}</span>
                </button>
                <button
                  type="button"
                  className="kerno-ctx-item"
                  onClick={() => {
                    const rank = computeInsertRowRank(menu.rowIndex, 'below');
                    closeMenu();
                    onInsertRow(rank);
                  }}
                >
                  <ArrowDownToLine size={ICON_SIZE.sm} />
                  <span>{t.ctxInsertRowBelow}</span>
                </button>

                {menu.prop && hasCellValue(menu.row, menu.prop) && (
                  <>
                    <div className="kerno-ctx-divider" />
                    <button
                      type="button"
                      className="kerno-ctx-item"
                      onClick={() => {
                        const rowId = menu.row.block.id;
                        const p = menu.prop!;
                        closeMenu();
                        if (p.prop_type === 'relation') {
                          onUpdateRelations(rowId, p.id, []);
                        } else {
                          onUpdateCell(rowId, p.id, { kind: 'empty' });
                        }
                      }}
                    >
                      <Eraser size={ICON_SIZE.sm} />
                      <span>{t.ctxClearCell}</span>
                    </button>
                  </>
                )}

                <div className="kerno-ctx-divider" />
                <button
                  type="button"
                  className="kerno-ctx-item is-danger"
                  onClick={() => {
                    const id = menu.row.block.id;
                    closeMenu();
                    onDeleteRows([id]);
                  }}
                >
                  <Trash2 size={ICON_SIZE.sm} />
                  <span>{t.ctxDeleteRow}</span>
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

function idsCount(set: Set<string>): number {
  return set.size;
}

function SortIndicator({ sorts, propId }: { sorts: SortRule[]; propId: string }) {
  const s = sorts.find((x) => x.prop_id === propId);
  if (!s) return null;
  return (
    <span className="th-sort-badge">
      {s.dir === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />}
    </span>
  );
}
