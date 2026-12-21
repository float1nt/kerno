import { useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import { v7 as uuidv7 } from 'uuid';
import { generateKeyBetween } from 'fractional-indexing';
import type { PropertyDef, PropType, SelectOption } from '../../../shared/types';
import { useWorkspaceStore } from '../../store/workspaceStore';

const PROP_TYPE_OPTIONS: Array<{ value: PropType; label: string }> = [
  { value: 'text', label: '文本 (Text)' },
  { value: 'number', label: '数字 (Number)' },
  { value: 'select', label: '单选 (Select)' },
  { value: 'multi_select', label: '多选 (Multi-select)' },
  { value: 'date', label: '日期 (Date)' },
  { value: 'checkbox', label: '复选框 (Checkbox)' },
  { value: 'url', label: '链接 (URL)' },
  { value: 'relation', label: '跨表关联 (Relation)' },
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
  onClose,
  onSave,
  onDelete,
}: PropertySchemaModalProps) {
  const navItems = useWorkspaceStore((s) => s.navItems);
  const databases = navItems.filter((n) => n.type === 'database');

  const [name, setName] = useState(editingProp?.name ?? '');
  const [propType, setPropType] = useState<PropType>(editingProp?.prop_type ?? 'text');
  const [options, setOptions] = useState<SelectOption[]>(
    editingProp?.config.options ?? [
      { id: `opt_${uuidv7().slice(-8)}`, label: '选项 1', color: OPTION_PALETTE[1] },
      { id: `opt_${uuidv7().slice(-8)}`, label: '选项 2', color: OPTION_PALETTE[2] },
    ],
  );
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
        rank: editingProp?.rank ?? generateKeyBetween(lastRank, null),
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
          <strong>{editingProp ? `编辑列「${editingProp.name}」` : '新增数据库列'}</strong>
          <button type="button" className="search-close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="schema-modal-body">
          <label className="schema-field">
            <span>列名称</span>
            <input
              autoFocus
              required
              placeholder="例如：负责人、难度、关联项目..."
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          <label className="schema-field">
            <span>数据类型</span>
            <select
              value={propType}
              disabled={Boolean(editingProp)}
              onChange={(e) => setPropType(e.target.value as PropType)}
            >
              {PROP_TYPE_OPTIONS.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
            {editingProp && <small className="schema-hint">为保障已有索引一致性，列类型创建后锁定</small>}
          </label>

          {needsOptions && (
            <div className="schema-field">
              <span>选项列表与颜色</span>
              <div className="schema-options-list">
                {options.map((opt, idx) => (
                  <div key={opt.id} className="schema-option-row">
                    <button
                      type="button"
                      className="color-dot-btn"
                      style={{ backgroundColor: opt.color }}
                      title="点击切换颜色"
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
                      title="移除选项"
                      onClick={() => setOptions((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
              <div className="schema-add-opt-row">
                <input
                  placeholder="输入新选项名称..."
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
                  <Plus size={13} /> 添加
                </button>
              </div>
            </div>
          )}

          {propType === 'relation' && (
            <label className="schema-field">
              <span>关联目标数据库</span>
              <select value={targetDbId} onChange={(e) => setTargetDbId(e.target.value)}>
                {databases.map((db) => (
                  <option key={db.id} value={db.id}>
                    {db.icon} {db.title} {db.id === dbId ? '(当前库)' : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        <div className="schema-modal-footer">
          {editingProp && onDelete ? (
            confirmDelete ? (
              <div className="confirm-delete-row">
                <span>删除将清空本列数据，确认？</span>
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
                  确认删除
                </button>
                <button type="button" className="subtle-btn" onClick={() => setConfirmDelete(false)}>
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="subtle-btn danger-text-btn"
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 size={13} /> 删除此列
              </button>
            )
          ) : (
            <span />
          )}

          <div className="schema-modal-actions">
            <button type="button" className="subtle-btn" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="primary-btn" disabled={saving || !name.trim()}>
              {saving ? '保存中...' : '保存'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
