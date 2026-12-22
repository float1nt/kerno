---
name: kerno
description: 使用原生 kerno CLI 读写、检索与整理用户的本地 Kerno（Local-First Notion）知识库与多视图数据库。当用户提到 Kerno、本地笔记/知识库、任务/项目数据库、查询/新建/追加/更新页面或记录、或需要从本地笔记中整理总结时触发。
---

# Kerno CLI 使用指南

Kerno 是基于 Rust + SQLite WAL + CJK FTS5 的本地优先知识库与数据库。本技能通过原生 `kerno` CLI 与其交互（冷启动 < 5ms，无需打开 GUI 窗口；若 `Kerno.app` 正开着，写入会自动实时刷新桌面端）。

## 硬性铁律

1. **严禁直接用 `sqlite3` 写入 `workspace.db`**：绕过 `kerno` 会破坏 CJK FTS5 分词索引、`block_links` 双向链接、`op_log` 撤销日志与跨进程 HLC 时钟。
2. **优先 `--json` 配合管道/脚本批处理**：需要对多条数据库记录统计、聚合、批量修改时，用 `kerno ... --json` 搭配 `jq` 或 Python 一次性编排，不要逐条空转。
3. **优先 `page append`，慎用 `page update`**：往已有页面补充内容时优先 `kerno page append`；仅在用户明确要求重写整页正文时才用 `kerno page update`（内置拓扑保护，不会删子页面与内嵌数据库）。
4. **记录 `tx_id` 随时可回滚**：每个写命令都会输出 `tx_id`，出错时立即 `kerno undo <tx_id>` 原子撤销。
5. **先确认工作区路径**：若提示未找到页面/库，运行 `kerno info` 检查 `db_path`（生产默认 `~/Library/Application Support/com.kerno.workspace`，可用 `--data-dir` 或 `KERNO_DATA_DIR` 切换）。

## 常用命令速查

全局参数（可放在子命令前或后）：`--json`、`--data-dir <PATH>`、`--read-only`、`--init`

### 1. 探索与检索
```bash
kerno info --json                                    # 查看当前 db_path 与统计
kerno tree                                           # 查看页面/子页面/数据库目录树
kerno tree --json                                    # 机器可读导航树
kerno search "架构设计" --limit 20 --json            # CJK Bigram FTS5 全文检索（支持 --type all|page|database|block）
```

### 2. 页面读写（原生 Markdown + `[[双链]]`）
```bash
kerno page get <page_id>                             # 读取 Markdown 正文、Frontmatter、反链与行属性
kerno page get <page_id> --json                      # JSON（含 markdown/children/backlinks/properties）

# 创建页面（支持 --body / --file / --stdin；支持 [[页面名]] 自动建双向链接）
cat <<'EOF' | kerno page create --title "周报 2026-W52" --icon "📝" --stdin --json
## 本周进展
- [x] 完成 Kerno CLI
- 关联 [[欢迎使用 Kerno]]
EOF

# 在父页面下建子页面
kerno page create --title "会议纪要" --parent <parent_page_id> --body "- 讨论要点" --json

# 安全追加内容到末尾（不触碰已有块与子页面）
kerno page append <page_id> --body "- [ ] 新增待办" --json

# 修改标题/图标或替换正文（自动保护并提升所有子页面/内嵌数据库）
kerno page update <page_id> --title "新标题" --stdin --json < updated.md
```

### 3. 结构化数据库（按字段名 / 选项标签 / UTC 日期）
```bash
kerno db schema <db_id>                              # 先看字段名、类型、select 合法选项与视图列表

# 查询（支持继承 --view，并与多个 --where AND 叠加；支持内置 $title / $created_at / $updated_at）
kerno db query <db_id> --where "状态=进行中" --where "截止日期>=2026-12-01" --sort "截止日期:asc" --json
kerno db query <db_id> --view "表格视图" --where "$title~重构" --limit 50 --json

# 新增记录（--set 支持字段名/选项标签/YYYY-MM-DD/区间 YYYY-MM-DD..YYYY-MM-DD/逗号分隔多选）
kerno db add <db_id> --title "实现缓存层" \
  --set "状态=进行中" --set "优先级=1" --set "标签=工作" --set "截止日期=2026-12-31" --json

# 复杂属性可用 --props-json（可同时通过 --stdin 写入该行页面的正文）
kerno db add <db_id> --title "需求评审" \
  --props-json '{"状态":"待办","标签":["工作","重要"],"截止日期":"2026-12-28"}' --json

# 局部更新记录（--unset 清空指定字段）
kerno db update <row_id> --set "状态=已完成" --unset "备注" --json
```

### 4. 删除、回收站、撤销与导出
```bash
kerno delete <id> --json                             # 仅软删除到回收站（绝不物理销毁）
kerno trash list --json                              # 查看回收站
kerno trash restore <id> --json                      # 恢复
kerno undo <tx_id> --json                            # 按事务 ID 原子撤销任意写操作
kerno export md [--out <dir>] --json                 # 导出 Markdown + CSV 目录树
kerno export json                                    # 导出全量 JSON 备份到 stdout
```

## `--where` 操作符速查
- 比较：`=`、`!=`、`~`（包含）、`!~`（不包含）、`>=`、`<=`、`>`、`<`、` has `（多选/关联命中）
- 空值：`字段 is_empty`、`字段 is_not_empty`
- 日期：`截止日期=2026-12-22` 自动按当日 UTC 区间重叠匹配（兼容跨天日期区间）
- 若传入未知选项，CLI 会以退出码 `2` 报错并在 `stderr` 列出所有合法选项名，可直接按提示修正重试。
