import { useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import { v7 as uuidv7 } from 'uuid';
import { generateKeyBetween } from 'fractional-indexing';
import type { PropertyDef, PropType, SelectOption } from '../../../shared/types';
import { useI18n } from '../../i18n';
import { useWorkspaceStore } from '../../store/workspaceStore';
import { KernoSelect } from '../ui/KernoSelect';

const PROP_TYPE_KEYS: PropType[] = [
  'text',
  'number',
  'select',
  'multi_select',
  'date',
  'checkbox',
  'url',
  'relation',
];

const OPTION_PALETTE = [
  '#e5e7eb',
  '#dbeafe',
  '#dcfce7',
  '#fef3c7',
  '#fee2e2',
  '#ede9fe',
  '#ffedd5',
  '#cffafe',
];

interface PropertySchemaModalProps {
  dbId: string;
  existingProps: PropertyDef[];
  editingProp: PropertyDef | null; // null = 新增列
  initialRank?: string;
  onClose: () => void;
  onSave: (prop: {
    id: string;
    name: string;
    prop_type: PropType;
    config: Record<string, unknown>;
    rank: string;
  }) => Promise<void>;
  onDelete?: (propId: string) => Promise<void>;
}

export function PropertySchemaModal({
  dbId,
  existingProps,
  editingProp,
  initialRank,
  onClose,
  onSave,
  onDelete,
}: PropertySchemaModalProps) {
  const navItems = useWorkspaceStore((s) => s.navItems);
  const { t } = useI18n();
  const databases = navItems.filter((n) => n.type === 'database');

  const [name, setName] = useState(editingProp?.name ?? '');
  const [propType, setPropType] = useState<PropType>(editingProp?.prop_type ?? 'text');
  const [options, setOptions] = useState<SelectOption[]>(() => {
    if (editingProp) {
      return editingProp.config.options ?? [];
    }
    return [
      { id: `opt_${uuidv7().slice(-8)}`, label: t.schemaDefaultOpt1, color: OPTION_PALETTE[1] },
      { id: `opt_${uuidv7().slice(-8)}`, label: t.schemaDefaultOpt2, color: OPTION_PALETTE[2] },
    ];
  });
  const [newOptLabel, setNewOptLabel] = useState('');
  const [targetDbId, setTargetDbId] = useState<string>(
    editingProp?.config.target_db_id ?? databases.find((d) => d.id !== dbId)?.id ?? databases[0]?.id ?? '',
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [saving, setSaving] = useState(false);

  const needsOptions = propType === 'select' || propType === 'multi_select';

  const handleAddOption = () => {
    const label = newOptLabel.trim();
    if (!label) return;
    setOptions((prev) => [
      ...prev,
      {
        id: `opt_${uuidv7().slice(-8)}`,
        label,
        color: OPTION_PALETTE[prev.length % OPTION_PALETTE.length],
      },
    ]);
    setNewOptLabel('');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setSaving(true);
    try {
      const sorted = [...existingProps].sort((a, b) => (a.rank < b.rank ? -1 : 1));
      const lastRank = sorted.length > 0 ? sorted[sorted.length - 1].rank : null;
      const config: Record<string, unknown> = {};
      if (needsOptions) {
        config.options = options.filter((o) => o.label.trim().length > 0);
      }
      if (propType === 'relation') {
        config.target_db_id = targetDbId;
      }

      await onSave({
        id: editingProp?.id ?? `p_${uuidv7()}`,
        name: trimmed,
        prop_type: propType,
        config,
        rank: editingProp?.rank ?? initialRank ?? generateKeyBetween(lastRank, null),
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="schema-modal" onClick={(e) => e.stopPropagation()} onSubmit={handleSubmit}>
        <div className="schema-modal-header">
          <strong>{editingProp ? t.schemaEditTitle(editingProp.name) : t.schemaNewTitle}</strong>
          <button type="button" className="search-close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="schema-modal-body">
          <label className="schema-field">
            <span>{t.schemaColName}</span>
            <input
              autoFocus
              required
              placeholder={t.schemaColNamePlaceholder}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          <div className="schema-field">
            <span>{t.schemaDataType}</span>
            <KernoSelect
              variant="field"
              value={propType}
              options={PROP_TYPE_KEYS.map((key) => ({ value: key, label: t.propTypes[key] }))}
              onChange={(v) => setPropType(v as PropType)}
            />
            {editingProp && propType !== editingProp.prop_type && (
              <small className="schema-hint schema-hint-warn">{t.schemaTypeConvertHint}</small>
            )}
          </div>

          {needsOptions && (
            <div className="schema-field">
              <span>{t.schemaOptionsLabel}</span>
              <div className="schema-options-list">
                {options.map((opt, idx) => (
                  <div key={opt.id} className="schema-option-row">
                    <button
                      type="button"
                      className="color-dot-btn"
                      style={{ backgroundColor: opt.color }}
                      title={t.schemaColorTooltip}
                      onClick={() => {
                        const nextColor =
                          OPTION_PALETTE[(OPTION_PALETTE.indexOf(opt.color) + 1) % OPTION_PALETTE.length];
                        setOptions((prev) =>
                          prev.map((o, i) => (i === idx ? { ...o, color: nextColor } : o)),
                        );
                      }}
                    />
                    <input
                      value={opt.label}
                      onChange={(e) => {
                        const v = e.target.value;
                        setOptions((prev) => prev.map((o, i) => (i === idx ? { ...o, label: v } : o)));
                      }}
                    />
                    <button
                      type="button"
                      className="icon-danger-btn"
                      title={t.schemaRemoveOptTooltip}
                      onClick={() => setOptions((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
              <div className="schema-add-opt-row">
                <input
                  placeholder={t.schemaNewOptPlaceholder}
                  value={newOptLabel}
                  onChange={(e) => setNewOptLabel(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddOption();
                    }
                  }}
                />
                <button type="button" className="subtle-btn" onClick={handleAddOption}>
                  <Plus size={13} /> {t.schemaAddOpt}
                </button>
              </div>
            </div>
          )}

          {propType === 'relation' && (
            <div className="schema-field">
              <span>{t.schemaTargetDb}</span>
              <KernoSelect
                variant="field"
                value={targetDbId}
                options={databases.map((db) => ({
                  value: db.id,
                  label: `${db.icon} ${db.title}${db.id === dbId ? t.schemaCurrentDbSuffix : ''}`,
                }))}
                onChange={(v) => setTargetDbId(v)}
              />
            </div>
          )}
        </div>

        <div className="schema-modal-footer">
          {editingProp && onDelete ? (
            confirmDelete ? (
              <div className="confirm-delete-row">
                <span>{t.schemaConfirmDelete}</span>
                <button
                  type="button"
                  className="danger-btn"
                  disabled={saving}
                  onClick={async () => {
                    setSaving(true);
                    try {
                      await onDelete(editingProp.id);
                      onClose();
                    } finally {
                      setSaving(false);
                    }
                  }}
                >
                  {t.schemaConfirmDeleteBtn}
                </button>
                <button type="button" className="subtle-btn" onClick={() => setConfirmDelete(false)}>
                  {t.cancel}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="subtle-btn danger-text-btn"
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 size={13} /> {t.schemaDeleteCol}
              </button>
            )
          ) : (
            <span />
          )}

          <div className="schema-modal-actions">
            <button type="button" className="subtle-btn" onClick={onClose}>
              {t.cancel}
            </button>
            <button type="submit" className="primary-btn" disabled={saving || !name.trim()}>
              {saving ? t.saving : t.save}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
