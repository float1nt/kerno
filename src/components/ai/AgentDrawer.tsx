import { useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import {
  AlertCircle,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  FolderOpen,
  Loader2,
  PencilLine,
  Plus,
  RotateCcw,
  Scissors,
  Settings,
  Sparkles,
  Square,
  Terminal,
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
import {
  formatEffortLabel,
  getProviderVisualStatus,
  ModelSelectorPopover,
  resolveEffectiveEffort,
  shortProviderName,
} from './ModelSelectorPopover';

interface AgentRunCard {
  id: string;
  provider: string;
  providerLabel: string;
  modelLabel: string;
  mode: AgentMode;
  prompt: string;
  targetId: string | null;
  targetType: 'page' | 'database';
  targetTitle: string;
  selectedText?: string;
  status: 'running' | 'done' | 'cancelled' | 'error';
  text: string;
  tools: string[];
  errors: string[];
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
  const settingsOpen = useWorkspaceStore((s) => s.settingsOpen);
  const setSettingsOpen = useWorkspaceStore((s) => s.setSettingsOpen);
  const activeId = useWorkspaceStore((s) => s.activeId);
  const activeType = useWorkspaceStore((s) => s.activeType);
  const activeBreadcrumb = useWorkspaceStore((s) => s.activeBreadcrumb);
  const navItems = useWorkspaceStore((s) => s.navItems);
  const aiProvider = useWorkspaceStore((s) => s.aiProvider);
  const setAiProvider = useWorkspaceStore((s) => s.setAiProvider);
  const aiMode = useWorkspaceStore((s) => s.aiMode);
  const setAiMode = useWorkspaceStore((s) => s.setAiMode);
  const aiModel = useWorkspaceStore((s) => s.aiModel);
  const aiEffort = useWorkspaceStore((s) => s.aiEffort);
  const setAiEffort = useWorkspaceStore((s) => s.setAiEffort);
  const selectAiProviderAndModel = useWorkspaceStore((s) => s.selectAiProviderAndModel);
  const aiCustomCommand = useWorkspaceStore((s) => s.aiCustomCommand);
  const selectedText = useWorkspaceStore((s) => s.aiSelectedText);
  const setSelectedText = useWorkspaceStore((s) => s.setAiSelectedText);
  const aiWorkingDirs = useWorkspaceStore((s) => s.aiWorkingDirs);
  const setAiWorkingDir = useWorkspaceStore((s) => s.setAiWorkingDir);
  const aiProbeResults = useWorkspaceStore((s) => s.aiProbeResults);
  const setAiProbeResult = useWorkspaceStore((s) => s.setAiProbeResult);
  const flushActiveEditor = useWorkspaceStore((s) => s.flushActiveEditor);
  const handleExternalChange = useWorkspaceStore((s) => s.handleExternalChange);
  const selectItem = useWorkspaceStore((s) => s.selectItem);
  const showToast = useWorkspaceStore((s) => s.showToast);
  const { locale } = useI18n();

  const [providers, setProviders] = useState<AgentProviderInfo[]>([]);
  const [runs, setRuns] = useState<AgentRunCard[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [prompt, setPrompt] = useState('');
  const [showCwdInput, setShowCwdInput] = useState(false);
  const [cwdDraft, setCwdDraft] = useState('');
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [undoingRunId, setUndoingRunId] = useState<string | null>(null);
  const [insertingRunId, setInsertingRunId] = useState<string | null>(null);
  const [probingProvider, setProbingProvider] = useState<string | null>(null);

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

  const loadProviders = async () => {
    try {
      const list = await apiClient.detectAgentProviders();
      setProviders(list);
      if (aiProvider === 'auto' || !list.some((p) => p.id === aiProvider && (p.installed || p.id === 'custom'))) {
        // 优先选择已安装且鉴权就绪的 CLI（codex / claude / gemini / opencode）
        const preferred =
          list.find((p) => p.installed && p.auth_state === 'ready' && p.id !== 'custom') ??
          list.find((p) => p.installed && p.id !== 'custom') ??
          list[0];
        if (preferred) setAiProvider(preferred.id);
      }
    } catch (err) {
      console.error(err);
    }
  };

  useEffect(() => {
    if (!open || !aiEnabled || settingsOpen) return;
    void loadProviders();
    window.setTimeout(() => textareaRef.current?.focus(), 40);
  }, [open, aiEnabled, settingsOpen]);

  // 订阅 Rust 后端流式事件（含 session_id 捕获与 JSON 内嵌 error 识别）
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | null = null;
    void listen<AgentStreamEvent>('kerno://agent-event', (event) => {
      const ev = event.payload;
      if (ev.kind === 'session' && ev.session_id) {
        setSessionId(ev.session_id);
        return;
      }
      if (ev.kind === 'finished' && ev.session_id) {
        setSessionId(ev.session_id);
      }
      setRuns((prev) =>
        prev.map((run) => {
          if (run.id !== ev.run_id) return run;
          if (ev.kind === 'text' && ev.text) {
            return { ...run, text: run.text + ev.text };
          }
          if (ev.kind === 'tool' && ev.tool) {
            return { ...run, tools: [...run.tools, ev.tool] };
          }
          if (ev.kind === 'error' && ev.text) {
            return { ...run, errors: [...run.errors, ev.text] };
          }
          if (ev.kind === 'stderr' && ev.text) {
            return { ...run, stderrLines: [...run.stderrLines.slice(-19), ev.text] };
          }
          if (ev.kind === 'finished') {
            const exitCode = ev.exit_code ?? -1;
            const cancelled = Boolean(ev.cancelled);
            const hasErr = Boolean(ev.has_error) || exitCode !== 0 || run.errors.length > 0;
            const status = cancelled ? 'cancelled' : hasErr ? 'error' : 'done';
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

  const resolvedProviderId =
    aiProvider === 'auto'
      ? providers.find((p) => p.installed && p.auth_state === 'ready' && p.id !== 'custom')?.id ??
        providers.find((p) => p.installed && p.id !== 'custom')?.id ??
        'agy'
      : aiProvider;
  const resolvedProvider = providers.find((p) => p.id === resolvedProviderId);
  const activeModelOption = useMemo(() => {
    if (!resolvedProvider) return undefined;
    if (aiModel) {
      const found = resolvedProvider.models.find((m) => m.id === aiModel);
      if (found) return found;
    }
    return resolvedProvider.models.find((m) => m.is_default) ?? resolvedProvider.models[0];
  }, [resolvedProvider, aiModel]);

  if (!aiEnabled || !open) return null;

  const activeRun = runs.find((r) => r.status === 'running') ?? null;
  const resolvedStatus = getProviderVisualStatus(
    resolvedProvider,
    aiProbeResults[resolvedProviderId],
    locale,
  );
  const effectiveModelLabel =
    activeModelOption?.label.replace(/\s*\(配置默认\)|\s*\(默认\)|\s*\(Default\)/gi, '') ||
    aiModel ||
    resolvedProvider?.default_model ||
    (locale === 'zh' ? '默认' : 'Default');
  const effectiveEffort = resolveEffectiveEffort(activeModelOption, aiEffort);

  // 若当前选中的引擎未登录或实测异常，找一个可用引擎提供一键切换
  const readyFallback = providers.find(
    (p) =>
      p.id !== resolvedProviderId &&
      p.id !== 'custom' &&
      p.installed &&
      (aiProbeResults[p.id]?.ok || (p.auth_state === 'ready' && aiProbeResults[p.id]?.ok !== false)),
  );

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

  const handleSelectModel = (providerId: string, modelId: string, effort?: string) => {
    if (providerId !== resolvedProviderId) {
      setSessionId(null);
    }
    selectAiProviderAndModel(providerId, modelId, effort);
  };

  const handleProbe = async (providerId: string, modelId?: string) => {
    if (probingProvider) return;
    setProbingProvider(providerId);
    try {
      const res = await apiClient.probeAgentProvider(providerId, modelId ?? null);
      setAiProbeResult(providerId, res);
      showToast(
        res.ok
          ? `${shortProviderName(providerId, providerId)} · ${res.detail}`
          : `${shortProviderName(providerId, providerId)}：${res.detail}`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setProbingProvider(null);
    }
  };

  const handleNewThread = () => {
    if (activeRun) return;
    setRuns([]);
    setSessionId(null);
    textareaRef.current?.focus();
  };

  const handleRun = async (overridePrompt?: string) => {
    const text = (overridePrompt ?? prompt).trim();
    if (!text || activeRun) return;
    if (!isTauriRuntime()) {
      showToast(locale === 'zh' ? '外部 AI 调度需在桌面端 Kerno.app 中运行' : 'Desktop app required');
      return;
    }

    await flushActiveEditor();

    const runId = uuidv7();
    const card: AgentRunCard = {
      id: runId,
      provider: resolvedProviderId,
      providerLabel: shortProviderName(
        resolvedProviderId,
        resolvedProvider?.name ?? resolvedProviderId,
      ),
      modelLabel: effectiveEffort
        ? `${effectiveModelLabel} · ${formatEffortLabel(effectiveEffort, locale)}`
        : effectiveModelLabel,
      mode: aiMode,
      prompt: text,
      targetId: activeId,
      targetType: activeType,
      targetTitle,
      selectedText: selectedText || undefined,
      status: 'running',
      text: '',
      tools: [],
      errors: [],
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
        session_id: resolvedProvider?.supports_resume ? sessionId : null,
        page_id: activeType === 'page' ? activeId : null,
        db_id: activeType === 'database' ? activeId : null,
        page_title: targetTitle,
        selected_text: card.selectedText ?? null,
        working_dir: boundCwd || null,
        model: aiModel || null,
        effort: effectiveEffort || null,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setRuns((prev) =>
        prev.map((r) =>
          r.id === runId ? { ...r, status: 'error', errors: [...r.errors, msg] } : r,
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
      {/* 极简单行顶栏 */}
      <header className="agent-drawer-header">
        <div className="agent-drawer-title">
          <Sparkles size={14} className="agent-sparkle-ic" />
          <span>{locale === 'zh' ? 'AI 协作' : 'Agent'}</span>
          {sessionId && (
            <span
              className="agent-session-pill"
              title={locale === 'zh' ? '已自动保持多轮上下文续接' : 'Multi-turn session active'}
            >
              {locale === 'zh' ? '多轮续接' : 'Thread'}
            </span>
          )}
        </div>
        <div className="agent-drawer-header-actions">
          {runs.length > 0 && (
            <button
              type="button"
              className="topbar-icon-btn"
              disabled={Boolean(activeRun)}
              title={locale === 'zh' ? '新建会话' : 'New thread'}
              onClick={handleNewThread}
            >
              <Plus size={ICON_SIZE.sm} />
            </button>
          )}
          <button
            type="button"
            className="topbar-icon-btn"
            title={locale === 'zh' ? '打开 AI 与 API Key 设置' : 'AI & API Key Settings'}
            onClick={() => setSettingsOpen(true, 'ai')}
          >
            <Settings size={14} />
          </button>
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

      {/* 对话与变更流区 */}
      <div ref={feedRef} className="agent-feed">
        {runs.length === 0 ? (
          <div className="agent-empty">
            <div className="agent-empty-title">
              {locale === 'zh' ? '用本机 AI 协作编辑当前知识库' : 'Edit this workspace with local AI'}
            </div>
            <p className="agent-empty-sub">
              {locale === 'zh'
                ? '统一接入本机 Antigravity / Codex / DeepSeek Harness / Claude / Gemini / OpenCode，支持多轮上下文续接与一键整次撤销。'
                : 'Runs your local Antigravity, Codex, DeepSeek Harness, Claude, Gemini, or OpenCode CLI with multi-turn resume and 1-click undo.'}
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
            const errorLines =
              run.errors.length > 0
                ? run.errors
                : run.status === 'error'
                  ? run.stderrLines.slice(-4)
                  : [];

            return (
              <div key={run.id} className="agent-run-card">
                <div className="agent-run-user">
                  <div className="agent-run-user-meta">
                    <span>
                      {run.providerLabel} · {run.modelLabel}
                    </span>
                    <span>·</span>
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
                          ? `已执行 ${run.tools.length} 步操作`
                          : `${run.tools.length} step(s)`}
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
                      <span>
                        {locale === 'zh'
                          ? `${run.providerLabel} 正在阅读与执行…`
                          : `${run.providerLabel} is working…`}
                      </span>
                    </div>
                  ) : run.status === 'cancelled' ? (
                    <div className="agent-run-thinking">
                      <span>{locale === 'zh' ? '已中止执行' : 'Cancelled'}</span>
                    </div>
                  ) : null}

                  {errorLines.length > 0 && (
                    <div className="agent-run-error">{errorLines.join('\n')}</div>
                  )}
                </div>

                {run.status !== 'running' &&
                  (hasChanges ||
                    (run.mode === 'readonly' && run.text.trim() && activeType === 'page')) && (
                    <div className="agent-run-footer">
                      {hasChanges && run.changes && (
                        <div className="agent-changes-box">
                          <div className="agent-changes-head">
                            <span>
                              {locale === 'zh'
                                ? `已写入 ${run.changes.tx_ids.length} 个事务（${run.changes.op_count} 项操作）`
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
                                    ? '已撤销'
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
                                  onClick={() => void selectItem(item.id, item.item_type)}
                                >
                                  <BlockIcon
                                    icon={item.icon}
                                    fallback={item.item_type}
                                    size={12}
                                  />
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
                                : 'Appended'
                              : locale === 'zh'
                                ? '追加草稿到当前页'
                                : 'Append to page'}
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

      {/* 底部一体化 Composer 卡片（Cursor / Zed / Antigravity 风格） */}
      <div className="agent-composer-wrap">
        {(resolvedStatus.tone === 'warn' || resolvedStatus.tone === 'error') && (
          <div className={`agent-inline-alert is-${resolvedStatus.tone}`}>
            <AlertCircle size={12} />
            <span className="agent-inline-alert-text">
              {resolvedStatus.detail ||
                (locale === 'zh' ? '当前引擎尚未完成认证或不可用' : 'Selected CLI needs attention')}
            </span>
            {resolvedProviderId !== 'agy' && resolvedProviderId !== 'custom' && (
              <button
                type="button"
                className="agent-inline-switch-btn"
                onClick={() => setSettingsOpen(true, 'ai')}
              >
                {locale === 'zh' ? '配 API Key' : 'Set Key'}
              </button>
            )}
            {readyFallback && (
              <button
                type="button"
                className="agent-inline-switch-btn"
                onClick={() => handleSelectModel(readyFallback.id, '')}
              >
                {locale === 'zh'
                  ? `切到 ${shortProviderName(readyFallback.id, readyFallback.name)}`
                  : `Use ${shortProviderName(readyFallback.id, readyFallback.name)}`}
              </button>
            )}
          </div>
        )}

        <div className="agent-composer-card">
          {/* 上下文胶囊条（内嵌在卡片顶部） */}
          <div className="agent-composer-context">
            <span className="agent-ctx-pill" title={targetTitle}>
              <BlockIcon icon={targetIcon} fallback={activeType} size={12} />
              <span>{targetTitle}</span>
            </span>

            <button
              type="button"
              className={`agent-ctx-pill clickable ${boundCwd ? 'active' : ''}`}
              title={
                boundCwd
                  ? `${locale === 'zh' ? '已绑定本地目录' : 'Working dir'}: ${boundCwd}`
                  : locale === 'zh'
                    ? '绑定本地代码/项目目录'
                    : 'Bind local folder'
              }
              onClick={() => setShowCwdInput((v) => !v)}
            >
              <FolderOpen size={11} />
              <span>
                {boundCwd
                  ? boundCwd.split('/').filter(Boolean).pop() || boundCwd
                  : locale === 'zh'
                    ? '本地目录'
                    : 'Folder'}
              </span>
            </button>

            {selectedText && (
              <span
                className="agent-ctx-pill active"
                title={selectedText}
              >
                <Scissors size={11} />
                <span>
                  {locale === 'zh' ? '已选片段' : 'Selection'} ({selectedText.length})
                </span>
                <button
                  type="button"
                  className="agent-ctx-pill-x"
                  onClick={() => setSelectedText('')}
                >
                  <X size={10} />
                </button>
              </span>
            )}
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
                  } else if (e.key === 'Escape') {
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

          {/* 无边框指令输入区 */}
          <textarea
            ref={textareaRef}
            className="agent-composer-textarea"
            rows={2}
            placeholder={
              locale === 'zh'
                ? '描述要做的修改或提问…（Enter 发送，Shift+Enter 换行）'
                : 'Ask or edit with your local AI… (Enter to send)'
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

          {/* 底部统一操作行：左 [● Agent · Model ▾]，右 [模式切换] + [发送/停止] */}
          <div className="agent-composer-bar">
            <ModelSelectorPopover
              providers={providers}
              activeProviderId={resolvedProviderId}
              activeModelId={aiModel}
              activeEffort={aiEffort}
              probeResults={aiProbeResults}
              probingProvider={probingProvider}
              disabled={Boolean(activeRun)}
              onSelect={handleSelectModel}
              onChangeEffort={setAiEffort}
              onProbe={handleProbe}
              onRescan={loadProviders}
              onOpenSettings={() => setSettingsOpen(true, 'ai')}
            />

            <div className="agent-composer-right">
              <button
                type="button"
                className={`agent-mode-pill ${aiMode === 'edit' ? 'is-edit' : 'is-readonly'}`}
                disabled={Boolean(activeRun)}
                title={
                  aiMode === 'edit'
                    ? locale === 'zh'
                      ? '当前：自动改库（完成后支持一键撤销），点击切换为仅建议'
                      : 'Auto Edit (1-click undo). Click for Read-only'
                    : locale === 'zh'
                      ? '当前：仅只读建议，点击切换为自动改库'
                      : 'Read-only advice. Click for Auto Edit'
                }
                onClick={() => setAiMode(aiMode === 'edit' ? 'readonly' : 'edit')}
              >
                {aiMode === 'edit' ? <PencilLine size={11} /> : <Eye size={11} />}
                <span>
                  {aiMode === 'edit'
                    ? locale === 'zh'
                      ? '自动改库'
                      : 'Edit'
                    : locale === 'zh'
                      ? '仅建议'
                      : 'Read'}
                </span>
              </button>

              {activeRun ? (
                <button
                  type="button"
                  className="agent-stop-circle"
                  title={locale === 'zh' ? '停止执行' : 'Stop'}
                  onClick={() => void handleCancel()}
                >
                  <Square size={11} />
                </button>
              ) : (
                <button
                  type="button"
                  className="agent-send-circle"
                  disabled={!prompt.trim()}
                  title={locale === 'zh' ? '发送 (Enter)' : 'Send (Enter)'}
                  onClick={() => void handleRun()}
                >
                  <ArrowUp size={14} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
}
