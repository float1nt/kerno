// 前后端共享协议类型（与 ARCHITECTURE.md 中 Tauri/Rust IPC 协议 1:1 保持一致）

export type BlockType =
  | 'page'
  | 'database'
  | 'linked_view'
  | 'paragraph'
  | 'heading'
  | 'bulletListItem'
  | 'numberedListItem'
  | 'checkListItem'
  | 'codeBlock'
  | 'quote'
  | 'callout'
  | 'toggle'
  | 'math'
  | 'mermaid'
  | 'table'
  | 'image'
  | 'divider'
  | string;

export interface BlockRow {
  seq: number;
  id: string;
  parent_id: string | null;
  page_id: string;
  type: BlockType;
  rank: string;
  content: Record<string, unknown>;
  plain_text: string;
  created_at: number;
  updated_at: number;
  hlc: string;
  deleted_at: number | null;
  trashed_by: string | null;
}

export type PropType =
  | 'text'
  | 'number'
  | 'select'
  | 'multi_select'
  | 'date'
  | 'checkbox'
  | 'url'
  | 'relation'
  | 'rollup'
  | 'formula';

export interface SelectOption {
  id: string;
  label: string;
  color: string;
}

export interface PropertyDef {
  id: string;
  db_id: string;
  name: string;
  prop_type: PropType;
  config: {
    options?: SelectOption[];
    target_db_id?: string;
    [key: string]: unknown;
  };
  rank: string;
  updated_at: number;
  hlc: string;
}

export type ViewType = 'table' | 'board' | 'calendar' | 'timeline' | 'gallery' | 'list';

export interface DatabaseView {
  id: string;
  db_id: string;
  name: string;
  view_type: ViewType;
  config: {
    filter?: FilterNode | null;
    sorts?: SortRule[];
    group_by?: string | null;
    date_prop_id?: string | null;
    hidden_props?: string[];
    column_widths?: Record<string, number>;
    [key: string]: unknown;
  };
  rank: string;
  updated_at: number;
  hlc: string;
}

export type PropertyValueInput =
  | { kind: 'empty' }
  | { kind: 'text'; val: string }
  | { kind: 'number'; val: number }
  | { kind: 'checkbox'; val: boolean }
  | { kind: 'date'; val: { start_ms: number; end_ms?: number | null } }
  | { kind: 'multi_select'; val: string[] };

export type MutationOp =
  | {
      op: 'upsert_block';
      id: string;
      parent_id: string | null;
      page_id: string;
      type: BlockType;
      rank: string;
      content: Record<string, unknown>;
      plain_text: string;
      mentions: string[];
    }
  | {
      op: 'move_block';
      id: string;
      new_parent_id: string | null;
      new_page_id: string;
      new_rank: string;
    }
  | { op: 'soft_delete_block'; id: string }
  | { op: 'restore_block'; id: string }
  | {
      op: 'set_property_value';
      block_id: string;
      db_id: string;
      prop_id: string;
      value: PropertyValueInput;
    }
  | {
      op: 'set_relation_links';
      source_id: string;
      prop_id: string;
      targets: Array<{ target_id: string; rank: string }>;
    }
  | {
      op: 'upsert_property_def';
      id: string;
      db_id: string;
      name: string;
      prop_type: PropType;
      config: Record<string, unknown>;
      rank: string;
    }
  | { op: 'delete_property_def'; id: string }
  | {
      op: 'upsert_view';
      id: string;
      db_id: string;
      name: string;
      view_type: ViewType;
      config: Record<string, unknown>;
      rank: string;
    }
  | { op: 'delete_view'; id: string };

export interface ApplyOpsResult {
  tx_id: string;
  hlc: string;
  affected_block_ids: string[];
}

// ============================================================
// Filter & Sort AST
// ============================================================

export type LogicalOp = 'and' | 'or';

export type FilterOp =
  | 'eq'
  | 'neq'
  | 'contains'
  | 'not_contains'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'between'
  | 'date_overlap'
  | 'has_any'
  | 'has_all'
  | 'not_in'
  | 'relation_contains'
  | 'is_empty'
  | 'is_not_empty';

export type FilterValue =
  | string
  | number
  | boolean
  | { start: number; end: number }
  | string[];

export interface FilterRule {
  prop_id: string; // '$title' | '$created_at' | '$updated_at' | property_defs.id
  op: FilterOp;
  value?: FilterValue | null;
}

export type FilterNode =
  | { kind: 'group'; op: LogicalOp; children: FilterNode[] }
  | { kind: 'rule'; rule: FilterRule };

export type SortDir = 'asc' | 'desc';

export interface SortRule {
  prop_id: string;
  dir: SortDir;
}

export interface ViewQuerySpec {
  db_id: string;
  filter?: FilterNode | null;
  sorts: SortRule[];
  limit: number;
  offset: number;
}

export interface HydratedCellValue {
  prop_id: string;
  text: string | null;
  num: number | null;
  date_end: number | null;
  multi: string[];
  relations: Array<{ target_id: string; target_title: string }>;
}

export interface HydratedRow {
  block: BlockRow;
  properties: Record<string, HydratedCellValue>;
}

export interface ViewQueryResult {
  db: BlockRow;
  property_defs: PropertyDef[];
  views: DatabaseView[];
  rows: HydratedRow[];
  total: number;
  query_ms: number;
}

export interface BoardQuerySpec {
  db_id: string;
  group_prop_id: string;
  filter?: FilterNode | null;
  sorts: SortRule[];
  per_column_limit?: number;
}

export interface BoardColumnResult {
  option_id: string | null;
  label: string;
  color: string;
  total: number;
  rows: HydratedRow[];
}

export interface BoardQueryResult {
  db: BlockRow;
  property_defs: PropertyDef[];
  views: DatabaseView[];
  group_prop_id: string;
  columns: BoardColumnResult[];
  query_ms: number;
}

export interface DatabaseRowOption {
  id: string;
  title: string;
  icon: string;
}

// ============================================================
// Navigation / Page / Search / Trash
// ============================================================

export interface NavItem {
  id: string;
  parent_id: string | null;
  page_id: string;
  /** 侧边栏逻辑父节点：顶层页为 null，嵌套子页（含位于缩进块内）指向直接父页 page_id */
  nav_parent_id: string | null;
  type: 'page' | 'database';
  rank: string;
  title: string;
  icon: string;
  updated_at: number;
}

export interface MarkdownExportResult {
  export_dir: string;
  exported_at: string;
  page_count: number;
  database_count: number;
  asset_count: number;
  files: string[];
}

export interface MarkdownImportFile {
  /** 相对路径，例如 "知识库/架构/SQLite.md" 或 "notes.md" */
  path: string;
  content: string;
}

export interface MarkdownImportAsset {
  /** 相对路径，例如 "知识库/assets/diagram.png" */
  path: string;
  /** base64 编码内容 */
  data_base64: string;
}

export interface MarkdownImportResult {
  imported_pages: number;
  imported_blocks: number;
  imported_assets: number;
  resolved_mentions: number;
  root_page_ids: string[];
}

export interface BacklinkItem {
  source_id: string;
  source_page_id: string;
  source_page_title: string;
  source_page_icon: string;
  snippet: string;
  link_type: 'mention' | 'relation' | 'synced';
}

export interface PageBundle {
  page: BlockRow;
  blocks: BlockRow[];
  backlinks: BacklinkItem[];
  parent_db?: { id: string; title: string; icon: string } | null;
}

export interface SearchHit {
  block_id: string;
  page_id: string;
  page_title: string;
  page_icon: string;
  block_type: string;
  snippet: string;
  score: number;
}

export interface TrashItem {
  id: string;
  type: BlockType;
  title: string;
  icon: string;
  deleted_at: number;
  descendant_count: number;
}

export interface WorkspaceInfo {
  runtime: 'tauri' | 'web';
  db_path: string;
  db_size_bytes: number;
  assets_dir: string;
  asset_count: number;
  asset_bytes: number;
  device_id: string;
  block_count: number;
  page_count: number;
}

export interface CliInfo {
  executable_path: string;
  data_dir: string;
  db_path: string;
  is_dev_mode: boolean;
  install_cmd: string;
}

export interface ExternalChangePayload {
  max_seq: number;
  full_reload: boolean;
  affected_page_ids: string[];
  affected_db_ids: string[];
}

export interface GcAssetsResult {
  scanned: number;
  deleted_count: number;
  freed_bytes: number;
}

export type AgentMode = 'edit' | 'readonly';
export type AgentProtocol = 'acp' | 'native_jsonl' | 'custom';
export type AgentAuthState = 'ready' | 'needs_auth' | 'unknown' | 'missing';

export interface AgentModelOption {
  id: string;
  label: string;
  is_default: boolean;
  efforts: string[];
  default_effort: string | null;
}

export interface AgentProviderInfo {
  id: string;
  name: string;
  protocol: AgentProtocol;
  installed: boolean;
  binary_path: string | null;
  auth_state: AgentAuthState;
  auth_hint: string | null;
  default_model: string | null;
  models: AgentModelOption[];
  supports_resume: boolean;
}

export interface AgentProbeResult {
  provider: string;
  ok: boolean;
  auth_required: boolean;
  protocol: string;
  latency_ms: number;
  detail: string;
}

export interface AgentApiKeyStatus {
  provider: string;
  env_var: string;
  base_url_env_var: string | null;
  configured: boolean;
  masked_key: string | null;
  base_url: string | null;
  source: 'kerno' | 'env' | 'dotenv' | 'none';
}

export interface AgentContextRef {
  id: string;
  title: string;
  item_type: 'page' | 'database';
}

export interface AgentRunRequest {
  run_id?: string;
  provider: string;
  custom_command?: string | null;
  prompt: string;
  mode: AgentMode;
  session_id?: string | null;
  page_id?: string | null;
  db_id?: string | null;
  page_title?: string | null;
  selected_text?: string | null;
  working_dir?: string | null;
  model?: string | null;
  effort?: string | null;
  extra_contexts?: AgentContextRef[];
}

export interface AgentAffectedItem {
  id: string;
  title: string;
  icon: string;
  item_type: 'page' | 'database';
}

export interface AgentChangeDiff {
  container_id: string;
  container_title: string;
  kind: 'added' | 'updated' | 'deleted' | 'property';
  label: string;
  before?: string | null;
  after?: string | null;
}

export interface AgentRunChanges {
  tx_ids: string[];
  op_count: number;
  affected_items: AgentAffectedItem[];
  diffs?: AgentChangeDiff[];
}

export interface AgentStreamEvent {
  run_id: string;
  kind: 'started' | 'session' | 'text' | 'tool' | 'error' | 'stderr' | 'finished';
  text?: string | null;
  tool?: string | null;
  session_id?: string | null;
  exit_code?: number | null;
  cancelled?: boolean | null;
  has_error?: boolean | null;
  changes?: AgentRunChanges | null;
}

export interface UndoAgentRunResult {
  undone_tx_count: number;
  reverted_ops: number;
}

export interface InsertDraftResult {
  tx_id: string;
  block_count: number;
}

export interface AgentThreadSummary {
  id: string;
  title: string;
  provider: string;
  model: string;
  effort: string;
  session_id: string | null;
  target_id: string | null;
  target_type: 'page' | 'database';
  target_title: string;
  created_at: number;
  updated_at: number;
  run_count: number;
  last_preview: string;
}

export interface AgentRunRecord {
  id: string;
  provider: string;
  provider_label: string;
  model_label: string;
  mode: AgentMode;
  prompt: string;
  target_id: string | null;
  target_type: 'page' | 'database';
  target_title: string;
  selected_text?: string | null;
  status: 'running' | 'done' | 'cancelled' | 'error';
  text: string;
  tools: string[];
  errors: string[];
  stderr_lines: string[];
  changes: AgentRunChanges | null;
  undone: boolean;
  inserted: boolean;
  exit_code?: number | null;
  created_at: number;
  updated_at: number;
}

export interface AgentThreadDetail {
  thread: AgentThreadSummary;
  runs: AgentRunRecord[];
}
