import { useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileDiff,
  Loader2,
  Plus,
  Replace,
  RotateCcw,
  RotateCw,
  Scissors,
  Terminal,
} from 'lucide-react';
import { BlockIcon } from '../icons/BlockIcon';
import { AgentMarkdown } from './AgentMarkdown';
import { getProviderMonogram } from './ModelSelectorPopover';
import type { AgentRunCard } from './agentSessionState';

export interface AgentTurnCardProps {
  locale: 'zh' | 'en';
  run: AgentRunCard;
  activeId: string | null;
  activeType: 'page' | 'database';
  toolsOpen: boolean;
  copied: boolean;
  undoing: boolean;
  inserting: boolean;
  disableRetry: boolean;
  onToggleTools: () => void;
  onCopy: () => void;
  onRetry: () => void;
  onInsertDraft: () => void;
  onReplaceSelection?: () => void;
  onUndoRun: () => void;
  onSelectAffectedItem: (id: string, itemType: 'page' | 'database') => void;
}

export function AgentTurnCard({
  locale,
  run,
  activeId,
  activeType,
  toolsOpen,
  copied,
  undoing,
  inserting,
  disableRetry,
  onToggleTools,
  onCopy,
  onRetry,
  onInsertDraft,
  onReplaceSelection,
  onUndoRun,
  onSelectAffectedItem,
}: AgentTurnCardProps) {
  const [diffsOpen, setDiffsOpen] = useState(false);
  const hasChanges = Boolean(run.changes && run.changes.tx_ids.length > 0);
  const diffItems = run.changes?.diffs ?? [];
  const canInsertDraft =
    run.status !== 'running' &&
    run.text.trim().length > 0 &&
    activeType === 'page' &&
    (!hasChanges || run.mode === 'readonly');
  const canReplaceSelection =
    Boolean(onReplaceSelection) &&
    Boolean(run.selectedText?.trim()) &&
    run.status !== 'running' &&
    run.text.trim().length > 0 &&
    activeType === 'page' &&
    Boolean(activeId && (!run.targetId || run.targetId === activeId)) &&
    (!hasChanges || run.mode === 'readonly');
  const errorLines =
    run.errors.length > 0
      ? run.errors
      : run.status === 'error'
        ? run.stderrLines.slice(-4)
        : [];

  return (
    <div className="agent-turn">
      <div className="agent-user-bubble">
        <div className="agent-user-prompt">{run.prompt}</div>
        {run.selectedText && (
          <div className="agent-user-quote">
            <Scissors size={10} />
            <span>{run.selectedText.slice(0, 72)}</span>
          </div>
        )}
      </div>

      <div className="agent-assistant-turn">
        <div className="agent-assistant-meta">
          <span className={`agent-mini-badge brand-${run.provider}`}>
            {getProviderMonogram(run.provider)}
          </span>
          <span className="agent-assistant-engine">{run.providerLabel}</span>
          <span className="agent-meta-sep">·</span>
          <span>{run.modelLabel}</span>
          <span className="agent-meta-sep">·</span>
          <span>
            {run.mode === 'edit'
              ? locale === 'zh'
                ? '自动改库'
                : 'Edit'
              : locale === 'zh'
                ? '仅建议'
                : 'Read-only'}
          </span>
        </div>

        {run.tools.length > 0 && (
          <div className="agent-run-tools">
            <button type="button" className="agent-tools-toggle" onClick={onToggleTools}>
              {toolsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <Terminal size={11} />
              <span>
                {locale === 'zh'
                  ? `已执行 ${run.tools.length} 步工具调用`
                  : `${run.tools.length} tool call(s)`}
              </span>
            </button>
            {toolsOpen && (
              <div className="agent-tools-list">
                {run.tools.map((tLine, i) => (
                  <div key={i} className="agent-tool-line">
                    <span className="agent-tool-idx">{i + 1}</span>
                    <span>{tLine}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="agent-run-body">
          {run.text ? (
            <AgentMarkdown content={run.text} />
          ) : run.status === 'running' ? (
            <div className="agent-run-thinking">
              <span className="agent-thinking-pulse" />
              <span>
                {locale === 'zh'
                  ? `${run.providerLabel} 正在思考与执行…`
                  : `${run.providerLabel} is thinking…`}
              </span>
            </div>
          ) : run.status === 'cancelled' ? (
            <div className="agent-run-muted">
              {locale === 'zh' ? '已中止本次执行' : 'Cancelled'}
            </div>
          ) : null}

          {errorLines.length > 0 && <div className="agent-run-error">{errorLines.join('\n')}</div>}
        </div>

        {run.status !== 'running' && (
          <div className="agent-run-footer">
            <div className="agent-turn-actions">
              {run.text.trim() && (
                <button type="button" className="agent-turn-action-btn" onClick={onCopy}>
                  {copied ? <Check size={11} /> : <Copy size={11} />}
                  <span>
                    {copied
                      ? locale === 'zh'
                        ? '已复制'
                        : 'Copied'
                      : locale === 'zh'
                        ? '复制'
                        : 'Copy'}
                  </span>
                </button>
              )}
              <button
                type="button"
                className="agent-turn-action-btn"
                disabled={disableRetry}
                onClick={onRetry}
              >
                <RotateCw size={11} />
                <span>{locale === 'zh' ? '重试' : 'Retry'}</span>
              </button>
              {canReplaceSelection && onReplaceSelection && (
                <button
                  type="button"
                  className={`agent-turn-action-btn ${run.inserted ? 'done' : 'primary'}`}
                  disabled={run.inserted || inserting}
                  onClick={onReplaceSelection}
                >
                  {run.inserted ? <Check size={11} /> : <Replace size={11} />}
                  <span>
                    {run.inserted
                      ? locale === 'zh'
                        ? '已替换选区'
                        : 'Replaced'
                      : locale === 'zh'
                        ? '替换原选区'
                        : 'Replace selection'}
                  </span>
                </button>
              )}
              {canInsertDraft && (
                <button
                  type="button"
                  className={`agent-turn-action-btn ${run.inserted ? 'done' : 'primary'}`}
                  disabled={run.inserted || inserting}
                  onClick={onInsertDraft}
                >
                  {inserting ? (
                    <Loader2 size={11} className="spin" />
                  ) : run.inserted ? (
                    <Check size={11} />
                  ) : (
                    <Plus size={11} />
                  )}
                  <span>
                    {run.inserted
                      ? locale === 'zh'
                        ? '已追加到正文'
                        : 'Inserted'
                      : locale === 'zh'
                        ? '追加到当前页'
                        : 'Append to page'}
                  </span>
                </button>
              )}
            </div>

            {hasChanges && run.changes && (
              <div className="agent-changes-card">
                <div className="agent-changes-head">
                  <span className="agent-changes-summary">
                    <span className="agent-changes-dot" />
                    {locale === 'zh'
                      ? `写入 ${run.changes.tx_ids.length} 个事务 · ${run.changes.op_count} 项操作`
                      : `${run.changes.tx_ids.length} tx · ${run.changes.op_count} ops`}
                  </span>
                  <button
                    type="button"
                    className={`agent-undo-btn ${run.undone ? 'done' : ''}`}
                    disabled={run.undone || undoing}
                    onClick={onUndoRun}
                  >
                    {undoing ? (
                      <Loader2 size={11} className="spin" />
                    ) : (
                      <RotateCcw size={11} />
                    )}
                    <span>
                      {run.undone
                        ? locale === 'zh'
                          ? '已回滚'
                          : 'Reverted'
                        : locale === 'zh'
                          ? '一键撤销'
                          : 'Undo Run'}
                    </span>
                  </button>
                </div>
                {run.changes.affected_items.length > 0 && (
                  <div className="agent-affected-list">
                    {run.changes.affected_items.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className="agent-affected-pill"
                        onClick={() => onSelectAffectedItem(item.id, item.item_type)}
                      >
                        <BlockIcon icon={item.icon} fallback={item.item_type} size={12} />
                        <span>{item.title}</span>
                      </button>
                    ))}
                  </div>
                )}
                {diffItems.length > 0 && (
                  <div className="agent-diff-section">
                    <button
                      type="button"
                      className="agent-diff-toggle"
                      onClick={() => setDiffsOpen((v) => !v)}
                    >
                      {diffsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      <FileDiff size={11} />
                      <span>
                        {locale === 'zh'
                          ? `查看修改对比 (${diffItems.length})`
                          : `View diff (${diffItems.length})`}
                      </span>
                    </button>
                    {diffsOpen && (
                      <div className="agent-diff-list">
                        {diffItems.map((d, idx) => (
                          <div key={idx} className="agent-diff-entry">
                            <div className="agent-diff-entry-head">
                              <span className="agent-diff-container">{d.container_title}</span>
                              <span className="agent-diff-label">{d.label}</span>
                            </div>
                            {d.before && (
                              <div className="agent-diff-line is-del">
                                <span className="agent-diff-sign">-</span>
                                <span>{d.before}</span>
                              </div>
                            )}
                            {d.after && (
                              <div className="agent-diff-line is-add">
                                <span className="agent-diff-sign">+</span>
                                <span>{d.after}</span>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
