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
