import { invoke } from '@tauri-apps/api/core';
import type {
  AgentApiKeyStatus,
  AgentProbeResult,
  AgentProviderInfo,
  AgentRunRecord,
  AgentRunRequest,
  AgentThreadDetail,
  AgentThreadSummary,
  ApplyOpsResult,
  BoardQueryResult,
  BoardQuerySpec,
  CliInfo,
  DatabaseRowOption,
  GcAssetsResult,
  InsertDraftResult,
  MarkdownExportResult,
  MarkdownImportAsset,
  MarkdownImportFile,
  MarkdownImportResult,
  MutationOp,
  NavItem,
  PageBundle,
  SearchHit,
  TrashItem,
  UndoAgentRunResult,
  ViewQueryResult,
  ViewQuerySpec,
  WorkspaceInfo,
} from '../../shared/types';

/** 检测是否运行在 Tauri v2 原生桌面环境中 */
export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * 仅在渲染期将数据库内通用的 `/api/assets/<file>` 转换为平台对应 URL：
 * - macOS / Linux Tauri WKWebView -> `notion-asset://localhost/<file>`
 * - Windows Tauri WebView2        -> `http://notion-asset.localhost/<file>`
 * - Web 浏览器模式                 -> 保持 `/api/assets/<file>`
 * 数据库中永远存储相对路径，确保双端 100% 互通。
 */
export function resolveAssetUrl(rawUrl: string): string {
  if (!rawUrl || !rawUrl.startsWith('/api/assets/') || !isTauriRuntime()) {
    return rawUrl;
  }
  const filename = rawUrl.slice('/api/assets/'.length);
  const isWindows =
    typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent);
  return isWindows
    ? `http://notion-asset.localhost/${filename}`
    : `notion-asset://localhost/${filename}`;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(errText || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const apiClient = {
  getNavTree(): Promise<NavItem[]> {
    if (isTauriRuntime()) return invoke<NavItem[]>('get_nav_tree');
    return requestJson<NavItem[]>('/api/nav');
  },

  loadPage(pageId: string): Promise<PageBundle> {
    if (isTauriRuntime()) return invoke<PageBundle>('load_page', { pageId });
    return requestJson<PageBundle>(`/api/pages/${encodeURIComponent(pageId)}`);
  },

  applyOps(ops: MutationOp[], recordUndo = true): Promise<ApplyOpsResult> {
    if (isTauriRuntime()) return invoke<ApplyOpsResult>('apply_ops', { ops, recordUndo });
    return requestJson<ApplyOpsResult>('/api/ops', {
      method: 'POST',
      body: JSON.stringify({ ops, recordUndo }),
    });
  },

  undoTx(txId: string): Promise<ApplyOpsResult> {
    if (isTauriRuntime()) return invoke<ApplyOpsResult>('undo_tx', { txId });
    return requestJson<ApplyOpsResult>('/api/undo', {
      method: 'POST',
      body: JSON.stringify({ tx_id: txId }),
    });
  },

  queryDatabaseView(spec: ViewQuerySpec): Promise<ViewQueryResult> {
    if (isTauriRuntime()) return invoke<ViewQueryResult>('query_database_view', { spec });
    return requestJson<ViewQueryResult>('/api/database/query', {
      method: 'POST',
      body: JSON.stringify(spec),
    });
  },

  queryBoardView(spec: BoardQuerySpec): Promise<BoardQueryResult> {
    if (isTauriRuntime()) return invoke<BoardQueryResult>('query_board_view', { spec });
    return requestJson<BoardQueryResult>('/api/database/board', {
      method: 'POST',
      body: JSON.stringify(spec),
    });
  },

  getDatabaseRowOptions(dbId: string, query = '', limit = 50): Promise<DatabaseRowOption[]> {
    if (isTauriRuntime()) {
      return invoke<DatabaseRowOption[]>('get_database_row_options', { dbId, query, limit });
    }
    return requestJson<DatabaseRowOption[]>(
      `/api/database/${encodeURIComponent(dbId)}/options?q=${encodeURIComponent(query)}&limit=${limit}`,
    );
  },

  searchBlocks(query: string, limit = 30): Promise<SearchHit[]> {
    if (isTauriRuntime()) return invoke<SearchHit[]>('search_blocks', { query, limit });
    return requestJson<SearchHit[]>(
      `/api/search?q=${encodeURIComponent(query)}&limit=${limit}`,
    );
  },

  getTrash(): Promise<TrashItem[]> {
    if (isTauriRuntime()) return invoke<TrashItem[]>('get_trash');
    return requestJson<TrashItem[]>('/api/trash');
  },

  exportWorkspace(): Promise<{
    exported_at: string;
    markdown_files: Array<{ filename: string; page_id: string; markdown: string }>;
    json_backup: unknown;
  }> {
    if (isTauriRuntime()) return invoke('export_workspace_json');
    return requestJson('/api/export');
  },

  restoreWorkspaceJson(): Promise<{
    blocks: number;
    property_defs: number;
    property_values: number;
    database_views: number;
    block_links: number;
    assets: number;
  } | null> {
    if (isTauriRuntime()) {
      return invoke('restore_workspace_json');
    }
    return Promise.reject(new Error('Restore from JSON backup is only supported in desktop app'));
  },

  saveTextExport(
    defaultName: string,
    extension: string,
    content: string,
    mime = 'text/plain;charset=utf-8',
  ): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>('save_text_export', { defaultName, extension, content });
    }
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = defaultName;
    a.click();
    URL.revokeObjectURL(url);
    return Promise.resolve(defaultName);
  },

  exportMarkdownDirectory(): Promise<MarkdownExportResult | null> {
    if (isTauriRuntime()) return invoke<MarkdownExportResult | null>('export_markdown_directory');
    return requestJson<MarkdownExportResult>('/api/export/markdown', {
      method: 'POST',
    });
  },

  exportDatabaseMarkdown(dbId: string): Promise<MarkdownExportResult | null> {
    if (isTauriRuntime()) {
      return invoke<MarkdownExportResult | null>('export_database_markdown', { dbId });
    }
    return requestJson<MarkdownExportResult>(
      `/api/databases/${encodeURIComponent(dbId)}/export/markdown`,
      { method: 'POST' },
    );
  },

  importMarkdownFiles(
    files: MarkdownImportFile[],
    assets: MarkdownImportAsset[] = [],
  ): Promise<MarkdownImportResult> {
    if (isTauriRuntime()) {
      return invoke<MarkdownImportResult>('import_markdown_files', { files, assets });
    }
    return requestJson<MarkdownImportResult>('/api/import/markdown', {
      method: 'POST',
      body: JSON.stringify({ files, assets }),
    });
  },

  getWorkspaceInfo(): Promise<WorkspaceInfo> {
    if (isTauriRuntime()) return invoke<WorkspaceInfo>('get_workspace_info');
    return requestJson<WorkspaceInfo>('/api/workspace/info');
  },

  getCliInfo(): Promise<CliInfo | null> {
    if (isTauriRuntime()) return invoke<CliInfo>('get_cli_info');
    return Promise.resolve(null);
  },

  gcAssets(graceDays = 7): Promise<GcAssetsResult> {
    if (isTauriRuntime()) return invoke<GcAssetsResult>('gc_assets', { graceDays });
    return requestJson<GcAssetsResult>('/api/assets/gc', {
      method: 'POST',
      body: JSON.stringify({ grace_days: graceDays }),
    });
  },

  async uploadAsset(file: File): Promise<{ url: string; hash: string; size: number }> {
    const ext = file.name.split('.').pop() || 'bin';
    const buf = await file.arrayBuffer();
    if (isTauriRuntime()) {
      // 使用 Tauri v2 原生二进制 IPC 直传 Uint8Array，零 JSON 膨胀
      return invoke<{ url: string; hash: string; size: number }>(
        'upload_asset',
        new Uint8Array(buf),
        { headers: { 'x-asset-ext': ext } },
      );
    }
    const res = await fetch(`/api/assets?ext=${encodeURIComponent(ext)}`, {
      method: 'POST',
      body: buf,
    });
    if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
    return res.json();
  },

  detectAgentProviders(): Promise<AgentProviderInfo[]> {
    if (isTauriRuntime()) return invoke<AgentProviderInfo[]>('detect_agent_providers');
    return Promise.resolve([]);
  },

  probeAgentProvider(provider: string, model?: string | null): Promise<AgentProbeResult> {
    if (isTauriRuntime()) {
      return invoke<AgentProbeResult>('probe_agent_provider', {
        provider,
        model: model ?? null,
      });
    }
    return Promise.reject(new Error('仅在桌面原生版可用'));
  },

  getAgentApiKeysStatus(): Promise<AgentApiKeyStatus[]> {
    if (isTauriRuntime()) return invoke<AgentApiKeyStatus[]>('get_agent_api_keys_status');
    return Promise.resolve([]);
  },

  saveAgentApiKey(
    provider: string,
    apiKey: string | null,
    baseUrl?: string | null,
  ): Promise<AgentApiKeyStatus> {
    if (isTauriRuntime()) {
      return invoke<AgentApiKeyStatus>('save_agent_api_key', {
        provider,
        apiKey,
        baseUrl: baseUrl ?? null,
      });
    }
    return Promise.reject(new Error('仅在桌面原生版可用'));
  },

  startAgentRun(req: AgentRunRequest): Promise<string> {
    if (isTauriRuntime()) return invoke<string>('start_agent_run', { req });
    return Promise.reject(new Error('外部 AI 调度仅在桌面原生版（Kerno.app）中可用'));
  },

  cancelAgentRun(runId: string): Promise<boolean> {
    if (isTauriRuntime()) return invoke<boolean>('cancel_agent_run', { runId });
    return Promise.resolve(false);
  },

  undoAgentRun(runId: string, txIds: string[]): Promise<UndoAgentRunResult> {
    if (isTauriRuntime()) return invoke<UndoAgentRunResult>('undo_agent_run', { runId, txIds });
    return Promise.reject(new Error('仅在桌面原生版可用'));
  },

  insertAgentDraft(pageId: string, markdown: string, runId: string): Promise<InsertDraftResult> {
    if (isTauriRuntime()) {
      return invoke<InsertDraftResult>('insert_agent_draft', { pageId, markdown, runId });
    }
    return Promise.reject(new Error('仅在桌面原生版可用'));
  },

  listAgentThreads(): Promise<AgentThreadSummary[]> {
    if (isTauriRuntime()) return invoke<AgentThreadSummary[]>('list_agent_threads');
    try {
      const raw = localStorage.getItem('kerno:webAgentThreads');
      const map = raw ? (JSON.parse(raw) as Record<string, AgentThreadDetail>) : {};
      return Promise.resolve(
        Object.values(map)
          .map((d) => d.thread)
          .sort((a, b) => b.updated_at - a.updated_at),
      );
    } catch {
      return Promise.resolve([]);
    }
  },

  loadAgentThread(threadId: string): Promise<AgentThreadDetail | null> {
    if (isTauriRuntime()) return invoke<AgentThreadDetail | null>('load_agent_thread', { threadId });
    try {
      const raw = localStorage.getItem('kerno:webAgentThreads');
      const map = raw ? (JSON.parse(raw) as Record<string, AgentThreadDetail>) : {};
      return Promise.resolve(map[threadId] ?? null);
    } catch {
      return Promise.resolve(null);
    }
  },

  saveAgentThreadSnapshot(thread: AgentThreadSummary, runs: AgentRunRecord[]): Promise<void> {
    if (isTauriRuntime()) {
      return invoke<void>('save_agent_thread_snapshot', { thread, runs });
    }
    try {
      const raw = localStorage.getItem('kerno:webAgentThreads');
      const map = raw ? (JSON.parse(raw) as Record<string, AgentThreadDetail>) : {};
      map[thread.id] = { thread, runs };
      localStorage.setItem('kerno:webAgentThreads', JSON.stringify(map));
    } catch {}
    return Promise.resolve();
  },

  deleteAgentThread(threadId: string): Promise<void> {
    if (isTauriRuntime()) return invoke<void>('delete_agent_thread', { threadId });
    try {
      const raw = localStorage.getItem('kerno:webAgentThreads');
      const map = raw ? (JSON.parse(raw) as Record<string, AgentThreadDetail>) : {};
      delete map[threadId];
      localStorage.setItem('kerno:webAgentThreads', JSON.stringify(map));
    } catch {}
    return Promise.resolve();
  },
};
