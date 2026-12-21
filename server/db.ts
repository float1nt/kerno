import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { v7 as uuidv7 } from 'uuid';
import { generateNKeysBetween } from 'fractional-indexing';
import { HlcClock } from './hlc.ts';
import { MutationEngine } from './mutationEngine.ts';
import { QueryEngine } from './queryEngine.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface WorkspaceRuntime {
  db: DatabaseSync;
  dbPath: string;
  assetsDir: string;
  deviceId: string;
  clock: HlcClock;
  mutation: MutationEngine;
  query: QueryEngine;
  close: () => void;
}

export function openWorkspace(dbPath: string, seedIfEmpty = true): WorkspaceRuntime {
  const isMemory = dbPath === ':memory:';
  let assetsDir = path.join(__dirname, '..', 'data', 'assets');

  if (!isMemory) {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
    assetsDir = path.join(dir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);

  // 初始化性能与一致性 PRAGMA（对齐 ARCHITECTURE.md）
  if (!isMemory) {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA synchronous  = NORMAL;
    PRAGMA temp_store   = MEMORY;
    PRAGMA busy_timeout = 5000;
    PRAGMA cache_size   = -64000;
  `);

  const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf-8');
  db.exec(schemaSql);

  // 读取或初始化本机 device_id 与 last_hlc
  const metaGet = db.prepare('SELECT value FROM local_meta WHERE key = ?');
  const metaSet = db.prepare(
    'INSERT INTO local_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );

  let deviceRow = metaGet.get('device_id') as { value: string } | undefined;
  if (!deviceRow) {
    const newDeviceId = uuidv7().slice(-12);
    metaSet.run('device_id', newDeviceId);
    metaSet.run('schema_version', '1');
    deviceRow = { value: newDeviceId };
  }

  const lastHlcRow = metaGet.get('last_hlc') as { value: string } | undefined;
  const clock = new HlcClock(deviceRow.value, lastHlcRow?.value ?? null);
  const mutation = new MutationEngine(db, clock);
  const query = new QueryEngine(db);

  if (seedIfEmpty) {
    const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM blocks').get() as { cnt: number };
    if (countRow.cnt === 0) {
      seedWelcomeWorkspace(mutation);
    }
  }

  return {
    db,
    dbPath,
    assetsDir,
    deviceId: deviceRow.value,
    clock,
    mutation,
    query,
    close: () => db.close(),
  };
}

function seedWelcomeWorkspace(mutation: MutationEngine) {
  const welcomeId = uuidv7();
  const guideSubPageId = uuidv7();
  const tasksDbId = uuidv7();

  const [rWelcome, rTasksDb] = generateNKeysBetween(null, null, 2);
  const [b1, b2, b3, b4, bSubEntry] = generateNKeysBetween(null, null, 5);
  const [s1, s2] = generateNKeysBetween(null, null, 2);

  // 1. 欢迎页 + 嵌套子页面 + 正文块
  mutation.applyOps(
    [
      {
        op: 'upsert_block',
        id: welcomeId,
        parent_id: null,
        page_id: welcomeId,
        type: 'page',
        rank: rWelcome,
        content: { title: '欢迎使用 Private Notion', icon: '⚡' },
        plain_text: '欢迎使用 Private Notion',
        mentions: [],
      },
      {
        op: 'upsert_block',
        id: uuidv7(),
        parent_id: welcomeId,
        page_id: welcomeId,
        type: 'heading',
        rank: b1,
        content: {
          props: { level: 2 },
          inlineContent: [{ type: 'text', text: 'Local-First 核心特性已就绪', styles: {} }],
        },
        plain_text: 'Local-First 核心特性已就绪',
        mentions: [],
      },
      {
        op: 'upsert_block',
        id: uuidv7(),
        parent_id: welcomeId,
        page_id: welcomeId,
        type: 'paragraph',
        rank: b2,
        content: {
          props: {},
          inlineContent: [
            {
              type: 'text',
              text: '所有笔记与数据库均存储在本地 SQLite（WAL + FTS5）中。按下 ',
              styles: {},
            },
            { type: 'text', text: 'Cmd+K', styles: { code: true } },
            {
              type: 'text',
              text: ' 可体验 1~2 字中文与英文混合毫秒级全文检索，输入 ',
              styles: {},
            },
            { type: 'text', text: '/', styles: { code: true } },
            { type: 'text', text: ' 唤起块菜单，所有改动通过 LCS 树 Diff + Fractional Indexing 增量落盘。', styles: {} },
          ],
        },
        plain_text:
          '所有笔记与数据库均存储在本地 SQLite（WAL + FTS5）中。按下 Cmd+K 可体验 1~2 字中文与英文混合毫秒级全文检索，输入 / 唤起块菜单，所有改动通过 LCS 树 Diff + Fractional Indexing 增量落盘。',
        mentions: [],
      },
      {
        op: 'upsert_block',
        id: uuidv7(),
        parent_id: welcomeId,
        page_id: welcomeId,
        type: 'checkListItem',
        rank: b3,
        content: {
          props: { checked: true },
          inlineContent: [{ type: 'text', text: '单实例 BlockNote + 150ms 防抖 Single-Flight 落盘', styles: {} }],
        },
        plain_text: '单实例 BlockNote + 150ms 防抖 Single-Flight 落盘',
        mentions: [],
      },
      {
        op: 'upsert_block',
        id: uuidv7(),
        parent_id: welcomeId,
        page_id: welcomeId,
        type: 'checkListItem',
        rank: b4,
        content: {
          props: { checked: false },
          inlineContent: [{ type: 'text', text: '试试在左侧切换「任务看板数据库」体验两阶段 SQL 筛选与排序', styles: {} }],
        },
        plain_text: '试试在左侧切换「任务看板数据库」体验两阶段 SQL 筛选与排序',
        mentions: [tasksDbId],
      },
      // 嵌套子页面（注意：子页块自身 page_id = welcomeId，但子页内部块的 page_id = guideSubPageId）
      {
        op: 'upsert_block',
        id: guideSubPageId,
        parent_id: welcomeId,
        page_id: welcomeId,
        type: 'page',
        rank: bSubEntry,
        content: { title: '架构笔记（嵌套子页面示例）', icon: '🧱' },
        plain_text: '架构笔记（嵌套子页面示例）',
        mentions: [],
      },
      {
        op: 'upsert_block',
        id: uuidv7(),
        parent_id: guideSubPageId,
        page_id: guideSubPageId,
        type: 'paragraph',
        rank: s1,
        content: {
          props: {},
          inlineContent: [
            {
              type: 'text',
              text: '本页面演示 page_id 加载边界：打开父页不会拉取这里的正文块，保持大工作区低内存占用。',
              styles: {},
            },
          ],
        },
        plain_text: '本页面演示 page_id 加载边界：打开父页不会拉取这里的正文块，保持大工作区低内存占用。',
        mentions: [welcomeId],
      },
      {
        op: 'upsert_block',
        id: uuidv7(),
        parent_id: guideSubPageId,
        page_id: guideSubPageId,
        type: 'paragraph',
        rank: s2,
        content: {
          props: {},
          inlineContent: [
            {
              type: 'text',
              text: '关键词测试：周报、预算、AI、OKR —— 按 Cmd+K 搜任意 1~2 个字都能瞬间命中。',
              styles: {},
            },
          ],
        },
        plain_text: '关键词测试：周报、预算、AI、OKR —— 按 Cmd+K 搜任意 1~2 个字都能瞬间命中。',
        mentions: [],
      },
    ],
    false,
  );

  // 2. 示例任务数据库（验证 property_defs / property_values / 两阶段查询编译器）
  const pStatus = 'p_status';
  const pPriority = 'p_priority';
  const pTags = 'p_tags';
  const pDue = 'p_due';
  const pDone = 'p_done';
  const [rp1, rp2, rp3, rp4, rp5] = generateNKeysBetween(null, null, 5);
  const [rv1] = generateNKeysBetween(null, null, 1);
  const [row1, row2, row3] = [uuidv7(), uuidv7(), uuidv7()];
  const [rr1, rr2, rr3] = generateNKeysBetween(null, null, 3);
  const now = Date.now();
  const day = 86400_000;

  mutation.applyOps(
    [
      {
        op: 'upsert_block',
        id: tasksDbId,
        parent_id: null,
        page_id: tasksDbId,
        type: 'database',
        rank: rTasksDb,
        content: { title: '任务与路线图数据库', icon: '🗂️' },
        plain_text: '任务与路线图数据库',
        mentions: [],
      },
      {
        op: 'upsert_property_def',
        id: pStatus,
        db_id: tasksDbId,
        name: '状态',
        prop_type: 'select',
        config: {
          options: [
            { id: 'opt_todo', label: '待办', color: '#e5e7eb' },
            { id: 'opt_doing', label: '进行中', color: '#dbeafe' },
            { id: 'opt_done', label: '已完成', color: '#dcfce7' },
          ],
        },
        rank: rp1,
      },
      {
        op: 'upsert_property_def',
        id: pPriority,
        db_id: tasksDbId,
        name: '优先级',
        prop_type: 'number',
        config: {},
        rank: rp2,
      },
      {
        op: 'upsert_property_def',
        id: pTags,
        db_id: tasksDbId,
        name: '标签',
        prop_type: 'multi_select',
        config: {
          options: [
            { id: 'tag_core', label: '核心引擎', color: '#ede9fe' },
            { id: 'tag_ui', label: '前端体验', color: '#ffedd5' },
            { id: 'tag_sync', label: '同步', color: '#cffafe' },
          ],
        },
        rank: rp3,
      },
      {
        op: 'upsert_property_def',
        id: pDue,
        db_id: tasksDbId,
        name: '截止日期',
        prop_type: 'date',
        config: {},
        rank: rp4,
      },
      {
        op: 'upsert_property_def',
        id: pDone,
        db_id: tasksDbId,
        name: '归档',
        prop_type: 'checkbox',
        config: {},
        rank: rp5,
      },
      {
        op: 'upsert_view',
        id: uuidv7(),
        db_id: tasksDbId,
        name: '全部任务',
        view_type: 'table',
        config: { sorts: [{ prop_id: pPriority, dir: 'desc' }] },
        rank: rv1,
      },
      // 3 条行记录（每条行记录本身也是一个可点开编辑正文的 Page！）
      {
        op: 'upsert_block',
        id: row1,
        parent_id: tasksDbId,
        page_id: tasksDbId,
        type: 'page',
        rank: rr1,
        content: { title: '完成 SQLite FTS5 与行级索引引擎', icon: '📄' },
        plain_text: '完成 SQLite FTS5 与行级索引引擎',
        mentions: [],
      },
      {
        op: 'set_property_value',
        block_id: row1,
        db_id: tasksDbId,
        prop_id: pStatus,
        value: { kind: 'text', val: 'opt_done' },
      },
      {
        op: 'set_property_value',
        block_id: row1,
        db_id: tasksDbId,
        prop_id: pPriority,
        value: { kind: 'number', val: 10 },
      },
      {
        op: 'set_property_value',
        block_id: row1,
        db_id: tasksDbId,
        prop_id: pTags,
        value: { kind: 'multi_select', val: ['tag_core'] },
      },
      {
        op: 'set_property_value',
        block_id: row1,
        db_id: tasksDbId,
        prop_id: pDue,
        value: { kind: 'date', val: { start_ms: now - day } },
      },
      {
        op: 'set_property_value',
        block_id: row1,
        db_id: tasksDbId,
        prop_id: pDone,
        value: { kind: 'checkbox', val: true },
      },
      {
        op: 'upsert_block',
        id: row2,
        parent_id: tasksDbId,
        page_id: tasksDbId,
        type: 'page',
        rank: rr2,
        content: { title: '实现 BlockNote 单实例 LCS 树 Diff', icon: '📄' },
        plain_text: '实现 BlockNote 单实例 LCS 树 Diff',
        mentions: [],
      },
      {
        op: 'set_property_value',
        block_id: row2,
        db_id: tasksDbId,
        prop_id: pStatus,
        value: { kind: 'text', val: 'opt_doing' },
      },
      {
        op: 'set_property_value',
        block_id: row2,
        db_id: tasksDbId,
        prop_id: pPriority,
        value: { kind: 'number', val: 9 },
      },
      {
        op: 'set_property_value',
        block_id: row2,
        db_id: tasksDbId,
        prop_id: pTags,
        value: { kind: 'multi_select', val: ['tag_core', 'tag_ui'] },
      },
      {
        op: 'set_property_value',
        block_id: row2,
        db_id: tasksDbId,
        prop_id: pDue,
        value: { kind: 'date', val: { start_ms: now, end_ms: now + 3 * day } },
      },
      {
        op: 'set_property_value',
        block_id: row2,
        db_id: tasksDbId,
        prop_id: pDone,
        value: { kind: 'checkbox', val: false },
      },
      {
        op: 'upsert_block',
        id: row3,
        parent_id: tasksDbId,
        page_id: tasksDbId,
        type: 'page',
        rank: rr3,
        content: { title: '接入 WebDAV / S3 按设备分片同步', icon: '📄' },
        plain_text: '接入 WebDAV / S3 按设备分片同步',
        mentions: [],
      },
      {
        op: 'set_property_value',
        block_id: row3,
        db_id: tasksDbId,
        prop_id: pStatus,
        value: { kind: 'text', val: 'opt_todo' },
      },
      {
        op: 'set_property_value',
        block_id: row3,
        db_id: tasksDbId,
        prop_id: pPriority,
        value: { kind: 'number', val: 6 },
      },
      {
        op: 'set_property_value',
        block_id: row3,
        db_id: tasksDbId,
        prop_id: pTags,
        value: { kind: 'multi_select', val: ['tag_sync'] },
      },
      {
        op: 'set_property_value',
        block_id: row3,
        db_id: tasksDbId,
        prop_id: pDue,
        value: { kind: 'date', val: { start_ms: now + 7 * day } },
      },
    ],
    false,
  );
}
