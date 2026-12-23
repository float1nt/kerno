import { useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import {
  Check,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Loader2,
  Plus,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { v7 as uuidv7 } from 'uuid';
import type {
  AgentMode,
  AgentProviderInfo,
  AgentRunChanges,
  AgentStreamEvent,
} from '../../../shared/types';
import { apiClient, isTauriRuntime } from '../../api/client';
import { useI18n } from '../../i18n';
import { ICON_SIZE } from '../../styles/tokens';
import { useWorkspaceStore } from '../../store/workspaceStore';
import { BlockIcon } from '../icons/BlockIcon';
import { KernoSelect } from '../ui/KernoSelect';

interface AgentRunCard {
  id: string;
  provider: string;
  providerLabel: string;
  mode: AgentMode;
  prompt: string;
  targetId: string | null;
  targetType: 'page' | 'database';
  targetTitle: string;
  selectedText?: string;
  status: 'running' | 'done' | 'cancelled' | 'error';
  text: string;
  tools: string[];
  stderrLines: string[];
  changes: AgentRunChanges | null;
  undone: boolean;
  inserted: boolean;
  exitCode?: number;
}

export function AgentDrawer() {
  const aiEnabled = useWorkspaceStore((s) => s.aiEnabled);
  const open = useWorkspaceStore((s) => s.aiDrawerOpen);
  const setOpen = useWorkspaceStore((s) => s.setAiDrawerOpen);
  const activeId = useWorkspaceStore((s) => s.activeId);
  const activeType = useWorkspaceStore((s) => s.activeType);
  const activeBreadcrumb = useWorkspaceStore((s) => s.activeBreadcrumb);
  const navItems = useWorkspaceStore((s) => s.navItems);
  const aiProvider = useWorkspaceStore((s) => s.aiProvider);
  const setAiProvider = useWorkspaceStore((s) => s.setAiProvider);
  const aiMode = useWorkspaceStore((s) => s.aiMode);
  const setAiMode = useWorkspaceStore((s) => s.setAiMode);
  const aiModel = useWorkspaceStore((s) => s.aiModel);
  const aiCustomCommand = useWorkspaceStore((s) => s.aiCustomCommand);
  const selectedText = useWorkspaceStore((s) => s.aiSelectedText);
  const setSelectedText = useWorkspaceStore((s) => s.setAiSelectedText);
  const aiWorkingDirs = useWorkspaceStore((s) => s.aiWorkingDirs);
  const setAiWorkingDir = useWorkspaceStore((s) => s.setAiWorkingDir);
  const flushActiveEditor = useWorkspaceStore((s) => s.flushActiveEditor);
  const handleExternalChange = useWorkspaceStore((s) => s.handleExternalChange);
  const selectItem = useWorkspaceStore((s) => s.selectItem);
  const showToast = useWorkspaceStore((s) => s.showToast);
  const { locale } = useI18n();

  const [providers, setProviders] = useState<AgentProviderInfo[]>([]);
  const [runs, setRuns] = useState<AgentRunCard[]>([]);
  const [prompt, setPrompt] = useState('');
  const [showCwdInput, setShowCwdInput] = useState(false);
  const [cwdDraft, setCwdDraft] = useState('');
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [undoingRunId, setUndoingRunId] = useState<string | null>(null);
  const [insertingRunId, setInsertingRunId] = useState<string | null>(null);

  const feedRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const activeNav = useMemo(
    () => navItems.find((n) => n.id === activeId) ?? null,
    [navItems, activeId],
  );
  const targetTitle = activeBreadcrumb?.title || activeNav?.title || 'Kerno';
  const targetIcon = activeBreadcrumb?.icon || activeNav?.icon || 'icon:file-text';
  const boundCwd = activeId ? aiWorkingDirs[activeId] ?? '' : '';

  useEffect(() => {
    setCwdDraft(boundCwd);
  }, [boundCwd, activeId]);

  useEffect(() => {
    if (!open || !aiEnabled) return;
    void apiClient.detectAgentProviders().then((list) => {
      setProviders(list);
      if (aiProvider === 'auto' || !list.some((p) => p.id === aiProvider && p.installed)) {
        const preferred = list.find((p) => p.installed && p.id !== 'custom') ?? list[0];
        if (preferred) setAiProvider(preferred.id);
      }
    });
    window.setTimeout(() => textareaRef.current?.focus(), 40);
  }, [open, aiEnabled]);

  // 订阅 Rust 后端推送的流式外部 AI 事件
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | null = null;
    void listen<AgentStreamEvent>('kerno://agent-event', (event) => {
      const ev = event.payload;
      setRuns((prev) =>
        prev.map((run) => {
          if (run.id !== ev.run_id) return run;
          if (ev.kind === 'text' && ev.text) {
            return { ...run, text: run.text + ev.text };
          }
          if (ev.kind === 'tool' && ev.tool) {
            return { ...run, tools: [...run.tools, ev.tool] };
          }
          if (ev.kind === 'stderr' && ev.text) {
            return { ...run, stderrLines: [...run.stderrLines.slice(-19), ev.text] };
          }
          if (ev.kind === 'finished') {
            const exitCode = ev.exit_code ?? -1;
            const cancelled = Boolean(ev.cancelled);
            const status = cancelled ? 'cancelled' : exitCode === 0 ? 'done' : 'error';
            return {
              ...run,
              status,
              exitCode,
              changes: ev.changes ?? null,
            };
          }
          return run;
        }),
      );
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (feedRef.current) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight;
    }
  }, [runs]);

  if (!aiEnabled || !open) return null;

  const activeRun = runs.find((r) => r.status === 'running') ?? null;
  const resolvedProviderId =
    aiProvider === 'auto'
      ? providers.find((p) => p.installed && p.id !== 'custom')?.id ?? 'claude'
      : aiProvider;
  const resolvedProvider = providers.find((p) => p.id === resolvedProviderId);

  const providerOptions = providers.map((p) => ({
    value: p.id,
    label: p.installed
      ? p.name
      : locale === 'zh'
        ? `${p.name}（未安装）`
        : `${p.name} (not found)`,
  }));

  const quickPrompts =
    activeType === 'database'
      ? locale === 'zh'
        ? [
            '汇总当前数据库全部文档，生成一篇总览页',
            '检查各条记录的属性标签并按内容补全',
            '对照本地代码目录更新相关文档',
          ]
        : [
            'Summarize all records into an overview page',
            'Audit and enrich row properties from page bodies',
            'Sync docs against local working directory',
          ]
      : locale === 'zh'
        ? [
            '优化当前页面排版与中文表达，保留原意',
            '提炼本页核心要点并追加待办清单',
            '对照本地代码目录核对本页是否过时',
          ]
        : [
            'Polish writing and structure without losing meaning',
            'Extract key takeaways and append an action checklist',
            'Verify this page against the bound local repo',
          ];

  const handleRun = async (overridePrompt?: string) => {
    const text = (overridePrompt ?? prompt).trim();
    if (!text || activeRun) return;
    if (!isTauriRuntime()) {
      showToast(locale === 'zh' ? '外部 AI 调度需在桌面端 Kerno.app 中运行' : 'Desktop app required');
      return;
    }

    // 执行前先将编辑器未落盘草稿刷入 SQLite，确保外部 AI 读到最新内容
    await flushActiveEditor();

    const runId = uuidv7();
    const card: AgentRunCard = {
      id: runId,
      provider: resolvedProviderId,
      providerLabel: resolvedProvider?.name ?? resolvedProviderId,
      mode: aiMode,
      prompt: text,
      targetId: activeId,
      targetType: activeType,
      targetTitle,
      selectedText: selectedText || undefined,
      status: 'running',
      text: '',
      tools: [],
      stderrLines: [],
      changes: null,
      undone: false,
      inserted: false,
    };

    setRuns((prev) => [...prev, card]);
    setPrompt('');
    if (selectedText) setSelectedText('');

    try {
      await apiClient.startAgentRun({
        run_id: runId,
        provider: resolvedProviderId,
        custom_command: resolvedProviderId === 'custom' ? aiCustomCommand : null,
        prompt: text,
        mode: aiMode,
        page_id: activeType === 'page' ? activeId : null,
        db_id: activeType === 'database' ? activeId : null,
        page_title: targetTitle,
        selected_text: card.selectedText ?? null,
        working_dir: boundCwd || null,
        model: aiModel || null,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setRuns((prev) =>
        prev.map((r) =>
          r.id === runId ? { ...r, status: 'error', stderrLines: [...r.stderrLines, msg] } : r,
        ),
      );
      showToast(msg);
    }
  };

  const handleCancel = async () => {
    if (!activeRun) return;
    try {
      await apiClient.cancelAgentRun(activeRun.id);
    } catch (err) {
      console.error(err);
    }
  };

  const handleUndoRun = async (run: AgentRunCard) => {
    if (!run.changes || run.changes.tx_ids.length === 0 || run.undone) return;
    setUndoingRunId(run.id);
    try {
      const res = await apiClient.undoAgentRun(run.changes.tx_ids);
      setRuns((prev) => prev.map((r) => (r.id === run.id ? { ...r, undone: true } : r)));
      await handleExternalChange({
        max_seq: Date.now(),
        full_reload: true,
        affected_page_ids: run.changes.affected_items
          .filter((i) => i.item_type === 'page')
          .map((i) => i.id),
        affected_db_ids: run.changes.affected_items
          .filter((i) => i.item_type === 'database')
          .map((i) => i.id),
      });
      showToast(
        locale === 'zh'
          ? `已一键回滚本次 AI 修改（撤销 ${res.undone_tx_count} 个事务）`
          : `Reverted ${res.undone_tx_count} AI transaction(s)`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setUndoingRunId(null);
    }
  };

  const handleInsertDraft = async (run: AgentRunCard) => {
    if (!activeId || activeType !== 'page' || !run.text.trim() || run.inserted) return;
    setInsertingRunId(run.id);
    try {
      await flushActiveEditor();
      const res = await apiClient.insertAgentDraft(activeId, run.text.trim());
      setRuns((prev) =>
        prev.map((r) =>
          r.id === run.id
            ? {
                ...r,
                inserted: true,
                changes: {
                  tx_ids: [...(r.changes?.tx_ids ?? []), res.tx_id],
                  op_count: (r.changes?.op_count ?? 0) + res.block_count,
                  affected_items: r.changes?.affected_items ?? [
                    { id: activeId, title: targetTitle, icon: targetIcon, item_type: 'page' },
                  ],
                },
              }
            : r,
        ),
      );
      await handleExternalChange({
        max_seq: Date.now(),
        full_reload: false,
        affected_page_ids: [activeId],
        affected_db_ids: [],
      });
      showToast(
        locale === 'zh'
          ? `已追加 ${res.block_count} 个块到当前页面`
          : `Appended ${res.block_count} blocks to current page`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setInsertingRunId(null);
    }
  };

  return (
    <aside className="agent-drawer" aria-label="AI 协作面板">
      <header className="agent-drawer-header">
        <div className="agent-drawer-title">
          <Sparkles size={ICON_SIZE.sm} className="agent-sparkle-ic" />
          <span>{locale === 'zh' ? '外部 AI 协作' : 'External AI'}</span>
          <span className="agent-alpha-pill">Alpha</span>
        </div>
        <div className="agent-drawer-header-actions">
          {runs.length > 0 && !activeRun && (
            <button
              type="button"
              className="topbar-icon-btn"
              title={locale === 'zh' ? '清空对话记录' : 'Clear runs'}
              onClick={() => setRuns([])}
            >
              <Trash2 size={ICON_SIZE.xs} />
            </button>
          )}
          <button
            type="button"
            className="topbar-icon-btn"
            title={locale === 'zh' ? '收起面板' : 'Close'}
            onClick={() => setOpen(false)}
          >
            <X size={ICON_SIZE.sm} />
          </button>
        </div>
      </header>

      {/* 引擎与执行模式栏 */}
      <div className="agent-toolbar">
        <div className="agent-provider-wrap">
          <KernoSelect
            variant="inline"
            value={resolvedProviderId}
            options={
              providerOptions.length > 0
                ? providerOptions
                : [{ value: 'claude', label: 'Claude Code' }]
            }
            onChange={setAiProvider}
          />
        </div>
        <div className="agent-mode-seg">
          <button
            type="button"
            className={`agent-mode-btn ${aiMode === 'edit' ? 'active' : ''}`}
            title={
              locale === 'zh'
                ? '外部 AI 直接通过 kerno CLI 修改，完成后支持一键全部撤销'
                : 'AI edits directly via kerno CLI with 1-click full undo'
            }
            onClick={() => setAiMode('edit')}
          >
            {locale === 'zh' ? '直接改库' : 'Auto Edit'}
          </button>
          <button
            type="button"
            className={`agent-mode-btn ${aiMode === 'readonly' ? 'active' : ''}`}
            title={
              locale === 'zh'
                ? '外部 AI 仅只读检索并输出草稿，由你确认后插入'
                : 'Read-only advice mode; insert draft manually'
            }
            onClick={() => setAiMode('readonly')}
          >
            {locale === 'zh' ? '只读建议' : 'Read-Only'}
          </button>
        </div>
      </div>

      {/* 上下文感知条：当前页 + 本地代码目录 + 选中文本 */}
      <div className="agent-context-bar">
        <div className="agent-context-row">
          <span className="agent-context-chip" title={targetTitle}>
            <BlockIcon icon={targetIcon} fallback={activeType} size={13} />
            <span>{targetTitle}</span>
          </span>
          <button
            type="button"
            className={`agent-cwd-btn ${boundCwd ? 'bound' : ''}`}
            title={
              boundCwd
                ? `${locale === 'zh' ? '已绑定本地目录' : 'Bound dir'}: ${boundCwd}`
                : locale === 'zh'
                  ? '绑定本地代码/资料目录，让外部 AI 直接读取'
                  : 'Bind local folder for external AI'
            }
            onClick={() => setShowCwdInput((v) => !v)}
          >
            <FolderOpen size={12} />
            <span>
              {boundCwd
                ? boundCwd.split('/').filter(Boolean).pop() || boundCwd
                : locale === 'zh'
                  ? '绑定本地目录'
                  : 'Bind Folder'}
            </span>
          </button>
        </div>

        {showCwdInput && activeId && (
          <div className="agent-cwd-editor">
            <input
              type="text"
              className="agent-cwd-input"
              placeholder="/Users/.../my-project"
              value={cwdDraft}
              onChange={(e) => setCwdDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  setAiWorkingDir(activeId, cwdDraft);
                  setShowCwdInput(false);
                }
              }}
            />
            <button
              type="button"
              className="agent-cwd-save"
              onClick={() => {
                setAiWorkingDir(activeId, cwdDraft);
                setShowCwdInput(false);
              }}
            >
              <Check size={12} />
            </button>
          </div>
        )}

        {selectedText && (
          <div className="agent-selection-chip">
            <span className="agent-selection-text">
              {locale === 'zh' ? '已选中：' : 'Selected: '}“{selectedText.slice(0, 60)}
              {selectedText.length > 60 ? '…' : ''}”
            </span>
            <button type="button" onClick={() => setSelectedText('')}>
              <X size={11} />
            </button>
          </div>
        )}
      </div>

      {/* 流式对话与变更记录区 */}
      <div ref={feedRef} className="agent-feed">
        {runs.length === 0 ? (
          <div className="agent-empty">
            <div className="agent-empty-title">
              {locale === 'zh' ? '直接指挥本机 AI 修改当前知识库' : 'Dispatch your local AI CLI'}
            </div>
            <p className="agent-empty-sub">
              {locale === 'zh'
                ? '复用你本机已登录的 Claude Code / Codex / Gemini / OpenCode，修改结果通过事务日志记录，支持一键整次撤销。'
                : 'Reuses your installed local AI CLIs with full op_log tracking and 1-click atomic undo.'}
            </p>
            <div className="agent-quick-list">
              {quickPrompts.map((q) => (
                <button
                  key={q}
                  type="button"
                  className="agent-quick-chip"
                  onClick={() => void handleRun(q)}
                >
                  <Sparkles size={12} />
                  <span>{q}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          runs.map((run) => {
            const toolsOpen = Boolean(expandedTools[run.id]);
            const hasChanges = Boolean(run.changes && run.changes.tx_ids.length > 0);
            return (
              <div key={run.id} className="agent-run-card">
                <div className="agent-run-user">
                  <div className="agent-run-user-meta">
                    <span>{run.providerLabel}</span>
                    <span>·</span>
                    <span>{run.mode === 'edit' ? (locale === 'zh' ? '直接改库' : 'Edit') : locale === 'zh' ? '只读建议' : 'Read-only'}</span>
                  </div>
                  <div className="agent-run-prompt">{run.prompt}</div>
                </div>

                {run.tools.length > 0 && (
                  <div className="agent-run-tools">
                    <button
                      type="button"
                      className="agent-tools-toggle"
                      onClick={() =>
                        setExpandedTools((prev) => ({ ...prev, [run.id]: !prev[run.id] }))
                      }
                    >
                      {toolsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      <Terminal size={12} />
                      <span>
                        {locale === 'zh'
                          ? `已执行 ${run.tools.length} 步工具调用`
                          : `${run.tools.length} tool step(s)`}
                      </span>
                    </button>
                    {toolsOpen && (
                      <div className="agent-tools-list">
                        {run.tools.map((tLine, i) => (
                          <div key={i} className="agent-tool-line">
                            {tLine}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                <div className="agent-run-body">
                  {run.text ? (
                    <div className="agent-run-text">{run.text}</div>
                  ) : run.status === 'running' ? (
                    <div className="agent-run-thinking">
                      <Loader2 size={13} className="spin" />
                      <span>{locale === 'zh' ? '外部 AI 正在阅读与执行…' : 'Running external AI…'}</span>
                    </div>
                  ) : null}

                  {run.status === 'error' && run.stderrLines.length > 0 && (
                    <div className="agent-run-error">
                      {run.stderrLines.slice(-4).join('\n')}
                    </div>
                  )}
                </div>

                {/* 变更审计与一键撤销卡片 */}
                {run.status !== 'running' && (hasChanges || (run.mode === 'readonly' && run.text.trim() && activeType === 'page')) && (
                  <div className="agent-run-footer">
                    {hasChanges && run.changes && (
                      <div className="agent-changes-box">
                        <div className="agent-changes-head">
                          <span>
                            {locale === 'zh'
                              ? `本次写入 ${run.changes.tx_ids.length} 个事务（${run.changes.op_count} 项操作）`
                              : `${run.changes.tx_ids.length} tx (${run.changes.op_count} ops)`}
                          </span>
                          <button
                            type="button"
                            className={`agent-undo-btn ${run.undone ? 'done' : ''}`}
                            disabled={run.undone || undoingRunId === run.id}
                            onClick={() => void handleUndoRun(run)}
                          >
                            {undoingRunId === run.id ? (
                              <Loader2 size={12} className="spin" />
                            ) : (
                              <RotateCcw size={12} />
                            )}
                            <span>
                              {run.undone
                                ? locale === 'zh'
                                  ? '已全部撤销'
                                  : 'Reverted'
                                : locale === 'zh'
                                  ? '一键撤销本次修改'
                                  : 'Undo Entire Run'}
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
                                onClick={() => void selectItem(item.id, item.item_type)}
                              >
                                <BlockIcon icon={item.icon} fallback={item.item_type} size={12} />
                                <span>{item.title}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {run.mode === 'readonly' && run.text.trim() && activeType === 'page' && (
                      <button
                        type="button"
                        className="agent-insert-btn"
                        disabled={run.inserted || insertingRunId === run.id}
                        onClick={() => void handleInsertDraft(run)}
                      >
                        {insertingRunId === run.id ? (
                          <Loader2 size={12} className="spin" />
                        ) : run.inserted ? (
                          <Check size={12} />
                        ) : (
                          <Plus size={12} />
                        )}
                        <span>
                          {run.inserted
                            ? locale === 'zh'
                              ? '已追加到当前页'
                              : 'Appended to page'
                            : locale === 'zh'
                              ? '追加草稿到当前页'
                              : 'Append draft to page'}
                        </span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* 底部指令输入框 */}
      <div className="agent-composer">
        <textarea
          ref={textareaRef}
          className="agent-input"
          rows={2}
          placeholder={
            locale === 'zh'
              ? '输入指令让外部 AI 修改当前页面/数据库…（Enter 发送，Shift+Enter 换行）'
              : 'Tell your local AI CLI what to do… (Enter to send)'
          }
          value={prompt}
          disabled={Boolean(activeRun)}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void handleRun();
            }
          }}
        />
        <div className="agent-composer-actions">
          <span className="agent-composer-hint">
            {resolvedProvider?.installed
              ? `${resolvedProvider.name}`
              : locale === 'zh'
                ? '未检测到所选 CLI'
                : 'CLI not found'}
          </span>
          {activeRun ? (
            <button type="button" className="agent-stop-btn" onClick={() => void handleCancel()}>
              <Square size={12} />
              <span>{locale === 'zh' ? '停止' : 'Stop'}</span>
            </button>
          ) : (
            <button
              type="button"
              className="agent-send-btn"
              disabled={!prompt.trim()}
              onClick={() => void handleRun()}
            >
              <Send size={12} />
              <span>{locale === 'zh' ? '发送' : 'Run'}</span>
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
