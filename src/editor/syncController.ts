import type { MutationOp } from '../../shared/types';
import { apiClient } from '../api/client';
import { diffDocumentToOps, type BlockSnap, type EditorBlockLike } from './treeDiff';

export type SaveStatus = 'saved' | 'dirty' | 'saving' | 'error';

export type ApplyOpsFn = (ops: MutationOp[], recordUndo?: boolean) => Promise<unknown>;

/**
 * Single-Flight 落盘控制器（对齐 ARCHITECTURE.md 第五章）
 * - 150ms 防抖 + 1000ms maxWait 兜底，连续高速打字至少每秒落盘一次
 * - 同一时刻最多 1 个在途写请求，杜绝并发乱序覆盖
 * - 仅在 applyOps 事务 commit 成功后推进 Baseline，失败后采用指数退避重试（绝不无间隔死循环）
 * - flush() 必须确认最新内容已落盘才正常返回；若写入失败则显式抛错，阻止切页/关窗静默丢字
 */
export class PageSyncController {
  private baseline: Map<string, BlockSnap>;
  private recentlyDeletedContainers = new Set<string>();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelayMs = 1500;
  private inFlight: Promise<boolean> | null = null;
  private dirty = false;
  private disposed = false;
  private lastError: unknown = null;

  constructor(
    public readonly pageId: string,
    initialBaseline: Map<string, BlockSnap>,
    private readonly getBlocks: () => EditorBlockLike[],
    private readonly onStatus: (status: SaveStatus, opCount?: number) => void,
    private readonly onContainerMutated?: (
      deletedContainerIds: string[],
      restoredContainerIds: string[],
    ) => void,
    private readonly applyOpsFn: ApplyOpsFn = (ops, recordUndo) =>
      apiClient.applyOps(ops, recordUndo),
  ) {
    this.baseline = initialBaseline;
  }

  public hasPendingChanges(): boolean {
    return this.dirty || this.inFlight !== null;
  }

  public markDirty() {
    if (this.disposed) return;
    this.dirty = true;
    this.clearRetryTimer();
    this.onStatus('dirty');

    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => this.triggerSave(), 150);

    if (this.maxWaitTimer === null) {
      this.maxWaitTimer = setTimeout(() => this.triggerSave(), 1000);
    }
  }

  /**
   * 强制落盘；可选传入 extraOps（如 /内嵌数据库 的默认列与视图），
   * 与本次树 Diff 操作合并为单次 SQLite 原子事务提交。
   * 仅当全部待写入内容确认落盘时才 resolve；若写入失败则 reject，绝不提前假装成功。
   */
  public async flush(extraOps: MutationOp[] = []): Promise<void> {
    this.clearTimers();
    let pendingExtra = extraOps;

    while (true) {
      if (this.inFlight) {
        const ok = await this.inFlight;
        if (!ok && !this.dirty && pendingExtra.length === 0) {
          throw this.lastError ?? new Error('Failed to save page changes');
        }
      }

      if (!this.dirty && pendingExtra.length === 0) {
        return;
      }

      const opsToSend = pendingExtra;
      pendingExtra = [];
      const ok = await this.runSingleSave(opsToSend, true);
      if (!ok) {
        throw this.lastError ?? new Error('Failed to save page changes');
      }
      // 若保存期间用户继续输入导致 this.dirty 再次变 true，循环会继续冲刷最新内容
    }
  }

  public dispose() {
    this.disposed = true;
    this.clearTimers();
  }

  private triggerSave() {
    this.clearTimers();
    if (!this.inFlight && this.dirty && !this.disposed) {
      void this.runSingleSave([], true);
    }
  }

  private scheduleRetry() {
    if (this.disposed || this.retryTimer !== null) return;
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, 15000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.disposed && this.dirty && !this.inFlight) {
        void this.runSingleSave([], true);
      }
    }, delay);
  }

  private async runSingleSave(
    extraOps: MutationOp[] = [],
    allowAutoRetry = true,
  ): Promise<boolean> {
    this.clearRetryTimer();
    this.dirty = false;
    this.lastError = null;

    const { ops: diffOps, nextBaseline } = diffDocumentToOps(
      this.pageId,
      this.getBlocks(),
      this.baseline,
      this.recentlyDeletedContainers,
    );
    const ops = extraOps.length > 0 ? [...diffOps, ...extraOps] : diffOps;

    if (ops.length === 0) {
      this.retryDelayMs = 1500;
      this.onStatus('saved', 0);
      return true;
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

    let succeeded = false;
    const task = (async (): Promise<boolean> => {
      try {
        // 页内富文本 Undo 由 ProseMirror 自身负责，落盘时 recordUndo = false
        await this.applyOpsFn(ops, false);
        this.baseline = nextBaseline;
        this.retryDelayMs = 1500;
        succeeded = true;
        if (!this.dirty) {
          this.onStatus('saved', ops.length);
        }
        if (touchedContainer) {
          this.onContainerMutated?.(deletedContainerIds, restoredContainerIds);
        }
        return true;
      } catch (err) {
        console.error('[PageSyncController] Failed to save ops:', err);
        this.dirty = true;
        this.lastError = err;
        succeeded = false;
        this.onStatus('error');
        return false;
      }
    })();

    this.inFlight = task;
    try {
      return await task;
    } finally {
      this.inFlight = null;
      if (!this.disposed && this.dirty) {
        if (succeeded) {
          // 保存成功期间有新输入，立即续写一轮
          void this.runSingleSave([], allowAutoRetry);
        } else if (allowAutoRetry) {
          // 写入失败采用退避重试，绝不无间隔死循环
          this.scheduleRetry();
        }
      }
    }
  }

  private clearRetryTimer() {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private clearTimers() {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.maxWaitTimer !== null) {
      clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = null;
    }
    this.clearRetryTimer();
  }
}
