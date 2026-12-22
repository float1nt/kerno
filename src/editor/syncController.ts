import type { MutationOp } from '../../shared/types';
import { apiClient } from '../api/client';
import { diffDocumentToOps, type BlockSnap, type EditorBlockLike } from './treeDiff';

export type SaveStatus = 'saved' | 'dirty' | 'saving' | 'error';

/**
 * Single-Flight 落盘控制器（对齐 ARCHITECTURE.md 第五章）
 * - 150ms 防抖 + 1000ms maxWait 兜底，连续高速打字至少每秒落盘一次
 * - 同一时刻最多 1 个在途写请求，杜绝并发乱序覆盖
 * - 仅在 applyOps 事务 commit 成功后推进 Baseline，失败不丢字
 */
export class PageSyncController {
  private baseline: Map<string, BlockSnap>;
  private recentlyDeletedContainers = new Set<string>();
  private debounceTimer: number | null = null;
  private maxWaitTimer: number | null = null;
  private inFlight: Promise<void> | null = null;
  private dirty = false;
  private disposed = false;

  constructor(
    public readonly pageId: string,
    initialBaseline: Map<string, BlockSnap>,
    private readonly getBlocks: () => EditorBlockLike[],
    private readonly onStatus: (status: SaveStatus, opCount?: number) => void,
    private readonly onContainerMutated?: (
      deletedContainerIds: string[],
      restoredContainerIds: string[],
    ) => void,
  ) {
    this.baseline = initialBaseline;
  }

  public markDirty() {
    if (this.disposed) return;
    this.dirty = true;
    this.onStatus('dirty');

    if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => this.triggerSave(), 150);

    if (this.maxWaitTimer === null) {
      this.maxWaitTimer = window.setTimeout(() => this.triggerSave(), 1000);
    }
  }

  /**
   * 强制落盘；可选传入 extraOps（如 /内嵌数据库 的默认列与视图），
   * 与本次树 Diff 操作合并为单次 SQLite 原子事务提交。
   */
  public async flush(extraOps: MutationOp[] = []): Promise<void> {
    this.clearTimers();
    if (this.inFlight) {
      await this.inFlight;
    }
    if (this.dirty || extraOps.length > 0) {
      await this.runSingleSave(extraOps);
    }
  }

  public dispose() {
    this.disposed = true;
    this.clearTimers();
  }

  private triggerSave() {
    this.clearTimers();
    if (!this.inFlight && this.dirty) {
      void this.runSingleSave();
    }
  }

  private async runSingleSave(extraOps: MutationOp[] = []): Promise<void> {
    this.dirty = false;
    const { ops: diffOps, nextBaseline } = diffDocumentToOps(
      this.pageId,
      this.getBlocks(),
      this.baseline,
      this.recentlyDeletedContainers,
    );
    const ops = extraOps.length > 0 ? [...diffOps, ...extraOps] : diffOps;

    if (ops.length === 0) {
      this.onStatus('saved', 0);
      return;
    }

    const deletedContainerIds = ops
      .filter((o): o is Extract<MutationOp, { op: 'soft_delete_block' }> => o.op === 'soft_delete_block')
      .map((o) => o.id)
      .filter((id) => {
        const prev = this.baseline.get(id);
        return prev?.type === 'page' || prev?.type === 'database';
      });

    const restoredContainerIds = ops
      .filter((o): o is Extract<MutationOp, { op: 'restore_block' }> => o.op === 'restore_block')
      .map((o) => o.id);

    const touchedContainer =
      deletedContainerIds.length > 0 ||
      restoredContainerIds.length > 0 ||
      ops.some(
        (o) => o.op === 'upsert_block' && (o.type === 'page' || o.type === 'database'),
      );

    this.onStatus('saving', ops.length);

    const task = (async () => {
      try {
        // 页内富文本 Undo 由 ProseMirror 自身负责，落盘时 recordUndo = false
        await apiClient.applyOps(ops, false);
        this.baseline = nextBaseline;
        this.onStatus('saved', ops.length);
        if (touchedContainer) {
          this.onContainerMutated?.(deletedContainerIds, restoredContainerIds);
        }
      } catch (err) {
        console.error('[PageSyncController] Failed to save ops:', err);
        this.dirty = true;
        this.onStatus('error');
      }
    })();

    this.inFlight = task;
    try {
      await task;
    } finally {
      this.inFlight = null;
      if (this.dirty && !this.disposed) {
        void this.runSingleSave();
      }
    }
  }

  private clearTimers() {
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.maxWaitTimer !== null) {
      window.clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = null;
    }
  }
}
