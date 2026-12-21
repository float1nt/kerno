# 个人本地版 Notion（Local-First）完整技术架构与 MVP 设计方案

> **核心设计原则：** 把“写入真源”做薄，把“查询索引”前置，绝不为了洁癖在 SQLite 里硬扛动态 JSON 全表扫描。用极克制的本地单机复杂度，换取 Notion 90% 的核心体验（万物皆 Block + 数据与视图解耦 + 毫秒级全文检索 + Markdown/JSON 导出逃生舱）。

---

## 一、SQLite 启动与性能基准配置

在客户端/本地引擎打开 SQLite 数据库文件时，固定初始化以下 `PRAGMA` 参数：

```sql
-- 数据库文件级（首次建库执行一次，持久化在 DB 头中）
PRAGMA journal_mode = WAL;      -- 开启 WAL 模式，读写并发，防止后台索引阻塞前台打字

-- 连接级（每个新建连接必须在 after_connect 钩子中执行）
PRAGMA foreign_keys = ON;       -- 强制开启外键约束，保障级联删除完整性
PRAGMA synchronous  = NORMAL;   -- WAL 模式下兼顾数据安全与写入性能
PRAGMA temp_store   = MEMORY;   -- 临时表与排序操作走内存
PRAGMA busy_timeout = 5000;     -- 防止偶发并发写入瞬间抛出 SQLITE_BUSY
PRAGMA cache_size   = -64000;   -- 分配 64MB 内存页缓存，桌面端热查询几乎零磁盘 IO
```

---

## 二、核心 SQLite 表结构设计（DDL）

整套系统仅需 **7 张表**（5 张核心业务表 + 1 张 FTS5 虚表 + 1 张操作日志表 + 1 张本地元数据表），即可支撑 Block 块树、多视图数据库、跨表关联（Relation）、双向链接（Backlinks）、全库中英文混合检索、回收站与未来无中心多端同步。

### 关键架构决策
1. **显式整型主键 `blocks.seq` 驱动 FTS5**：作为稳定 `rowid` 专供 `blocks_fts` 关联（免疫 `VACUUM` 重排），业务外键全部引用带 `UNIQUE` 约束的 UUIDv7 `id`，确保每次打字更新 FTS5 均为 $O(\log N)$ 而非全表扫。
2. **`page_id` 内容加载边界**：`page` 和 `database` 是加载边界节点。子 Page 块自身的 `page_id` 指向父 Page（渲染子页入口），但子 Page 内部正文块的 `page_id` 指向子 Page 自己。打开任意页面 P 只需单条 `WHERE (id = :pid OR page_id = :pid) AND deleted_at IS NULL`，彻底杜绝嵌套子页和万行数据库引发的 OOM。
3. **`trashed_by` 软删除隔离**：软删除时记录触发本次删除的根块 ID，并同步移出 `blocks_fts`；恢复时仅恢复 `trashed_by = id` 的节点并重建 FTS5，避免误复活历史已删块。
4. **`property_values` 作为属性值唯一真源（SSOT）**：不在 `blocks.content` 中双写属性值；单元格清空时物理 `DELETE`（保证稀疏存储语义，`IsEmpty` 恒等于 `NOT EXISTS`）；单日日期写入时令 `val_date_end = val_num`，消除查询期 `COALESCE`。

### 完整 DDL

```sql
-- 1. 统一块树表
CREATE TABLE blocks (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    id          TEXT NOT NULL UNIQUE,
    parent_id   TEXT REFERENCES blocks(id) ON DELETE CASCADE,
    page_id     TEXT NOT NULL,
    type        TEXT NOT NULL,
    rank        TEXT NOT NULL,
    content     TEXT NOT NULL DEFAULT '{}',
    plain_text  TEXT NOT NULL DEFAULT '',
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    hlc         TEXT NOT NULL,
    deleted_at  INTEGER,
    trashed_by  TEXT
);

CREATE INDEX idx_blocks_page   ON blocks(page_id, parent_id, rank) WHERE deleted_at IS NULL;
CREATE INDEX idx_blocks_parent ON blocks(parent_id, rank)          WHERE deleted_at IS NULL;
CREATE INDEX idx_blocks_nav    ON blocks(parent_id, rank)
    WHERE type IN ('page', 'database') AND deleted_at IS NULL;
CREATE INDEX idx_blocks_trash  ON blocks(trashed_by)               WHERE deleted_at IS NOT NULL;

-- 2. 数据库列定义（Schema）
CREATE TABLE property_defs (
    id          TEXT PRIMARY KEY,
    db_id       TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    prop_type   TEXT NOT NULL CHECK (prop_type IN (
        'text', 'number', 'select', 'multi_select',
        'date', 'checkbox', 'url', 'relation', 'rollup', 'formula'
    )),
    config      TEXT NOT NULL DEFAULT '{}',
    rank        TEXT NOT NULL,
    updated_at  INTEGER NOT NULL,
    hlc         TEXT NOT NULL
);
CREATE INDEX idx_prop_defs_db ON property_defs(db_id, rank);

-- 3. 多视图配置（数据与视图投影分离）
CREATE TABLE database_views (
    id          TEXT PRIMARY KEY,
    db_id       TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    view_type   TEXT NOT NULL CHECK (view_type IN (
        'table', 'board', 'calendar', 'timeline', 'gallery', 'list'
    )),
    config      TEXT NOT NULL DEFAULT '{}',
    rank        TEXT NOT NULL,
    updated_at  INTEGER NOT NULL,
    hlc         TEXT NOT NULL
);
CREATE INDEX idx_db_views_db ON database_views(db_id, rank);

-- 4. 类型化属性值表（SSOT）
CREATE TABLE property_values (
    block_id     TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    db_id        TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    prop_id      TEXT NOT NULL REFERENCES property_defs(id) ON DELETE CASCADE,
    item_key     TEXT NOT NULL DEFAULT '',
    val_text     TEXT,
    val_num      REAL,
    val_date_end REAL,
    hlc          TEXT NOT NULL,
    PRIMARY KEY (block_id, prop_id, item_key)
);

CREATE INDEX idx_pv_text ON property_values(db_id, prop_id, val_text, block_id);
CREATE INDEX idx_pv_num  ON property_values(db_id, prop_id, val_num, val_date_end, block_id);

-- 5. 跨表关联与双向链接图谱表
CREATE TABLE block_links (
    source_id   TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    target_id   TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    link_type   TEXT NOT NULL CHECK (link_type IN ('mention', 'relation', 'synced')),
    prop_id     TEXT NOT NULL DEFAULT '',
    rank        TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (source_id, target_id, link_type, prop_id)
);

CREATE INDEX idx_links_target     ON block_links(target_id, link_type);
CREATE INDEX idx_links_rel_source ON block_links(source_id, prop_id, rank)
    WHERE link_type = 'relation';

-- 6. 全文检索虚表（rowid = blocks.seq；CJK 字符写入前插空格，配合 unicode61 零扩展支持 1~2 字中文与英文）
CREATE VIRTUAL TABLE blocks_fts USING fts5(
    tokenized_text,
    tokenize = 'unicode61 remove_diacritics 2'
);

-- 7. 操作日志表（本地事务 Undo + 未来 WebDAV/S3 按设备分片同步）
CREATE TABLE op_log (
    seq             INTEGER PRIMARY KEY AUTOINCREMENT,
    op_id           TEXT NOT NULL UNIQUE,
    tx_id           TEXT NOT NULL,
    hlc             TEXT NOT NULL,
    device_id       TEXT NOT NULL,
    entity_type     TEXT NOT NULL,
    entity_id       TEXT NOT NULL,
    op_type         TEXT NOT NULL,
    payload         TEXT NOT NULL,
    inverse_payload TEXT,
    synced_at       INTEGER
);

CREATE INDEX idx_oplog_unsynced ON op_log(seq) WHERE synced_at IS NULL;
CREATE INDEX idx_oplog_tx       ON op_log(tx_id, seq);

-- 8. 本地元数据表
CREATE TABLE local_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
```

---

## 三、统一事务写入引擎（Mutation Engine）

所有状态修改经由唯一写入口 `apply_ops(ops[], record_undo)` 在单个 SQLite 事务内原子完成：

1. **HLC 混合逻辑时钟**：格式 `{unix_ms:013}-{counter:04}-{device_id}`，字典序严格等价于全序，为阶段三 WebDAV/S3 按设备分片 Append-Only 同步预留地基。
2. **原子操作集（`MutationOp`）**：
   * `upsert_block`：写入/更新块（`ON CONFLICT(id) DO UPDATE` 同时清除 `deleted_at = NULL, trashed_by = NULL` 以支撑 `Cmd+Z` 复活），按 `seq` 增量更新 `blocks_fts`，并同步 `mention` 类型双链。
   * `move_block`：修改 `parent_id` 与 `rank`；若跨页面移动，执行带边界停止条件（`WHERE s.type NOT IN ('page', 'database')`）的递归 CTE 修正子树 `page_id`。
   * `soft_delete_block`：递归标记当前未删除子树的 `deleted_at` 与 `trashed_by`，并同步从 `blocks_fts` 删除对应 `rowid`。
   * `restore_block`：精准恢复 `trashed_by = id` 的节点并重建 `blocks_fts`。
   * `set_property_value`：先 `DELETE` 再按类型 `INSERT`（空值直接留空遵守稀疏原则；单日日期自动补齐 `val_date_end = val_num`）。
   * `set_relation_links` / `upsert_property_def` / `upsert_view` / `delete_property_def` / `delete_view`。
3. **CJK 分词预处理**：对 CJK 字符前后插入空格，保留英文单词与数字连续，配合 `unicode61` 分词器零外部依赖实现 1~2 字中文及中英混排搜索。

---

## 四、多视图数据库查询引擎（Filter/Sort AST → 参数化 SQL）

采用**两阶段查询（ID 定位 → 批量水合）**架构：

### 1. 第一阶段：Filter/Sort AST 编译（防注入 + 索引命中）
* 编译前加载 `db_id` 对应的 `property_defs` 作为列 ID 与列类型白名单，自动忽略已删列残余条件。
* 所有用户输入值全部使用 `?` 绑定参数，`LIKE` 特殊字符统一 `ESCAPE '\'` 转义。
* **Filter 编译要点**：
  * `Eq` / `Between` / `Gt..Lte` → `EXISTS (SELECT 1 FROM property_values pv WHERE pv.db_id = ? AND pv.prop_id = ? AND ... AND pv.block_id = b.id)`。
  * `IsEmpty` / `Neq` → `NOT EXISTS (...)`（与稀疏存储严格等价）。
  * `HasAll`（多选全包含）→ 展开为多个 `EXISTS` 的 `AND`，精准走 `idx_pv_text`。
  * `DateOverlap`（Calendar/Timeline）→ `pv.val_num <= ?view_end AND pv.val_date_end >= ?view_start`。
  * `RelationContains` → 查询 `block_links`。
  * 系统列 `$title` / `$created_at` / `$updated_at` → 直接过滤主表 `blocks`。
* **Sort 编译要点**：
  * 单值属性使用 `LEFT JOIN property_values sN ON sN.db_id = ? AND sN.prop_id = ? AND sN.block_id = b.id AND sN.item_key = ''`，确保命中索引且不重复行。
  * 多值属性（`multi_select`）自动降级为标量子查询 `(SELECT MIN(pv.val_text) FROM ...)`，杜绝 `LEFT JOIN` 行倍增破坏 `LIMIT` 分页。
  * 末尾固定追加 `b.rank ASC` 保证稳定序。

### 2. 第二阶段：批量水合
拿到有序 `block_ids`（最多 `limit` 条）后，在同连接上执行最多 3 条 `IN (...)` 查询组装行主体、单元格属性及 Relation 目标标题。

---

## 五、BlockNote 单实例树 Diff 与落盘机制

### 1. UI 真源边界
* 当前页编辑态以 **ProseMirror `EditorState`** 为实时 UI 真源，禁止敲字时反向 `replaceBlocks` 重置光标或打断中文 IME。
* Zustand `RecordStore` 仅管理导航目录树、页面元信息、多视图缓存、反向链接和数据库 Undo 栈。

### 2. 树 Diff 核心算法
1. **ID 去重兜底**：检测复制粘贴导致的重复 Block ID，立即原地生成新的 UUIDv7。
2. **同级 LCS 锚定 + Fractional Indexing**：对同一父节点下存活的新旧子块序列求最长公共子序列（LCS），锚点块保留原 `rank`，仅对移动和新增区间调用 `generateNKeysBetween` 计算新 `rank`，保证拖拽 1 行永远只写 1 行 SQL。
3. **三阶段拓扑排序**：
   * **Phase 1（Create）**：前序 DFS 发射 `upsert_block`（父先于子，满足外键约束）；若命中会话内最近删除的容器块（`page`/`database`），改为 `restore_block` + `move_block` 无损复活子页全部正文。
   * **Phase 2（Update & Move）**：在删除任何旧父块前先更新所有存活块的内容与 `parent_id`/`rank`，彻底避免先删父块导致被移出子块遭递归误删。
   * **Phase 3（SoftDelete）**：仅对顶层消失节点发射 `soft_delete_block`。
4. **单飞队列（Single-Flight Persistence）**：150ms 防抖 + 1000ms `maxWait` 兜底；同一时刻最多 1 个在途写请求，仅在提交成功后推进 `Baseline` 快照；切页、搜索、导出和窗口关闭前强制 `flush()`，确保零丢字。

### 3. 容器边界 Custom Blocks
* `subPage`（`type = 'page'`）、`inlineDatabase`（`type = 'database'`）、`linkedView`（`type = 'linked_view'`）统一作为 `content: "none"` 原子块挂载，在数据库视图容器外层拦截键盘与粘贴事件冒泡，防止单元格按键穿透误删外层块。

---

## 六、分阶段实施路线

* **阶段一（MVP — 极速本地块笔记 + 逃生舱）**：
  * 落地完整 DDL、Mutation Engine（`apply_ops` + HLC + `op_log` + FTS5 CJK 分词）、Query Engine（含 Filter/Sort 编译器骨架与全文搜索）；
  * 实现左侧页面目录树（嵌套子页面 + 回收站恢复）、单实例 BlockNote 富文本编辑 + LCS 树 Diff + Single-Flight 落盘、`Cmd+K` 毫秒级全文搜索、双向链接（Backlinks）面板、以及一键导出 Markdown / JSON 备份。
* **阶段二（核心多视图数据库）**：
  * 基于已就绪的 `property_defs` / `property_values` / `database_views` 与 Filter/Sort 编译器，上线 **Table** 与 **Board** 视图及页内 `inlineDatabase` / `linkedView` 嵌入。
* **阶段三（图谱扩展与多端同步）**：
  * 扩展 Calendar / Timeline 视图、Relation / Rollup / Formula 求值，基于 `op_log` + HLC 接入 WebDAV / S3 按设备分片同步，并补充 `assets/` 离线垃圾回收。
