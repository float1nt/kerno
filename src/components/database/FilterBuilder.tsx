import { Plus, Trash2 } from 'lucide-react';
import type {
  FilterNode,
  FilterOp,
  FilterRule,
  LogicalOp,
  PropertyDef,
  PropType,
} from '../../../shared/types';
import { useI18n, type I18nMessages } from '../../i18n';
import { KernoSelect } from '../ui/KernoSelect';
import { msToUtcDateStr, utcDateStrToMs } from './PropertyCell';

interface FilterBuilderProps {
  propertyDefs: PropertyDef[];
  filter: FilterNode | null | undefined;
  onChange: (next: FilterNode | null) => void;
}

function getOpsForType(
  ptype: PropType | '$title',
  t: I18nMessages,
): Array<{ op: FilterOp; label: string; needsValue: boolean }> {
  if (ptype === '$title' || ptype === 'text' || ptype === 'url') {
    return [
      { op: 'contains', label: t.filterOp.contains, needsValue: true },
      { op: 'not_contains', label: t.filterOp.not_contains, needsValue: true },
      { op: 'eq', label: t.filterOp.eq, needsValue: true },
      { op: 'is_empty', label: t.filterOp.is_empty, needsValue: false },
      { op: 'is_not_empty', label: t.filterOp.is_not_empty, needsValue: false },
    ];
  }
  if (ptype === 'number') {
    return [
      { op: 'eq', label: '=', needsValue: true },
      { op: 'neq', label: '≠', needsValue: true },
      { op: 'gt', label: '>', needsValue: true },
      { op: 'gte', label: '≥', needsValue: true },
      { op: 'lt', label: '<', needsValue: true },
      { op: 'lte', label: '≤', needsValue: true },
      { op: 'is_empty', label: t.filterOp.is_empty, needsValue: false },
      { op: 'is_not_empty', label: t.filterOp.is_not_empty, needsValue: false },
    ];
  }
  if (ptype === 'select') {
    return [
      { op: 'eq', label: t.filterOp.is, needsValue: true },
      { op: 'neq', label: t.filterOp.is_not, needsValue: true },
      { op: 'is_empty', label: t.filterOp.is_empty, needsValue: false },
      { op: 'is_not_empty', label: t.filterOp.is_not_empty, needsValue: false },
    ];
  }
  if (ptype === 'multi_select') {
    return [
      { op: 'has_any', label: t.filterOp.has_any, needsValue: true },
      { op: 'has_all', label: t.filterOp.has_all, needsValue: true },
      { op: 'is_empty', label: t.filterOp.is_empty, needsValue: false },
      { op: 'is_not_empty', label: t.filterOp.is_not_empty, needsValue: false },
    ];
  }
  if (ptype === 'checkbox') {
    return [{ op: 'eq', label: t.filterOp.is_bool, needsValue: true }];
  }
  if (ptype === 'date') {
    return [
      { op: 'between', label: t.filterOp.between, needsValue: true },
      { op: 'is_empty', label: t.filterOp.is_empty, needsValue: false },
      { op: 'is_not_empty', label: t.filterOp.is_not_empty, needsValue: false },
    ];
  }
  if (ptype === 'relation') {
    return [
      { op: 'is_not_empty', label: t.filterOp.linked, needsValue: false },
      { op: 'is_empty', label: t.filterOp.unlinked, needsValue: false },
    ];
  }
  return [{ op: 'is_not_empty', label: t.filterOp.is_not_empty, needsValue: false }];
}

function normalizeGroup(filter: FilterNode | null | undefined): { op: LogicalOp; rules: FilterRule[] } {
  if (!filter) return { op: 'and', rules: [] };
  if (filter.kind === 'rule') return { op: 'and', rules: [filter.rule] };
  const rules: FilterRule[] = [];
  for (const child of filter.children) {
    if (child.kind === 'rule') rules.push(child.rule);
  }
  return { op: filter.op, rules };
}

function defaultRuleFor(propId: string, propDefs: PropertyDef[]): FilterRule {
  if (propId === '$title') return { prop_id: '$title', op: 'contains', value: '' };
  const def = propDefs.find((p) => p.id === propId);
  const ptype = def?.prop_type ?? 'text';
  if (ptype === 'select') {
    return { prop_id: propId, op: 'eq', value: def?.config.options?.[0]?.id ?? '' };
  }
  if (ptype === 'multi_select') {
    const first = def?.config.options?.[0]?.id;
    return { prop_id: propId, op: 'has_any', value: first ? [first] : [] };
  }
  if (ptype === 'checkbox') {
    return { prop_id: propId, op: 'eq', value: true };
  }
  if (ptype === 'number') {
    return { prop_id: propId, op: 'gte', value: 0 };
  }
  if (ptype === 'date') {
    const today = utcDateStrToMs(new Date().toISOString().slice(0, 10));
    return { prop_id: propId, op: 'between', value: { start: today, end: today + 7 * 86400_000 } };
  }
  if (ptype === 'relation') {
    return { prop_id: propId, op: 'is_not_empty' };
  }
  return { prop_id: propId, op: 'contains', value: '' };
}

export function FilterBuilder({ propertyDefs, filter, onChange }: FilterBuilderProps) {
  const { t } = useI18n();
  const { op: logicalOp, rules } = normalizeGroup(filter);

  const emit = (nextOp: LogicalOp, nextRules: FilterRule[]) => {
    if (nextRules.length === 0) {
      onChange(null);
      return;
    }
    onChange({
      kind: 'group',
      op: nextOp,
      children: nextRules.map((rule) => ({ kind: 'rule', rule })),
    });
  };

  const addRule = () => {
    emit(logicalOp, [...rules, defaultRuleFor('$title', propertyDefs)]);
  };

  const updateRule = (idx: number, patch: FilterRule) => {
    emit(
      logicalOp,
      rules.map((r, i) => (i === idx ? patch : r)),
    );
  };

  const removeRule = (idx: number) => {
    emit(
      logicalOp,
      rules.filter((_, i) => i !== idx),
    );
  };

  return (
    <div className="filter-builder">
      {rules.map((rule, idx) => {
        const def = propertyDefs.find((p) => p.id === rule.prop_id);
        const ptype: PropType | '$title' = rule.prop_id === '$title' ? '$title' : (def?.prop_type ?? 'text');
        const ops = getOpsForType(ptype, t);
        const curOpMeta = ops.find((o) => o.op === rule.op) ?? ops[0];

        return (
          <div key={idx} className="filter-rule-row">
            {idx === 0 ? (
              <span className="filter-prefix">{t.filterWhen}</span>
            ) : (
              <KernoSelect
                variant="inline"
                className="filter-logic-select"
                value={logicalOp}
                options={[
                  { value: 'and', label: t.filterAnd },
                  { value: 'or', label: t.filterOr },
                ]}
                onChange={(v) => emit(v as LogicalOp, rules)}
              />
            )}

            <KernoSelect
              variant="inline"
              className="filter-select"
              value={rule.prop_id}
              options={[
                { value: '$title', label: t.filterTitleField },
                ...propertyDefs.map((p) => ({ value: p.id, label: p.name })),
              ]}
              onChange={(v) => updateRule(idx, defaultRuleFor(v, propertyDefs))}
            />

            <KernoSelect
              variant="inline"
              className="filter-select"
              value={rule.op}
              options={ops.map((o) => ({ value: o.op, label: o.label }))}
              onChange={(v) => {
                const nextOp = v as FilterOp;
                const meta = ops.find((o) => o.op === nextOp);
                updateRule(idx, {
                  ...rule,
                  op: nextOp,
                  value: meta?.needsValue ? rule.value : null,
                });
              }}
            />

            {curOpMeta.needsValue && (
              <RuleValueInput
                ptype={ptype}
                def={def}
                rule={rule}
                onChange={(val) => updateRule(idx, { ...rule, value: val })}
              />
            )}

            <button
              type="button"
              className="icon-danger-btn"
              title={t.filterRemoveTooltip}
              onClick={() => removeRule(idx)}
            >
              <Trash2 size={13} />
            </button>
          </div>
        );
      })}

      <div className="filter-builder-footer">
        <button type="button" className="subtle-btn" onClick={addRule}>
          <Plus size={13} /> {t.filterAddRule}
        </button>
        {rules.length > 0 && (
          <button type="button" className="subtle-btn" onClick={() => onChange(null)}>
            {t.filterClearAll}
          </button>
        )}
      </div>
    </div>
  );
}

function RuleValueInput({
  ptype,
  def,
  rule,
  onChange,
}: {
  ptype: PropType | '$title';
  def?: PropertyDef;
  rule: FilterRule;
  onChange: (val: FilterRule['value']) => void;
}) {
  const { t } = useI18n();
  if (ptype === 'select') {
    const opts = def?.config.options ?? [];
    return (
      <KernoSelect
        variant="inline"
        className="filter-select"
        value={typeof rule.value === 'string' ? rule.value : ''}
        placeholder={t.filterSelectPlaceholder}
        allowClear
        clearLabel={t.selectClear}
        options={opts.map((o) => ({ value: o.id, label: o.label, color: o.color }))}
        onChange={(v) => onChange(v)}
      />
    );
  }

  if (ptype === 'multi_select') {
    const opts = def?.config.options ?? [];
    const selected = new Set(Array.isArray(rule.value) ? rule.value : []);
    return (
      <div className="multi-tags">
        {opts.map((o) => {
          const active = selected.has(o.id);
          return (
            <button
              key={o.id}
              type="button"
              className={`tag-pill ${active ? 'active' : ''}`}
              style={active ? { backgroundColor: o.color } : undefined}
              onClick={() => {
                const next = new Set(selected);
                if (active) next.delete(o.id);
                else next.add(o.id);
                onChange(Array.from(next));
              }}
            >
              {o.label}
            </button>
          );
        })}
      </div>
    );
  }

  if (ptype === 'checkbox') {
    return (
      <KernoSelect
        variant="inline"
        className="filter-select"
        value={rule.value === false ? 'false' : 'true'}
        options={[
          { value: 'true', label: t.filterChecked },
          { value: 'false', label: t.filterUnchecked },
        ]}
        onChange={(v) => onChange(v === 'true')}
      />
    );
  }

  if (ptype === 'number') {
    return (
      <input
        type="number"
        className="filter-value-input num"
        value={typeof rule.value === 'number' ? rule.value : ''}
        onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))}
      />
    );
  }

  if (ptype === 'date') {
    const range =
      rule.value && typeof rule.value === 'object' && 'start' in rule.value
        ? rule.value
        : { start: utcDateStrToMs(new Date().toISOString().slice(0, 10)), end: utcDateStrToMs(new Date().toISOString().slice(0, 10)) };
    return (
      <div className="cell-date-group">
        <input
          type="date"
          className="filter-value-input"
          value={msToUtcDateStr(range.start)}
          onChange={(e) => {
            if (e.target.value) onChange({ ...range, start: utcDateStrToMs(e.target.value) });
          }}
        />
        <span className="date-sep">~</span>
        <input
          type="date"
          className="filter-value-input"
          value={msToUtcDateStr(range.end)}
          onChange={(e) => {
            if (e.target.value) onChange({ ...range, end: utcDateStrToMs(e.target.value) });
          }}
        />
      </div>
    );
  }

  return (
    <input
      className="filter-value-input"
      placeholder={t.filterValuePlaceholder}
      value={typeof rule.value === 'string' ? rule.value : ''}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
