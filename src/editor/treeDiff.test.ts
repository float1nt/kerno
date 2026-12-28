import test from 'node:test';
import assert from 'node:assert/strict';
import { diffDocumentToOps, type BlockSnap, type EditorBlockLike } from './treeDiff.ts';
import {
  looksLikeRichMarkdown,
  parseMarkdownToEditorBlocks,
  serializePageToMarkdown,
} from './markdownSmartPaste.ts';

function makePara(id: string, text: string, children: EditorBlockLike[] = []): EditorBlockLike {
  return {
    id,
    type: 'paragraph',
    props: {},
    content: [{ type: 'text', text, styles: {} }],
    children,
  };
}

test('LCS anchoring updates only 1 moved block out of 5 siblings', () => {
  const pageId = 'page-1';
  const deleted = new Set<string>();

  const initial: EditorBlockLike[] = [
    makePara('b1', 'One'),
    makePara('b2', 'Two'),
    makePara('b3', 'Three'),
    makePara('b4', 'Four'),
    makePara('b5', 'Five'),
  ];
  const { nextBaseline: base } = diffDocumentToOps(pageId, initial, new Map(), deleted);

  // 把 b5 拖到最前面：[b5, b1, b2, b3, b4]
  const reordered = [initial[4], initial[0], initial[1], initial[2], initial[3]];
  const { ops, nextBaseline } = diffDocumentToOps(pageId, reordered, base, deleted);

  assert.equal(ops.length, 1, 'dragging 1 block must emit exactly 1 op');
  assert.equal(ops[0].op, 'move_block');
  if (ops[0].op === 'move_block') {
    assert.equal(ops[0].id, 'b5');
    assert.ok(ops[0].new_rank < nextBaseline.get('b1')!.rank);
  }
  // 其余 4 个锚点块的 rank 严格保持不变
  for (const id of ['b1', 'b2', 'b3', 'b4']) {
    assert.equal(nextBaseline.get(id)!.rank, base.get(id)!.rank);
  }
});

test('topological ordering moves surviving child BEFORE soft-deleting old parent', () => {
  const pageId = 'page-1';
  const deleted = new Set<string>();

  const initial: EditorBlockLike[] = [makePara('parent', 'Parent', [makePara('child', 'Child')])];
  const { nextBaseline: base } = diffDocumentToOps(pageId, initial, new Map(), deleted);

  // 同时：把 child 提升为顶层块，并删除 parent
  const nextTree: EditorBlockLike[] = [makePara('child', 'Child')];
  const { ops } = diffDocumentToOps(pageId, nextTree, base, deleted);

  assert.equal(ops.length, 2);
  assert.equal(ops[0].op, 'move_block');
  assert.equal(ops[1].op, 'soft_delete_block');
});

test('Cmd+Z resurrection of a deleted subPage emits restore_block instead of raw upsert', () => {
  const pageId = 'page-1';
  const deleted = new Set<string>();

  const subPageBlock: EditorBlockLike = {
    id: 'sub-1',
    type: 'subPage',
    props: { title: 'My SubPage', icon: '🧱' },
  };
  const { nextBaseline: base1 } = diffDocumentToOps(pageId, [subPageBlock], new Map(), deleted);

  // 删除子页面入口块
  const { ops: delOps, nextBaseline: base2 } = diffDocumentToOps(pageId, [], base1, deleted);
  assert.equal(delOps.length, 1);
  assert.equal(delOps[0].op, 'soft_delete_block');
  assert.ok(deleted.has('sub-1'));

  // Cmd+Z 放回文档树 -> 应发 restore_block + move_block
  const { ops: undoOps } = diffDocumentToOps(pageId, [subPageBlock], base2, deleted);
  assert.equal(undoOps[0].op, 'restore_block');
  assert.equal(undoOps[1].op, 'move_block');
  assert.ok(!deleted.has('sub-1'));
});

test('existing container blocks never emit upsert_block to overwrite renamed child title', () => {
  const pageId = 'page-1';
  const deleted = new Set<string>();

  const sub1: EditorBlockLike = { id: 'sub-1', type: 'subPage', props: { title: 'Old Title', icon: '📄' } };
  const p1 = makePara('p-1', 'Hello');
  const p2 = makePara('p-2', 'World');
  const { nextBaseline: base } = diffDocumentToOps(pageId, [sub1, p1, p2], new Map(), deleted);

  // 1. 仅父页内存里 sub1 的 props.title 变化但位置没变 -> 0 条 op，绝不覆写子页标题
  const sub1Stale: EditorBlockLike = { id: 'sub-1', type: 'subPage', props: { title: 'Stale Prop', icon: '📄' } };
  const { ops: noOps } = diffDocumentToOps(pageId, [sub1Stale, p1, p2], base, deleted);
  assert.equal(noOps.length, 0);

  // 2. 位置变化 + 陈旧 props.title -> 仅发 move_block，绝不发 upsert_block
  const { ops } = diffDocumentToOps(pageId, [p1, p2, sub1Stale], base, deleted);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].op, 'move_block');
  assert.equal(ops[0].id, 'sub-1');
});

test('pageMention inline nodes are extracted into mentions[] and plainText', () => {
  const pageId = 'page-1';
  const paraWithMention: EditorBlockLike = {
    id: 'm-1',
    type: 'paragraph',
    props: {},
    content: [
      { type: 'text', text: '参考 ', styles: {} },
      { type: 'pageMention', props: { pageId: 'target-99', title: '架构文档', icon: '🧱' } },
      { type: 'text', text: ' 细节', styles: {} },
    ],
  };

  const { ops } = diffDocumentToOps(pageId, [paraWithMention], new Map(), new Set());
  assert.equal(ops.length, 1);
  assert.equal(ops[0].op, 'upsert_block');
  if (ops[0].op === 'upsert_block') {
    assert.deepEqual(ops[0].mentions, ['target-99']);
    assert.ok(ops[0].plain_text.includes('@架构文档'));
  }
});

test('linkedView emits upsert_block with flat targetDbId/viewId content on create and update', () => {
  const pageId = 'page-1';
  const deleted = new Set<string>();

  const lvEmpty: EditorBlockLike = { id: 'lv-1', type: 'linkedView', props: { targetDbId: '', viewId: '' } };
  const { ops: createOps, nextBaseline: base1 } = diffDocumentToOps(pageId, [lvEmpty], new Map(), deleted);
  assert.equal(createOps.length, 1);
  assert.equal(createOps[0].op, 'upsert_block');
  if (createOps[0].op === 'upsert_block') {
    assert.equal(createOps[0].type, 'linked_view');
    assert.deepEqual(createOps[0].content, { targetDbId: '', viewId: '' });
  }

  // 用户选择目标数据库并切换视图 -> 必须发 upsert_block 更新绑定
  const lvBound: EditorBlockLike = { id: 'lv-1', type: 'linkedView', props: { targetDbId: 'db-99', viewId: 'v-2' } };
  const { ops: updateOps } = diffDocumentToOps(pageId, [lvBound], base1, deleted);
  assert.equal(updateOps.length, 1);
  assert.equal(updateOps[0].op, 'upsert_block');
  if (updateOps[0].op === 'upsert_block') {
    assert.deepEqual(updateOps[0].content, { targetDbId: 'db-99', viewId: 'v-2' });
  }
});

test('math block and inlineMath extract latex into plain_text for FTS5 and diff updates cleanly', () => {
  const pageId = 'page-1';
  const deleted = new Set<string>();

  const blocks: EditorBlockLike[] = [
    {
      id: 'p-1',
      type: 'paragraph',
      content: [
        { type: 'text', text: '公式 ', styles: {} },
        { type: 'inlineMath', props: { latex: 'E=mc^2' } },
      ],
    },
    {
      id: 'm-1',
      type: 'math',
      props: { latex: '\\sum_{i=1}^n x_i' },
    },
  ];

  const { ops, nextBaseline } = diffDocumentToOps(pageId, blocks, new Map(), deleted);
  assert.equal(ops.length, 2);
  if (ops[0].op === 'upsert_block') {
    assert.equal(ops[0].plain_text, '公式 E=mc^2');
  }
  if (ops[1].op === 'upsert_block') {
    assert.equal(ops[1].type, 'math');
    assert.equal(ops[1].plain_text, '\\sum_{i=1}^n x_i');
  }

  // 修改块级公式内容应只触发 1 条 upsert_block
  const updated: EditorBlockLike[] = [
    blocks[0],
    { id: 'm-1', type: 'math', props: { latex: '\\int_0^1 x^2 dx' } },
  ];
  const { ops: ops2 } = diffDocumentToOps(pageId, updated, nextBaseline, deleted);
  assert.equal(ops2.length, 1);
  assert.equal(ops2[0].op, 'upsert_block');
  if (ops2[0].op === 'upsert_block') {
    assert.equal(ops2[0].id, 'm-1');
    assert.equal(ops2[0].plain_text, '\\int_0^1 x^2 dx');
  }
});

test('smart Markdown paste & single-page export roundtrip callout, toggle, mermaid, math, and tables', () => {
  const sampleMd = [
    '## 架构总览',
    '',
    '> [!WARNING]',
    '> 高并发场景请开启 WAL 模式与行内公式 $O(n \\log n)$。',
    '',
    '```mermaid',
    'flowchart LR',
    '  A[输入] --> B[处理]',
    '```',
    '',
    '| 模块 | 状态 |',
    '| --- | --- |',
    '| 内核 | 就绪 |',
    '',
    '$$',
    'E = mc^2',
    '$$',
  ].join('\n');

  assert.equal(looksLikeRichMarkdown(sampleMd), true);
  assert.equal(looksLikeRichMarkdown('普通一句话粘贴'), false);

  const blocks = parseMarkdownToEditorBlocks(sampleMd);
  assert.deepEqual(
    blocks.map((b) => b.type),
    ['heading', 'callout', 'mermaid', 'table', 'math'],
  );

  // treeDiff 索引 mermaid 源码文本
  const { ops } = diffDocumentToOps('page-rich', blocks, new Map(), new Set());
  const mmdOp = ops.find((o) => o.op === 'upsert_block' && o.type === 'mermaid');
  assert.ok(mmdOp && mmdOp.op === 'upsert_block');
  assert.ok(mmdOp.plain_text.includes('flowchart LR'));

  // 单页 Markdown 导出还原全部结构
  const exported = serializePageToMarkdown('架构文档', blocks, '技术知识库');
  assert.ok(exported.includes('# 架构文档'));
  assert.ok(exported.includes('> [!WARNING]'));
  assert.ok(exported.includes('```mermaid'));
  assert.ok(exported.includes('E = mc^2'));
  assert.ok(exported.includes('| 模块 | 状态 |'));
});
