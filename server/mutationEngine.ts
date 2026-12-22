import type { DatabaseSync } from 'node:sqlite';
import { v7 as uuidv7 } from 'uuid';
import type { ApplyOpsResult, MutationOp } from '../shared/types.ts';
import { tokenizeForFts } from '../shared/fts.ts';
import type { HlcClock } from './hlc.ts';

/**
 * 全局唯一写库引擎（对应 ARCHITECTURE.md 中的 Mutation Engine）
 * 所有写操作均在单个 SQLite 事务内原子完成：
 * 1. 更新业务表（blocks / property_defs / property_values / database_views / block_links）
 * 2. 按 blocks.seq (= rowid) O(log N) 同步更新 blocks_fts
 * 3. 记录 op_log（含 HLC 与本地 Undo 逆操作载荷）
 */
export class MutationEngine {
  constructor(
    private readonly db: DatabaseSync,
    private readonly clock: HlcClock,
  ) {}

  public applyOps(ops: MutationOp[], recordUndo = true): ApplyOpsResult {
    if (ops.length === 0) {
      return { tx_id: uuidv7(), hlc: this.clock.next(), affected_block_ids: [] };
    }

    const txId = uuidv7();
    const nowMs = Date.now();
    const affected = new Set<string>();
    let lastHlc = '';

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const insLog = this.db.prepare(`
        INSERT INTO op_log
          (op_id, tx_id, hlc, device_id, entity_type, entity_id, op_type, payload, inverse_payload)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const op of ops) {
        const hlc = this.clock.next(nowMs);
        lastHlc = hlc;
        const meta = this.execSingleOp(op, nowMs, hlc, recordUndo);

        if (meta.entityType === 'block') {
          affected.add(meta.entityId);
        }

        insLog.run(
          uuidv7(),
          txId,
          hlc,
          this.clock.deviceId,
          meta.entityType,
          meta.entityId,
          meta.opType,
          JSON.stringify(op),
          meta.inverseOp ? JSON.stringify(meta.inverseOp) : null,
        );
      }

      // 持久化最新 HLC，防止重启时钟回拨
      this.db
        .prepare(
          "INSERT INTO local_meta(key, value) VALUES ('last_hlc', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run(lastHlc);

      this.db.exec('COMMIT');
      return {
        tx_id: txId,
        hlc: lastHlc,
        affected_block_ids: Array.from(affected),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * 按 tx_id 倒序回放 op_log 中的逆操作（用于数据库视图单元格、结构操作等 Undo）
   */
  public undoTx(txId: string): ApplyOpsResult {
    const rows = this.db
      .prepare('SELECT inverse_payload FROM op_log WHERE tx_id = ? AND inverse_payload IS NOT NULL ORDER BY seq DESC')
      .all(txId) as Array<{ inverse_payload: string }>;

    const inverseOps = rows.map((r) => JSON.parse(r.inverse_payload) as MutationOp);
    return this.applyOps(inverseOps, false);
  }

  private execSingleOp(
    op: MutationOp,
    nowMs: number,
    hlc: string,
    recordUndo: boolean,
  ): { entityType: string; entityId: string; opType: string; inverseOp: MutationOp | null } {
    switch (op.op) {
      case 'upsert_block': {
        let inverseOp: MutationOp | null = null;
        if (recordUndo) {
          const prev = this.db
            .prepare('SELECT id, parent_id, page_id, type, rank, content, plain_text FROM blocks WHERE id = ?')
            .get(op.id) as
            | {
                id: string;
                parent_id: string | null;
                page_id: string;
                type: string;
                rank: string;
                content: string;
                plain_text: string;
              }
            | undefined;
          if (prev) {
            inverseOp = {
              op: 'upsert_block',
              id: prev.id,
              parent_id: prev.parent_id,
              page_id: prev.page_id,
              type: prev.type,
              rank: prev.rank,
              content: JSON.parse(prev.content),
              plain_text: prev.plain_text,
              mentions: [],
            };
          } else {
            inverseOp = { op: 'soft_delete_block', id: op.id };
          }
        }

        // 注意：ON CONFLICT 时显式清零 deleted_at / trashed_by，支持编辑区 Cmd+Z 复活块
        const row = this.db
          .prepare(`
            INSERT INTO blocks
              (id, parent_id, page_id, type, rank, content, plain_text, created_at, updated_at, hlc, deleted_at, trashed_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
            ON CONFLICT(id) DO UPDATE SET
              parent_id  = excluded.parent_id,
              page_id    = excluded.page_id,
              type       = excluded.type,
              rank       = excluded.rank,
              content    = excluded.content,
              plain_text = excluded.plain_text,
              updated_at = excluded.updated_at,
              hlc        = excluded.hlc,
              deleted_at = NULL,
              trashed_by = NULL
            RETURNING seq
          `)
          .get(
            op.id,
            op.parent_id,
            op.page_id,
            op.type,
            op.rank,
            JSON.stringify(op.content ?? {}),
            op.plain_text ?? '',
            nowMs,
            nowMs,
            hlc,
          ) as { seq: number };

        // 按 rowid = seq O(log N) 刷新 FTS5
        this.db.prepare('DELETE FROM blocks_fts WHERE rowid = ?').run(row.seq);
        const tokenized = tokenizeForFts(op.plain_text ?? '');
        if (tokenized.length > 0) {
          this.db
            .prepare('INSERT INTO blocks_fts(rowid, tokenized_text) VALUES (?, ?)')
            .run(row.seq, tokenized);
        }

        // 同步正文 @mention 双链（仅链接已存在目标，避免外键报错）
        this.db
          .prepare("DELETE FROM block_links WHERE source_id = ? AND link_type = 'mention'")
          .run(op.id);
        if (op.mentions && op.mentions.length > 0) {
          const checkExists = this.db.prepare('SELECT 1 FROM blocks WHERE id = ?');
          const insLink = this.db.prepare(`
            INSERT OR IGNORE INTO block_links(source_id, target_id, link_type, prop_id, rank)
            VALUES (?, ?, 'mention', '', '')
          `);
          for (const targetId of new Set(op.mentions)) {
            if (targetId && targetId !== op.id && checkExists.get(targetId)) {
              insLink.run(op.id, targetId);
            }
          }
        }

        return { entityType: 'block', entityId: op.id, opType: 'upsert', inverseOp };
      }

      case 'move_block': {
        const prev = this.db
          .prepare('SELECT parent_id, page_id, rank, type FROM blocks WHERE id = ?')
          .get(op.id) as
          | { parent_id: string | null; page_id: string; rank: string; type: string }
          | undefined;

        if (!prev) {
          return { entityType: 'block', entityId: op.id, opType: 'move', inverseOp: null };
        }

        // 防循环嵌套校验（Cycle Guard）：禁止将节点移动到自身或自身任意后代之下
        if (op.new_parent_id !== null) {
          if (op.new_parent_id === op.id) {
            throw new Error(`Cycle detected: cannot move block ${op.id} into itself`);
          }
          const cycleRow = this.db
            .prepare(`
              WITH RECURSIVE descendants(id) AS (
                SELECT id FROM blocks WHERE parent_id = ?
                UNION ALL
                SELECT b.id FROM blocks b
                JOIN descendants d ON b.parent_id = d.id
              )
              SELECT 1 AS hit FROM descendants WHERE id = ? LIMIT 1
            `)
            .get(op.id, op.new_parent_id) as { hit: number } | undefined;
          if (cycleRow) {
            throw new Error(`Cycle detected: cannot move block ${op.id} into its descendant ${op.new_parent_id}`);
          }
        }

        const inverseOp: MutationOp | null = recordUndo
          ? {
              op: 'move_block',
              id: op.id,
              new_parent_id: prev.parent_id,
              new_page_id: prev.page_id,
              new_rank: prev.rank,
            }
          : null;

        this.db
          .prepare('UPDATE blocks SET parent_id = ?, rank = ?, updated_at = ?, hlc = ? WHERE id = ?')
          .run(op.new_parent_id, op.new_rank, nowMs, hlc, op.id);

        // 若跨页面移动，仅更新子树 page_id 并在遇到子页面/数据库边界时停止穿透
        if (prev.page_id !== op.new_page_id) {
          this.db
            .prepare(`
              WITH RECURSIVE subtree(id, type) AS (
                SELECT id, type FROM blocks WHERE id = ?
                UNION ALL
                SELECT b.id, b.type FROM blocks b
                JOIN subtree s ON b.parent_id = s.id
                WHERE s.type NOT IN ('page', 'database')
              )
              UPDATE blocks SET page_id = ?, updated_at = ?, hlc = ?
              WHERE id IN (SELECT id FROM subtree)
            `)
            .run(op.id, op.new_page_id, nowMs, hlc);
        }

        return { entityType: 'block', entityId: op.id, opType: 'move', inverseOp };
      }

      case 'soft_delete_block': {
        const rows = this.db
          .prepare(`
            WITH RECURSIVE subtree(id, seq) AS (
              SELECT id, seq FROM blocks WHERE id = ? AND deleted_at IS NULL
              UNION ALL
              SELECT b.id, b.seq FROM blocks b
              JOIN subtree s ON b.parent_id = s.id
              WHERE b.deleted_at IS NULL
            )
            SELECT id, seq FROM subtree
          `)
          .all(op.id) as Array<{ id: string; seq: number }>;

        const upd = this.db.prepare(
          'UPDATE blocks SET deleted_at = ?, trashed_by = ?, updated_at = ?, hlc = ? WHERE id = ?',
        );
        const delFts = this.db.prepare('DELETE FROM blocks_fts WHERE rowid = ?');

        for (const r of rows) {
          upd.run(nowMs, op.id, nowMs, hlc, r.id);
          delFts.run(r.seq);
        }

        const inverseOp: MutationOp | null =
          recordUndo && rows.length > 0 ? { op: 'restore_block', id: op.id } : null;
        return { entityType: 'block', entityId: op.id, opType: 'soft_delete', inverseOp };
      }

      case 'restore_block': {
        const rows = this.db
          .prepare('SELECT seq, plain_text FROM blocks WHERE trashed_by = ?')
          .all(op.id) as Array<{ seq: number; plain_text: string }>;

        this.db
          .prepare(
            'UPDATE blocks SET deleted_at = NULL, trashed_by = NULL, updated_at = ?, hlc = ? WHERE trashed_by = ?',
          )
          .run(nowMs, hlc, op.id);

        const delFts = this.db.prepare('DELETE FROM blocks_fts WHERE rowid = ?');
        const insFts = this.db.prepare('INSERT INTO blocks_fts(rowid, tokenized_text) VALUES (?, ?)');
        for (const r of rows) {
          delFts.run(r.seq);
          const tokenized = tokenizeForFts(r.plain_text ?? '');
          if (tokenized.length > 0) {
            insFts.run(r.seq, tokenized);
          }
        }

        const inverseOp: MutationOp | null =
          recordUndo && rows.length > 0 ? { op: 'soft_delete_block', id: op.id } : null;
        return { entityType: 'block', entityId: op.id, opType: 'restore', inverseOp };
      }

      case 'set_property_value': {
        let inverseOp: MutationOp | null = null;
        if (recordUndo) {
          const prevRows = this.db
            .prepare(
              'SELECT item_key, val_text, val_num, val_date_end FROM property_values WHERE block_id = ? AND prop_id = ?',
            )
            .all(op.block_id, op.prop_id) as Array<{
            item_key: string;
            val_text: string | null;
            val_num: number | null;
            val_date_end: number | null;
          }>;
          inverseOp = {
            op: 'set_property_value',
            block_id: op.block_id,
            db_id: op.db_id,
            prop_id: op.prop_id,
            value: reconstructPropertyInput(prevRows),
          };
        }

        // 先删除旧行，严格维持稀疏存储与 multi_select 幂等
        this.db
          .prepare('DELETE FROM property_values WHERE block_id = ? AND prop_id = ?')
          .run(op.block_id, op.prop_id);

        const v = op.value;
        switch (v.kind) {
          case 'empty':
            break;
          case 'text':
            if (v.val.length > 0) {
              this.db
                .prepare(`
                  INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_text, hlc)
                  VALUES (?, ?, ?, '', ?, ?)
                `)
                .run(op.block_id, op.db_id, op.prop_id, v.val, hlc);
            }
            break;
          case 'number':
            this.db
              .prepare(`
                INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_num, hlc)
                VALUES (?, ?, ?, '', ?, ?)
              `)
              .run(op.block_id, op.db_id, op.prop_id, v.val, hlc);
            break;
          case 'checkbox':
            this.db
              .prepare(`
                INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_num, hlc)
                VALUES (?, ?, ?, '', ?, ?)
              `)
              .run(op.block_id, op.db_id, op.prop_id, v.val ? 1 : 0, hlc);
            break;
          case 'date': {
            const endMs = v.val.end_ms ?? v.val.start_ms;
            this.db
              .prepare(`
                INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_num, val_date_end, hlc)
                VALUES (?, ?, ?, '', ?, ?, ?)
              `)
              .run(op.block_id, op.db_id, op.prop_id, v.val.start_ms, endMs, hlc);
            break;
          }
          case 'multi_select': {
            const ins = this.db.prepare(`
              INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_text, hlc)
              VALUES (?, ?, ?, ?, ?, ?)
            `);
            for (const optId of new Set(v.val)) {
              if (optId) {
                ins.run(op.block_id, op.db_id, op.prop_id, optId, optId, hlc);
              }
            }
            break;
          }
        }

        // 顺带更新行记录的 updated_at
        this.db
          .prepare('UPDATE blocks SET updated_at = ?, hlc = ? WHERE id = ?')
          .run(nowMs, hlc, op.block_id);

        return {
          entityType: 'prop_val',
          entityId: `${op.block_id}:${op.prop_id}`,
          opType: 'upsert',
          inverseOp,
        };
      }

      case 'set_relation_links': {
        let inverseOp: MutationOp | null = null;
        if (recordUndo) {
          const prevLinks = this.db
            .prepare(
              "SELECT target_id, rank FROM block_links WHERE source_id = ? AND link_type = 'relation' AND prop_id = ? ORDER BY rank ASC",
            )
            .all(op.source_id, op.prop_id) as Array<{ target_id: string; rank: string }>;
          inverseOp = {
            op: 'set_relation_links',
            source_id: op.source_id,
            prop_id: op.prop_id,
            targets: prevLinks.map((l) => ({ target_id: l.target_id, rank: l.rank })),
          };
        }

        this.db
          .prepare("DELETE FROM block_links WHERE source_id = ? AND link_type = 'relation' AND prop_id = ?")
          .run(op.source_id, op.prop_id);

        const ins = this.db.prepare(`
          INSERT OR IGNORE INTO block_links(source_id, target_id, link_type, prop_id, rank)
          VALUES (?, ?, 'relation', ?, ?)
        `);
        for (const t of op.targets) {
          ins.run(op.source_id, t.target_id, op.prop_id, t.rank);
        }

        this.db
          .prepare('UPDATE blocks SET updated_at = ?, hlc = ? WHERE id = ?')
          .run(nowMs, hlc, op.source_id);

        return {
          entityType: 'link',
          entityId: `${op.source_id}:${op.prop_id}`,
          opType: 'upsert',
          inverseOp,
        };
      }

      case 'upsert_property_def': {
        const prevRow = this.db
          .prepare('SELECT prop_type, config FROM property_defs WHERE id = ?')
          .get(op.id) as { prop_type: string; config: string } | undefined;

        const finalConfig: Record<string, unknown> = structuredClone(op.config ?? {});
        if (prevRow) {
          let oldConfig: Record<string, unknown> = {};
          try {
            oldConfig = JSON.parse(prevRow.config || '{}') as Record<string, unknown>;
          } catch {
            oldConfig = {};
          }
          if (prevRow.prop_type !== op.prop_type) {
            migratePropertyValuesOnTypeChange(
              this.db,
              op.id,
              op.db_id,
              prevRow.prop_type,
              oldConfig,
              op.prop_type,
              finalConfig,
              hlc,
            );
          } else if (prevRow.prop_type === 'relation') {
            const oldTarget = typeof oldConfig.target_db_id === 'string' ? oldConfig.target_db_id : '';
            const newTarget = typeof finalConfig.target_db_id === 'string' ? finalConfig.target_db_id : '';
            if (oldTarget && oldTarget !== newTarget) {
              this.db
                .prepare("DELETE FROM block_links WHERE link_type = 'relation' AND prop_id = ?")
                .run(op.id);
            }
          }
        }

        this.db
          .prepare(`
            INSERT INTO property_defs(id, db_id, name, prop_type, config, rank, updated_at, hlc)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name       = excluded.name,
              prop_type  = excluded.prop_type,
              config     = excluded.config,
              rank       = excluded.rank,
              updated_at = excluded.updated_at,
              hlc        = excluded.hlc
          `)
          .run(op.id, op.db_id, op.name, op.prop_type, JSON.stringify(finalConfig), op.rank, nowMs, hlc);
        return { entityType: 'prop_def', entityId: op.id, opType: 'upsert', inverseOp: null };
      }

      case 'delete_property_def': {
        this.db.prepare('DELETE FROM property_defs WHERE id = ?').run(op.id);
        return { entityType: 'prop_def', entityId: op.id, opType: 'delete', inverseOp: null };
      }

      case 'upsert_view': {
        this.db
          .prepare(`
            INSERT INTO database_views(id, db_id, name, view_type, config, rank, updated_at, hlc)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name       = excluded.name,
              view_type  = excluded.view_type,
              config     = excluded.config,
              rank       = excluded.rank,
              updated_at = excluded.updated_at,
              hlc        = excluded.hlc
          `)
          .run(op.id, op.db_id, op.name, op.view_type, JSON.stringify(op.config ?? {}), op.rank, nowMs, hlc);
        return { entityType: 'view', entityId: op.id, opType: 'upsert', inverseOp: null };
      }

      case 'delete_view': {
        this.db.prepare('DELETE FROM database_views WHERE id = ?').run(op.id);
        return { entityType: 'view', entityId: op.id, opType: 'delete', inverseOp: null };
      }
    }
  }
}

function reconstructPropertyInput(
  rows: Array<{ item_key: string; val_text: string | null; val_num: number | null; val_date_end: number | null }>,
): MutationOp extends never ? never : import('../shared/types.ts').PropertyValueInput {
  if (rows.length === 0) return { kind: 'empty' };
  if (rows.length > 1 || rows[0].item_key !== '') {
    return { kind: 'multi_select', val: rows.map((r) => r.item_key) };
  }
  const r = rows[0];
  if (r.val_date_end !== null && r.val_num !== null) {
    return { kind: 'date', val: { start_ms: r.val_num, end_ms: r.val_date_end } };
  }
  if (r.val_num !== null) {
    return { kind: 'number', val: r.val_num };
  }
  if (r.val_text !== null) {
    return { kind: 'text', val: r.val_text };
  }
  return { kind: 'empty' };
}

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

function formatMsToUtcDate(ms: number): string | null {
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function parseSingleDateToUtcMs(raw: string): number | null {
  const m = raw.trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return dt.getTime();
}

function parseDateRangeToUtcMs(raw: string): [number, number] | null {
  const trimmed = raw.trim();
  for (const sep of ['→', '~']) {
    const idx = trimmed.indexOf(sep);
    if (idx !== -1) {
      const a = parseSingleDateToUtcMs(trimmed.slice(0, idx));
      const b = parseSingleDateToUtcMs(trimmed.slice(idx + sep.length));
      if (a !== null && b !== null) return [a, Math.max(a, b)];
    }
  }
  const start = parseSingleDateToUtcMs(trimmed);
  return start !== null ? [start, start] : null;
}

function parseCheckboxStr(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'y', '是', '✓', '✔', 'checked', 'done', '完成', '已完成'].includes(s)) {
    return 1;
  }
  if (['false', '0', 'no', 'n', '否', 'unchecked'].includes(s)) {
    return 0;
  }
  return null;
}

interface SelectOptShape {
  id: string;
  label: string;
  color: string;
}

function getOptionsArray(config: Record<string, unknown>): SelectOptShape[] {
  return Array.isArray(config.options) ? (config.options as SelectOptShape[]) : [];
}

function findOptionId(config: Record<string, unknown>, idOrLabel: string): string | null {
  const opts = getOptionsArray(config);
  const needle = idOrLabel.trim();
  for (const opt of opts) {
    if (opt.id === needle) return opt.id;
  }
  const lower = needle.toLowerCase();
  for (const opt of opts) {
    if (typeof opt.label === 'string' && opt.label.trim().toLowerCase() === lower) {
      return opt.id;
    }
  }
  return null;
}

function ensureSelectOption(config: Record<string, unknown>, label: string): string | null {
  const trimmed = label.trim();
  if (!trimmed) return null;
  const existing = findOptionId(config, trimmed);
  if (existing) return existing;
  if (!Array.isArray(config.options)) {
    config.options = [];
  }
  const arr = config.options as SelectOptShape[];
  const newId = `opt_${uuidv7().slice(-8)}`;
  const color = OPTION_PALETTE[arr.length % OPTION_PALETTE.length];
  arr.push({ id: newId, label: trimmed, color });
  return newId;
}

function migratePropertyValuesOnTypeChange(
  db: DatabaseSync,
  propId: string,
  dbId: string,
  oldType: string,
  oldConfig: Record<string, unknown>,
  newType: string,
  newConfig: Record<string, unknown>,
  hlc: string,
): void {
  const oldOptLabels = new Map<string, string>();
  for (const opt of getOptionsArray(oldConfig)) {
    if (typeof opt.id === 'string' && typeof opt.label === 'string') {
      oldOptLabels.set(opt.id, opt.label);
    }
  }

  const oldRelTitles = new Map<string, string[]>();
  const oldPvRows = new Map<
    string,
    Array<{ item_key: string; val_text: string | null; val_num: number | null; val_date_end: number | null }>
  >();

  if (oldType === 'relation') {
    const rows = db
      .prepare(`
        SELECT l.source_id, b.plain_text
        FROM block_links l
        JOIN blocks b ON b.id = l.target_id AND b.deleted_at IS NULL
        WHERE l.link_type = 'relation' AND l.prop_id = ?
        ORDER BY l.source_id ASC, l.rank ASC
      `)
      .all(propId) as Array<{ source_id: string; plain_text: string }>;
    for (const r of rows) {
      const title = r.plain_text.trim();
      if (!title) continue;
      const list = oldRelTitles.get(r.source_id) ?? [];
      list.push(title);
      oldRelTitles.set(r.source_id, list);
    }
    db.prepare("DELETE FROM block_links WHERE link_type = 'relation' AND prop_id = ?").run(propId);
    db.prepare('DELETE FROM property_values WHERE prop_id = ?').run(propId);
  } else {
    const rows = db
      .prepare(`
        SELECT block_id, item_key, val_text, val_num, val_date_end
        FROM property_values
        WHERE prop_id = ?
        ORDER BY block_id ASC, item_key ASC
      `)
      .all(propId) as Array<{
      block_id: string;
      item_key: string;
      val_text: string | null;
      val_num: number | null;
      val_date_end: number | null;
    }>;
    for (const r of rows) {
      const list = oldPvRows.get(r.block_id) ?? [];
      list.push(r);
      oldPvRows.set(r.block_id, list);
    }
    db.prepare('DELETE FROM property_values WHERE prop_id = ?').run(propId);
  }

  if (newType === 'relation') {
    return;
  }

  const blockIds = Array.from(oldType === 'relation' ? oldRelTitles.keys() : oldPvRows.keys()).sort();

  const insText = db.prepare(`
    INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_text, hlc)
    VALUES (?, ?, ?, '', ?, ?)
  `);
  const insNum = db.prepare(`
    INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_num, hlc)
    VALUES (?, ?, ?, '', ?, ?)
  `);
  const insDate = db.prepare(`
    INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_num, val_date_end, hlc)
    VALUES (?, ?, ?, '', ?, ?, ?)
  `);
  const insMulti = db.prepare(`
    INSERT INTO property_values(block_id, db_id, prop_id, item_key, val_text, hlc)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  for (const blockId of blockIds) {
    let rawNum: number | null = null;
    const rawOptIds: string[] = [];
    const tokens: string[] = [];

    if (oldType === 'relation') {
      tokens.push(...(oldRelTitles.get(blockId) ?? []));
    } else {
      const rows = oldPvRows.get(blockId) ?? [];
      const first = rows[0];
      if (oldType === 'text' || oldType === 'url') {
        const s = first?.val_text?.trim() ?? '';
        if (s) tokens.push(s);
      } else if (oldType === 'number') {
        if (first && first.val_num !== null) {
          rawNum = first.val_num;
          tokens.push(String(first.val_num));
        }
      } else if (oldType === 'checkbox') {
        if (first && first.val_num !== null) {
          rawNum = first.val_num !== 0 ? 1 : 0;
          tokens.push(rawNum === 1 ? 'true' : 'false');
        }
      } else if (oldType === 'date') {
        if (first && first.val_num !== null) {
          const startStr = formatMsToUtcDate(first.val_num);
          if (startStr) {
            const endStr =
              first.val_date_end !== null && first.val_date_end !== first.val_num
                ? formatMsToUtcDate(first.val_date_end)
                : null;
            tokens.push(endStr ? `${startStr} → ${endStr}` : startStr);
          }
        }
      } else if (oldType === 'select') {
        const optId = first?.val_text ?? '';
        if (optId) {
          rawOptIds.push(optId);
          tokens.push(oldOptLabels.get(optId) ?? optId);
        }
      } else if (oldType === 'multi_select') {
        for (const r of rows) {
          const key = r.item_key || r.val_text || '';
          if (key) {
            rawOptIds.push(key);
            tokens.push(oldOptLabels.get(key) ?? key);
          }
        }
      }
    }

    if (tokens.length === 0 && rawNum === null && rawOptIds.length === 0) continue;

    if (newType === 'text' || newType === 'url') {
      const joined = tokens.join(', ');
      if (joined) insText.run(blockId, dbId, propId, joined, hlc);
    } else if (newType === 'number') {
      let parsed: number | null = null;
      if (oldType === 'checkbox') {
        parsed = rawNum;
      } else if (oldType === 'text' || oldType === 'url' || oldType === 'select') {
        const s = tokens[0]?.trim() ?? '';
        if (s) {
          const n = Number(s);
          if (Number.isFinite(n)) parsed = n;
        }
      }
      if (parsed !== null) insNum.run(blockId, dbId, propId, parsed, hlc);
    } else if (newType === 'checkbox') {
      let checked: number | null = null;
      if (oldType === 'number') {
        checked = rawNum !== null ? (rawNum !== 0 ? 1 : 0) : null;
      } else if (oldType === 'text' || oldType === 'url' || oldType === 'select') {
        checked = tokens[0] ? parseCheckboxStr(tokens[0]) : null;
      }
      if (checked !== null) insNum.run(blockId, dbId, propId, checked, hlc);
    } else if (newType === 'date') {
      if (oldType === 'text' || oldType === 'url' || oldType === 'select') {
        const parsed = tokens[0] ? parseDateRangeToUtcMs(tokens[0]) : null;
        if (parsed) insDate.run(blockId, dbId, propId, parsed[0], parsed[1], hlc);
      }
    } else if (newType === 'select') {
      let optId: string | null = null;
      if (oldType === 'multi_select' && rawOptIds[0]) {
        optId = findOptionId(newConfig, rawOptIds[0])
          ? rawOptIds[0]
          : tokens[0]
            ? ensureSelectOption(newConfig, tokens[0])
            : null;
      } else {
        optId = ensureSelectOption(newConfig, tokens.join(', '));
      }
      if (optId) insText.run(blockId, dbId, propId, optId, hlc);
    } else if (newType === 'multi_select') {
      const resolvedIds: string[] = [];
      if (oldType === 'select' && rawOptIds[0]) {
        const id = findOptionId(newConfig, rawOptIds[0])
          ? rawOptIds[0]
          : tokens[0]
            ? ensureSelectOption(newConfig, tokens[0])
            : null;
        if (id) resolvedIds.push(id);
      } else {
        const rawTags =
          oldType === 'text' || oldType === 'url'
            ? tokens.flatMap((s) => s.split(/[,，;；]/).map((x) => x.trim()).filter(Boolean))
            : tokens;
        for (const tag of rawTags) {
          const id = ensureSelectOption(newConfig, tag);
          if (id) resolvedIds.push(id);
        }
      }
      for (const optId of new Set(resolvedIds)) {
        insMulti.run(blockId, dbId, propId, optId, optId, hlc);
      }
    }
  }
}
