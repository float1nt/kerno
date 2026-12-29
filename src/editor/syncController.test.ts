import test from 'node:test';
import assert from 'node:assert/strict';
import { PageSyncController, type SaveStatus } from './syncController.ts';
import type { BlockSnap, EditorBlockLike } from './treeDiff.ts';

function makeParagraph(id: string, text: string): EditorBlockLike {
  return {
    id,
    type: 'paragraph',
    props: {},
    content: [{ type: 'text', text, styles: {} }],
    children: [],
  };
}

test('PageSyncController.flush rejects on write failure, avoids tight retry loop, and succeeds on later retry', async () => {
  const statuses: SaveStatus[] = [];
  let blocks: EditorBlockLike[] = [makeParagraph('b1', '第一版草稿')];
  let callCount = 0;
  let shouldFail = true;

  const controller = new PageSyncController(
    'page-1',
    new Map<string, BlockSnap>(),
    () => blocks,
    (s) => statuses.push(s),
    undefined,
    async () => {
      callCount += 1;
      if (shouldFail) {
        throw new Error('SQLITE_BUSY');
      }
    },
  );

  controller.markDirty();
  await assert.rejects(() => controller.flush(), /SQLITE_BUSY/);
  assert.equal(callCount, 1);
  assert.equal(controller.hasPendingChanges(), true);
  assert.equal(statuses[statuses.length - 1], 'error');

  // 短时间内不会发生无间隔递归死循环重试
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(callCount, 1);

  // 恢复可写后再次 flush，确认落盘并转为 saved
  shouldFail = false;
  blocks = [makeParagraph('b1', '重试后的最终正文')];
  await controller.flush();
  assert.equal(callCount, 2);
  assert.equal(controller.hasPendingChanges(), false);
  assert.equal(statuses[statuses.length - 1], 'saved');
  controller.dispose();
});

test('PageSyncController.flush waits for in-flight save and flushes keystrokes typed mid-save', async () => {
  let blocks: EditorBlockLike[] = [makeParagraph('b1', '第一批输入')];
  const savedPayloads: string[] = [];
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const firstStartedPromise = new Promise<void>((r) => {
    firstStarted = r;
  });

  let callIdx = 0;
  const controller = new PageSyncController(
    'page-2',
    new Map<string, BlockSnap>(),
    () => blocks,
    () => {},
    undefined,
    async (ops) => {
      callIdx += 1;
      const text = ops
        .filter((o) => o.op === 'upsert_block')
        .map((o) => (o.op === 'upsert_block' ? o.plain_text : ''))
        .join(',');
      savedPayloads.push(text);
      if (callIdx === 1) {
        firstStarted();
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      }
    },
  );

  controller.markDirty();
  const flushPromise = controller.flush();
  await firstStartedPromise;

  // 在第一次写盘尚未返回时用户继续输入
  blocks = [makeParagraph('b1', '保存途中继续输入的新内容')];
  controller.markDirty();

  releaseFirst();
  await flushPromise;

  assert.equal(callIdx, 2);
  assert.deepEqual(savedPayloads, ['第一批输入', '保存途中继续输入的新内容']);
  assert.equal(controller.hasPendingChanges(), false);
  controller.dispose();
});

test('per-pane split save state isolates external reload and preserves unsaved draft in the other pane', async () => {
  const { useWorkspaceStore } = await import('../store/workspaceStore.ts');

  // 构造分屏态：左屏 page-A 有未落盘草稿（dirty），右屏 page-B 已保存（saved）
  useWorkspaceStore.setState({
    navItems: [],
    primaryId: 'page-A',
    primaryType: 'page',
    splitId: 'page-B',
    splitType: 'page',
    focusedPane: 'secondary',
    activeId: 'page-B',
    activeType: 'page',
    paneSaveStatus: { primary: 'dirty', secondary: 'saved' },
    paneReloadKey: { primary: 0, secondary: 0 },
    saveStatus: 'dirty',
    pageReloadKey: 0,
    trashOpen: false,
  });

  // 模拟右屏保存完成，仅更新 secondary 窗格状态，不得覆盖 primary 的 dirty 状态
  useWorkspaceStore.getState().setSaveStatus('saved', 1, 'secondary');
  assert.equal(useWorkspaceStore.getState().paneSaveStatus.primary, 'dirty');
  assert.equal(useWorkspaceStore.getState().paneSaveStatus.secondary, 'saved');
  assert.equal(useWorkspaceStore.getState().saveStatus, 'dirty');

  // 外部变更只影响了 page-B（并假设全量刷新也只应刷新 saved 窗格）
  const origRefreshNav = useWorkspaceStore.getState().refreshNav;
  const origShowToast = useWorkspaceStore.getState().showToast;
  useWorkspaceStore.setState({ refreshNav: async () => {}, showToast: () => {} });
  try {
    await useWorkspaceStore.getState().handleExternalChange({
      max_seq: 10,
      affected_page_ids: ['page-B'],
      affected_db_ids: [],
      full_reload: false,
    });
    assert.equal(useWorkspaceStore.getState().paneReloadKey.primary, 0);
    assert.equal(useWorkspaceStore.getState().paneReloadKey.secondary, 1);

    // 即使外部全量变更同时波及 A 与 B，未保存的 A 仍不得被强制重载冲掉草稿
    await useWorkspaceStore.getState().handleExternalChange({
      max_seq: 11,
      affected_page_ids: ['page-A', 'page-B'],
      affected_db_ids: [],
      full_reload: true,
    });
    assert.equal(useWorkspaceStore.getState().paneReloadKey.primary, 0);
    assert.equal(useWorkspaceStore.getState().paneReloadKey.secondary, 2);
  } finally {
    useWorkspaceStore.setState({ refreshNav: origRefreshNav, showToast: origShowToast });
  }
});

test('split view goBack and goForward focus the existing opposite pane instead of duplicating the same page', async () => {
  const { useWorkspaceStore } = await import('../store/workspaceStore.ts');

  useWorkspaceStore.setState({
    navItems: [
      { id: 'page-A', title: '页面A', icon: 'icon:file-text', type: 'page', parent_id: null, nav_parent_id: null, page_id: 'page-A', rank: 'a0', updated_at: 1000 },
      { id: 'page-B', title: '页面B', icon: 'icon:file-text', type: 'page', parent_id: null, nav_parent_id: null, page_id: 'page-B', rank: 'a1', updated_at: 1000 },
    ],
    tabs: [
      { id: 'page-A', type: 'page' },
      { id: 'page-B', type: 'page' },
    ],
    primaryId: 'page-B',
    primaryType: 'page',
    splitId: 'page-A',
    splitType: 'page',
    focusedPane: 'primary',
    activeId: 'page-B',
    activeType: 'page',
    backStack: [{ id: 'page-A', type: 'page' }],
    forwardStack: [],
    deletedIds: new Set(),
    flushHandlers: {},
    paneSaveStatus: { primary: 'saved', secondary: 'saved' },
    saveStatus: 'saved',
  });

  await useWorkspaceStore.getState().goBack();
  let st = useWorkspaceStore.getState();
  // 左侧 B 不应变成 A，而是聚焦已经在右侧的 A，保持左右两侧页面 ID 始终不同
  assert.equal(st.primaryId, 'page-B');
  assert.equal(st.splitId, 'page-A');
  assert.equal(st.focusedPane, 'secondary');
  assert.equal(st.activeId, 'page-A');

  await useWorkspaceStore.getState().goForward();
  st = useWorkspaceStore.getState();
  assert.equal(st.primaryId, 'page-B');
  assert.equal(st.splitId, 'page-A');
  assert.equal(st.focusedPane, 'primary');
  assert.equal(st.activeId, 'page-B');
});

test('flush waits for follow-up write when debounced auto-save started first (and rejects if second write fails)', async () => {
  let blocks: EditorBlockLike[] = [makeParagraph('b1', '自动保存第一版')];
  let callIdx = 0;
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  let firstStarted!: () => void;
  let secondStarted!: () => void;
  const firstStartedPromise = new Promise<void>((r) => {
    firstStarted = r;
  });
  const secondStartedPromise = new Promise<void>((r) => {
    secondStarted = r;
  });

  const controller = new PageSyncController(
    'page-auto-first',
    new Map<string, BlockSnap>(),
    () => blocks,
    () => {},
    undefined,
    async () => {
      callIdx += 1;
      if (callIdx === 1) {
        firstStarted();
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      } else if (callIdx === 2) {
        secondStarted();
        await new Promise<void>((r) => {
          releaseSecond = r;
        });
      }
    },
  );

  // 1. 触发防抖自动保存（150ms 后启动第一笔写入）
  controller.markDirty();
  await firstStartedPromise;

  // 2. 第一笔仍在等待时，用户输入第二版并立即调用 flush()
  blocks = [makeParagraph('b1', '第二版最新内容')];
  controller.markDirty();
  let flushResolved = false;
  const flushPromise = controller.flush().then(() => {
    flushResolved = true;
  });

  // 3. 仅放行第一笔，此时第二笔开始并挂起，flush 绝对不能提前返回！
  releaseFirst();
  await secondStartedPromise;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(flushResolved, false);
  assert.equal(controller.hasPendingChanges(), true);

  // 4. 放行第二笔后，flush 才真正完成
  releaseSecond();
  await flushPromise;
  assert.equal(flushResolved, true);
  assert.equal(controller.hasPendingChanges(), false);
  assert.equal(callIdx, 2);
  controller.dispose();

  // 5. 同样的时序下，若第二笔写入失败，flush 必须显式 reject 且保持 hasPendingChanges=true
  let failBlocks: EditorBlockLike[] = [makeParagraph('b2', '第一版')];
  let failCallIdx = 0;
  let releaseFailFirst!: () => void;
  let failFirstStarted!: () => void;
  const failFirstStartedPromise = new Promise<void>((r) => {
    failFirstStarted = r;
  });
  const controller2 = new PageSyncController(
    'page-auto-second-fail',
    new Map<string, BlockSnap>(),
    () => failBlocks,
    () => {},
    undefined,
    async () => {
      failCallIdx += 1;
      if (failCallIdx === 1) {
        failFirstStarted();
        await new Promise<void>((r) => {
          releaseFailFirst = r;
        });
      } else {
        throw new Error('SECOND_WRITE_FAILED');
      }
    },
  );
  controller2.markDirty();
  await failFirstStartedPromise;
  failBlocks = [makeParagraph('b2', '第二版失败')];
  controller2.markDirty();
  const failFlush = controller2.flush();
  releaseFailFirst();
  await assert.rejects(() => failFlush, /SECOND_WRITE_FAILED/);
  assert.equal(controller2.hasPendingChanges(), true);
  controller2.dispose();
});

test('failed flush preserves extraOps (inline database property_defs and views) for retry', async () => {
  const blocks: EditorBlockLike[] = [
    {
      id: 'db-inline-1',
      type: 'inlineDatabase',
      props: { title: '内嵌库', icon: '🗂️' },
      content: [],
      children: [],
    },
  ];
  const extraOps = [
    {
      op: 'upsert_property_def' as const,
      id: 'prop-1',
      db_id: 'db-inline-1',
      name: '状态',
      prop_type: 'select' as const,
      config: { options: [] },
      rank: 'a0',
    },
    {
      op: 'upsert_view' as const,
      id: 'view-1',
      db_id: 'db-inline-1',
      name: '默认视图',
      view_type: 'table' as const,
      config: {},
      rank: 'a0',
    },
  ];

  let shouldFail = true;
  const attempts: string[][] = [];
  const controller = new PageSyncController(
    'page-inline-db',
    new Map<string, BlockSnap>(),
    () => blocks,
    () => {},
    undefined,
    async (ops) => {
      attempts.push(ops.map((o) => o.op));
      if (shouldFail) throw new Error('DISK_FULL');
    },
  );

  controller.markDirty();
  await assert.rejects(() => controller.flush(extraOps), /DISK_FULL/);
  assert.equal(attempts.length, 1);
  assert.ok(attempts[0].includes('upsert_block'));
  assert.ok(attempts[0].includes('upsert_property_def'));
  assert.ok(attempts[0].includes('upsert_view'));
  assert.equal(controller.hasPendingChanges(), true);

  // 重试成功：块、默认列、默认视图必须完整且仅再发送一次
  shouldFail = false;
  await controller.flush();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], ['upsert_block', 'upsert_property_def', 'upsert_view']);
  assert.equal(controller.hasPendingChanges(), false);

  // 再次 flush 不得重复发送已落盘的 extraOps
  await controller.flush();
  assert.equal(attempts.length, 2);
  controller.dispose();
});

test('setLocale aborts on save failure and resetAfterWorkspaceRestore clears stale deletedIds and bumps paneReloadKey', async () => {
  const { useWorkspaceStore } = await import('../store/workspaceStore.ts');

  let discarded = false;
  useWorkspaceStore.setState({
    locale: 'zh',
    deletedIds: new Set(['same-page-id']),
    paneReloadKey: { primary: 3, secondary: 2 },
    pageReloadKey: 3,
    flushHandlers: {
      primary: async () => {
        throw new Error('SAVE_FAILED');
      },
    },
    discardHandlers: {
      primary: () => {
        discarded = true;
      },
    },
  });

  // 1. 保存失败时 setLocale 必须中止，不得切换语言触发编辑器重建
  const origShowToast = useWorkspaceStore.getState().showToast;
  useWorkspaceStore.setState({ showToast: () => {} });
  try {
    await useWorkspaceStore.getState().setLocale('en');
    assert.equal(useWorkspaceStore.getState().locale, 'zh');

    // 2. 恢复工作区后必须清空旧 deletedIds、调用 discard 并递增两窗格 paneReloadKey
    const origInit = useWorkspaceStore.getState().init;
    const origRefreshTrash = useWorkspaceStore.getState().refreshTrash;
    useWorkspaceStore.setState({
      init: async () => {},
      refreshTrash: async () => {},
    });
    try {
      await useWorkspaceStore.getState().resetAfterWorkspaceRestore();
      const st = useWorkspaceStore.getState();
      assert.equal(discarded, true);
      assert.equal(st.deletedIds.size, 0);
      assert.equal(st.paneReloadKey.primary, 4);
      assert.equal(st.paneReloadKey.secondary, 3);
      assert.equal(Object.keys(st.flushHandlers).length, 0);
    } finally {
      useWorkspaceStore.setState({ init: origInit, refreshTrash: origRefreshTrash });
    }
  } finally {
    useWorkspaceStore.setState({ showToast: origShowToast });
  }
});

test('removing a failed inline database prunes orphaned property_defs/views while keeping surviving ones', async () => {
  let blocks: EditorBlockLike[] = [
    {
      id: 'db-deleted',
      type: 'inlineDatabase',
      props: { title: '待删除库', icon: '🗂️' },
      content: [],
      children: [],
    },
    {
      id: 'db-kept',
      type: 'inlineDatabase',
      props: { title: '保留库', icon: '🗂️' },
      content: [],
      children: [],
    },
  ];
  const extraOps = [
    {
      op: 'upsert_property_def' as const,
      id: 'p-del',
      db_id: 'db-deleted',
      name: '状态',
      prop_type: 'select' as const,
      config: { options: [] },
      rank: 'a0',
    },
    {
      op: 'upsert_view' as const,
      id: 'v-del',
      db_id: 'db-deleted',
      name: '默认视图',
      view_type: 'table' as const,
      config: {},
      rank: 'a0',
    },
    {
      op: 'upsert_property_def' as const,
      id: 'p-kept',
      db_id: 'db-kept',
      name: '状态',
      prop_type: 'select' as const,
      config: { options: [] },
      rank: 'a0',
    },
  ];

  let shouldFail = true;
  const committedOps: Array<{ op: string; id?: string; db_id?: string }> = [];
  const controller = new PageSyncController(
    'page-orphan-prune',
    new Map<string, BlockSnap>(),
    () => blocks,
    () => {},
    undefined,
    async (ops) => {
      if (shouldFail) throw new Error('SQLITE_BUSY');
      for (const o of ops) {
        committedOps.push({
          op: o.op,
          id: 'id' in o ? o.id : undefined,
          db_id: 'db_id' in o ? o.db_id : undefined,
        });
      }
    },
  );

  controller.markDirty();
  await assert.rejects(() => controller.flush(extraOps), /SQLITE_BUSY/);

  // 首次失败后删除 db-deleted，同时新增一个普通段落，并保留 db-kept
  blocks = [
    blocks[1],
    makeParagraph('p-after', '后续正常正文'),
  ];
  controller.markDirty();
  shouldFail = false;
  await controller.flush();

  assert.equal(controller.hasPendingChanges(), false);
  // 已删除的 db-deleted 的字段与视图必须被清理，不得触发外键错误
  assert.equal(
    committedOps.some((o) => o.db_id === 'db-deleted'),
    false,
  );
  // 保留库和后续普通段落必须完整落盘
  assert.equal(
    committedOps.some((o) => o.op === 'upsert_block' && o.id === 'p-after'),
    true,
  );
  assert.equal(
    committedOps.some((o) => o.op === 'upsert_property_def' && o.db_id === 'db-kept'),
    true,
  );
  controller.dispose();
});

test('split flushActiveEditor converges when left pane receives new edits while right pane is saving, and unrelated restoreItem preserves dirty pane', async () => {
  const { useWorkspaceStore } = await import('../store/workspaceStore.ts');

  let leftBlocks: EditorBlockLike[] = [];
  let rightBlocks: EditorBlockLike[] = [makeParagraph('r1', '右屏待写')];
  const savedLeft: string[] = [];
  let releaseRight!: () => void;
  let rightStarted!: () => void;
  const rightStartedPromise = new Promise<void>((r) => {
    rightStarted = r;
  });

  const leftCtrl = new PageSyncController(
    'page-A',
    new Map<string, BlockSnap>(),
    () => leftBlocks,
    (s) => useWorkspaceStore.getState().setSaveStatus(s, undefined, 'primary'),
    undefined,
    async (ops) => {
      for (const o of ops) {
        if (o.op === 'upsert_block') savedLeft.push(o.plain_text);
      }
    },
  );
  const rightCtrl = new PageSyncController(
    'page-B',
    new Map<string, BlockSnap>(),
    () => rightBlocks,
    (s) => useWorkspaceStore.getState().setSaveStatus(s, undefined, 'secondary'),
    undefined,
    async () => {
      rightStarted();
      await new Promise<void>((r) => {
        releaseRight = r;
      });
    },
  );

  useWorkspaceStore.setState({
    primaryId: 'page-A',
    primaryType: 'page',
    splitId: 'page-B',
    splitType: 'page',
    focusedPane: 'primary',
    activeId: 'page-A',
    activeType: 'page',
    paneSaveStatus: { primary: 'saved', secondary: 'dirty' },
    paneReloadKey: { primary: 0, secondary: 0 },
    pageReloadKey: 0,
    flushHandlers: {},
    pendingCheckers: {},
  });

  useWorkspaceStore.getState().registerFlushHandler(
    () => leftCtrl.flush(),
    'primary',
    () => leftCtrl.hasPendingChanges(),
  );
  useWorkspaceStore.getState().registerFlushHandler(
    () => rightCtrl.flush(),
    'secondary',
    () => rightCtrl.hasPendingChanges(),
  );

  rightCtrl.markDirty();
  const flushPromise = useWorkspaceStore.getState().flushActiveEditor();
  await rightStartedPromise;

  // 右屏保存期间，用户在左屏 A 输入新文字
  leftBlocks = [makeParagraph('l1', '等待期间左屏新输入')];
  leftCtrl.markDirty();

  releaseRight();
  const ok = await flushPromise;
  assert.equal(ok, true);
  assert.equal(leftCtrl.hasPendingChanges(), false);
  assert.deepEqual(savedLeft, ['等待期间左屏新输入']);

  // 验证回收站恢复无关页面时，绝不会强刷已有未保存草稿的左屏编辑器
  const { apiClient } = await import('../api/client.ts');
  const origApplyOps = apiClient.applyOps;
  const origRefreshNav = useWorkspaceStore.getState().refreshNav;
  const origRefreshTrash = useWorkspaceStore.getState().refreshTrash;
  useWorkspaceStore.setState({
    paneSaveStatus: { primary: 'dirty', secondary: 'saved' },
    paneReloadKey: { primary: 0, secondary: 0 },
    pageReloadKey: 0,
    navItems: [
      { id: 'page-A', title: 'A', icon: 'icon:file-text', type: 'page', parent_id: null, nav_parent_id: null, page_id: 'page-A', rank: 'a0', updated_at: 1000 },
      { id: 'unrelated-page', title: '无关页', icon: 'icon:file-text', type: 'page', parent_id: null, nav_parent_id: null, page_id: 'unrelated-page', rank: 'a1', updated_at: 1000 },
    ],
    refreshNav: async () => {},
    refreshTrash: async () => {},
  });
  (apiClient as { applyOps: typeof origApplyOps }).applyOps = async () => ({
    tx_id: 't1',
    hlc: 'h1',
    op_count: 1,
    affected_block_ids: [],
  });
  try {
    await useWorkspaceStore.getState().restoreItem('unrelated-page');
    assert.equal(useWorkspaceStore.getState().paneReloadKey.primary, 0);
    assert.equal(useWorkspaceStore.getState().paneReloadKey.secondary, 0);
  } finally {
    (apiClient as { applyOps: typeof origApplyOps }).applyOps = origApplyOps;
    useWorkspaceStore.setState({ refreshNav: origRefreshNav, refreshTrash: origRefreshTrash });
  }

  // 验证保存失败时 createPage / createDatabase 不得继续创建记录
  useWorkspaceStore.setState({
    flushHandlers: {
      primary: async () => {
        throw new Error('WRITE_BLOCKED');
      },
    },
    pendingCheckers: {},
  });
  const origShowToast = useWorkspaceStore.getState().showToast;
  useWorkspaceStore.setState({ showToast: () => {} });
  try {
    const newPageId = await useWorkspaceStore.getState().createPage(null);
    const newDbId = await useWorkspaceStore.getState().createDatabase(null);
    assert.equal(newPageId, '');
    assert.equal(newDbId, '');
  } finally {
    useWorkspaceStore.setState({ showToast: origShowToast });
  }

  leftCtrl.dispose();
  rightCtrl.dispose();
});

test('navigateToBlock sets pendingBlockAnchor for search/backlink jump and clears cleanly', async () => {
  const { useWorkspaceStore } = await import('../store/workspaceStore.ts');

  useWorkspaceStore.setState({
    navItems: [
      { id: 'page-long', title: '长文', icon: 'icon:file-text', type: 'page', parent_id: null, nav_parent_id: null, page_id: 'page-long', rank: 'a0', updated_at: 1000 },
    ],
    primaryId: null,
    activeId: null,
    splitId: null,
    tabs: [],
    deletedIds: new Set(),
    flushHandlers: {},
    pendingCheckers: {},
    pendingBlockAnchor: null,
  });

  await useWorkspaceStore.getState().navigateToBlock('page-long', 'blk-65', 'page');
  const st = useWorkspaceStore.getState();
  assert.equal(st.activeId, 'page-long');
  assert.equal(st.pendingBlockAnchor?.pageId, 'page-long');
  assert.equal(st.pendingBlockAnchor?.blockId, 'blk-65');

  const nonce = st.pendingBlockAnchor!.nonce;
  useWorkspaceStore.getState().clearPendingBlockAnchor(nonce);
  assert.equal(useWorkspaceStore.getState().pendingBlockAnchor, null);
});
