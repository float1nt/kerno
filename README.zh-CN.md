<div align="center">
  <img src="./public/kerno-icon.svg" alt="Kerno Icon" width="96" height="96" />
  <h1>Kerno</h1>
  <p><strong>基于 Rust、Tauri v2、SQLite WAL 与原生 CLI 的本地优先知识库与多视图数据库</strong></p>
  <p>
    <a href="./README.md">English</a> ·
    <a href="./README.zh-CN.md"><strong>简体中文</strong></a> ·
    <a href="./ARCHITECTURE.md">架构设计</a> ·
    <a href="./skills/kerno/SKILL.md">AI Agent 技能文档</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Rust-1.80%2B-orange?logo=rust" alt="Rust" />
    <img src="https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri" alt="Tauri v2" />
    <img src="https://img.shields.io/badge/SQLite-WAL%20%2B%20FTS5-003B57?logo=sqlite" alt="SQLite WAL" />
    <img src="https://img.shields.io/badge/React-18%20%2B%20TypeScript-61DAFB?logo=react" alt="React 18" />
  </p>
</div>

---

## 为什么做 Kerno？

Kerno 是一款面向个人与 AI Agent 协作打造的 **Local-First（本地优先）** 知识库与结构化多视图数据库。你的全部页面、块树、数据库属性、双向链接与操作日志都保存在本地单个 SQLite 文件（`workspace.db`）和内容寻址去重的 `assets/` 目录中——零云端锁死、毫秒级本地响应、断网完全可用，并内置无头 Rust CLI 方便终端与 AI 自由编排。

## 核心特性

- **现代块编辑器**
  - 基于 BlockNote + Single-Flight 单飞同步控制器（LCS 锚定 + Fractional Indexing 分数排序），支持窗口关闭前强制落盘防丢字。
  - `/` 斜杠菜单（标题、检查清单、语法高亮代码块、原生引用块、表格、图片媒体、子页面、内嵌数据库、关联视图）。
  - `@` 页面双向链接与自动 **反向链接（Backlinks）** 汇总；支持右侧 **页面大纲（TOC）**、标准/全宽排版切换、以及 **浅色 / 暗黑** 双主题。
- **多视图关系型数据库**
  - 内置 **表格（Table）**、**看板（Board，支持跨列拖拽改状态与原子撤销）**、**日历（Calendar，严格 UTC 网格支持跨天区间）** 三种视图投影。
  - 支持 8 种字段类型：`text`、`number`、`select`、`multi_select`、`date`、`checkbox`、`url` 与跨库 `relation`。
  - 两阶段参数化 SQLite 查询编译器 + 可视化 **筛选条件构建器** 与多列排序。
  - 支持在任意文档内直接插入 **内嵌数据库** 或 **关联视图**（原生 DOM 事件隔离，拖拽与输入互不干扰）。
- **毫秒级中英文全文检索（`Cmd + K`）**
  - 基于 SQLite FTS5 + 自研 CJK Bigram 分词，1~2 个中文字或英文缩写即可毫秒命中，软删除进回收站自动剔除索引、恢复自动重建。
- **原生无头 Rust CLI + AI Agent 技能（零 MCP 上下文税）**
  - 同一份 `Kerno.app` 二进制内置无头 CLI（冷启动 < 5ms、无 GUI 弹窗、无 Dock 图标）。
  - 支持 `--json`、`--stdin` 管道灌入 Markdown、`--where` 简洁过滤表达式、`--set` / `--props-json` 按字段名与选项标签读写数据库、`--read-only` 驱动层纯只读锁定、以及按 `tx_id` 一键 `kerno undo` 原子回滚。
  - **桌面端实时联动**：`Kerno.app` 后台监听 SQLite `PRAGMA data_version`，CLI 写入后自动刷新侧边栏、数据库视图与当前页面（且严格保护编辑器内未保存草稿不被覆盖）。
- **真正的数据主权与可迁移性**
  - 支持真实 **Markdown 目录树双向导入与导出**（保留目录层级、`[[双链]]`、数据库 `.md`/`.csv` 与去重附件）及全量 JSON 备份。
  - 基于 SHA-256 的 **附件垃圾回收（GC）**，默认 7 天宽限期并自动保护回收站内引用的图片。
  - 设置页支持一键切换 **简体中文 / English** 纯净双语界面与编辑器菜单。

---

## 架构概览

```mermaid
flowchart LR
    UI["React 18 + BlockNote + Zustand<br/>(Tauri WKWebView / Web)"]
    CLI["kerno CLI (无头 Rust 命令行)<br/>JSON / stdin / AI Agent Skill"]
    Engine["kerno_lib (纯 Rust 存储与查询引擎)<br/>MutationEngine · QueryCompiler · CJK FTS5 · HLC · Markdown IO"]
    DB[("workspace.db<br/>SQLite WAL + busy_timeout=5000")]
    Assets[("assets/<br/>SHA-256 内容寻址去重附件")]

    UI <-->|"Tauri IPC / notion-asset://"| Engine
    CLI <-->|"直连 kerno_lib (独立 cli_xxx device_id)"| Engine
    Engine <-->|"BEGIN IMMEDIATE + op_log + HLC"| DB
    Engine <--> Assets
    DB -.->|"PRAGMA data_version -> kerno://external-change"| UI
```

完整的 DDL 表结构、`page_id` 边界隔离、Fractional Indexing LCS 树差异算法与两阶段 SQL 编译器设计详见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

---

## 快速开始

### 环境要求
- **Node.js** `>= 22.5`（Web 开发模式依赖原生 `node:sqlite`）与 **pnpm**
- **Rust** 工具链（`rustup` / `cargo`，用于 Tauri 桌面端与原生 CLI 编译）

### 本地开发

```bash
# 1. 安装依赖
pnpm install

# 2. 启动 Web 模式（Node SQLite 服务 + Vite 前端）
pnpm dev

# 3. 启动原生桌面开发模式（Tauri v2 + Rust 引擎 + Vite 热更新）
pnpm tauri dev
```

### 一键编译安装（macOS）

```bash
# 运行全部单测（Node + Rust）-> 编译 Release 版 Kerno.app -> 平滑退出旧进程落盘草稿
# -> 原子覆盖安装到 /Applications/Kerno.app -> 同步 CLI 软链与 AI Skill -> 自动重启
pnpm release:install

# 极速重编安装（跳过单测）
pnpm release:install:fast
```

---

## 原生 CLI 与 AI Agent 接入

将桌面端内置二进制软链到 `PATH`（执行 `pnpm release:install` 会自动完成，也可在 App 内 **设置 → 命令行工具** 一键复制）：

```bash
mkdir -p ~/.local/bin
ln -sf "/Applications/Kerno.app/Contents/MacOS/kerno" ~/.local/bin/kerno
```

常用命令速查：

```bash
# 查看工作区信息与目录树
kerno info --json
kerno tree

# 中英文全文检索（CJK Bigram FTS5）
kerno search "架构" --json

# 读取、创建、追加与安全重写页面（替换正文时自动保护子页面与内嵌数据库）
kerno page get <page_id>
cat note.md | kerno page create --title "周报" --icon "📝" --stdin --json
kerno page append <page_id> --body "- [ ] 跟进 [[欢迎使用 Kerno]]" --json
kerno page update <page_id> --title "新标题" --file updated.md --json

# 按字段名、选项标签与 UTC 日期查询和修改数据库
kerno db schema <db_id>
kerno db query <db_id> --where "状态=进行中" --where "截止日期>=2026-12-01" --sort "截止日期:asc" --json
kerno db add <db_id> --title "联调接口" --set "状态=进行中" --set "优先级=1" --json
kerno db update <row_id> --set "状态=已完成" --json

# 软删除、回收站恢复、按 tx_id 原子撤销与导出
kerno delete <id>
kerno trash list
kerno trash restore <id>
kerno undo <tx_id>
kerno export md
```

全局参数：`--json`、`--data-dir <PATH>`（或环境变量 `KERNO_DATA_DIR`）、`--read-only`、`--init`。  
若配合 AI Agent（Antigravity、Claude Code、Codex、Cursor）使用，将 [skills/kerno/SKILL.md](./skills/kerno/SKILL.md) 复制到 `~/.agents/skills/kerno/SKILL.md` 即可按需自动识别。

---

## 本地数据目录

| 运行环境 | 默认数据路径 |
| :--- | :--- |
| **macOS 正式版（`Kerno.app`）** | `~/Library/Application Support/com.kerno.workspace/` |
| **本地开发态（`pnpm dev` / `tauri dev`）** | `./data/` |
| **自定义目录** | `KERNO_DATA_DIR=/path/to/dir` 或 `--data-dir` |

---

## 测试

```bash
# Node 引擎与 BlockNote 树差异测试（13 项）
pnpm test

# Rust 存储引擎、FTS5、查询编译器、跨进程 HLC 与 CLI 全链路测试（5 项）
cd src-tauri && cargo test
```
