<div align="center">
  <img src="./public/kerno-icon.svg" alt="Kerno Icon" width="96" height="96" />
  <h1>Kerno</h1>
  <p><strong>Local-First Notion Workspace powered by Rust, Tauri v2, SQLite WAL &amp; Native CLI</strong></p>
  <p>
    <a href="./README.md"><strong>English</strong></a> ·
    <a href="./README.zh-CN.md">简体中文</a> ·
    <a href="./ARCHITECTURE.md">Architecture</a> ·
    <a href="./skills/kerno/SKILL.md">AI Agent Skill</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Rust-1.80%2B-orange?logo=rust" alt="Rust" />
    <img src="https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri" alt="Tauri v2" />
    <img src="https://img.shields.io/badge/SQLite-WAL%20%2B%20FTS5-003B57?logo=sqlite" alt="SQLite WAL" />
    <img src="https://img.shields.io/badge/React-18%20%2B%20TypeScript-61DAFB?logo=react" alt="React 18" />
  </p>
</div>

---

## Why Kerno?

Kerno is a fast, private, local-first knowledge base and structured database built for humans and AI agents alike. Your entire workspace lives in a single local SQLite database (`workspace.db`) plus a content-addressed `assets/` directory — zero cloud lock-in, sub-millisecond queries, offline-first reliability, and first-class CLI composability.

## Features

- **Rich Block Editor**
  - Powered by BlockNote with single-flight debounced diff syncing (LCS + Fractional Indexing) and zero-data-loss window-close flush protection.
  - `/` slash commands (headings, checklists, syntax-highlighted code blocks, styled blockquotes, tables, media, sub-pages, inline databases, and linked views).
  - `@` bidirectional page mentions with automatic **Backlinks** panel, plus collapsible **Page Outline (TOC)**, Standard/Full-Width toggle, and **Light / Dark** themes.
- **Multi-View Relational Databases**
  - **Table**, **Board** (cross-column drag-and-drop with atomic undo), and **Calendar** (strict UTC grid supporting date ranges).
  - Property types: `text`, `number`, `select`, `multi_select`, `date`, `checkbox`, `url`, and cross-database `relation`.
  - Parameterized two-stage SQLite query compiler with visual **Filter Builder** and multi-column sorting.
  - Embed **Inline Databases** or **Linked Views** directly inside any page with native DOM event isolation.
- **Sub-Millisecond CJK & English Search (`Cmd + K`)**
  - SQLite FTS5 with custom CJK Bigram tokenization — finds 1–2 character Chinese or English terms instantaneously, with automatic index sync on soft-delete and restore.
- **Native Headless Rust CLI + AI Agent Skill**
  - Built directly into the `Kerno.app` binary (<5 ms cold start, no GUI window, no Dock icon, zero MCP context bloat).
  - Supports `--json`, `--stdin` Markdown piping, human-friendly `--where` filters & `--set` property names/labels, `--read-only` SQLite enforcement, and atomic `kerno undo <tx_id>`.
  - **Live Desktop Sync**: `Kerno.app` watches `PRAGMA data_version` and automatically refreshes the sidebar, databases, and active page whenever the CLI writes — without overwriting unsaved editor drafts.
- **True Data Ownership & Portability**
  - Real **Markdown directory import & export** (preserves nested hierarchy, `[[wikilinks]]`, CSV database tables, and deduplicated assets) plus full JSON backups.
  - SHA-256 content-addressed **Asset Garbage Collector** (with 7-day grace period and Trash protection).
  - Pure **English / 简体中文** interface & editor localization switchable live in Settings.

---

## Architecture

```mermaid
flowchart LR
    UI["React 18 + BlockNote + Zustand<br/>(Tauri WKWebView / Web)"]
    CLI["kerno CLI (Headless Rust)<br/>JSON / stdin / AI Agent Skill"]
    Engine["kerno_lib (Pure Rust Engine)<br/>MutationEngine · QueryCompiler · CJK FTS5 · HLC · Markdown IO"]
    DB[("workspace.db<br/>SQLite WAL + busy_timeout=5000")]
    Assets[("assets/<br/>SHA-256 Deduplicated Files")]

    UI <-->|"Tauri IPC / notion-asset://"| Engine
    CLI <-->|"Direct kerno_lib (cli_xxx device_id)"| Engine
    Engine <-->|"BEGIN IMMEDIATE + op_log + HLC"| DB
    Engine <--> Assets
    DB -.->|"PRAGMA data_version -> kerno://external-change"| UI
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full DDL, `page_id` boundary design, Fractional Indexing LCS diff algorithm, and two-stage SQL query compiler.

---

## Quick Start

### Prerequisites
- **Node.js** `>= 22.5` (native `node:sqlite` for web dev mode) & **pnpm**
- **Rust** toolchain (`rustup` / `cargo`) for Tauri desktop & native CLI builds

### Development

```bash
# 1. Install dependencies
pnpm install

# 2. Run Web mode (Node SQLite API + Vite frontend)
pnpm dev

# 3. Run Native Desktop mode (Tauri v2 + Rust engine + Vite HMR)
pnpm tauri dev
```

### Build & Install (macOS)

```bash
# Run full test suites (Node + Rust), build Release Kerno.app,
# atomically install to /Applications/Kerno.app, link ~/.local/bin/kerno,
# sync ~/.agents/skills/kerno/SKILL.md, and relaunch
pnpm release:install

# Fast rebuild & reinstall (skip unit tests)
pnpm release:install:fast
```

---

## Native CLI & AI Agent Usage

Link the bundled binary into your `PATH` (automatically done by `pnpm release:install`, or copy the command from **Settings → Native CLI** inside the app):

```bash
mkdir -p ~/.local/bin
ln -sf "/Applications/Kerno.app/Contents/MacOS/kerno" ~/.local/bin/kerno
```

Common commands:

```bash
# Inspect workspace & hierarchy
kerno info --json
kerno tree

# Full-text search (CJK Bigram FTS5)
kerno search "architecture" --json

# Read, create, append, and safely update pages (preserves nested sub-pages & inline DBs)
kerno page get <page_id>
cat note.md | kerno page create --title "Weekly Notes" --icon "📝" --stdin --json
kerno page append <page_id> --body "- [ ] Follow up with [[Welcome]]" --json
kerno page update <page_id> --title "Updated Title" --file updated.md --json

# Query & mutate structured databases using property names, option labels, and ISO dates
kerno db schema <db_id>
kerno db query <db_id> --where "Status=In Progress" --where "Due>=2026-12-01" --sort "Due:asc" --json
kerno db add <db_id> --title "Ship CLI" --set "Status=In Progress" --set "Priority=1" --json
kerno db update <row_id> --set "Status=Done" --json

# Safe soft-delete, trash restore, atomic undo, and export
kerno delete <id>
kerno trash list
kerno trash restore <id>
kerno undo <tx_id>
kerno export md
```

Global flags: `--json`, `--data-dir <PATH>` (or `KERNO_DATA_DIR`), `--read-only`, `--init`.  
For AI coding agents (Antigravity, Claude Code, Codex, Cursor), copy [skills/kerno/SKILL.md](./skills/kerno/SKILL.md) to `~/.agents/skills/kerno/SKILL.md`.

---

## Local Data Paths

| Environment | Data Directory |
| :--- | :--- |
| **macOS Release (`Kerno.app`)** | `~/Library/Application Support/com.kerno.workspace/` |
| **Development (`pnpm dev` / `tauri dev`)** | `./data/` |
| **Custom Override** | `KERNO_DATA_DIR=/path/to/dir` or `--data-dir` |

---

## Testing

```bash
# Node engine & BlockNote tree-diff tests (13 tests)
pnpm test

# Rust engine, FTS5, query compiler, HLC & CLI end-to-end tests (5 tests)
cd src-tauri && cargo test
```
