import { useState } from 'react';
import { ExternalLink, Info, Plus, Trash2 } from 'lucide-react';
import { generateKeyBetween } from 'fractional-indexing';
import type {
  BoardColumnResult,
  HydratedRow,
  PropertyDef,
  SortRule,
} from '../../../../shared/types';
import { useI18n } from '../../../i18n';
import { useWorkspaceStore } from '../../../store/workspaceStore';
import { msToUtcDateStr } from '../PropertyCell';

interface BoardViewProps {
  columns: BoardColumnResult[];
  propertyDefs: PropertyDef[];
  groupPropId: string;
  sorts: SortRule[];
  onMoveCard: (
    blockId: string,
    targetOptionId: string | null,
    newRank: string | null,
  ) => Promise<void>;
  onAddCardInColumn: (targetOptionId: string | null, rank: string) => Promise<void>;
  onDeleteRow: (blockId: string) => void;
}

export function BoardView({
  columns,
  propertyDefs,
  groupPropId,
  sorts,
  onMoveCard,
  onAddCardInColumn,
  onDeleteRow,
}: BoardViewProps) {
  const selectItem = useWorkspaceStore((s) => s.selectItem);
  const { t } = useI18n();
  const [dragInfo, setDragInfo] = useState<{ blockId: string; fromOptionId: string | null } | null>(
    null,
  );
  const [hoverCol, setHoverCol] = useState<string | null>(null);
  const [hoverCard, setHoverCard] = useState<{ id: string; pos: 'before' | 'after' } | null>(null);

  const hasCustomSorts = sorts.length > 0;
  // 卡片上预览前 3 个非分组属性
  const previewProps = propertyDefs.filter((p) => p.id !== groupPropId).slice(0, 3);

  const colKey = (optId: string | null) => optId ?? '__UNGROUPED__';

  const handleDropOnColumn = async (
    col: BoardColumnResult,
    targetCardId: string | null,
    pos: 'before' | 'after' = 'after',
  ) => {
    if (!dragInfo) return;
    const { blockId, fromOptionId } = dragInfo;
    setDragInfo(null);
    setHoverCol(null);
    setHoverCard(null);

    // 存在自定义排序时，同列拖排无意义，直接跳过；跨列则只更新分组值
    if (hasCustomSorts) {
      if (fromOptionId === col.option_id) return;
      await onMoveCard(blockId, col.option_id, null);
      return;
    }

    // 无自定义排序时计算精准 rank（先剔除 dragId 防碰撞）
    const siblings = col.rows.filter((r) => r.block.id !== blockId);
    let insertIdx = siblings.length;
    if (targetCardId) {
      const idx = siblings.findIndex((r) => r.block.id === targetCardId);
      if (idx !== -1) {
        insertIdx = pos === 'before' ? idx : idx + 1;
      }
    }

    if (fromOptionId === col.option_id) {
      const oldIdx = col.rows.findIndex((r) => r.block.id === blockId);
      if (oldIdx === insertIdx) return;
    }

    const prevRank = insertIdx > 0 ? siblings[insertIdx - 1].block.rank : null;
    const nextRank = insertIdx < siblings.length ? siblings[insertIdx].block.rank : null;
    const newRank = generateKeyBetween(prevRank, nextRank);
    await onMoveCard(blockId, col.option_id, newRank);
  };

  return (
    <div className="board-root">
      {hasCustomSorts && (
        <div className="board-sort-notice">
          <Info size={13} /> {t.boardSortNotice}
        </div>
      )}

      <div className="board-columns">
        {columns.map((col) => {
          const key = colKey(col.option_id);
          const isOver = hoverCol === key;

          return (
            <div
              key={key}
              className={`board-col ${isOver ? 'drag-over' : ''}`}
              onDragOver={(e) => {
                if (!dragInfo) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                setHoverCol(key);
              }}
              onDragLeave={(e) => {
                if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                if (hoverCol === key) setHoverCol(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                void handleDropOnColumn(col, null, 'after');
              }}
            >
              <div className="board-col-header">
                <span className="board-col-pill" style={{ backgroundColor: col.color }}>
                  {col.label}
                </span>
                <span className="board-col-count">{col.total}</span>
              </div>

              <div className="board-cards">
                {col.rows.map((row) => {
                  const title = String(
                    (row.block.content as { title?: string }).title || row.block.plain_text || t.untitled,
                  );
                  const cardDropClass =
                    !hasCustomSorts && hoverCard?.id === row.block.id
                      ? `card-drop-${hoverCard.pos}`
                      : '';

                  return (
                    <div
                      key={row.block.id}
                      draggable
                      className={[
                        'board-card',
                        dragInfo?.blockId === row.block.id ? 'dragging' : '',
                        cardDropClass,
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      onDragStart={(e) => {
                        setDragInfo({ blockId: row.block.id, fromOptionId: col.option_id });
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('text/plain', row.block.id);
                      }}
                      onDragEnd={() => {
                        setDragInfo(null);
                        setHoverCol(null);
                        setHoverCard(null);
                      }}
                      onDragOver={(e) => {
                        if (!dragInfo || dragInfo.blockId === row.block.id) return;
                        e.preventDefault();
                        e.stopPropagation();
                        setHoverCol(key);
                        if (!hasCustomSorts) {
                          const rect = e.currentTarget.getBoundingClientRect();
                          const pos = e.clientY - rect.top < rect.height / 2 ? 'before' : 'after';
                          setHoverCard({ id: row.block.id, pos });
                        }
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const pos = hoverCard?.id === row.block.id ? hoverCard.pos : 'after';
                        void handleDropOnColumn(col, row.block.id, pos);
                      }}
                    >
                      <div className="board-card-top">
                        <span className="board-card-title">{title}</span>
                        <div className="board-card-actions">
                          <button
                            type="button"
                            title={t.boardOpenCardTooltip}
                            onClick={() => void selectItem(row.block.id, 'page')}
                          >
                            <ExternalLink size={12} />
                          </button>
                          <button
                            type="button"
                            title={t.moveToTrash}
                            onClick={() => onDeleteRow(row.block.id)}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>

                      <div className="board-card-meta">
                        {previewProps.map((prop) => (
                          <CardPropBadge key={prop.id} prop={prop} row={row} />
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>

              <button
                type="button"
                className="board-add-card-btn"
                onClick={() => {
                  const lastRank =
                    col.rows.length > 0 ? col.rows[col.rows.length - 1].block.rank : null;
                  void onAddCardInColumn(col.option_id, generateKeyBetween(lastRank, null));
                }}
              >
                <Plus size={13} /> {t.boardAddCard}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CardPropBadge({ prop, row }: { prop: PropertyDef; row: HydratedRow }) {
  const cell = row.properties[prop.id];
  if (!cell) return null;

  if (prop.prop_type === 'number' && cell.num !== null) {
    return (
      <span className="card-prop-chip">
        {prop.name}: {cell.num}
      </span>
    );
  }
  if (prop.prop_type === 'checkbox') {
    return <span className="card-prop-chip">{cell.num === 1 ? `☑ ${prop.name}` : `☐ ${prop.name}`}</span>;
  }
  if (prop.prop_type === 'date' && cell.num !== null) {
    return <span className="card-prop-chip">📅 {msToUtcDateStr(cell.num)}</span>;
  }
  if (prop.prop_type === 'multi_select' && cell.multi.length > 0) {
    return (
      <>
        {cell.multi.map((id) => {
          const opt = prop.config.options?.find((o) => o.id === id);
          return (
            <span
              key={id}
              className="card-prop-chip"
              style={{ backgroundColor: opt?.color || '#f3f4f6' }}
            >
              {opt?.label || id}
            </span>
          );
        })}
      </>
    );
  }
  if (prop.prop_type === 'select' && cell.text) {
    const opt = prop.config.options?.find((o) => o.id === cell.text);
    return (
      <span className="card-prop-chip" style={{ backgroundColor: opt?.color || '#f3f4f6' }}>
        {opt?.label || cell.text}
      </span>
    );
  }
  if (prop.prop_type === 'relation' && cell.relations.length > 0) {
    return (
      <span className="card-prop-chip">
        🔗 {cell.relations.map((r) => r.target_title).join(', ')}
      </span>
    );
  }
  if (cell.text) {
    return <span className="card-prop-chip">{cell.text.slice(0, 20)}</span>;
  }
  return null;
}
