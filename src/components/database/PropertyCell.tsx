import { useEffect, useRef, useState } from 'react';
import { ExternalLink, Link2, Plus, X } from 'lucide-react';
import { generateNKeysBetween } from 'fractional-indexing';
import type {
  DatabaseRowOption,
  HydratedRow,
  PropertyDef,
  PropertyValueInput,
} from '../../../shared/types';
import { apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { useWorkspaceStore } from '../../store/workspaceStore';

interface PropertyCellProps {
  prop: PropertyDef;
  row: HydratedRow;
  onCommit: (val: PropertyValueInput) => void;
  onCommitRelations?: (targets: Array<{ target_id: string; rank: string }>) => void;
  compact?: boolean;
}

/** 统一以 UTC 零点互转 YYYY-MM-DD，杜绝跨时区错位一天 */
export function msToUtcDateStr(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '';
  return new Date(ms).toISOString().slice(0, 10);
}

export function utcDateStrToMs(dateStr: string): number {
  return new Date(`${dateStr}T00:00:00Z`).getTime();
}

export function PropertyCell({
  prop,
  row,
  onCommit,
  onCommitRelations,
  compact = false,
}: PropertyCellProps) {
  const { t } = useI18n();
  const cell = row.properties[prop.id];

  if (prop.prop_type === 'select') {
    const opts = prop.config.options ?? [];
    const cur = cell?.text ?? '';
    const curOpt = opts.find((o) => o.id === cur);
    return (
      <select
        className="cell-select"
        style={{ backgroundColor: curOpt?.color || 'transparent' }}
        value={cur}
        onChange={(e) => {
          const v = e.target.value;
          onCommit(v ? { kind: 'text', val: v } : { kind: 'empty' });
        }}
      >
        <option value="">—</option>
        {opts.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
    );
  }

  if (prop.prop_type === 'multi_select') {
    const opts = prop.config.options ?? [];
    const selected = new Set(cell?.multi ?? []);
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
                onCommit({ kind: 'multi_select', val: Array.from(next) });
              }}
            >
              {o.label}
            </button>
          );
        })}
      </div>
    );
  }

  if (prop.prop_type === 'number') {
    return (
      <input
        type="number"
        key={`${row.block.id}:${prop.id}:${cell?.num ?? ''}`}
        className="cell-num-input"
        defaultValue={cell?.num ?? ''}
        onBlur={(e) => {
          const raw = e.target.value.trim();
          if (raw === '') {
            if (cell?.num !== null && cell?.num !== undefined) onCommit({ kind: 'empty' });
          } else {
            const n = Number(raw);
            if (Number.isFinite(n) && n !== cell?.num) onCommit({ kind: 'number', val: n });
          }
        }}
      />
    );
  }

  if (prop.prop_type === 'checkbox') {
    const checked = cell?.num === 1;
    return (
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onCommit({ kind: 'checkbox', val: e.target.checked })}
      />
    );
  }

  if (prop.prop_type === 'date') {
    const startStr = msToUtcDateStr(cell?.num);
    const hasEnd = cell?.date_end !== null && cell?.date_end !== undefined && cell.date_end !== cell.num;
    const endStr = hasEnd ? msToUtcDateStr(cell?.date_end) : '';

    return (
      <div className="cell-date-group">
        <input
          type="date"
          className="cell-date-input"
          value={startStr}
          onChange={(e) => {
            if (!e.target.value) {
              onCommit({ kind: 'empty' });
            } else {
              const startMs = utcDateStrToMs(e.target.value);
              const keepEnd = hasEnd && cell!.date_end! >= startMs ? cell!.date_end! : startMs;
              onCommit({ kind: 'date', val: { start_ms: startMs, end_ms: keepEnd } });
            }
          }}
        />
        {!compact && startStr && (
          <>
            <span className="date-sep">→</span>
            <input
              type="date"
              className="cell-date-input cell-date-end"
              title={t.endDateTooltip}
              value={endStr}
              min={startStr}
              onChange={(e) => {
                const startMs = utcDateStrToMs(startStr);
                const endMs = e.target.value ? utcDateStrToMs(e.target.value) : startMs;
                onCommit({
                  kind: 'date',
                  val: { start_ms: startMs, end_ms: Math.max(startMs, endMs) },
                });
              }}
            />
          </>
        )}
      </div>
    );
  }

  if (prop.prop_type === 'url') {
    const val = cell?.text ?? '';
    return (
      <div className="cell-url-wrap">
        <input
          key={`${row.block.id}:${prop.id}:${val}`}
          className="cell-text-input"
          placeholder="https://..."
          defaultValue={val}
          onBlur={(e) => {
            const v = e.target.value.trim();
            if (v !== val) onCommit(v ? { kind: 'text', val: v } : { kind: 'empty' });
          }}
        />
        {val && /^https?:\/\//i.test(val) && (
          <a href={val} target="_blank" rel="noreferrer" className="url-open-icon" title={t.openLinkTooltip}>
            <ExternalLink size={12} />
          </a>
        )}
      </div>
    );
  }

  if (prop.prop_type === 'relation') {
    return (
      <RelationCell
        targetDbId={prop.config.target_db_id || ''}
        relations={cell?.relations ?? []}
        onChange={(targets) => onCommitRelations?.(targets)}
      />
    );
  }

  return (
    <input
      key={`${row.block.id}:${prop.id}:${cell?.text ?? ''}`}
      className="cell-text-input"
      defaultValue={cell?.text ?? ''}
      onBlur={(e) => {
        const v = e.target.value;
        if (v !== (cell?.text ?? '')) {
          onCommit(v ? { kind: 'text', val: v } : { kind: 'empty' });
        }
      }}
    />
  );
}

function RelationCell({
  targetDbId,
  relations,
  onChange,
}: {
  targetDbId: string;
  relations: Array<{ target_id: string; target_title: string }>;
  onChange: (targets: Array<{ target_id: string; rank: string }>) => void;
}) {
  const selectItem = useWorkspaceStore((s) => s.selectItem);
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [candidates, setCandidates] = useState<DatabaseRowOption[]>([]);
  const cellRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent) => {
      if (cellRef.current && !cellRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, [open]);

  useEffect(() => {
    if (!open || !targetDbId) return;
    let cancelled = false;
    apiClient
      .getDatabaseRowOptions(targetDbId, query, 40)
      .then((list) => {
        if (!cancelled) setCandidates(list);
      })
      .catch(console.error);
    return () => {
      cancelled = true;
    };
  }, [open, targetDbId, query]);

  const selectedIds = new Set(relations.map((r) => r.target_id));

  const toggleTarget = (id: string) => {
    const nextIds = new Set(selectedIds);
    if (nextIds.has(id)) nextIds.delete(id);
    else nextIds.add(id);
    const arr = Array.from(nextIds);
    const ranks = arr.length > 0 ? generateNKeysBetween(null, null, arr.length) : [];
    onChange(arr.map((target_id, i) => ({ target_id, rank: ranks[i] })));
  };

  return (
    <div ref={cellRef} className="relation-cell">
      <div className="relation-chips">
        {relations.map((rel) => (
          <span key={rel.target_id} className="relation-chip">
            <button
              type="button"
              className="relation-chip-link"
              onClick={() => void selectItem(rel.target_id, 'page')}
            >
              <Link2 size={11} /> {rel.target_title || t.untitled}
            </button>
            <button
              type="button"
              className="relation-chip-rm"
              onClick={() => toggleTarget(rel.target_id)}
            >
              <X size={10} />
            </button>
          </span>
        ))}
        <button
          type="button"
          className="relation-add-btn"
          title={targetDbId ? t.addRelationTooltip : t.missingTargetDbTooltip}
          disabled={!targetDbId}
          onClick={() => setOpen((v) => !v)}
        >
          <Plus size={12} />
        </button>
      </div>

      {open && (
        <div className="relation-popover">
          <div className="relation-popover-head">
            <input
              autoFocus
              placeholder={t.searchRelationPlaceholder}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button type="button" onClick={() => setOpen(false)}>
              <X size={13} />
            </button>
          </div>
          <div className="relation-popover-list">
            {candidates.length === 0 ? (
              <div className="relation-empty">{t.emptyRelationCandidates}</div>
            ) : (
              candidates.map((c) => {
                const checked = selectedIds.has(c.id);
                return (
                  <button
                    key={c.id}
                    type="button"
                    className={`relation-opt ${checked ? 'checked' : ''}`}
                    onClick={() => toggleTarget(c.id)}
                  >
                    <span>{c.icon}</span>
                    <span className="relation-opt-title">{c.title}</span>
                    {checked && <span className="relation-check">✓</span>}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
