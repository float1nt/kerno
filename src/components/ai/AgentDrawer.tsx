import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  FileSpreadsheet,
  FolderSync,
  GitCompare,
  History,
  ListChecks,
  Loader2,
  Plus,
  Settings,
  Sparkles,
  Tags,
  Wand2,
  X,
} from 'lucide-react';
import { v7 as uuidv7 } from 'uuid';
import type {
  AgentProviderInfo,
  AgentStreamEvent,
  AgentThreadSummary,
} from '../../../shared/types';
import { apiClient, isTauriRuntime } from '../../api/client';
import { useI18n } from '../../i18n';
import { ICON_SIZE } from '../../styles/tokens';
import { useWorkspaceStore } from '../../store/workspaceStore';
import { AgentComposer, type ExtraContextChip } from './AgentComposer';
import { AgentHistoryView } from './AgentHistoryView';
import { AgentTurnCard } from './AgentTurnCard';
import {
  applyStreamEventToState,
  beginLoadThread,
  buildThreadSnapshot,
  completeLoadThread,
  createInitialSessionState,
  deriveThreadTitle,
  getActiveRunningJob,
  hasRunningJobInThread,
  markRunStartFailed,
  patchRunInThread,
  registerStartedRun,
  releaseFinishedRunMapping,
  removeThreadFromState,
  switchToNewThreadDraft,
  type AgentRunCard,
  type AgentSessionStoreState,
  type AgentThreadRuntime,
} from './agentSessionState';
import {
  formatEffortLabel,
  getProviderVisualStatus,
  resolveEffectiveEffort,
  shortProviderName,
} from './ModelSelectorPopover';

const LAST_THREAD_KEY = 'kerno:lastAgentThreadId';

function loadDrawerWidth(): number {
  try {
    const raw = Number(localStorage.getItem('kerno:aiDrawerWidth'));
    return Number.isFinite(raw) ? Math.min(580, Math.max(340, Math.round(raw))) : 408;
  } catch {
    return 408;
  }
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
  const [threads, setThreads] = useState<AgentThreadSummary[]>([]);
  const [sessionState, setSessionState] = useState<AgentSessionStoreState>(
    createInitialSessionState,
  );
  const sessionStateRef = useRef<AgentSessionStoreState>(sessionState);
  sessionStateRef.current = sessionState;

  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyQuery, setHistoryQuery] = useState('');
  const [prompt, setPrompt] = useState('');
  const [extraContexts, setExtraContexts] = useState<ExtraContextChip[]>([]);
  const [showCwdInput, setShowCwdInput] = useState(false);
  const [cwdDraft, setCwdDraft] = useState('');
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [undoingRunId, setUndoingRunId] = useState<string | null>(null);
  const [insertingRunId, setInsertingRunId] = useState<string | null>(null);
  const [copiedRunId, setCopiedRunId] = useState<string | null>(null);
  const [probingProvider, setProbingProvider] = useState<string | null>(null);
  const [drawerWidth, setDrawerWidth] = useState<number>(loadDrawerWidth);
  const [resizing, setResizing] = useState(false);

  const feedRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const initializedHistoryRef = useRef(false);
  const isPinnedToBottomRef = useRef(true);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);

  const commitSessionState = useCallback(
    (updater: (prev: AgentSessionStoreState) => AgentSessionStoreState) => {
      const next = updater(sessionStateRef.current);
      sessionStateRef.current = next;
      setSessionState(next);
      return next;
    },
    [],
  );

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

  const refreshThreads = useCallback(async () => {
    try {
      const list = await apiClient.listAgentThreads();
      setThreads(list);
      return list;
    } catch (err) {
      console.error(err);
      return [] as AgentThreadSummary[];
    }
  }, []);

  const [persistErrorMap, setPersistErrorMap] = useState<Record<string, string>>({});
  const persistErrorMapRef = useRef<Record<string, string>>({});
  persistErrorMapRef.current = persistErrorMap;

  const persistThreadRuntime = useCallback(
    async (thread: AgentThreadRuntime, releaseRunId?: string): Promise<boolean> => {
      if (thread.runs.length === 0) return true;
      const { summary, records } = buildThreadSnapshot(thread);
      try {
        await apiClient.saveAgentThreadSnapshot(summary, records);
        setPersistErrorMap((prev) => {
          if (!(thread.id in prev)) return prev;
          const next = { ...prev };
          delete next[thread.id];
          return next;
        });
        if (sessionStateRef.current.activeThreadId === thread.id) {
          localStorage.setItem(LAST_THREAD_KEY, thread.id);
        }
        if (releaseRunId) {
          commitSessionState((prev) => releaseFinishedRunMapping(prev, releaseRunId));
        }
        await refreshThreads();
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('Failed to persist agent thread:', err);
        setPersistErrorMap((prev) => ({ ...prev, [thread.id]: msg }));
        showToast(
          locale === 'zh'
            ? `AI 对话记录保存失败（已保留内存结果，可点击重试）：${msg}`
            : `Failed to save AI thread (kept in memory, click Retry): ${msg}`,
        );
        return false;
      }
    },
    [commitSessionState, locale, refreshThreads, showToast],
  );

  const openThreadById = useCallback(
    async (threadId: string) => {
      // 若该会话存在未成功落盘的内存最新快照，直接切回内存视图，绝不用磁盘旧记录覆盖
      if (persistErrorMapRef.current[threadId] && sessionStateRef.current.threadsById[threadId]) {
        commitSessionState((prev) => ({
          ...prev,
          activeThreadId: threadId,
          loadRequestSeq: prev.loadRequestSeq + 1,
          pendingLoadThreadId: null,
        }));
        setHistoryOpen(false);
        return;
      }

      let requestSeq = 0;
      commitSessionState((prev) => {
        const begun = beginLoadThread(prev, threadId);
        requestSeq = begun.requestSeq;
        return begun.state;
      });
      setHistoryOpen(false);
      localStorage.setItem(LAST_THREAD_KEY, threadId);

      try {
        const detail = await apiClient.loadAgentThread(threadId);
        commitSessionState((prev) => completeLoadThread(prev, requestSeq, detail));
      } catch (err) {
        console.error(err);
      }
    },
    [commitSessionState],
  );

  const loadProviders = useCallback(async () => {
    try {
      const list = await apiClient.detectAgentProviders();
      setProviders(list);
      if (
        aiProvider === 'auto' ||
        !list.some((p) => p.id === aiProvider && (p.installed || p.id === 'custom'))
      ) {
        const preferred =
          list.find((p) => p.installed && p.auth_state === 'ready' && p.id !== 'custom') ??
          list.find((p) => p.installed && p.id !== 'custom') ??
          list[0];
        if (preferred) setAiProvider(preferred.id);
      }
    } catch (err) {
      console.error(err);
    }
  }, [aiProvider, setAiProvider]);

  useEffect(() => {
    if (!open || !aiEnabled || settingsOpen) return;
    void loadProviders();
    void (async () => {
      const list = await refreshThreads();
      if (!initializedHistoryRef.current) {
        initializedHistoryRef.current = true;
        const lastId = localStorage.getItem(LAST_THREAD_KEY);
        const target =
          (lastId ? list.find((t) => t.id === lastId) : undefined) ?? list[0] ?? null;
        if (target) {
          await openThreadById(target.id);
        }
      }
    })();
    window.setTimeout(() => textareaRef.current?.focus(), 40);
  }, [open, aiEnabled, settingsOpen, loadProviders, refreshThreads, openThreadById]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | null = null;
    void listen<AgentStreamEvent>('kerno://agent-event', (event) => {
      const ev = event.payload;
      let finishedThread: AgentThreadRuntime | null = null;
      commitSessionState((prev) => {
        const res = applyStreamEventToState(prev, ev);
        finishedThread = res.finishedThread;
        return res.changed ? res.state : prev;
      });
      if (finishedThread) {
        void persistThreadRuntime(finishedThread, ev.run_id);
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [commitSessionState, persistThreadRuntime]);

  useEffect(() => {
    const onWorkspaceRestored = () => {
      initializedHistoryRef.current = false;
      setPersistErrorMap({});
      setThreads([]);
      setExtraContexts([]);
      setHistoryOpen(false);
      commitSessionState(() => createInitialSessionState());
      void refreshThreads();
    };
    window.addEventListener('kerno:workspace-restored', onWorkspaceRestored);
    return () => window.removeEventListener('kerno:workspace-restored', onWorkspaceRestored);
  }, [commitSessionState, refreshThreads]);

  const activeThread = sessionState.activeThreadId
    ? sessionState.threadsById[sessionState.activeThreadId] ?? null
    : null;
  const runs = activeThread?.runs ?? [];
  const activeThreadTitle = activeThread?.title ?? '';
  const sessionId = activeThread?.sessionId ?? null;
  const activeRunningJob = getActiveRunningJob(sessionState);

  useEffect(() => {
    if (feedRef.current && !historyOpen && isPinnedToBottomRef.current) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight;
    }
  }, [runs, historyOpen, sessionState.activeThreadId]);

  // 切换会话时重置为跟随底部
  useEffect(() => {
    isPinnedToBottomRef.current = true;
    setShowScrollToBottom(false);
    if (feedRef.current && !historyOpen) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight;
    }
  }, [sessionState.activeThreadId, historyOpen]);

  const handleFeedScroll = useCallback(() => {
    const el = feedRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distance < 48;
    isPinnedToBottomRef.current = atBottom;
    setShowScrollToBottom(!atBottom && el.scrollHeight > el.clientHeight + 80);
  }, []);

  const scrollFeedToBottom = useCallback(() => {
    const el = feedRef.current;
    if (!el) return;
    isPinnedToBottomRef.current = true;
    setShowScrollToBottom(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, []);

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

  const filteredThreads = useMemo(() => {
    const q = historyQuery.trim().toLowerCase();
    if (!q) return threads;
    return threads.filter(
      (th) =>
        th.title.toLowerCase().includes(q) ||
        th.last_preview.toLowerCase().includes(q) ||
        th.target_title.toLowerCase().includes(q) ||
        th.provider.toLowerCase().includes(q),
    );
  }, [threads, historyQuery]);

  if (!aiEnabled || !open) return null;

  const resolvedStatus = getProviderVisualStatus(
    resolvedProvider,
    aiProbeResults[resolvedProviderId],
    locale,
  );
  const effectiveModelLabel =
    activeModelOption && activeModelOption.id
      ? activeModelOption.label.replace(/\s*\(配置默认\)|\s*\(默认\)|\s*\(Default\)/gi, '')
      : aiModel || resolvedProvider?.default_model || (locale === 'zh' ? '默认' : 'Default');
  const effectiveEffort = resolveEffectiveEffort(activeModelOption, aiEffort);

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
            {
              icon: FileSpreadsheet,
              title: '生成数据库总览页',
              prompt: '汇总当前数据库全部文档，生成一篇结构清晰的总览页',
            },
            {
              icon: Tags,
              title: '自动补全属性标签',
              prompt: '检查当前数据库各条记录的正文内容，按实际内容补全属性标签',
            },
            {
              icon: FolderSync,
              title: '对照本地代码库同步',
              prompt: '对照已绑定的本地代码目录核对并更新当前数据库中的相关文档',
            },
          ]
        : [
            {
              icon: FileSpreadsheet,
              title: 'Create overview page',
              prompt: 'Summarize all records into an overview page',
            },
            {
              icon: Tags,
              title: 'Enrich row properties',
              prompt: 'Audit and enrich row properties from page bodies',
            },
            {
              icon: FolderSync,
              title: 'Sync with local repo',
              prompt: 'Sync docs against local working directory',
            },
          ]
      : locale === 'zh'
        ? [
            {
              icon: Wand2,
              title: '润色排版与表达',
              prompt: '优化当前页面排版结构与中文表达，保留全部核心信息与原意',
            },
            {
              icon: ListChecks,
              title: '提炼要点与待办',
              prompt: '提炼本页核心结论，并在末尾追加结构化的可执行待办清单',
            },
            {
              icon: GitCompare,
              title: '核对文档是否过时',
              prompt: '对照已绑定的本地代码目录核对当前页面描述是否准确或存在过时之处',
            },
          ]
        : [
            {
              icon: Wand2,
              title: 'Polish structure & prose',
              prompt: 'Polish writing and structure without losing meaning',
            },
            {
              icon: ListChecks,
              title: 'Extract key takeaways',
              prompt: 'Extract key takeaways and append an action checklist',
            },
            {
              icon: GitCompare,
              title: 'Verify against local code',
              prompt: 'Verify this page against the bound local repo',
            },
          ];

  const handleStartResize = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = drawerWidth;
    setResizing(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: MouseEvent) => {
      const next = Math.min(580, Math.max(340, Math.round(startW + (startX - ev.clientX))));
      setDrawerWidth(next);
      try {
        localStorage.setItem('kerno:aiDrawerWidth', String(next));
      } catch {}
    };
    const cleanup = () => {
      setResizing(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  const handleSelectModel = (providerId: string, modelId: string, effort?: string) => {
    if (providerId !== resolvedProviderId && sessionStateRef.current.activeThreadId) {
      const tid = sessionStateRef.current.activeThreadId;
      commitSessionState((prev) => {
        const th = prev.threadsById[tid];
        if (!th || hasRunningJobInThread(prev, tid)) return prev;
        return {
          ...prev,
          threadsById: {
            ...prev.threadsById,
            [tid]: { ...th, sessionId: null },
          },
        };
      });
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
    commitSessionState((prev) => switchToNewThreadDraft(prev));
    setHistoryOpen(false);
    localStorage.removeItem(LAST_THREAD_KEY);
    window.setTimeout(() => textareaRef.current?.focus(), 30);
  };

  const handleDeleteThread = async (threadId: string) => {
    if (hasRunningJobInThread(sessionStateRef.current, threadId)) {
      showToast(
        locale === 'zh'
          ? '该会话仍在后台运行中，请先停止或等待完成后再删除'
          : 'Cannot delete a running conversation',
      );
      return;
    }
    try {
      await apiClient.deleteAgentThread(threadId);
      commitSessionState((prev) => removeThreadFromState(prev, threadId) ?? prev);
      if (localStorage.getItem(LAST_THREAD_KEY) === threadId) {
        localStorage.removeItem(LAST_THREAD_KEY);
      }
      await refreshThreads();
      showToast(locale === 'zh' ? '已删除该历史对话' : 'Conversation deleted');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyReply = async (run: AgentRunCard) => {
    try {
      await navigator.clipboard.writeText(run.text);
      setCopiedRunId(run.id);
      window.setTimeout(() => setCopiedRunId((prev) => (prev === run.id ? null : prev)), 1600);
    } catch {
      showToast(locale === 'zh' ? '复制失败' : 'Copy failed');
    }
  };

  const handleRun = async (overridePrompt?: string, retryFromRun?: AgentRunCard) => {
    const text = (overridePrompt ?? prompt).trim();
    if (!text || getActiveRunningJob(sessionStateRef.current)) return;
    if (!isTauriRuntime()) {
      showToast(locale === 'zh' ? '外部 AI 调度需在桌面端 Kerno.app 中运行' : 'Desktop app required');
      return;
    }

    if (!(await flushActiveEditor())) return;

    const runTargetId = retryFromRun ? retryFromRun.targetId : activeId;
    const runTargetType = retryFromRun ? retryFromRun.targetType : activeType;
    const runTargetTitle = retryFromRun ? retryFromRun.targetTitle : targetTitle;
    const runSelectedText = retryFromRun ? retryFromRun.selectedText : selectedText || undefined;
    const runMode = retryFromRun ? retryFromRun.mode : aiMode;
    const runBoundCwd = runTargetId ? aiWorkingDirs[runTargetId] ?? boundCwd : boundCwd;

    const now = Date.now();
    const curState = sessionStateRef.current;
    const threadId = curState.activeThreadId ?? uuidv7();
    const existingThread = curState.threadsById[threadId] ?? null;
    const threadTitle = existingThread?.title || deriveThreadTitle(text, runTargetTitle);
    const resumeSessionId =
      resolvedProvider?.supports_resume && existingThread?.provider === resolvedProviderId
        ? existingThread.sessionId
        : null;

    setHistoryOpen(false);
    isPinnedToBottomRef.current = true;
    setShowScrollToBottom(false);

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
      mode: runMode,
      prompt: text,
      targetId: runTargetId,
      targetType: runTargetType,
      targetTitle: runTargetTitle,
      selectedText: runSelectedText,
      status: 'running',
      text: '',
      tools: [],
      errors: [],
      stderrLines: [],
      changes: null,
      undone: false,
      inserted: false,
      createdAt: now,
      updatedAt: now,
    };

    let createdThread: AgentThreadRuntime | null = null;
    commitSessionState((prev) => {
      const reg = registerStartedRun(prev, {
        threadId,
        title: threadTitle,
        provider: resolvedProviderId,
        model: aiModel,
        effort: effectiveEffort,
        targetId: runTargetId,
        targetType: runTargetType,
        targetTitle: runTargetTitle,
        run: card,
        now,
      });
      createdThread = reg.thread;
      return reg.state;
    });

    const runExtraContexts = retryFromRun
      ? []
      : extraContexts.map((c) => ({ id: c.id, title: c.title, item_type: c.type }));

    if (!retryFromRun) {
      setPrompt('');
      setExtraContexts([]);
      if (selectedText) setSelectedText('');
    }

    if (createdThread) {
      void persistThreadRuntime(createdThread);
    }

    try {
      await apiClient.startAgentRun({
        run_id: runId,
        provider: resolvedProviderId,
        custom_command: resolvedProviderId === 'custom' ? aiCustomCommand : null,
        prompt: text,
        mode: runMode,
        session_id: resumeSessionId,
        page_id: runTargetType === 'page' ? runTargetId : null,
        db_id: runTargetType === 'database' ? runTargetId : null,
        page_title: runTargetTitle,
        selected_text: card.selectedText ?? null,
        working_dir: runBoundCwd || null,
        model: aiModel || null,
        effort: effectiveEffort || null,
        extra_contexts: runExtraContexts,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      let failedThread: AgentThreadRuntime | null = null;
      commitSessionState((prev) => {
        const res = markRunStartFailed(prev, runId, msg);
        failedThread = res.failedThread;
        return res.state;
      });
      if (failedThread) {
        void persistThreadRuntime(failedThread, runId);
      } else {
        commitSessionState((prev) => releaseFinishedRunMapping(prev, runId));
      }
      showToast(msg);
    }
  };

  const handleCancel = async () => {
    const running = getActiveRunningJob(sessionStateRef.current);
    if (!running) return;
    try {
      await apiClient.cancelAgentRun(running.run.id);
    } catch (err) {
      console.error(err);
    }
  };

  const handleUndoRun = async (ownerThreadId: string, run: AgentRunCard) => {
    if (!run.changes || run.changes.tx_ids.length === 0 || run.undone) return;
    setUndoingRunId(run.id);
    try {
      if (!(await flushActiveEditor())) return;
      const res = await apiClient.undoAgentRun(run.id, run.changes.tx_ids);
      let updatedThread: AgentThreadRuntime | null = null;
      commitSessionState((prev) => {
        const patched = patchRunInThread(prev, ownerThreadId, run.id, (r) => ({
          ...r,
          undone: true,
          updatedAt: Date.now(),
        }));
        updatedThread = patched.thread;
        return patched.state;
      });
      if (updatedThread) {
        void persistThreadRuntime(updatedThread);
      }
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

  const handleReplaceSelection = async (ownerThreadId: string, run: AgentRunCard) => {
    if (!run.selectedText?.trim() || !run.text.trim() || run.inserted) return;
    const editorActions = useWorkspaceStore.getState().editorActions;
    const replaced = editorActions?.replaceSelection?.(run.selectedText, run.text.trim()) ?? false;
    if (!replaced) {
      showToast(
        locale === 'zh'
          ? '未在当前页面定位到原选区文本，可改用「追加到当前页」或复制'
          : 'Original selection not found on current page; try Append or Copy',
      );
      return;
    }
    let updatedThread: AgentThreadRuntime | null = null;
    commitSessionState((prev) => {
      const patched = patchRunInThread(prev, ownerThreadId, run.id, (r) => ({
        ...r,
        inserted: true,
        updatedAt: Date.now(),
      }));
      updatedThread = patched.thread;
      return patched.state;
    });
    if (updatedThread) {
      void persistThreadRuntime(updatedThread);
    }
    showToast(locale === 'zh' ? '已替换原选区（支持 ⌘Z 撤销）' : 'Replaced original selection');
  };

  const handleInsertDraft = async (ownerThreadId: string, run: AgentRunCard) => {
    if (!activeId || activeType !== 'page' || !run.text.trim() || run.inserted) return;
    setInsertingRunId(run.id);
    try {
      if (!(await flushActiveEditor())) return;
      const res = await apiClient.insertAgentDraft(activeId, run.text.trim(), run.id);
      let updatedThread: AgentThreadRuntime | null = null;
      commitSessionState((prev) => {
        const patched = patchRunInThread(prev, ownerThreadId, run.id, (r) => ({
          ...r,
          inserted: true,
          updatedAt: Date.now(),
          changes: {
            tx_ids: [...(r.changes?.tx_ids ?? []), res.tx_id],
            op_count: (r.changes?.op_count ?? 0) + res.block_count,
            affected_items: r.changes?.affected_items ?? [
              { id: activeId, title: targetTitle, icon: targetIcon, item_type: 'page' },
            ],
          },
        }));
        updatedThread = patched.thread;
        return patched.state;
      });
      if (updatedThread) {
        void persistThreadRuntime(updatedThread);
      }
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
    <aside
      className={`agent-drawer ${resizing ? 'is-resizing' : ''}`}
      style={{ width: drawerWidth, minWidth: 340 }}
      aria-label="AI 协作面板"
    >
      <div
        className={`agent-drawer-resizer ${resizing ? 'active' : ''}`}
        title={
          locale === 'zh'
            ? '拖拽调整面板宽度（双击恢复默认）'
            : 'Drag to resize (double-click to reset)'
        }
        onMouseDown={handleStartResize}
        onDoubleClick={() => {
          setDrawerWidth(408);
          try {
            localStorage.setItem('kerno:aiDrawerWidth', '408');
          } catch {}
        }}
      />

      <header className="agent-drawer-header">
        <div className="agent-drawer-title">
          {historyOpen ? (
            <button
              type="button"
              className="agent-back-btn"
              onClick={() => setHistoryOpen(false)}
            >
              <ArrowLeft size={14} />
              <span>{locale === 'zh' ? '历史对话' : 'History'}</span>
              <span className="agent-history-count">{threads.length}</span>
            </button>
          ) : (
            <>
              <span className="agent-header-badge">
                <Sparkles size={13} />
              </span>
              <span className="agent-header-name" title={activeThreadTitle || 'AI 协作'}>
                {activeThreadTitle || (locale === 'zh' ? 'AI 协作' : 'Agent')}
              </span>
              {sessionId && runs.length > 0 && (
                <span
                  className="agent-session-pill"
                  title={locale === 'zh' ? '已自动保持多轮上下文续接' : 'Multi-turn session active'}
                >
                  <span className="agent-session-dot" />
                  <span>{locale === 'zh' ? '续接中' : 'Live'}</span>
                </span>
              )}
            </>
          )}
        </div>
        <div className="agent-drawer-header-actions">
          <button
            type="button"
            className={`topbar-icon-btn ${historyOpen ? 'active' : ''}`}
            title={locale === 'zh' ? `历史对话 (${threads.length})` : `History (${threads.length})`}
            aria-label={locale === 'zh' ? '历史对话' : 'History'}
            onClick={() => {
              if (!historyOpen) void refreshThreads();
              setHistoryOpen((v) => !v);
            }}
          >
            <History size={14} />
          </button>
          <button
            type="button"
            className="topbar-icon-btn"
            title={locale === 'zh' ? '新建对话' : 'New thread'}
            aria-label={locale === 'zh' ? '新建对话' : 'New thread'}
            onClick={handleNewThread}
          >
            <Plus size={ICON_SIZE.sm} />
          </button>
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

      {historyOpen ? (
        <AgentHistoryView
          locale={locale}
          threads={filteredThreads}
          totalCount={threads.length}
          activeThreadId={sessionState.activeThreadId}
          query={historyQuery}
          onChangeQuery={setHistoryQuery}
          isThreadRunning={(tid) => hasRunningJobInThread(sessionState, tid)}
          onSelectThread={(tid) => void openThreadById(tid)}
          onDeleteThread={(tid) => void handleDeleteThread(tid)}
          onNewThread={handleNewThread}
        />
      ) : (
        <>
          <div className="agent-feed-wrap">
            <div ref={feedRef} className="agent-feed" onScroll={handleFeedScroll}>
            {sessionState.activeThreadId &&
              persistErrorMap[sessionState.activeThreadId] &&
              activeThread && (
                <div className="agent-auth-banner" role="alert">
                  <div className="agent-auth-banner-text">
                    {locale === 'zh'
                      ? `本会话尚未保存到本地（${persistErrorMap[sessionState.activeThreadId]}）`
                      : `Failed to save thread (${persistErrorMap[sessionState.activeThreadId]})`}
                  </div>
                  <div className="agent-auth-banner-actions">
                    <button
                      type="button"
                      className="subtle-btn"
                      onClick={() => {
                        const lastRun = activeThread.runs[activeThread.runs.length - 1];
                        const releaseId =
                          lastRun && lastRun.status !== 'running' ? lastRun.id : undefined;
                        void persistThreadRuntime(activeThread, releaseId);
                      }}
                    >
                      {locale === 'zh' ? '重试保存' : 'Retry save'}
                    </button>
                  </div>
                </div>
              )}
            {activeRunningJob && activeRunningJob.threadId !== sessionState.activeThreadId && (
              <button
                type="button"
                className="agent-recent-history-pill"
                onClick={() => void openThreadById(activeRunningJob.threadId)}
              >
                <Loader2 size={12} className="spin" />
                <span>
                  {locale === 'zh'
                    ? '另一个会话正在后台执行中，点击切回查看'
                    : 'Another conversation is running in background'}
                </span>
                <ArrowRight size={12} />
              </button>
            )}

            {runs.length === 0 ? (
              <div className="agent-empty">
                <div className="agent-empty-hero">
                  <div className="agent-empty-orb">
                    <Sparkles size={19} />
                  </div>
                  <div className="agent-empty-title">
                    {locale === 'zh' ? '与当前知识库协同创作' : 'Collaborate with your workspace'}
                  </div>
                </div>
                <div className="agent-quick-list">
                  {quickPrompts.map((q) => {
                    const QIcon = q.icon;
                    return (
                      <button
                        key={q.title}
                        type="button"
                        className="agent-quick-chip"
                        disabled={Boolean(activeRunningJob)}
                        onClick={() => void handleRun(q.prompt)}
                      >
                        <span className="agent-quick-ic">
                          <QIcon size={14} />
                        </span>
                        <span className="agent-quick-label">{q.title}</span>
                        <ArrowRight size={13} className="agent-quick-arrow" />
                      </button>
                    );
                  })}
                </div>
                {threads.length > 0 && (
                  <button
                    type="button"
                    className="agent-recent-history-pill"
                    onClick={() => setHistoryOpen(true)}
                  >
                    <History size={12} />
                    <span>
                      {locale === 'zh'
                        ? `查看最近 ${threads.length} 条历史对话`
                        : `View ${threads.length} saved conversation(s)`}
                    </span>
                    <ArrowRight size={12} />
                  </button>
                )}
              </div>
            ) : (
              runs.map((run) => {
                const ownerTid = sessionState.activeThreadId ?? '';
                return (
                  <AgentTurnCard
                    key={run.id}
                    locale={locale}
                    run={run}
                    activeId={activeId}
                    activeType={activeType}
                    toolsOpen={Boolean(expandedTools[run.id])}
                    copied={copiedRunId === run.id}
                    undoing={undoingRunId === run.id}
                    inserting={insertingRunId === run.id}
                    disableRetry={Boolean(activeRunningJob)}
                    onToggleTools={() =>
                      setExpandedTools((prev) => ({ ...prev, [run.id]: !prev[run.id] }))
                    }
                    onCopy={() => void handleCopyReply(run)}
                    onRetry={() => void handleRun(run.prompt, run)}
                    onInsertDraft={() => void handleInsertDraft(ownerTid, run)}
                    onReplaceSelection={() => void handleReplaceSelection(ownerTid, run)}
                    onUndoRun={() => void handleUndoRun(ownerTid, run)}
                    onSelectAffectedItem={(id, itemType) => void selectItem(id, itemType)}
                  />
                );
              })
            )}
            </div>
            {showScrollToBottom && (
              <button
                type="button"
                className="agent-scroll-bottom-btn"
                title={locale === 'zh' ? '回到底部' : 'Scroll to latest'}
                aria-label={locale === 'zh' ? '回到底部' : 'Scroll to latest'}
                onClick={scrollFeedToBottom}
              >
                <ArrowDown size={13} />
              </button>
            )}
          </div>

          <AgentComposer
            locale={locale}
            textareaRef={textareaRef}
            activeId={activeId}
            activeType={activeType}
            targetTitle={targetTitle}
            targetIcon={targetIcon}
            navItems={navItems}
            extraContexts={extraContexts}
            boundCwd={boundCwd}
            showCwdInput={showCwdInput}
            cwdDraft={cwdDraft}
            selectedText={selectedText}
            prompt={prompt}
            isBusy={Boolean(activeRunningJob)}
            aiMode={aiMode}
            providers={providers}
            resolvedProviderId={resolvedProviderId}
            resolvedStatus={resolvedStatus}
            readyFallback={readyFallback}
            aiModel={aiModel}
            aiEffort={aiEffort}
            probeResults={aiProbeResults}
            probingProvider={probingProvider}
            onAddExtraContext={(chip) =>
              setExtraContexts((prev) =>
                prev.some((x) => x.id === chip.id) ? prev : [...prev, chip],
              )
            }
            onRemoveExtraContext={(id) =>
              setExtraContexts((prev) => prev.filter((x) => x.id !== id))
            }
            onToggleCwdInput={() => setShowCwdInput((v) => !v)}
            onChangeCwdDraft={setCwdDraft}
            onSaveCwd={() => {
              if (activeId) setAiWorkingDir(activeId, cwdDraft);
              setShowCwdInput(false);
            }}
            onCloseCwdInput={() => setShowCwdInput(false)}
            onClearSelectedText={() => setSelectedText('')}
            onChangePrompt={setPrompt}
            onSelectModel={handleSelectModel}
            onChangeEffort={setAiEffort}
            onProbe={handleProbe}
            onRescan={loadProviders}
            onOpenSettings={() => setSettingsOpen(true, 'ai')}
            onToggleMode={() => setAiMode(aiMode === 'edit' ? 'readonly' : 'edit')}
            onSend={() => void handleRun()}
            onCancel={() => void handleCancel()}
          />
        </>
      )}
    </aside>
  );
}
