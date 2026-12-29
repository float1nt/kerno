use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlockRow {
    pub seq: i64,
    pub id: String,
    pub parent_id: Option<String>,
    pub page_id: String,
    #[serde(rename = "type")]
    pub block_type: String,
    pub rank: String,
    pub content: Value,
    pub plain_text: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub hlc: String,
    pub deleted_at: Option<i64>,
    pub trashed_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SelectOption {
    pub id: String,
    pub label: String,
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PropertyDef {
    pub id: String,
    pub db_id: String,
    pub name: String,
    pub prop_type: String,
    pub config: Value,
    pub rank: String,
    pub updated_at: i64,
    pub hlc: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DatabaseView {
    pub id: String,
    pub db_id: String,
    pub name: String,
    pub view_type: String,
    pub config: Value,
    pub rank: String,
    pub updated_at: i64,
    pub hlc: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DateInput {
    pub start_ms: f64,
    #[serde(default)]
    pub end_ms: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", content = "val", rename_all = "snake_case")]
pub enum PropertyValueInput {
    Empty,
    Text(String),
    Number(f64),
    Checkbox(bool),
    Date(DateInput),
    MultiSelect(Vec<String>),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelationTargetInput {
    pub target_id: String,
    pub rank: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum MutationOp {
    UpsertBlock {
        id: String,
        parent_id: Option<String>,
        page_id: String,
        #[serde(rename = "type")]
        block_type: String,
        rank: String,
        content: Value,
        plain_text: String,
        #[serde(default)]
        mentions: Vec<String>,
    },
    MoveBlock {
        id: String,
        new_parent_id: Option<String>,
        new_page_id: String,
        new_rank: String,
    },
    SoftDeleteBlock {
        id: String,
    },
    RestoreBlock {
        id: String,
    },
    SetPropertyValue {
        block_id: String,
        db_id: String,
        prop_id: String,
        value: PropertyValueInput,
    },
    SetRelationLinks {
        source_id: String,
        prop_id: String,
        targets: Vec<RelationTargetInput>,
    },
    UpsertPropertyDef {
        id: String,
        db_id: String,
        name: String,
        prop_type: String,
        config: Value,
        rank: String,
    },
    DeletePropertyDef {
        id: String,
    },
    UpsertView {
        id: String,
        db_id: String,
        name: String,
        view_type: String,
        config: Value,
        rank: String,
    },
    DeleteView {
        id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplyOpsResult {
    pub tx_id: String,
    pub hlc: String,
    pub affected_block_ids: Vec<String>,
}

// ============================================================
// Filter & Sort AST
// ============================================================

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LogicalOp {
    And,
    Or,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FilterOp {
    Eq,
    Neq,
    Contains,
    NotContains,
    Gt,
    Gte,
    Lt,
    Lte,
    Between,
    DateOverlap,
    HasAny,
    HasAll,
    NotIn,
    RelationContains,
    IsEmpty,
    IsNotEmpty,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum FilterValue {
    Bool(bool),
    Number(f64),
    Text(String),
    Range { start: f64, end: f64 },
    List(Vec<String>),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FilterRule {
    pub prop_id: String,
    pub op: FilterOp,
    #[serde(default)]
    pub value: Option<FilterValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FilterNode {
    Group {
        op: LogicalOp,
        children: Vec<FilterNode>,
    },
    Rule {
        rule: FilterRule,
    },
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SortDir {
    Asc,
    Desc,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SortRule {
    pub prop_id: String,
    pub dir: SortDir,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ViewQuerySpec {
    pub db_id: String,
    #[serde(default)]
    pub filter: Option<FilterNode>,
    #[serde(default)]
    pub sorts: Vec<SortRule>,
    pub limit: usize,
    pub offset: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelationChip {
    pub target_id: String,
    pub target_title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HydratedCellValue {
    pub prop_id: String,
    pub text: Option<String>,
    pub num: Option<f64>,
    pub date_end: Option<f64>,
    pub multi: Vec<String>,
    pub relations: Vec<RelationChip>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HydratedRow {
    pub block: BlockRow,
    pub properties: HashMap<String, HydratedCellValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ViewQueryResult {
    pub db: BlockRow,
    pub property_defs: Vec<PropertyDef>,
    pub views: Vec<DatabaseView>,
    pub rows: Vec<HydratedRow>,
    pub total: i64,
    pub query_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BoardQuerySpec {
    pub db_id: String,
    pub group_prop_id: String,
    #[serde(default)]
    pub filter: Option<FilterNode>,
    #[serde(default)]
    pub sorts: Vec<SortRule>,
    #[serde(default)]
    pub per_column_limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BoardColumnResult {
    pub option_id: Option<String>,
    pub label: String,
    pub color: String,
    pub total: i64,
    pub rows: Vec<HydratedRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BoardQueryResult {
    pub db: BlockRow,
    pub property_defs: Vec<PropertyDef>,
    pub views: Vec<DatabaseView>,
    pub group_prop_id: String,
    pub columns: Vec<BoardColumnResult>,
    pub query_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DatabaseRowOption {
    pub id: String,
    pub title: String,
    pub icon: String,
}

// ============================================================
// Navigation / Page / Search / Trash / IO / Workspace
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NavItem {
    pub id: String,
    pub parent_id: Option<String>,
    pub page_id: String,
    pub nav_parent_id: Option<String>,
    #[serde(rename = "type")]
    pub item_type: String,
    pub rank: String,
    pub title: String,
    pub icon: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BacklinkItem {
    pub source_id: String,
    pub source_page_id: String,
    pub source_page_title: String,
    pub source_page_icon: String,
    pub snippet: String,
    pub link_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParentDbInfo {
    pub id: String,
    pub title: String,
    pub icon: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PageBundle {
    pub page: BlockRow,
    pub blocks: Vec<BlockRow>,
    pub backlinks: Vec<BacklinkItem>,
    pub parent_db: Option<ParentDbInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchHit {
    pub block_id: String,
    pub page_id: String,
    pub page_title: String,
    pub page_icon: String,
    pub block_type: String,
    pub snippet: String,
    pub score: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrashItem {
    pub id: String,
    #[serde(rename = "type")]
    pub item_type: String,
    pub title: String,
    pub icon: String,
    pub deleted_at: i64,
    pub descendant_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MarkdownExportResult {
    pub export_dir: String,
    pub exported_at: String,
    pub page_count: usize,
    pub database_count: usize,
    pub asset_count: usize,
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MarkdownImportFile {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MarkdownImportAsset {
    pub path: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MarkdownImportResult {
    pub imported_pages: usize,
    pub imported_blocks: usize,
    pub imported_assets: usize,
    pub resolved_mentions: usize,
    pub root_page_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceInfo {
    pub runtime: String,
    pub db_path: String,
    pub db_size_bytes: u64,
    pub assets_dir: String,
    pub asset_count: usize,
    pub asset_bytes: u64,
    pub device_id: String,
    pub block_count: i64,
    pub page_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GcAssetsResult {
    pub scanned: usize,
    pub deleted_count: usize,
    pub freed_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UploadAssetResult {
    pub url: String,
    pub hash: String,
    pub size: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CliInfo {
    pub executable_path: String,
    pub data_dir: String,
    pub db_path: String,
    pub is_dev_mode: bool,
    pub install_cmd: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExternalChangePayload {
    pub max_seq: i64,
    pub full_reload: bool,
    pub affected_page_ids: Vec<String>,
    pub affected_db_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentModelOption {
    pub id: String,
    pub label: String,
    pub is_default: bool,
    #[serde(default)]
    pub efforts: Vec<String>,
    #[serde(default)]
    pub default_effort: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentProviderInfo {
    pub id: String,
    pub name: String,
    pub protocol: String, // "acp" | "native_jsonl" | "custom"
    pub installed: bool,
    pub binary_path: Option<String>,
    pub auth_state: String, // "ready" | "needs_auth" | "unknown" | "missing"
    pub auth_hint: Option<String>,
    pub default_model: Option<String>,
    pub models: Vec<AgentModelOption>,
    pub supports_resume: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentProbeResult {
    pub provider: String,
    pub ok: bool,
    pub auth_required: bool,
    pub protocol: String,
    pub latency_ms: u64,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentApiKeyStatus {
    pub provider: String,
    pub env_var: String,
    pub base_url_env_var: Option<String>,
    pub configured: bool,
    pub masked_key: Option<String>,
    pub base_url: Option<String>,
    pub source: String, // "kerno" | "env" | "dotenv" | "none"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentContextRef {
    pub id: String,
    pub title: String,
    pub item_type: String, // "page" | "database"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentRunRequest {
    pub run_id: Option<String>,
    pub provider: String,
    pub custom_command: Option<String>,
    pub prompt: String,
    pub mode: String, // "edit" | "readonly"
    pub session_id: Option<String>,
    pub page_id: Option<String>,
    pub db_id: Option<String>,
    pub page_title: Option<String>,
    pub selected_text: Option<String>,
    pub working_dir: Option<String>,
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub extra_contexts: Vec<AgentContextRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentAffectedItem {
    pub id: String,
    pub title: String,
    pub icon: String,
    pub item_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentChangeDiff {
    pub container_id: String,
    pub container_title: String,
    pub kind: String, // "added" | "updated" | "deleted" | "property"
    pub label: String,
    pub before: Option<String>,
    pub after: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentRunChanges {
    pub tx_ids: Vec<String>,
    pub op_count: usize,
    pub affected_items: Vec<AgentAffectedItem>,
    #[serde(default)]
    pub diffs: Vec<AgentChangeDiff>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentStreamEvent {
    pub run_id: String,
    pub kind: String, // "started" | "session" | "text" | "tool" | "error" | "stderr" | "finished"
    pub text: Option<String>,
    pub tool: Option<String>,
    pub session_id: Option<String>,
    pub exit_code: Option<i32>,
    pub cancelled: Option<bool>,
    pub has_error: Option<bool>,
    pub changes: Option<AgentRunChanges>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UndoAgentRunResult {
    pub undone_tx_count: usize,
    pub reverted_ops: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InsertDraftResult {
    pub tx_id: String,
    pub block_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentThreadSummary {
    pub id: String,
    pub title: String,
    pub provider: String,
    pub model: String,
    pub effort: String,
    pub session_id: Option<String>,
    pub target_id: Option<String>,
    pub target_type: String,
    pub target_title: String,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub run_count: usize,
    #[serde(default)]
    pub last_preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentRunRecord {
    pub id: String,
    pub provider: String,
    pub provider_label: String,
    pub model_label: String,
    pub mode: String,
    pub prompt: String,
    pub target_id: Option<String>,
    pub target_type: String,
    pub target_title: String,
    pub selected_text: Option<String>,
    pub status: String,
    pub text: String,
    #[serde(default)]
    pub tools: Vec<String>,
    #[serde(default)]
    pub errors: Vec<String>,
    #[serde(default)]
    pub stderr_lines: Vec<String>,
    pub changes: Option<AgentRunChanges>,
    #[serde(default)]
    pub undone: bool,
    #[serde(default)]
    pub inserted: bool,
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentThreadDetail {
    pub thread: AgentThreadSummary,
    pub runs: Vec<AgentRunRecord>,
}
