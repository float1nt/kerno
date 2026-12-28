import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Eye,
  FileSpreadsheet,
  FolderOpen,
  FolderSync,
  GitCompare,
  History,
  ListChecks,
  Loader2,
  MessageSquare,
  PencilLine,
  Plus,
  RotateCcw,
  RotateCw,
  Scissors,
  Search,
  Settings,
  Sparkles,
  Square,
  Tags,
  Terminal,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { v7 as uuidv7 } from 'uuid';
import type {
  AgentMode,
  AgentProviderInfo,
  AgentRunChanges,
  AgentRunRecord,
  AgentStreamEvent,
  AgentThreadSummary,
} from '../../../shared/types';
import { apiClient, isTauriRuntime } from '../../api/client';
import { useI18n } from '../../i18n';
import { ICON_SIZE } from '../../styles/tokens';
import { useWorkspaceStore } from '../../store/workspaceStore';
import { BlockIcon } from '../icons/BlockIcon';
import { AgentMarkdown } from './AgentMarkdown';
import {
  formatEffortLabel,
  getProviderMonogram,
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
  createdAt: number;
  updatedAt: number;
}

const LAST_THREAD_KEY = 'kerno:lastAgentThreadId';

function loadDrawerWidth(): number {
  try {
    const raw = Number(localStorage.getItem('kerno:aiDrawerWidth'));
    return Number.isFinite(raw) ? Math.min(580, Math.max(340, Math.round(raw))) : 408;
  } catch {
    return 408;
  }
}

function toRunRecord(c: AgentRunCard): AgentRunRecord {
  return {
    id: c.id,
    provider: c.provider,
    provider_label: c.providerLabel,
    model_label: c.modelLabel,
    mode: c.mode,
    prompt: c.prompt,
    target_id: c.targetId,
    target_type: c.targetType,
    target_title: c.targetTitle,
    selected_text: c.selectedText ?? null,
    status: c.status,
    text: c.text,
    tools: c.tools,
    errors: c.errors,
    stderr_lines: c.stderrLines,
    changes: c.changes,
    undone: c.undone,
    inserted: c.inserted,
    exit_code: c.exitCode ?? null,
    created_at: c.createdAt,
    updated_at: c.updatedAt,
  };
}

function fromRunRecord(r: AgentRunRecord): AgentRunCard {
  return {
    id: r.id,
    provider: r.provider,
    providerLabel: r.provider_label,
    modelLabel: r.model_label,
    mode: r.mode,
    prompt: r.prompt,
    targetId: r.target_id,
    targetType: r.target_type,
    targetTitle: r.target_title,
    selectedText: r.selected_text ?? undefined,
    // 重启后若上次有未完成流，回落为已中止，避免永久锁死输入框
    status: r.status === 'running' ? 'cancelled' : r.status,
    text: r.text,
    tools: r.tools ?? [],
    errors: r.errors ?? [],
    stderrLines: r.stderr_lines ?? [],
    changes: r.changes ?? null,
    undone: Boolean(r.undone),
    inserted: Boolean(r.inserted),
    exitCode: r.exit_code ?? undefined,
    createdAt: r.created_at || Date.now(),
    updatedAt: r.updated_at || Date.now(),
  };
}

function formatRelativeTime(ts: number, locale: 'zh' | 'en'): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return locale === 'zh' ? '刚刚' : 'Just now';
  if (mins < 60) return locale === 'zh' ? `${mins} 分钟前` : `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return locale === 'zh' ? `${hrs} 小时前` : `${hrs}h ago`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

function deriveThreadTitle(firstPrompt: string, fallbackTitle: string): string {
  const cleaned = firstPrompt.replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallbackTitle || '新对话';
  return cleaned.length > 34 ? `${cleaned.slice(0, 34)}…` : cleaned;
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
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [activeThreadCreatedAt, setActiveThreadCreatedAt] = useState<number>(0);
  const [activeThreadTitle, setActiveThreadTitle] = useState<string>('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyQuery, setHistoryQuery] = useState('');
  const [runs, setRuns] = useState<AgentRunCard[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [prompt, setPrompt] = useState('');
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
  const latestMetaRef = useRef({
    threadId: activeThreadId,
    createdAt: activeThreadCreatedAt,
    title: activeThreadTitle,
    provider: aiProvider,
    model: aiModel,
    effort: aiEffort,
    sessionId,
    targetId: activeId,
    targetType: activeType,
    targetTitle: 'Kerno',
  });

  const activeNav = useMemo(
    () => navItems.find((n) => n.id === activeId) ?? null,
    [navItems, activeId],
  );
  const targetTitle = activeBreadcrumb?.title || activeNav?.title || 'Kerno';
  const targetIcon = activeBreadcrumb?.icon || activeNav?.icon || 'icon:file-text';
  const boundCwd = activeId ? aiWorkingDirs[activeId] ?? '' : '';

  latestMetaRef.current = {
    threadId: activeThreadId,
    createdAt: activeThreadCreatedAt,
    title: activeThreadTitle,
    provider: aiProvider,
    model: aiModel,
    effort: aiEffort,
    sessionId,
    targetId: activeId,
    targetType: activeType,
    targetTitle,
  };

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

  const persistSnapshot = useCallback(
    async (
      nextRuns: AgentRunCard[],
      overrides?: Partial<{
        threadId: string;
        createdAt: number;
        title: string;
        provider: string;
        model: string;
        effort: string;
        sessionId: string | null;
      }>,
    ) => {
      const m = latestMetaRef.current;
      const tid = overrides?.threadId ?? m.threadId;
      if (!tid || nextRuns.length === 0) return;
      const now = Date.now();
      const firstRun = nextRuns[0];
      const lastRun = nextRuns[nextRuns.length - 1];
      const previewRaw = lastRun.text.trim() || lastRun.prompt;
      const summary: AgentThreadSummary = {
        id: tid,
        title:
          (overrides?.title ?? m.title) || deriveThreadTitle(firstRun.prompt, m.targetTitle),
        provider: overrides?.provider ?? lastRun.provider ?? m.provider,
        model: overrides?.model ?? m.model,
        effort: overrides?.effort ?? m.effort,
        session_id: overrides?.sessionId !== undefined ? overrides.sessionId : m.sessionId,
        target_id: lastRun.targetId ?? m.targetId,
        target_type: lastRun.targetType ?? m.targetType,
        target_title: lastRun.targetTitle || m.targetTitle,
        created_at: overrides?.createdAt ?? (m.createdAt || firstRun.createdAt || now),
        updated_at: now,
        run_count: nextRuns.length,
        last_preview: previewRaw.replace(/\s+/g, ' ').slice(0, 120),
      };
      try {
        await apiClient.saveAgentThreadSnapshot(summary, nextRuns.map(toRunRecord));
        localStorage.setItem(LAST_THREAD_KEY, tid);
        await refreshThreads();
      } catch (err) {
        console.error('Failed to persist agent thread:', err);
      }
    },
    [refreshThreads],
  );

  const openThreadById = useCallback(async (threadId: string) => {
    try {
      const detail = await apiClient.loadAgentThread(threadId);
      if (!detail) return;
      setActiveThreadId(detail.thread.id);
      setActiveThreadCreatedAt(detail.thread.created_at);
      setActiveThreadTitle(detail.thread.title);
      setSessionId(detail.thread.session_id);
      setRuns(detail.runs.map(fromRunRecord));
      setHistoryOpen(false);
      localStorage.setItem(LAST_THREAD_KEY, detail.thread.id);
    } catch (err) {
      console.error(err);
    }
  }, []);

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
      if (ev.kind === 'session' && ev.session_id) {
        setSessionId(ev.session_id);
        return;
      }
      if (ev.kind === 'finished' && ev.session_id) {
        setSessionId(ev.session_id);
      }
      setRuns((prev) => {
        const next = prev.map((run) => {
          if (run.id !== ev.run_id) return run;
          const now = Date.now();
          if (ev.kind === 'text' && ev.text) {
            return { ...run, text: run.text + ev.text, updatedAt: now };
          }
          if (ev.kind === 'tool' && ev.tool) {
            return { ...run, tools: [...run.tools, ev.tool], updatedAt: now };
          }
          if (ev.kind === 'error' && ev.text) {
            return { ...run, errors: [...run.errors, ev.text], updatedAt: now };
          }
          if (ev.kind === 'stderr' && ev.text) {
            return {
              ...run,
              stderrLines: [...run.stderrLines.slice(-19), ev.text],
              updatedAt: now,
            };
          }
          if (ev.kind === 'finished') {
            const exitCode = ev.exit_code ?? -1;
            const cancelled = Boolean(ev.cancelled);
            const hasErr = Boolean(ev.has_error) || exitCode !== 0 || run.errors.length > 0;
            const status: AgentRunCard['status'] = cancelled
              ? 'cancelled'
              : hasErr
                ? 'error'
                : 'done';
            return {
              ...run,
              status,
              exitCode,
              changes: ev.changes ?? null,
              updatedAt: now,
            };
          }
          return run;
        });

        if (ev.kind === 'finished') {
          void persistSnapshot(next, {
            sessionId: ev.session_id ?? latestMetaRef.current.sessionId,
          });
        }
        return next;
      });
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [persistSnapshot]);

  useEffect(() => {
    if (feedRef.current && !historyOpen) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight;
    }
  }, [runs, historyOpen]);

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

  const activeRun = runs.find((r) => r.status === 'running') ?? null;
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
    setActiveThreadId(null);
    setActiveThreadCreatedAt(0);
    setActiveThreadTitle('');
    setRuns([]);
    setSessionId(null);
    setHistoryOpen(false);
    localStorage.removeItem(LAST_THREAD_KEY);
    window.setTimeout(() => textareaRef.current?.focus(), 30);
  };

  const handleDeleteThread = async (threadId: string) => {
    if (activeRun && activeThreadId === threadId) return;
    try {
      await apiClient.deleteAgentThread(threadId);
      if (activeThreadId === threadId) {
        setActiveThreadId(null);
        setActiveThreadCreatedAt(0);
        setActiveThreadTitle('');
        setRuns([]);
        setSessionId(null);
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

  const handleRun = async (overridePrompt?: string) => {
    const text = (overridePrompt ?? prompt).trim();
    if (!text || activeRun) return;
    if (!isTauriRuntime()) {
      showToast(locale === 'zh' ? '外部 AI 调度需在桌面端 Kerno.app 中运行' : 'Desktop app required');
      return;
    }

    await flushActiveEditor();

    const now = Date.now();
    const threadId = activeThreadId ?? uuidv7();
    const threadCreated = activeThreadCreatedAt || now;
    const threadTitle = activeThreadTitle || deriveThreadTitle(text, targetTitle);
    if (!activeThreadId) {
      setActiveThreadId(threadId);
      setActiveThreadCreatedAt(threadCreated);
      setActiveThreadTitle(threadTitle);
    }
    setHistoryOpen(false);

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
      createdAt: now,
      updatedAt: now,
    };

    const nextRuns = [...runs, card];
    setRuns(nextRuns);
    setPrompt('');
    if (selectedText) setSelectedText('');

    void persistSnapshot(nextRuns, {
      threadId,
      createdAt: threadCreated,
      title: threadTitle,
      provider: resolvedProviderId,
      model: aiModel,
      effort: effectiveEffort,
    });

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
      setRuns((prev) => {
        const failed = prev.map((r) =>
          r.id === runId
            ? { ...r, status: 'error' as const, errors: [...r.errors, msg], updatedAt: Date.now() }
            : r,
        );
        void persistSnapshot(failed, { threadId, createdAt: threadCreated, title: threadTitle });
        return failed;
      });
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
      // 撤销前先落盘当前编辑器草稿，避免未保存编辑被漏检或冲突覆盖
      await flushActiveEditor();
      const res = await apiClient.undoAgentRun(run.id, run.changes.tx_ids);
      setRuns((prev) => {
        const updated = prev.map((r) =>
          r.id === run.id ? { ...r, undone: true, updatedAt: Date.now() } : r,
        );
        void persistSnapshot(updated);
        return updated;
      });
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
      const res = await apiClient.insertAgentDraft(activeId, run.text.trim(), run.id);
      setRuns((prev) => {
        const updated = prev.map((r) =>
          r.id === run.id
            ? {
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
              }
            : r,
        );
        void persistSnapshot(updated);
        return updated;
      });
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
      {/* 左侧边缘隐形拖拽调宽热区 */}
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

      {/* 极简单行顶栏（含历史会话切换与新建对话） */}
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
            disabled={Boolean(activeRun)}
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

      {/* 历史会话列表视图 */}
      {historyOpen ? (
        <div className="agent-history-pane">
          <div className="agent-history-toolbar">
            <div className="agent-model-search">
              <Search size={13} className="agent-model-search-ic" />
              <input
                type="text"
                className="agent-model-search-input"
                placeholder={locale === 'zh' ? '搜索历史对话标题或内容…' : 'Search conversations…'}
                value={historyQuery}
                onChange={(e) => setHistoryQuery(e.target.value)}
              />
              {historyQuery && (
                <button
                  type="button"
                  className="agent-model-search-clear"
                  onClick={() => setHistoryQuery('')}
                >
                  <X size={11} />
                </button>
              )}
            </div>
            <button
              type="button"
              className="agent-history-new-btn"
              disabled={Boolean(activeRun)}
              onClick={handleNewThread}
            >
              <Plus size={12} />
              <span>{locale === 'zh' ? '新对话' : 'New'}</span>
            </button>
          </div>

          <div className="agent-history-list">
            {filteredThreads.length === 0 ? (
              <div className="agent-history-empty">
                <MessageSquare size={20} />
                <span>
                  {threads.length === 0
                    ? locale === 'zh'
                      ? '还没有历史对话记录，发起一次 AI 协作后会自动保存在本地 SQLite 中'
                      : 'No conversation history yet'
                    : locale === 'zh'
                      ? '没有匹配的历史对话'
                      : 'No matching conversations'}
                </span>
              </div>
            ) : (
              filteredThreads.map((th) => {
                const isCurrent = th.id === activeThreadId;
                return (
                  <div
                    key={th.id}
                    className={`agent-history-item ${isCurrent ? 'active' : ''}`}
                    onClick={() => void openThreadById(th.id)}
                  >
                    <div className="agent-history-item-top">
                      <span className={`agent-mini-badge brand-${th.provider}`}>
                        {getProviderMonogram(th.provider)}
                      </span>
                      <strong className="agent-history-item-title">{th.title}</strong>
                      <span className="agent-history-time">
                        <Clock size={10} />
                        {formatRelativeTime(th.updated_at, locale)}
                      </span>
                    </div>
                    {th.last_preview && (
                      <div className="agent-history-preview">{th.last_preview}</div>
                    )}
                    <div className="agent-history-item-foot">
                      <span className="agent-history-meta-tag">
                        {locale === 'zh' ? `${th.run_count} 轮` : `${th.run_count} turn(s)`}
                      </span>
                      {th.target_title && (
                        <span className="agent-history-meta-tag page" title={th.target_title}>
                          {th.target_title}
                        </span>
                      )}
                      <button
                        type="button"
                        className="agent-history-del"
                        title={locale === 'zh' ? '删除对话' : 'Delete conversation'}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDeleteThread(th.id);
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      ) : (
        <>
          {/* 对话与变更流区 */}
          <div ref={feedRef} className="agent-feed">
            {runs.length === 0 ? (
              <div className="agent-empty">
                <div className="agent-empty-hero">
                  <div className="agent-empty-orb">
                    <Sparkles size={19} />
                  </div>
                  <div className="agent-empty-title">
                    {locale === 'zh' ? '与当前知识库协同创作' : 'Collaborate with your workspace'}
                  </div>
                  <p className="agent-empty-sub">
                    {locale === 'zh'
                      ? '调度本机 AI 引擎安全读写当前知识库，支持多轮续接、历史归档与一键撤销。'
                      : 'Dispatch local AI engines with multi-turn resume, saved history, and 1-click undo.'}
                  </p>
                </div>
                <div className="agent-quick-list">
                  {quickPrompts.map((q) => {
                    const QIcon = q.icon;
                    return (
                      <button
                        key={q.title}
                        type="button"
                        className="agent-quick-chip"
                        onClick={() => void handleRun(q.prompt)}
                      >
                        <span className="agent-quick-ic">
                          <QIcon size={14} />
                        </span>
                        <div className="agent-quick-copy">
                          <strong>{q.title}</strong>
                          <span>{q.prompt}</span>
                        </div>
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
                const toolsOpen = Boolean(expandedTools[run.id]);
                const hasChanges = Boolean(run.changes && run.changes.tx_ids.length > 0);
                const canInsertDraft =
                  run.status !== 'running' &&
                  run.text.trim().length > 0 &&
                  activeType === 'page' &&
                  (!hasChanges || run.mode === 'readonly');
                const errorLines =
                  run.errors.length > 0
                    ? run.errors
                    : run.status === 'error'
                      ? run.stderrLines.slice(-4)
                      : [];

                return (
                  <div key={run.id} className="agent-turn">
                    {/* 用户指令气泡 */}
                    <div className="agent-user-bubble">
                      <div className="agent-user-prompt">{run.prompt}</div>
                      {run.selectedText && (
                        <div className="agent-user-quote">
                          <Scissors size={10} />
                          <span>{run.selectedText.slice(0, 72)}</span>
                        </div>
                      )}
                    </div>

                    {/* 助手回复流 */}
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
                          <button
                            type="button"
                            className="agent-tools-toggle"
                            onClick={() =>
                              setExpandedTools((prev) => ({ ...prev, [run.id]: !prev[run.id] }))
                            }
                          >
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

                        {errorLines.length > 0 && (
                          <div className="agent-run-error">{errorLines.join('\n')}</div>
                        )}
                      </div>

                      {run.status !== 'running' && (
                        <div className="agent-run-footer">
                          <div className="agent-turn-actions">
                            {run.text.trim() && (
                              <button
                                type="button"
                                className="agent-turn-action-btn"
                                onClick={() => void handleCopyReply(run)}
                              >
                                {copiedRunId === run.id ? <Check size={11} /> : <Copy size={11} />}
                                <span>
                                  {copiedRunId === run.id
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
                              disabled={Boolean(activeRun)}
                              onClick={() => void handleRun(run.prompt)}
                            >
                              <RotateCw size={11} />
                              <span>{locale === 'zh' ? '重试' : 'Retry'}</span>
                            </button>
                            {canInsertDraft && (
                              <button
                                type="button"
                                className={`agent-turn-action-btn ${run.inserted ? 'done' : 'primary'}`}
                                disabled={run.inserted || insertingRunId === run.id}
                                onClick={() => void handleInsertDraft(run)}
                              >
                                {insertingRunId === run.id ? (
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
                                  disabled={run.undone || undoingRunId === run.id}
                                  onClick={() => void handleUndoRun(run)}
                                >
                                  {undoingRunId === run.id ? (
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
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* 底部悬浮一体化 Composer 卡片 */}
          <div className="agent-composer-wrap">
            {(resolvedStatus.tone === 'warn' || resolvedStatus.tone === 'error') && (
              <div className={`agent-inline-alert is-${resolvedStatus.tone}`}>
                <div className="agent-inline-alert-main">
                  <AlertCircle size={13} />
                  <span className="agent-inline-alert-text">
                    {resolvedStatus.detail ||
                      (locale === 'zh'
                        ? '当前引擎尚未完成认证或不可用'
                        : 'Selected CLI needs attention')}
                  </span>
                </div>
                <div className="agent-inline-alert-actions">
                  {resolvedProviderId !== 'agy' && resolvedProviderId !== 'custom' && (
                    <button
                      type="button"
                      className="agent-inline-switch-btn primary"
                      onClick={() => setSettingsOpen(true, 'ai')}
                    >
                      {locale === 'zh' ? '配置 API Key' : 'API Key'}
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
              </div>
            )}

            <div className="agent-composer-card">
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
                  <span className="agent-ctx-pill active" title={selectedText}>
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
                      <Square size={10} />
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
        </>
      )}
    </aside>
  );
}
