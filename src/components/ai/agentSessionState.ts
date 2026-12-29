import type {
  AgentContextRef,
  AgentMode,
  AgentRunChanges,
  AgentRunRecord,
  AgentStreamEvent,
  AgentThreadDetail,
  AgentThreadSummary,
} from '../../../shared/types';

export interface AgentRunCard {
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
  extraContexts?: AgentContextRef[];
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

export interface AgentThreadRuntime {
  id: string;
  title: string;
  provider: string;
  model: string;
  effort: string;
  sessionId: string | null;
  targetId: string | null;
  targetType: 'page' | 'database';
  targetTitle: string;
  createdAt: number;
  updatedAt: number;
  runs: AgentRunCard[];
}

export interface AgentSessionStoreState {
  activeThreadId: string | null;
  threadsById: Record<string, AgentThreadRuntime>;
  runToThread: Record<string, string>;
  threadVersions: Record<string, number>;
  loadRequestSeq: number;
  pendingLoadThreadId: string | null;
  pendingLoadThreadVersion: number;
}

export function createInitialSessionState(): AgentSessionStoreState {
  return {
    activeThreadId: null,
    threadsById: {},
    runToThread: {},
    threadVersions: {},
    loadRequestSeq: 0,
    pendingLoadThreadId: null,
    pendingLoadThreadVersion: 0,
  };
}

function bumpThreadVersion(
  versions: Record<string, number>,
  threadId: string,
): Record<string, number> {
  return {
    ...versions,
    [threadId]: (versions[threadId] ?? 0) + 1,
  };
}

export function toRunRecord(c: AgentRunCard): AgentRunRecord {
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

export function fromRunRecord(r: AgentRunRecord): AgentRunCard {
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

export function deriveThreadTitle(firstPrompt: string, fallbackTitle: string): string {
  const cleaned = firstPrompt.replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallbackTitle || '新对话';
  return cleaned.length > 34 ? `${cleaned.slice(0, 34)}…` : cleaned;
}

export function buildThreadSnapshot(
  thread: AgentThreadRuntime,
  now = Date.now(),
): { summary: AgentThreadSummary; records: AgentRunRecord[] } {
  const firstRun = thread.runs[0];
  const lastRun = thread.runs[thread.runs.length - 1];
  const previewRaw = lastRun ? lastRun.text.trim() || lastRun.prompt : '';
  const summary: AgentThreadSummary = {
    id: thread.id,
    title:
      thread.title ||
      (firstRun ? deriveThreadTitle(firstRun.prompt, thread.targetTitle) : '新对话'),
    provider: lastRun?.provider ?? thread.provider,
    model: thread.model,
    effort: thread.effort,
    session_id: thread.sessionId,
    target_id: lastRun?.targetId ?? thread.targetId,
    target_type: lastRun?.targetType ?? thread.targetType,
    target_title: lastRun?.targetTitle || thread.targetTitle,
    created_at: thread.createdAt || firstRun?.createdAt || now,
    updated_at: now,
    run_count: thread.runs.length,
    last_preview: previewRaw.replace(/\s+/g, ' ').slice(0, 120),
  };
  return {
    summary,
    records: thread.runs.map(toRunRecord),
  };
}

export function hasRunningJobInThread(
  state: AgentSessionStoreState,
  threadId: string | null,
): boolean {
  if (!threadId) return false;
  if (Object.values(state.runToThread).includes(threadId)) return true;
  const th = state.threadsById[threadId];
  return Boolean(th?.runs.some((r) => r.status === 'running'));
}

export function getActiveRunningJob(
  state: AgentSessionStoreState,
): { threadId: string; run: AgentRunCard } | null {
  for (const [runId, threadId] of Object.entries(state.runToThread)) {
    const th = state.threadsById[threadId];
    const run = th?.runs.find((r) => r.id === runId && r.status === 'running');
    if (run) return { threadId, run };
  }
  for (const th of Object.values(state.threadsById)) {
    const run = th.runs.find((r) => r.status === 'running');
    if (run) return { threadId: th.id, run };
  }
  return null;
}

/** 登记一次即将启动的新运行及其所属会话（在调用后端 startAgentRun 之前执行） */
export function registerStartedRun(
  state: AgentSessionStoreState,
  params: {
    threadId: string;
    title: string;
    provider: string;
    model: string;
    effort: string;
    targetId: string | null;
    targetType: 'page' | 'database';
    targetTitle: string;
    run: AgentRunCard;
    now?: number;
  },
): { state: AgentSessionStoreState; thread: AgentThreadRuntime } {
  const now = params.now ?? params.run.createdAt ?? Date.now();
  const existing = state.threadsById[params.threadId];
  const nextThread: AgentThreadRuntime = existing
    ? {
        ...existing,
        provider: params.provider,
        model: params.model,
        effort: params.effort,
        targetId: params.targetId,
        targetType: params.targetType,
        targetTitle: params.targetTitle,
        updatedAt: now,
        runs: [...existing.runs, params.run],
      }
    : {
        id: params.threadId,
        title: params.title,
        provider: params.provider,
        model: params.model,
        effort: params.effort,
        sessionId: null,
        targetId: params.targetId,
        targetType: params.targetType,
        targetTitle: params.targetTitle,
        createdAt: now,
        updatedAt: now,
        runs: [params.run],
      };

  const nextState: AgentSessionStoreState = {
    ...state,
    activeThreadId: params.threadId,
    threadsById: {
      ...state.threadsById,
      [params.threadId]: nextThread,
    },
    runToThread: {
      ...state.runToThread,
      [params.run.id]: params.threadId,
    },
    threadVersions: bumpThreadVersion(state.threadVersions, params.threadId),
  };
  return { state: nextState, thread: nextThread };
}

/** 处理单条流式事件：严格通过 `runToThread[ev.run_id]` 路由到原属会话；未知运行直接忽略 */
export function applyStreamEventToState(
  state: AgentSessionStoreState,
  ev: AgentStreamEvent,
  now = Date.now(),
): {
  state: AgentSessionStoreState;
  changed: boolean;
  finishedThread: AgentThreadRuntime | null;
} {
  const ownerThreadId = state.runToThread[ev.run_id];
  if (!ownerThreadId) {
    return { state, changed: false, finishedThread: null };
  }
  const owner = state.threadsById[ownerThreadId];
  if (!owner) {
    return { state, changed: false, finishedThread: null };
  }

  let nextSessionId = owner.sessionId;
  if ((ev.kind === 'session' || ev.kind === 'finished') && ev.session_id) {
    nextSessionId = ev.session_id;
  }

  let runFound = false;
  const nextRuns = owner.runs.map((run) => {
    if (run.id !== ev.run_id) return run;
    runFound = true;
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

  if (!runFound && ev.kind !== 'session') {
    return { state, changed: false, finishedThread: null };
  }

  const nextOwner: AgentThreadRuntime = {
    ...owner,
    sessionId: nextSessionId,
    updatedAt: now,
    runs: nextRuns,
  };

  const nextState: AgentSessionStoreState = {
    ...state,
    threadsById: {
      ...state.threadsById,
      [ownerThreadId]: nextOwner,
    },
    threadVersions: bumpThreadVersion(state.threadVersions, ownerThreadId),
  };

  return {
    state: nextState,
    changed: true,
    finishedThread: ev.kind === 'finished' ? nextOwner : null,
  };
}

/** 启动失败时按原属会话标记错误并返回待落库线程 */
export function markRunStartFailed(
  state: AgentSessionStoreState,
  runId: string,
  errorMsg: string,
  now = Date.now(),
): { state: AgentSessionStoreState; failedThread: AgentThreadRuntime | null } {
  const ownerThreadId = state.runToThread[runId];
  if (!ownerThreadId) return { state, failedThread: null };
  const owner = state.threadsById[ownerThreadId];
  if (!owner) return { state, failedThread: null };

  const nextOwner: AgentThreadRuntime = {
    ...owner,
    updatedAt: now,
    runs: owner.runs.map((r) =>
      r.id === runId
        ? { ...r, status: 'error' as const, errors: [...r.errors, errorMsg], updatedAt: now }
        : r,
    ),
  };

  return {
    state: {
      ...state,
      threadsById: {
        ...state.threadsById,
        [ownerThreadId]: nextOwner,
      },
      threadVersions: bumpThreadVersion(state.threadVersions, ownerThreadId),
    },
    failedThread: nextOwner,
  };
}

/** 仅在快照持久化完成后释放 `run_id -> thread_id` 映射；若该运行仍在 `running` 状态，绝不提前释放 */
export function releaseFinishedRunMapping(
  state: AgentSessionStoreState,
  runId: string,
): AgentSessionStoreState {
  const ownerThreadId = state.runToThread[runId];
  if (!ownerThreadId) return state;
  const liveRun = state.threadsById[ownerThreadId]?.runs.find((r) => r.id === runId);
  if (liveRun && liveRun.status === 'running') {
    return state;
  }
  const nextMap = { ...state.runToThread };
  delete nextMap[runId];
  return {
    ...state,
    runToThread: nextMap,
  };
}

/** 发起切换/加载历史会话：递增请求序号并记录目标会话的当前内存版本，防止旧磁盘快照回写覆盖新结果 */
export function beginLoadThread(
  state: AgentSessionStoreState,
  threadId: string,
): { state: AgentSessionStoreState; requestSeq: number } {
  const requestSeq = state.loadRequestSeq + 1;
  return {
    state: {
      ...state,
      activeThreadId: threadId,
      loadRequestSeq: requestSeq,
      pendingLoadThreadId: threadId,
      pendingLoadThreadVersion: state.threadVersions[threadId] ?? 0,
    },
    requestSeq,
  };
}

/**
 * 历史会话加载完成：
 * - 若请求已过期（被更新的切换或新建对话覆盖），直接忽略，绝不切回旧会话；
 * - 若目标会话在加载在途期间发生了任意内存更新（包括已完成并释放映射、或已被删除），拒绝用旧磁盘快照覆盖；
 * - 若目标会话在内存中仍有活跃运行，保留内存最新流式进度，绝不用旧磁盘快照覆盖。
 */
export function completeLoadThread(
  state: AgentSessionStoreState,
  requestSeq: number,
  detail: AgentThreadDetail | null,
): AgentSessionStoreState {
  if (requestSeq !== state.loadRequestSeq) {
    return state;
  }
  if (!detail) {
    return {
      ...state,
      pendingLoadThreadId: null,
    };
  }
  const tid = detail.thread.id;
  const currentVersion = state.threadVersions[tid] ?? 0;
  if (currentVersion !== state.pendingLoadThreadVersion) {
    return {
      ...state,
      activeThreadId: state.threadsById[tid] ? tid : state.activeThreadId,
      pendingLoadThreadId: null,
    };
  }
  if (hasRunningJobInThread(state, tid) && state.threadsById[tid]) {
    return {
      ...state,
      activeThreadId: tid,
      pendingLoadThreadId: null,
    };
  }

  const hydrated: AgentThreadRuntime = {
    id: tid,
    title: detail.thread.title,
    provider: detail.thread.provider,
    model: detail.thread.model,
    effort: detail.thread.effort,
    sessionId: detail.thread.session_id,
    targetId: detail.thread.target_id,
    targetType: detail.thread.target_type,
    targetTitle: detail.thread.target_title,
    createdAt: detail.thread.created_at,
    updatedAt: detail.thread.updated_at,
    runs: detail.runs.map(fromRunRecord),
  };

  return {
    ...state,
    activeThreadId: tid,
    pendingLoadThreadId: null,
    threadsById: {
      ...state.threadsById,
      [tid]: hydrated,
    },
  };
}

/** 切到空白新会话草稿（不影响后台正在运行的会话） */
export function switchToNewThreadDraft(state: AgentSessionStoreState): AgentSessionStoreState {
  return {
    ...state,
    activeThreadId: null,
    loadRequestSeq: state.loadRequestSeq + 1,
    pendingLoadThreadId: null,
  };
}

/** 更新指定会话中的某条运行卡片（如撤销或插入草稿），不依赖当前展示会话 */
export function patchRunInThread(
  state: AgentSessionStoreState,
  threadId: string,
  runId: string,
  updater: (run: AgentRunCard) => AgentRunCard,
  now = Date.now(),
): { state: AgentSessionStoreState; thread: AgentThreadRuntime | null } {
  const th = state.threadsById[threadId];
  if (!th) return { state, thread: null };
  const nextThread: AgentThreadRuntime = {
    ...th,
    updatedAt: now,
    runs: th.runs.map((r) => (r.id === runId ? updater(r) : r)),
  };
  return {
    state: {
      ...state,
      threadsById: {
        ...state.threadsById,
        [threadId]: nextThread,
      },
      threadVersions: bumpThreadVersion(state.threadVersions, threadId),
    },
    thread: nextThread,
  };
}

/** 删除指定会话（若该会话仍有活跃运行则拒绝删除，返回 null） */
export function removeThreadFromState(
  state: AgentSessionStoreState,
  threadId: string,
): AgentSessionStoreState | null {
  if (hasRunningJobInThread(state, threadId)) {
    return null;
  }
  const nextById = { ...state.threadsById };
  delete nextById[threadId];
  return {
    ...state,
    activeThreadId: state.activeThreadId === threadId ? null : state.activeThreadId,
    threadsById: nextById,
    threadVersions: bumpThreadVersion(state.threadVersions, threadId),
  };
}
