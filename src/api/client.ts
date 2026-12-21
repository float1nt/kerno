import type {
  ApplyOpsResult,
  BoardQueryResult,
  BoardQuerySpec,
  DatabaseRowOption,
  MarkdownExportResult,
  MarkdownImportAsset,
  MarkdownImportFile,
  MarkdownImportResult,
  MutationOp,
  NavItem,
  PageBundle,
  SearchHit,
  TrashItem,
  ViewQueryResult,
  ViewQuerySpec,
} from '../../shared/types';

/**
 * 抽象后端 Transport 接口：
 * 当前 MVP 走本地 Node SQLite HTTP RPC（/api），
 * 未来打包为 Tauri v2 桌面端时只需将此文件内 fetch 替换为 invoke()，上层代码零改动。
 */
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
    return requestJson<NavItem[]>('/api/nav');
  },

  loadPage(pageId: string): Promise<PageBundle> {
    return requestJson<PageBundle>(`/api/pages/${encodeURIComponent(pageId)}`);
  },

  applyOps(ops: MutationOp[], recordUndo = true): Promise<ApplyOpsResult> {
    return requestJson<ApplyOpsResult>('/api/ops', {
      method: 'POST',
      body: JSON.stringify({ ops, recordUndo }),
    });
  },

  undoTx(txId: string): Promise<ApplyOpsResult> {
    return requestJson<ApplyOpsResult>('/api/undo', {
      method: 'POST',
      body: JSON.stringify({ tx_id: txId }),
    });
  },

  queryDatabaseView(spec: ViewQuerySpec): Promise<ViewQueryResult> {
    return requestJson<ViewQueryResult>('/api/database/query', {
      method: 'POST',
      body: JSON.stringify(spec),
    });
  },

  queryBoardView(spec: BoardQuerySpec): Promise<BoardQueryResult> {
    return requestJson<BoardQueryResult>('/api/database/board', {
      method: 'POST',
      body: JSON.stringify(spec),
    });
  },

  getDatabaseRowOptions(dbId: string, query = '', limit = 50): Promise<DatabaseRowOption[]> {
    return requestJson<DatabaseRowOption[]>(
      `/api/database/${encodeURIComponent(dbId)}/options?q=${encodeURIComponent(query)}&limit=${limit}`,
    );
  },

  searchBlocks(query: string, limit = 30): Promise<SearchHit[]> {
    return requestJson<SearchHit[]>(
      `/api/search?q=${encodeURIComponent(query)}&limit=${limit}`,
    );
  },

  getTrash(): Promise<TrashItem[]> {
    return requestJson<TrashItem[]>('/api/trash');
  },

  exportWorkspace(): Promise<{
    exported_at: string;
    markdown_files: Array<{ filename: string; page_id: string; markdown: string }>;
    json_backup: unknown;
  }> {
    return requestJson('/api/export');
  },

  exportMarkdownDirectory(): Promise<MarkdownExportResult> {
    return requestJson<MarkdownExportResult>('/api/export/markdown', {
      method: 'POST',
    });
  },

  importMarkdownFiles(
    files: MarkdownImportFile[],
    assets: MarkdownImportAsset[] = [],
  ): Promise<MarkdownImportResult> {
    return requestJson<MarkdownImportResult>('/api/import/markdown', {
      method: 'POST',
      body: JSON.stringify({ files, assets }),
    });
  },

  async uploadAsset(file: File): Promise<{ url: string; hash: string; size: number }> {
    const ext = file.name.split('.').pop() || 'bin';
    const res = await fetch(`/api/assets?ext=${encodeURIComponent(ext)}`, {
      method: 'POST',
      body: await file.arrayBuffer(),
    });
    if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
    return res.json();
  },
};
