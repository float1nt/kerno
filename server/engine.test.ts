import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { v7 as uuidv7 } from 'uuid';
import { generateNKeysBetween } from 'fractional-indexing';
import { openWorkspace } from './db.ts';
import {
  exportDatabaseMarkdownDirectory,
  exportMarkdownDirectory,
  importMarkdownFiles,
  sanitizeFilename,
} from './markdownIO.ts';

test('page_id boundary isolates sub-page blocks and MoveBlock stops at page boundary', () => {
  const ws = openWorkspace(':memory:', false);
  const pageA = uuidv7();
  const pageB = uuidv7();
  const toggle = uuidv7();
  const subPage = uuidv7();
  const subPageBody = uuidv7();
  const toggleText = uuidv7();
  const [r1, r2] = generateNKeysBetween(null, null, 2);

  ws.mutation.applyOps([
    { op: 'upsert_block', id: pageA, parent_id: null, page_id: pageA, type: 'page', rank: r1, content: { title: 'A' }, plain_text: 'A', mentions: [] },
    { op: 'upsert_block', id: pageB, parent_id: null, page_id: pageB, type: 'page', rank: r2, content: { title: 'B' }, plain_text: 'B', mentions: [] },
    { op: 'upsert_block', id: toggle, parent_id: pageA, page_id: pageA, type: 'paragraph', rank: r1, content: {}, plain_text: 'Toggle', mentions: [] },
    { op: 'upsert_block', id: toggleText, parent_id: toggle, page_id: pageA, type: 'paragraph', rank: r1, content: {}, plain_text: 'Inside Toggle', mentions: [] },
    // subPage 入口属于 pageA，但 subPageBody 属于 subPage
    { op: 'upsert_block', id: subPage, parent_id: toggle, page_id: pageA, type: 'page', rank: r2, content: { title: 'Sub' }, plain_text: 'Sub', mentions: [] },
    { op: 'upsert_block', id: subPageBody, parent_id: subPage, page_id: subPage, type: 'paragraph', rank: r1, content: {}, plain_text: 'Private Sub Body', mentions: [] },
  ]);

  // 打开 pageA 不应拉取 subPageBody
  const bundleA = ws.query.loadPage(pageA);
  const idsA = new Set(bundleA.blocks.map((b) => b.id));
  assert.ok(idsA.has(toggle));
  assert.ok(idsA.has(toggleText));
  assert.ok(idsA.has(subPage));
  assert.ok(!idsA.has(subPageBody), 'sub-page body must not leak into parent page load');

  // 将 toggle 从 pageA 移到 pageB：toggle、toggleText、subPage 自身 page_id 应变为 pageB，但 subPageBody 仍保持 subPage
  ws.mutation.applyOps([
    { op: 'move_block', id: toggle, new_parent_id: pageB, new_page_id: pageB, new_rank: r1 },
  ]);

  const bundleB = ws.query.loadPage(pageB);
  const idsB = new Set(bundleB.blocks.map((b) => b.id));
  assert.ok(idsB.has(toggle));
  assert.ok(idsB.has(toggleText));
  assert.ok(idsB.has(subPage));
  assert.ok(!idsB.has(subPageBody), 'cross-page MoveBlock must stop at sub-page boundary');

  const bundleSub = ws.query.loadPage(subPage);
  assert.equal(bundleSub.blocks.length, 1);
  assert.equal(bundleSub.blocks[0].id, subPageBody);
  ws.close();
});

test('FTS5 rowid sync supports 1-2 char CJK/English and removes/restores cleanly on soft delete', () => {
  const ws = openWorkspace(':memory:', false);
  const pageId = uuidv7();
  const blkId = uuidv7();
  const deletedEarlierId = uuidv7();
  const [r1, r2] = generateNKeysBetween(null, null, 2);

  ws.mutation.applyOps([
    { op: 'upsert_block', id: pageId, parent_id: null, page_id: pageId, type: 'page', rank: r1, content: { title: '周报' }, plain_text: '周报', mentions: [] },
    { op: 'upsert_block', id: blkId, parent_id: pageId, page_id: pageId, type: 'paragraph', rank: r1, content: {}, plain_text: '讨论AI预算与OKR规划', mentions: [] },
    { op: 'upsert_block', id: deletedEarlierId, parent_id: pageId, page_id: pageId, type: 'paragraph', rank: r2, content: {}, plain_text: '历史废弃草稿', mentions: [] },
  ]);

  // 1~2 字中文与 2 字母英文均应命中
  assert.ok(ws.query.searchFts('AI').some((h) => h.block_id === blkId));
  assert.ok(ws.query.searchFts('预算').some((h) => h.block_id === blkId));
  assert.ok(ws.query.searchFts('周').some((h) => h.block_id === pageId));

  // 先单独软删 deletedEarlierId，再软删整个 pageId
  ws.mutation.applyOps([{ op: 'soft_delete_block', id: deletedEarlierId }]);
  ws.mutation.applyOps([{ op: 'soft_delete_block', id: pageId }]);

  // 软删除后 FTS5 不应再命中
  assert.equal(ws.query.searchFts('预算').length, 0);
  assert.equal(ws.query.searchFts('周报').length, 0);

  // 恢复 pageId：blkId 应恢复且重新可搜，但 deletedEarlierId 不应被误复活！
  ws.mutation.applyOps([{ op: 'restore_block', id: pageId }]);
  assert.ok(ws.query.searchFts('预算').some((h) => h.block_id === blkId));
  assert.equal(ws.query.searchFts('废弃').length, 0, 'earlier deleted child must stay deleted');
  ws.close();
});

test('Filter/Sort compiler handles multi_select sort without duplicating rows, sparse is_empty, has_all, and date_overlap', () => {
  const ws = openWorkspace(':memory:', false);
  const dbId = uuidv7();
  const [r1, r2, r3] = generateNKeysBetween(null, null, 3);
  const row1 = uuidv7();
  const row2 = uuidv7();
  const row3 = uuidv7();

  ws.mutation.applyOps([
    { op: 'upsert_block', id: dbId, parent_id: null, page_id: dbId, type: 'database', rank: r1, content: { title: 'DB' }, plain_text: 'DB', mentions: [] },
    { op: 'upsert_property_def', id: 'p_tags', db_id: dbId, name: 'Tags', prop_type: 'multi_select', config: {}, rank: r1 },
    { op: 'upsert_property_def', id: 'p_due', db_id: dbId, name: 'Due', prop_type: 'date', config: {}, rank: r2 },
    { op: 'upsert_property_def', id: 'p_score', db_id: dbId, name: 'Score', prop_type: 'number', config: {}, rank: r3 },
    { op: 'upsert_block', id: row1, parent_id: dbId, page_id: dbId, type: 'page', rank: r1, content: { title: 'R1' }, plain_text: 'R1', mentions: [] },
    { op: 'upsert_block', id: row2, parent_id: dbId, page_id: dbId, type: 'page', rank: r2, content: { title: 'R2' }, plain_text: 'R2', mentions: [] },
    { op: 'upsert_block', id: row3, parent_id: dbId, page_id: dbId, type: 'page', rank: r3, content: { title: 'R3' }, plain_text: 'R3', mentions: [] },
    // row1 有 3 个 multi_select 标签 + 区间日期 [100, 200]
    { op: 'set_property_value', block_id: row1, db_id: dbId, prop_id: 'p_tags', value: { kind: 'multi_select', val: ['a', 'b', 'c'] } },
    { op: 'set_property_value', block_id: row1, db_id: dbId, prop_id: 'p_due', value: { kind: 'date', val: { start_ms: 100, end_ms: 200 } } },
    { op: 'set_property_value', block_id: row1, db_id: dbId, prop_id: 'p_score', value: { kind: 'number', val: 10 } },
    // row2 有 1 个标签 + 单日日期 250（无 score）
    { op: 'set_property_value', block_id: row2, db_id: dbId, prop_id: 'p_tags', value: { kind: 'multi_select', val: ['a'] } },
    { op: 'set_property_value', block_id: row2, db_id: dbId, prop_id: 'p_due', value: { kind: 'date', val: { start_ms: 250 } } },
    // row3 没有任何属性值（测试稀疏存储）
  ]);

  // 1. 按 multi_select 排序不应导致 row1 重复出现
  const sortedByMulti = ws.query.queryDatabaseView({
    db_id: dbId,
    sorts: [{ prop_id: 'p_tags', dir: 'asc' }],
    limit: 50,
    offset: 0,
  });
  assert.equal(sortedByMulti.rows.length, 3);
  assert.equal(new Set(sortedByMulti.rows.map((r) => r.block.id)).size, 3);

  // 2. has_all(['a', 'c']) 只应命中 row1
  const hasAll = ws.query.queryDatabaseView({
    db_id: dbId,
    filter: { kind: 'rule', rule: { prop_id: 'p_tags', op: 'has_all', value: ['a', 'c'] } },
    sorts: [],
    limit: 50,
    offset: 0,
  });
  assert.deepEqual(hasAll.rows.map((r) => r.block.id), [row1]);

  // 3. date_overlap([180, 260]) 应命中 row1([100,200]) 与 row2([250,250])
  const overlap = ws.query.queryDatabaseView({
    db_id: dbId,
    filter: { kind: 'rule', rule: { prop_id: 'p_due', op: 'date_overlap', value: { start: 180, end: 260 } } },
    sorts: [],
    limit: 50,
    offset: 0,
  });
  assert.deepEqual(overlap.rows.map((r) => r.block.id), [row1, row2]);

  // 4. is_empty('p_score') 应命中 row2 与 row3
  const emptyScore = ws.query.queryDatabaseView({
    db_id: dbId,
    filter: { kind: 'rule', rule: { prop_id: 'p_score', op: 'is_empty' } },
    sorts: [],
    limit: 50,
    offset: 0,
  });
  assert.deepEqual(emptyScore.rows.map((r) => r.block.id), [row2, row3]);

  // 5. 测试 Undo 事务回滚单元格修改
  const res = ws.mutation.applyOps(
    [{ op: 'set_property_value', block_id: row1, db_id: dbId, prop_id: 'p_score', value: { kind: 'number', val: 99 } }],
    true,
  );
  ws.mutation.undoTx(res.tx_id);
  const afterUndo = ws.query.queryDatabaseView({ db_id: dbId, sorts: [], limit: 50, offset: 0 });
  assert.equal(afterUndo.rows.find((r) => r.block.id === row1)?.properties['p_score']?.num, 10);

  ws.close();
});

test('move_block rejects cycle moves and getNavTree resolves nav_parent_id for nested-in-block subpages', () => {
  const ws = openWorkspace(':memory:', false);
  const pageA = uuidv7();
  const listBlk = uuidv7();
  const subPage = uuidv7();
  const [r1] = generateNKeysBetween(null, null, 1);

  ws.mutation.applyOps([
    { op: 'upsert_block', id: pageA, parent_id: null, page_id: pageA, type: 'page', rank: r1, content: { title: 'Page A' }, plain_text: 'Page A', mentions: [] },
    { op: 'upsert_block', id: listBlk, parent_id: pageA, page_id: pageA, type: 'bulletListItem', rank: r1, content: {}, plain_text: 'Item', mentions: [] },
    // subPage 嵌在缩进列表块 listBlk 下，但 page_id = pageA
    { op: 'upsert_block', id: subPage, parent_id: listBlk, page_id: pageA, type: 'page', rank: r1, content: { title: 'Nested Sub' }, plain_text: 'Nested Sub', mentions: [] },
  ]);

  const nav = ws.query.getNavTree();
  const navSub = nav.find((n) => n.id === subPage);
  assert.ok(navSub, 'subpage inside indented block must still appear in nav tree');
  assert.equal(navSub.nav_parent_id, pageA, 'nav_parent_id must point to parent page');

  // 禁止把 pageA 移入其自身后代 subPage 或自身
  assert.throws(() => {
    ws.mutation.applyOps([
      { op: 'move_block', id: pageA, new_parent_id: subPage, new_page_id: subPage, new_rank: r1 },
    ]);
  }, /Cycle detected/);

  assert.throws(() => {
    ws.mutation.applyOps([
      { op: 'move_block', id: pageA, new_parent_id: pageA, new_page_id: pageA, new_rank: r1 },
    ]);
  }, /Cycle detected/);

  ws.close();
});

test('Markdown import -> backlinks/FTS5 -> real directory export roundtrip with path sanitization', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pn-md-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const ws = openWorkspace(dbPath, false);

  try {
    // 1x1 PNG base64
    const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    const imp = importMarkdownFiles(
      ws.db,
      ws.mutation,
      ws.assetsDir,
      [
        {
          path: '知识库.md',
          content: '# 知识库总览\n\n- [x] 已完成搭建\n',
        },
        {
          path: '知识库/架构笔记.md',
          content: '# ../../恶意标题测试\n\n参考 [[知识库总览]] 的设计。\n\n![示意图](../assets/demo.png)\n',
        },
      ],
      [{ path: 'assets/demo.png', data_base64: tinyPng }],
    );

    assert.equal(imp.imported_pages, 2);
    assert.equal(imp.imported_assets, 1);
    assert.equal(imp.resolved_mentions, 1);

    // 验证 [[知识库总览]] 已生成真实反向链接与 FTS5 索引
    const nav = ws.query.getNavTree();
    const rootPage = nav.find((n) => n.title === '知识库总览');
    const childPage = nav.find((n) => n.title === '../../恶意标题测试');
    assert.ok(rootPage && childPage);
    assert.equal(childPage.nav_parent_id, rootPage.id);

    const rootBundle = ws.query.loadPage(rootPage.id);
    assert.equal(rootBundle.backlinks.length, 1);
    assert.equal(rootBundle.backlinks[0].source_page_id, childPage.id);
    assert.ok(ws.query.searchFts('总览').length >= 1);

    // 验证真实目录树导出：安全清洗文件名 + 相对路径 ../assets/ + [[双链]]
    const exportsBase = path.join(tmpDir, 'exports');
    const exp = exportMarkdownDirectory(ws.db, ws.query, ws.assetsDir, exportsBase);
    assert.equal(exp.page_count, 2);
    assert.equal(exp.asset_count, 1);
    assert.ok(exp.files.every((f) => !f.includes('..')));

    const childRel = exp.files.find((f) => f.includes('恶意标题测试'));
    assert.ok(childRel, 'sanitized child markdown must exist');
    const childMd = fs.readFileSync(path.join(exp.export_dir, childRel), 'utf-8');
    assert.ok(childMd.includes('[[知识库总览]]'), 'wiki link must roundtrip');
    assert.ok(childMd.includes('](../assets/'), 'nested page image must use relative ../assets/ path');
    assert.equal(sanitizeFilename('../../etc/passwd'), '_etc_passwd');
  } finally {
    ws.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('queryBoardView keeps orphan-option cards in ungrouped column and atomic cross-column move undo works', () => {
  const ws = openWorkspace(':memory:', false);
  const dbId = uuidv7();
  const [r1, r2, r3] = generateNKeysBetween(null, null, 3);
  const row1 = uuidv7();
  const row2 = uuidv7();

  ws.mutation.applyOps([
    { op: 'upsert_block', id: dbId, parent_id: null, page_id: dbId, type: 'database', rank: r1, content: { title: 'BoardDB' }, plain_text: 'BoardDB', mentions: [] },
    {
      op: 'upsert_property_def',
      id: 'p_st',
      db_id: dbId,
      name: '状态',
      prop_type: 'select',
      config: { options: [{ id: 'opt_a', label: 'A', color: '#eee' }, { id: 'opt_b', label: 'B', color: '#ddd' }] },
      rank: r1,
    },
    { op: 'upsert_block', id: row1, parent_id: dbId, page_id: dbId, type: 'page', rank: r1, content: { title: 'Card1' }, plain_text: 'Card1', mentions: [] },
    { op: 'upsert_block', id: row2, parent_id: dbId, page_id: dbId, type: 'page', rank: r2, content: { title: 'Card2' }, plain_text: 'Card2', mentions: [] },
    { op: 'set_property_value', block_id: row1, db_id: dbId, prop_id: 'p_st', value: { kind: 'text', val: 'opt_a' } },
    // row2 指向一个已从 options 中移除的旧选项 opt_removed
    { op: 'set_property_value', block_id: row2, db_id: dbId, prop_id: 'p_st', value: { kind: 'text', val: 'opt_removed' } },
  ]);

  const board = ws.query.queryBoardView({ db_id: dbId, group_prop_id: 'p_st', sorts: [] });
  assert.equal(board.columns.length, 3); // opt_a, opt_b, 未分组
  assert.deepEqual(board.columns[0].rows.map((r) => r.block.id), [row1]);
  assert.deepEqual(board.columns[2].rows.map((r) => r.block.id), [row2], 'orphan option card must fall back into ungrouped');

  // 跨列拖拽原子事务：将 row1 移到 opt_b 且 rank 改为 r3
  const tx = ws.mutation.applyOps([
    { op: 'set_property_value', block_id: row1, db_id: dbId, prop_id: 'p_st', value: { kind: 'text', val: 'opt_b' } },
    { op: 'move_block', id: row1, new_parent_id: dbId, new_page_id: dbId, new_rank: r3 },
  ], true);

  const afterMove = ws.query.queryBoardView({ db_id: dbId, group_prop_id: 'p_st', sorts: [] });
  assert.deepEqual(afterMove.columns[1].rows.map((r) => r.block.id), [row1]);
  assert.equal(afterMove.columns[1].rows[0].block.rank, r3);

  // 一次 Undo 同时回滚状态与 rank
  ws.mutation.undoTx(tx.tx_id);
  const afterUndo = ws.query.queryBoardView({ db_id: dbId, group_prop_id: 'p_st', sorts: [] });
  assert.deepEqual(afterUndo.columns[0].rows.map((r) => r.block.id), [row1]);
  assert.equal(afterUndo.columns[0].rows[0].block.rank, r1);
  ws.close();
});

test('relation links hydrate, support undoTx, and loadPage returns parent_db for database row pages', () => {
  const ws = openWorkspace(':memory:', false);
  const dbProjects = uuidv7();
  const dbTasks = uuidv7();
  const proj1 = uuidv7();
  const task1 = uuidv7();
  const [r1, r2] = generateNKeysBetween(null, null, 2);

  ws.mutation.applyOps([
    { op: 'upsert_block', id: dbProjects, parent_id: null, page_id: dbProjects, type: 'database', rank: r1, content: { title: '项目库', icon: '🚀' }, plain_text: '项目库', mentions: [] },
    { op: 'upsert_block', id: dbTasks, parent_id: null, page_id: dbTasks, type: 'database', rank: r2, content: { title: '任务库', icon: '🗂️' }, plain_text: '任务库', mentions: [] },
    { op: 'upsert_property_def', id: 'p_rel', db_id: dbTasks, name: '所属项目', prop_type: 'relation', config: { target_db_id: dbProjects }, rank: r1 },
    { op: 'upsert_block', id: proj1, parent_id: dbProjects, page_id: dbProjects, type: 'page', rank: r1, content: { title: 'Apollo计划' }, plain_text: 'Apollo计划', mentions: [] },
    { op: 'upsert_block', id: task1, parent_id: dbTasks, page_id: dbTasks, type: 'page', rank: r1, content: { title: '写引擎' }, plain_text: '写引擎', mentions: [] },
  ]);

  // 候选项查询
  const opts = ws.query.getDatabaseRowOptions(dbProjects, 'Apollo');
  assert.equal(opts.length, 1);
  assert.equal(opts[0].id, proj1);

  // 设置 Relation 并测试 Undo
  const tx = ws.mutation.applyOps([
    { op: 'set_relation_links', source_id: task1, prop_id: 'p_rel', targets: [{ target_id: proj1, rank: r1 }] },
  ], true);

  const q1 = ws.query.queryDatabaseView({ db_id: dbTasks, sorts: [], limit: 20, offset: 0 });
  assert.equal(q1.rows[0].properties['p_rel'].relations[0].target_title, 'Apollo计划');

  ws.mutation.undoTx(tx.tx_id);
  const q2 = ws.query.queryDatabaseView({ db_id: dbTasks, sorts: [], limit: 20, offset: 0 });
  assert.equal(q2.rows[0].properties['p_rel']?.relations.length ?? 0, 0);

  // 打开行记录正文页时返回 parent_db 面包屑
  const bundle = ws.query.loadPage(task1);
  assert.equal(bundle.parent_db?.id, dbTasks);
  assert.equal(bundle.parent_db?.title, '任务库');
  ws.close();
});

test('upsert_property_def migrates existing values atomically across column type changes', () => {
  const ws = openWorkspace(':memory:', false);
  const dbId = uuidv7();
  const dbRef = uuidv7();
  const rowA = uuidv7();
  const rowB = uuidv7();
  const ref1 = uuidv7();
  const [r1, r2, r3] = generateNKeysBetween(null, null, 3);

  ws.mutation.applyOps([
    { op: 'upsert_block', id: dbId, parent_id: null, page_id: dbId, type: 'database', rank: r1, content: { title: '路线图' }, plain_text: '路线图', mentions: [] },
    { op: 'upsert_block', id: dbRef, parent_id: null, page_id: dbRef, type: 'database', rank: r2, content: { title: '关联库' }, plain_text: '关联库', mentions: [] },
    { op: 'upsert_block', id: rowA, parent_id: dbId, page_id: dbId, type: 'page', rank: r1, content: { title: '任务A' }, plain_text: '任务A', mentions: [] },
    { op: 'upsert_block', id: rowB, parent_id: dbId, page_id: dbId, type: 'page', rank: r2, content: { title: '任务B' }, plain_text: '任务B', mentions: [] },
    { op: 'upsert_block', id: ref1, parent_id: dbRef, page_id: dbRef, type: 'page', rank: r1, content: { title: '核心模块' }, plain_text: '核心模块', mentions: [] },
    { op: 'upsert_property_def', id: 'p_prio', db_id: dbId, name: '优先级', prop_type: 'number', config: {}, rank: r1 },
    { op: 'upsert_property_def', id: 'p_rel', db_id: dbId, name: '关联', prop_type: 'relation', config: { target_db_id: dbRef }, rank: r2 },
    { op: 'set_property_value', block_id: rowA, db_id: dbId, prop_id: 'p_prio', value: { kind: 'number', val: 1 } },
    { op: 'set_property_value', block_id: rowB, db_id: dbId, prop_id: 'p_prio', value: { kind: 'number', val: 2 } },
    { op: 'set_relation_links', source_id: rowA, prop_id: 'p_rel', targets: [{ target_id: ref1, rank: r1 }] },
  ]);

  // 1. number -> select：自动生成选项 "1" / "2"，值无损迁移到 val_text
  ws.mutation.applyOps([
    { op: 'upsert_property_def', id: 'p_prio', db_id: dbId, name: '优先级', prop_type: 'select', config: { options: [] }, rank: r1 },
  ]);
  const q1 = ws.query.queryDatabaseView({ db_id: dbId, sorts: [], limit: 20, offset: 0 });
  const prioDef1 = q1.property_defs.find((p) => p.id === 'p_prio')!;
  assert.equal(prioDef1.prop_type, 'select');
  assert.equal(prioDef1.config.options?.length, 2);
  const opt1 = prioDef1.config.options!.find((o) => o.label === '1')!;
  const opt2 = prioDef1.config.options!.find((o) => o.label === '2')!;
  assert.equal(q1.rows.find((r) => r.block.id === rowA)!.properties['p_prio'].text, opt1.id);
  assert.equal(q1.rows.find((r) => r.block.id === rowA)!.properties['p_prio'].num, null);
  assert.equal(q1.rows.find((r) => r.block.id === rowB)!.properties['p_prio'].text, opt2.id);

  // 2. select -> multi_select -> select：保留选项 ID
  ws.mutation.applyOps([
    { op: 'upsert_property_def', id: 'p_prio', db_id: dbId, name: '优先级', prop_type: 'multi_select', config: prioDef1.config, rank: r1 },
  ]);
  const q2 = ws.query.queryDatabaseView({ db_id: dbId, sorts: [], limit: 20, offset: 0 });
  assert.deepEqual(q2.rows.find((r) => r.block.id === rowA)!.properties['p_prio'].multi, [opt1.id]);

  ws.mutation.applyOps([
    { op: 'upsert_property_def', id: 'p_prio', db_id: dbId, name: '优先级', prop_type: 'select', config: prioDef1.config, rank: r1 },
  ]);
  const q3 = ws.query.queryDatabaseView({ db_id: dbId, sorts: [], limit: 20, offset: 0 });
  assert.equal(q3.rows.find((r) => r.block.id === rowA)!.properties['p_prio'].text, opt1.id);

  // 3. select -> text -> number（含非法数字清空）
  ws.mutation.applyOps([
    { op: 'upsert_property_def', id: 'p_prio', db_id: dbId, name: '优先级', prop_type: 'text', config: {}, rank: r1 },
  ]);
  const q4 = ws.query.queryDatabaseView({ db_id: dbId, sorts: [], limit: 20, offset: 0 });
  assert.equal(q4.rows.find((r) => r.block.id === rowA)!.properties['p_prio'].text, '1');

  ws.mutation.applyOps([
    { op: 'set_property_value', block_id: rowB, db_id: dbId, prop_id: 'p_prio', value: { kind: 'text', val: '不是数字' } },
    { op: 'upsert_property_def', id: 'p_prio', db_id: dbId, name: '优先级', prop_type: 'number', config: {}, rank: r1 },
  ]);
  const q5 = ws.query.queryDatabaseView({ db_id: dbId, sorts: [], limit: 20, offset: 0 });
  assert.equal(q5.rows.find((r) => r.block.id === rowA)!.properties['p_prio'].num, 1);
  assert.equal(q5.rows.find((r) => r.block.id === rowB)!.properties['p_prio'], undefined);

  // 4. number -> checkbox -> number
  ws.mutation.applyOps([
    { op: 'upsert_property_def', id: 'p_prio', db_id: dbId, name: '优先级', prop_type: 'checkbox', config: {}, rank: r1 },
  ]);
  const q6 = ws.query.queryDatabaseView({ db_id: dbId, sorts: [], limit: 20, offset: 0 });
  assert.equal(q6.rows.find((r) => r.block.id === rowA)!.properties['p_prio'].num, 1);

  // 5. text -> date -> text
  ws.mutation.applyOps([
    { op: 'upsert_property_def', id: 'p_date', db_id: dbId, name: '日期', prop_type: 'text', config: {}, rank: r3 },
    { op: 'set_property_value', block_id: rowA, db_id: dbId, prop_id: 'p_date', value: { kind: 'text', val: '2026-12-22' } },
    { op: 'upsert_property_def', id: 'p_date', db_id: dbId, name: '日期', prop_type: 'date', config: {}, rank: r3 },
  ]);
  const q7 = ws.query.queryDatabaseView({ db_id: dbId, sorts: [], limit: 20, offset: 0 });
  assert.equal(q7.rows.find((r) => r.block.id === rowA)!.properties['p_date'].num, Date.UTC(2026, 11, 22));
  ws.mutation.applyOps([
    { op: 'upsert_property_def', id: 'p_date', db_id: dbId, name: '日期', prop_type: 'text', config: {}, rank: r3 },
  ]);
  const q8 = ws.query.queryDatabaseView({ db_id: dbId, sorts: [], limit: 20, offset: 0 });
  assert.equal(q8.rows.find((r) => r.block.id === rowA)!.properties['p_date'].text, '2026-12-22');

  // 6. relation -> text：保留关联标题并清理 block_links
  ws.mutation.applyOps([
    { op: 'upsert_property_def', id: 'p_rel', db_id: dbId, name: '关联', prop_type: 'text', config: {}, rank: r2 },
  ]);
  const q9 = ws.query.queryDatabaseView({ db_id: dbId, sorts: [], limit: 20, offset: 0 });
  assert.equal(q9.rows.find((r) => r.block.id === rowA)!.properties['p_rel'].text, '核心模块');
  const leftoverLinks = ws.db
    .prepare("SELECT COUNT(*) AS cnt FROM block_links WHERE link_type = 'relation' AND prop_id = 'p_rel'")
    .get() as { cnt: number };
  assert.equal(leftoverLinks.cnt, 0);

  ws.close();
});

test('Web exportDatabaseMarkdownDirectory exports UTC dates and copies referenced assets', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kerno-web-db-export-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const ws = openWorkspace(dbPath, false);

  try {
    const dbId = uuidv7();
    const rowId = uuidv7();
    const imgId = uuidv7();
    const rowTableId = uuidv7();
    const normalPageId = uuidv7();
    const pageTableId = uuidv7();
    const [r1, r2, r3] = generateNKeysBetween(null, null, 3);

    fs.writeFileSync(path.join(ws.assetsDir, 'eta-diagram.png'), Buffer.from([137, 80, 78, 71]));

    const sampleTableContent = {
      inlineContent: {
        type: 'tableContent',
        rows: [
          {
            cells: [
              [{ type: 'text', text: 'Fruit', styles: {} }],
              [{ type: 'text', text: 'Price', styles: {} }],
            ],
          },
          {
            cells: [
              [{ type: 'text', text: 'Kiwi', styles: {} }],
              [{ type: 'text', text: '2345', styles: {} }],
            ],
          },
        ],
      },
    };

    ws.mutation.applyOps([
      {
        op: 'upsert_block',
        id: dbId,
        parent_id: null,
        page_id: dbId,
        type: 'database',
        rank: r1,
        content: { title: '发布计划' },
        plain_text: '发布计划',
        mentions: [],
      },
      {
        op: 'upsert_property_def',
        id: 'p_eta',
        db_id: dbId,
        name: 'ETA',
        prop_type: 'date',
        config: {},
        rank: r1,
      },
      {
        op: 'upsert_block',
        id: rowId,
        parent_id: dbId,
        page_id: dbId,
        type: 'page',
        rank: r1,
        content: { title: '版本A' },
        plain_text: '版本A',
        mentions: [],
      },
      {
        op: 'set_property_value',
        block_id: rowId,
        db_id: dbId,
        prop_id: 'p_eta',
        value: { kind: 'date', val: { start_ms: Date.UTC(2026, 11, 29), end_ms: null } },
      },
      {
        op: 'upsert_block',
        id: imgId,
        parent_id: rowId,
        page_id: rowId,
        type: 'image',
        rank: r2,
        content: { props: { url: '/api/assets/eta-diagram.png', caption: '架构图' } },
        plain_text: '',
        mentions: [],
      },
      {
        op: 'upsert_block',
        id: rowTableId,
        parent_id: rowId,
        page_id: rowId,
        type: 'table',
        rank: r3,
        content: sampleTableContent,
        plain_text: 'Fruit Price Kiwi 2345',
        mentions: [],
      },
      {
        op: 'upsert_block',
        id: normalPageId,
        parent_id: null,
        page_id: normalPageId,
        type: 'page',
        rank: r2,
        content: { title: '普通表格页' },
        plain_text: '普通表格页',
        mentions: [],
      },
      {
        op: 'upsert_block',
        id: pageTableId,
        parent_id: normalPageId,
        page_id: normalPageId,
        type: 'table',
        rank: r1,
        content: sampleTableContent,
        plain_text: 'Fruit Price Kiwi 2345',
        mentions: [],
      },
    ]);

    const exp = exportDatabaseMarkdownDirectory(
      ws.db,
      ws.query,
      dbId,
      ws.assetsDir,
      path.join(tmpDir, 'exports'),
    );
    assert.equal(exp.page_count, 1);
    assert.equal(exp.asset_count, 1);

    const csv = fs.readFileSync(path.join(exp.export_dir, '发布计划.csv'), 'utf-8');
    assert.ok(csv.includes('2026-12-29'), `CSV should contain UTC date 2026-12-29, got: ${csv}`);

    const rowMd = fs.readFileSync(path.join(exp.export_dir, '版本A.md'), 'utf-8');
    assert.ok(rowMd.includes('![架构图](./assets/eta-diagram.png)'));
    assert.ok(rowMd.includes('| Fruit | Price |'));
    assert.ok(rowMd.includes('| Kiwi | 2345 |'));
    assert.ok(fs.existsSync(path.join(exp.export_dir, 'assets', 'eta-diagram.png')));

    const wsExp = exportMarkdownDirectory(
      ws.db,
      ws.query,
      ws.assetsDir,
      path.join(tmpDir, 'exports-ws'),
    );
    const pageRel = wsExp.files.find((f) => f.includes('普通表格页'));
    assert.ok(pageRel);
    const pageMd = fs.readFileSync(path.join(wsExp.export_dir, pageRel), 'utf-8');
    assert.ok(pageMd.includes('| Fruit | Price |'));
    assert.ok(pageMd.includes('| Kiwi | 2345 |'));
  } finally {
    ws.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
