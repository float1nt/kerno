import { useState } from 'react';
import { Calendar, Columns3, Plus, Table2, Trash2 } from 'lucide-react';
import type { DatabaseView, ViewType } from '../../../shared/types';
import { useI18n } from '../../i18n';

interface ViewTabsBarProps {
  views: DatabaseView[];
  activeViewId: string;
  onSelect: (viewId: string) => void;
  onCreate: (viewType: 'table' | 'board' | 'calendar') => Promise<void>;
  onRename: (view: DatabaseView, newName: string) => Promise<void>;
  onDelete: (viewId: string) => Promise<void>;
}

function ViewIcon({ type }: { type: ViewType }) {
  if (type === 'board') return <Columns3 size={13} />;
  if (type === 'calendar') return <Calendar size={13} />;
  return <Table2 size={13} />;
}

export function ViewTabsBar({
  views,
  activeViewId,
  onSelect,
  onCreate,
  onRename,
  onDelete,
}: ViewTabsBarProps) {
  const { t } = useI18n();
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');

  return (
    <div className="view-tabs-bar">
      {views.map((v) => {
        const active = v.id === activeViewId;
        const isEditing = editingId === v.id;

        return (
          <div
            key={v.id}
            className={`view-tab ${active ? 'active' : ''}`}
            onClick={() => onSelect(v.id)}
            onDoubleClick={() => {
              setEditingId(v.id);
              setDraftName(v.name);
            }}
          >
            <ViewIcon type={v.view_type} />
            {isEditing ? (
              <input
                autoFocus
                className="view-tab-input"
                value={draftName}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setDraftName(e.target.value)}
                onBlur={() => {
                  const trimmed = draftName.trim();
                  setEditingId(null);
                  if (trimmed && trimmed !== v.name) void onRename(v, trimmed);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                  if (e.key === 'Escape') setEditingId(null);
                }}
              />
            ) : (
              <span>{v.name}</span>
            )}
            {active && views.length > 1 && !isEditing && (
              <button
                type="button"
                className="view-tab-del"
                title={t.viewDeleteTooltip}
                onClick={(e) => {
                  e.stopPropagation();
                  void onDelete(v.id);
                }}
              >
                <Trash2 size={11} />
              </button>
            )}
          </div>
        );
      })}

      <div className="view-add-wrap">
        <button
          type="button"
          className="view-add-btn"
          title={t.viewAddTooltip}
          onClick={() => setAddMenuOpen((v) => !v)}
        >
          <Plus size={13} /> {t.viewAddBtn}
        </button>

        {addMenuOpen && (
          <div className="view-add-menu">
            <button
              type="button"
              onClick={() => {
                setAddMenuOpen(false);
                void onCreate('table');
              }}
            >
              <Table2 size={14} /> {t.viewTypeTable}
            </button>
            <button
              type="button"
              onClick={() => {
                setAddMenuOpen(false);
                void onCreate('board');
              }}
            >
              <Columns3 size={14} /> {t.viewTypeBoard}
            </button>
            <button
              type="button"
              onClick={() => {
                setAddMenuOpen(false);
                void onCreate('calendar');
              }}
            >
              <Calendar size={14} /> {t.viewTypeCalendar}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
