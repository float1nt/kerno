import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type {
  BlockRow,
  BoardColumnResult,
  BoardQueryResult,
  BoardQuerySpec,
  DatabaseView,
  FilterNode,
  FilterRule,
  HydratedCellValue,
  HydratedRow,
  PropertyDef,
  PropType,
  ViewQueryResult,
  ViewQuerySpec,
} from '../shared/types.ts';

export interface CompiledSql {
  sql: string;
  countSql: string;
  params: SQLInputValue[];
  countParams: SQLInputValue[];
}

function escapeLike(input: string): string {
  return '%' + input.replace(/[\\%_]/g, (ch) => '\\' + ch) + '%';
}

/**
 * 第一阶段：将 Filter/Sort AST 编译为 100% 参数化、索引友好的 SQLite 查询
 */
export function compileStage1Query(
  spec: ViewQuerySpec,
  schema: Map<string, PropType>,
): CompiledSql {
  const joins: string[] = [];
  const whereParts: string[] = [
    'b.parent_id = ?',
    "b.type = 'page'",
    'b.deleted_at IS NULL',
  ];
  const orderParts: string[] = [];

  const joinParams: SQLInputValue[] = [];
  const whereParams: SQLInputValue[] = [spec.db_id];
  const orderParams: SQLInputValue[] = [];

  // 1. 排序编译：单值走带 db_id + item_key = '' 的 LEFT JOIN；多值走标量子查询，防 LIMIT 行倍增
  spec.sorts.forEach((sort, idx) => {
    const dirKw = sort.dir === 'desc' ? 'DESC' : 'ASC';
    if (sort.prop_id === '$title') {
      orderParts.push(`b.plain_text COLLATE NOCASE ${dirKw}`);
      return;
    }
    if (sort.prop_id === '$created_at') {
      orderParts.push(`b.created_at ${dirKw}`);
      return;
    }
    if (sort.prop_id === '$updated_at') {
      orderParts.push(`b.updated_at ${dirKw}`);
      return;
    }

    const ptype = schema.get(sort.prop_id);
    if (!ptype) return; // 自动跳过已删除列

    if (ptype === 'multi_select') {
      orderParts.push(
        `(SELECT MIN(pv.val_text) FROM property_values pv WHERE pv.db_id = ? AND pv.prop_id = ? AND pv.block_id = b.id) ${dirKw} NULLS LAST`,
      );
      orderParams.push(spec.db_id, sort.prop_id);
    } else if (ptype === 'relation') {
      orderParts.push(
        `(SELECT MIN(t.plain_text) FROM block_links l JOIN blocks t ON t.id = l.target_id AND t.deleted_at IS NULL WHERE l.source_id = b.id AND l.link_type = 'relation' AND l.prop_id = ?) ${dirKw} NULLS LAST`,
      );
      orderParams.push(sort.prop_id);
    } else {
      const alias = `s${idx}`;
      const col = ptype === 'number' || ptype === 'checkbox' || ptype === 'date' ? 'val_num' : 'val_text';
      joins.push(
        `LEFT JOIN property_values ${alias} ON ${alias}.db_id = ? AND ${alias}.prop_id = ? AND ${alias}.block_id = b.id AND ${alias}.item_key = ''`,
      );
      joinParams.push(spec.db_id, sort.prop_id);
      orderParts.push(`${alias}.${col} ${dirKw} NULLS LAST`);
    }
  });

  // 末尾固定按 b.rank ASC 保序稳定
  orderParts.push('b.rank ASC');

  // 2. 递归编译 Filter AST
  if (spec.filter) {
    const expr = compileFilterNode(spec.filter, spec.db_id, schema, whereParams);
    if (expr) whereParts.push(expr);
  }

  const joinSql = joins.length > 0 ? ' ' + joins.join(' ') : '';
  const whereSql = whereParts.join(' AND ');
  const orderSql = orderParts.join(', ');

  const params: SQLInputValue[] = [
    ...joinParams,
    ...whereParams,
    ...orderParams,
    spec.limit,
    spec.offset,
  ];

  return {
    sql: `SELECT b.id FROM blocks b${joinSql} WHERE ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`,
    countSql: `SELECT COUNT(*) AS total FROM blocks b WHERE ${whereSql}`,
    params,
    countParams: [...whereParams],
  };
}

function compileFilterNode(
  node: FilterNode,
  dbId: string,
  schema: Map<string, PropType>,
  params: SQLInputValue[],
): string | null {
  if (node.kind === 'group') {
    const parts: string[] = [];
    for (const child of node.children) {
      const sql = compileFilterNode(child, dbId, schema, params);
      if (sql) parts.push(sql);
    }
    if (parts.length === 0) return null;
    const sep = node.op === 'or' ? ' OR ' : ' AND ';
    return `(${parts.join(sep)})`;
  }
  return compileRule(node.rule, dbId, schema, params);
}

function compileRule(
  rule: FilterRule,
  dbId: string,
  schema: Map<string, PropType>,
  params: SQLInputValue[],
): string | null {
  // 系统内置列
  if (rule.prop_id === '$title') {
    if (rule.op === 'contains' && typeof rule.value === 'string') {
      params.push(escapeLike(rule.value));
      return "b.plain_text LIKE ? ESCAPE '\\'";
    }
    if (rule.op === 'not_contains' && typeof rule.value === 'string') {
      params.push(escapeLike(rule.value));
      return "b.plain_text NOT LIKE ? ESCAPE '\\'";
    }
    if (rule.op === 'eq' && typeof rule.value === 'string') {
      params.push(rule.value);
      return 'b.plain_text = ?';
    }
    if (rule.op === 'is_empty') return "b.plain_text = ''";
    if (rule.op === 'is_not_empty') return "b.plain_text != ''";
    return null;
  }

  const ptype = schema.get(rule.prop_id);
  if (!ptype) return null;

  // Relation 过滤走 block_links
  if (ptype === 'relation') {
    if (rule.op === 'relation_contains' && typeof rule.value === 'string') {
      params.push(rule.prop_id, rule.value);
      return "EXISTS (SELECT 1 FROM block_links l JOIN blocks tb ON tb.id = l.target_id AND tb.deleted_at IS NULL WHERE l.source_id = b.id AND l.link_type = 'relation' AND l.prop_id = ? AND l.target_id = ?)";
    }
    if (rule.op === 'is_empty') {
      params.push(rule.prop_id);
      return "NOT EXISTS (SELECT 1 FROM block_links l JOIN blocks tb ON tb.id = l.target_id AND tb.deleted_at IS NULL WHERE l.source_id = b.id AND l.link_type = 'relation' AND l.prop_id = ?)";
    }
    if (rule.op === 'is_not_empty') {
      params.push(rule.prop_id);
      return "EXISTS (SELECT 1 FROM block_links l JOIN blocks tb ON tb.id = l.target_id AND tb.deleted_at IS NULL WHERE l.source_id = b.id AND l.link_type = 'relation' AND l.prop_id = ?)";
    }
    return null;
  }

  const isNum = ptype === 'number' || ptype === 'checkbox' || ptype === 'date';
  const prefix = 'SELECT 1 FROM property_values pv WHERE pv.db_id = ? AND pv.prop_id = ?';

  switch (rule.op) {
    case 'is_empty':
      params.push(dbId, rule.prop_id);
      return `NOT EXISTS (${prefix} AND pv.block_id = b.id)`;

    case 'is_not_empty':
      params.push(dbId, rule.prop_id);
      return `EXISTS (${prefix} AND pv.block_id = b.id)`;

    case 'eq':
    case 'neq': {
      const neg = rule.op === 'neq' ? 'NOT ' : '';
      if (!isNum && typeof rule.value === 'string') {
        params.push(dbId, rule.prop_id, rule.value);
        return `${neg}EXISTS (${prefix} AND pv.val_text = ? AND pv.block_id = b.id)`;
      }
      if (isNum && typeof rule.value === 'number') {
        params.push(dbId, rule.prop_id, rule.value);
        return `${neg}EXISTS (${prefix} AND pv.val_num = ? AND pv.block_id = b.id)`;
      }
      if (isNum && typeof rule.value === 'boolean') {
        params.push(dbId, rule.prop_id, rule.value ? 1 : 0);
        return `${neg}EXISTS (${prefix} AND pv.val_num = ? AND pv.block_id = b.id)`;
      }
      return null;
    }

    case 'contains':
    case 'not_contains': {
      if (typeof rule.value !== 'string') return null;
      const neg = rule.op === 'not_contains' ? 'NOT ' : '';
      params.push(dbId, rule.prop_id, escapeLike(rule.value));
      return `${neg}EXISTS (${prefix} AND pv.val_text LIKE ? ESCAPE '\\' AND pv.block_id = b.id)`;
    }

    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (typeof rule.value !== 'number') return null;
      const sym = rule.op === 'gt' ? '>' : rule.op === 'gte' ? '>=' : rule.op === 'lt' ? '<' : '<=';
      params.push(dbId, rule.prop_id, rule.value);
      return `EXISTS (${prefix} AND pv.val_num ${sym} ? AND pv.block_id = b.id)`;
    }

    case 'between': {
      if (!rule.value || typeof rule.value !== 'object' || !('start' in rule.value)) return null;
      params.push(dbId, rule.prop_id, rule.value.start, rule.value.end);
      return `EXISTS (${prefix} AND pv.val_num BETWEEN ? AND ? AND pv.block_id = b.id)`;
    }

    case 'date_overlap': {
      if (!rule.value || typeof rule.value !== 'object' || !('start' in rule.value)) return null;
      params.push(dbId, rule.prop_id, rule.value.end, rule.value.start);
      return `EXISTS (${prefix} AND pv.val_num <= ? AND pv.val_date_end >= ? AND pv.block_id = b.id)`;
    }

    case 'has_any': {
      if (!Array.isArray(rule.value) || rule.value.length === 0) return null;
      const ph = rule.value.map(() => '?').join(', ');
      params.push(dbId, rule.prop_id, ...rule.value);
      return `EXISTS (${prefix} AND pv.val_text IN (${ph}) AND pv.block_id = b.id)`;
    }

    case 'not_in': {
      if (!Array.isArray(rule.value) || rule.value.length === 0) return null;
      const ph = rule.value.map(() => '?').join(', ');
      params.push(dbId, rule.prop_id, ...rule.value);
      return `NOT EXISTS (${prefix} AND pv.val_text IN (${ph}) AND pv.block_id = b.id)`;
    }

    case 'has_all': {
      if (!Array.isArray(rule.value) || rule.value.length === 0) return null;
      const clauses: string[] = [];
      for (const item of rule.value) {
        params.push(dbId, rule.prop_id, item);
        clauses.push(`EXISTS (${prefix} AND pv.val_text = ? AND pv.block_id = b.id)`);
      }
      return `(${clauses.join(' AND ')})`;
    }

    default:
      return null;
  }
}

/**
 * 执行完整的两阶段查询：Stage 1 定位 ID → Stage 2 批量水合
 */
export function executeTwoStageViewQuery(db: DatabaseSync, spec: ViewQuerySpec): ViewQueryResult {
  const t0 = performance.now();

  const dbRowRaw = db
    .prepare('SELECT * FROM blocks WHERE id = ? AND deleted_at IS NULL')
    .get(spec.db_id) as Record<string, unknown> | undefined;
  if (!dbRowRaw) {
    throw new Error(`Database not found: ${spec.db_id}`);
  }
  const dbBlock = parseBlockRow(dbRowRaw);

  const rawDefs = db
    .prepare('SELECT * FROM property_defs WHERE db_id = ? ORDER BY rank ASC')
    .all(spec.db_id) as Array<Record<string, unknown>>;
  const propDefs: PropertyDef[] = rawDefs.map((r) => ({
    id: String(r.id),
    db_id: String(r.db_id),
    name: String(r.name),
    prop_type: String(r.prop_type) as PropType,
    config: JSON.parse(String(r.config || '{}')),
    rank: String(r.rank),
    updated_at: Number(r.updated_at),
    hlc: String(r.hlc),
  }));

  const rawViews = db
    .prepare('SELECT * FROM database_views WHERE db_id = ? ORDER BY rank ASC')
    .all(spec.db_id) as Array<Record<string, unknown>>;
  const views: DatabaseView[] = rawViews.map((r) => ({
    id: String(r.id),
    db_id: String(r.db_id),
    name: String(r.name),
    view_type: String(r.view_type) as DatabaseView['view_type'],
    config: JSON.parse(String(r.config || '{}')),
    rank: String(r.rank),
    updated_at: Number(r.updated_at),
    hlc: String(r.hlc),
  }));

  const schemaMap = new Map<string, PropType>(propDefs.map((p) => [p.id, p.prop_type]));
  const compiled = compileStage1Query(spec, schemaMap);

  const idRows = db.prepare(compiled.sql).all(...compiled.params) as Array<{ id: string }>;
  const countRow = db.prepare(compiled.countSql).get(...compiled.countParams) as { total: number };
  const ids = idRows.map((r) => r.id);

  if (ids.length === 0) {
    return {
      db: dbBlock,
      property_defs: propDefs,
      views,
      rows: [],
      total: countRow.total,
      query_ms: Number((performance.now() - t0).toFixed(2)),
    };
  }

  // Stage 2: 批量水合
  const ph = ids.map(() => '?').join(', ');
  const blockRows = db
    .prepare(`SELECT * FROM blocks WHERE id IN (${ph})`)
    .all(...ids) as Array<Record<string, unknown>>;
  const blockMap = new Map<string, BlockRow>(blockRows.map((r) => [String(r.id), parseBlockRow(r)]));

  const pvRows = db
    .prepare(`SELECT block_id, prop_id, item_key, val_text, val_num, val_date_end FROM property_values WHERE block_id IN (${ph})`)
    .all(...ids) as Array<{
    block_id: string;
    prop_id: string;
    item_key: string;
    val_text: string | null;
    val_num: number | null;
    val_date_end: number | null;
  }>;

  const propsByBlock = new Map<string, Record<string, HydratedCellValue>>();
  const ensureCell = (bid: string, pid: string): HydratedCellValue => {
    let rec = propsByBlock.get(bid);
    if (!rec) {
      rec = {};
      propsByBlock.set(bid, rec);
    }
    if (!rec[pid]) {
      rec[pid] = { prop_id: pid, text: null, num: null, date_end: null, multi: [], relations: [] };
    }
    return rec[pid];
  };

  for (const pv of pvRows) {
    const cell = ensureCell(pv.block_id, pv.prop_id);
    if (pv.item_key !== '') {
      if (pv.val_text !== null) cell.multi.push(pv.val_text);
    } else {
      cell.text = pv.val_text;
      cell.num = pv.val_num;
      cell.date_end = pv.val_date_end;
    }
  }

  // 若存在 relation 列，批量水合目标标题
  if (propDefs.some((p) => p.prop_type === 'relation')) {
    const relRows = db
      .prepare(`
        SELECT l.source_id, l.prop_id, l.target_id, t.plain_text AS target_title
        FROM block_links l
        JOIN blocks t ON t.id = l.target_id AND t.deleted_at IS NULL
        WHERE l.source_id IN (${ph}) AND l.link_type = 'relation'
        ORDER BY l.rank ASC
      `)
      .all(...ids) as Array<{
      source_id: string;
      prop_id: string;
      target_id: string;
      target_title: string;
    }>;

    for (const rel of relRows) {
      const cell = ensureCell(rel.source_id, rel.prop_id);
      cell.relations.push({ target_id: rel.target_id, target_title: rel.target_title });
    }
  }

  const rows: HydratedRow[] = ids
    .map((id) => {
      const block = blockMap.get(id);
      if (!block) return null;
      return {
        block,
        properties: propsByBlock.get(id) ?? {},
      };
    })
    .filter((x): x is HydratedRow => x !== null);

  return {
    db: dbBlock,
    property_defs: propDefs,
    views,
    rows,
    total: countRow.total,
    query_ms: Number((performance.now() - t0).toFixed(2)),
  };
}

/**
 * 看板多列分组查询：
 * 在单连接上对分组列的每个枚举选项 + 「未分组/其他」列分别执行带 LIMIT 的两阶段查询。
 * 「未分组」列采用 NOT EXISTS (... val_text IN activeOptionIds) 兜底，
 * 确保已删除选项残留的孤儿卡片永不从看板消失。
 */
export function executeBoardViewQuery(db: DatabaseSync, spec: BoardQuerySpec): BoardQueryResult {
  const t0 = performance.now();
  const limitPerCol = Math.min(Math.max(spec.per_column_limit ?? 30, 1), 10_000);

  const metaRes = executeTwoStageViewQuery(db, {
    db_id: spec.db_id,
    filter: null,
    sorts: [],
    limit: 0,
    offset: 0,
  });

  const groupDef = metaRes.property_defs.find((p) => p.id === spec.group_prop_id);
  const options = groupDef?.config.options ?? [];
  const activeOptionIds = options.map((o) => o.id);

  const combineFilter = (extra: FilterNode | null): FilterNode | null => {
    if (!extra) return spec.filter ?? null;
    if (!spec.filter) return extra;
    return { kind: 'group', op: 'and', children: [spec.filter, extra] };
  };

  const columns: BoardColumnResult[] = [];

  for (const opt of options) {
    const colRes = executeTwoStageViewQuery(db, {
      db_id: spec.db_id,
      filter: combineFilter({
        kind: 'rule',
        rule: { prop_id: spec.group_prop_id, op: 'eq', value: opt.id },
      }),
      sorts: spec.sorts,
      limit: limitPerCol,
      offset: 0,
    });
    columns.push({
      option_id: opt.id,
      label: opt.label,
      color: opt.color,
      total: colRes.total,
      rows: colRes.rows,
    });
  }

  // 未分组 / 已删选项兜底列
  const ungroupedFilter: FilterNode | null =
    activeOptionIds.length > 0
      ? {
          kind: 'rule',
          rule: { prop_id: spec.group_prop_id, op: 'not_in', value: activeOptionIds },
        }
      : null;

  const ungroupedRes = executeTwoStageViewQuery(db, {
    db_id: spec.db_id,
    filter: combineFilter(ungroupedFilter),
    sorts: spec.sorts,
    limit: limitPerCol,
    offset: 0,
  });

  columns.push({
    option_id: null,
    label: '未分组',
    color: '#f3f4f6',
    total: ungroupedRes.total,
    rows: ungroupedRes.rows,
  });

  return {
    db: metaRes.db,
    property_defs: metaRes.property_defs,
    views: metaRes.views,
    group_prop_id: spec.group_prop_id,
    columns,
    query_ms: Number((performance.now() - t0).toFixed(2)),
  };
}

export function parseBlockRow(raw: Record<string, unknown>): BlockRow {
  return {
    seq: Number(raw.seq),
    id: String(raw.id),
    parent_id: raw.parent_id === null ? null : String(raw.parent_id),
    page_id: String(raw.page_id),
    type: String(raw.type),
    rank: String(raw.rank),
    content: JSON.parse(String(raw.content || '{}')),
    plain_text: String(raw.plain_text ?? ''),
    created_at: Number(raw.created_at),
    updated_at: Number(raw.updated_at),
    hlc: String(raw.hlc),
    deleted_at: raw.deleted_at === null ? null : Number(raw.deleted_at),
    trashed_by: raw.trashed_by === null ? null : String(raw.trashed_by),
  };
}
