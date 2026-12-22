import { useState } from 'react';
import { ArrowDown, ArrowUp, ExternalLink, Plus, Settings2, Trash2 } from 'lucide-react';
import type {
  HydratedRow,
  PropertyDef,
  PropertyValueInput,
  SortRule,
} from '../../../../shared/types';
import { useI18n } from '../../../i18n';
import { useWorkspaceStore } from '../../../store/workspaceStore';
import { PropertyCell } from '../PropertyCell';

interface TableViewProps {
  propertyDefs: PropertyDef[];
  rows: HydratedRow[];
  sorts: SortRule[];
  onToggleSort: (propId: string) => void;
  onUpdateRowTitle: (row: HydratedRow, newTitle: string) => void;
  onUpdateCell: (blockId: string, propId: string, val: PropertyValueInput) => void;
  onUpdateRelations: (
    blockId: string,
    propId: string,
    targets: Array<{ target_id: string; rank: string }>,
  ) => void;
  onDeleteRow: (blockId: string) => void;
  onAddProperty: () => void;
  onEditProperty: (prop: PropertyDef) => void;
}

export function TableView({
  propertyDefs,
  rows,
  sorts,
  onToggleSort,
  onUpdateRowTitle,
  onUpdateCell,
  onUpdateRelations,
  onDeleteRow,
  onAddProperty,
  onEditProperty,
}: TableViewProps) {
  const selectItem = useWorkspaceStore((s) => s.selectItem);
  const { t } = useI18n();
  const [hoveredRowId, setHoveredRowId] = useState<string | null>(null);

  return (
    <div className="db-table-wrap">
      <table className="db-table">
        <thead>
          <tr>
            <th onClick={() => onToggleSort('$title')} className="sortable-th">
              <div className="th-inner">
                <span>{t.colTitle}</span>
                <SortIndicator sorts={sorts} propId="$title" />
              </div>
            </th>
            {propertyDefs.map((prop) => (
              <th key={prop.id} className="sortable-th" onClick={() => onToggleSort(prop.id)}>
                <div className="th-inner">
                  <span>{prop.name}</span>
                  <SortIndicator sorts={sorts} propId={prop.id} />
                  <button
                    type="button"
                    className="th-edit-btn"
                    title={t.colEditTooltip(prop.name)}
                    onClick={(e) => {
                      e.stopPropagation();
                      onEditProperty(prop);
                    }}
                  >
                    <Settings2 size={12} />
                  </button>
                </div>
              </th>
            ))}
            <th style={{ width: 88 }}>
              <button
                type="button"
                className="th-add-prop-btn"
                title={t.colAddTooltip}
                onClick={onAddProperty}
              >
                <Plus size={13} /> {t.colAddShort}
              </button>
            </th>
          </tr>
        </thead>
        <tbody onMouseLeave={() => setHoveredRowId(null)}>
          {rows.map((row) => {
            const isHovered = hoveredRowId === row.block.id;
            return (
            <tr
              key={row.block.id}
              onMouseEnter={() => setHoveredRowId(row.block.id)}
            >
              <td className="title-cell">
                <div className="title-cell-inner">
                  <input
                    key={`${row.block.id}:title:${row.block.plain_text}`}
                    className="cell-text-input"
                    defaultValue={String(
                      (row.block.content as { title?: string }).title || row.block.plain_text,
                    )}
                    onBlur={(e) => {
                      const v = e.target.value.trim();
                      if (v !== row.block.plain_text) {
                        onUpdateRowTitle(row, v || t.untitled);
                      }
                    }}
                  />
                  {isHovered && (
                    <button
                      type="button"
                      className="open-row-btn"
                      title={t.openRowTooltip}
                      onClick={() => void selectItem(row.block.id, 'page')}
                    >
                      <ExternalLink size={12} /> {t.openRow}
                    </button>
                  )}
                </div>
              </td>

              {propertyDefs.map((prop) => (
                <td key={prop.id}>
                  <PropertyCell
                    prop={prop}
                    row={row}
                    onCommit={(val) => onUpdateCell(row.block.id, prop.id, val)}
                    onCommitRelations={(targets) => onUpdateRelations(row.block.id, prop.id, targets)}
                  />
                </td>
              ))}

              <td>
                <button
                  type="button"
                  className="icon-danger-btn"
                  title={t.moveToTrash}
                  onClick={() => onDeleteRow(row.block.id)}
                >
                  <Trash2 size={14} />
                </button>
              </td>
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
        </tbody>
      </table>
    </div>
  );
}

function SortIndicator({ sorts, propId }: { sorts: SortRule[]; propId: string }) {
  const s = sorts.find((x) => x.prop_id === propId);
  if (!s) return null;
  return s.dir === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />;
}
