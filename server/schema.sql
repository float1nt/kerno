-- Private Notion (Local-First) SQLite Schema
-- 100% 对齐 ARCHITECTURE.md

CREATE TABLE IF NOT EXISTS blocks (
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

CREATE INDEX IF NOT EXISTS idx_blocks_page   ON blocks(page_id, parent_id, rank) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_blocks_parent ON blocks(parent_id, rank)          WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_blocks_nav    ON blocks(parent_id, rank)
    WHERE type IN ('page', 'database') AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_blocks_trash  ON blocks(trashed_by)               WHERE deleted_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS property_defs (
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

CREATE INDEX IF NOT EXISTS idx_prop_defs_db ON property_defs(db_id, rank);

CREATE TABLE IF NOT EXISTS database_views (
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

CREATE INDEX IF NOT EXISTS idx_db_views_db ON database_views(db_id, rank);

CREATE TABLE IF NOT EXISTS property_values (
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

CREATE INDEX IF NOT EXISTS idx_pv_text ON property_values(db_id, prop_id, val_text, block_id);
CREATE INDEX IF NOT EXISTS idx_pv_num  ON property_values(db_id, prop_id, val_num, val_date_end, block_id);

CREATE TABLE IF NOT EXISTS block_links (
    source_id   TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    target_id   TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    link_type   TEXT NOT NULL CHECK (link_type IN ('mention', 'relation', 'synced')),
    prop_id     TEXT NOT NULL DEFAULT '',
    rank        TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (source_id, target_id, link_type, prop_id)
);

CREATE INDEX IF NOT EXISTS idx_links_target     ON block_links(target_id, link_type);
CREATE INDEX IF NOT EXISTS idx_links_rel_source ON block_links(source_id, prop_id, rank)
    WHERE link_type = 'relation';

CREATE VIRTUAL TABLE IF NOT EXISTS blocks_fts USING fts5(
    tokenized_text,
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS op_log (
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

CREATE INDEX IF NOT EXISTS idx_oplog_unsynced ON op_log(seq) WHERE synced_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_oplog_tx       ON op_log(tx_id, seq);

CREATE TABLE IF NOT EXISTS local_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_threads (
    id           TEXT PRIMARY KEY,
    title        TEXT NOT NULL,
    provider     TEXT NOT NULL,
    model        TEXT NOT NULL DEFAULT '',
    effort       TEXT NOT NULL DEFAULT '',
    session_id   TEXT,
    target_id    TEXT,
    target_type  TEXT NOT NULL DEFAULT 'page',
    target_title TEXT NOT NULL DEFAULT '',
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_threads_updated ON agent_threads(updated_at DESC);

CREATE TABLE IF NOT EXISTS agent_runs (
    id             TEXT PRIMARY KEY,
    thread_id      TEXT NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
    provider       TEXT NOT NULL,
    provider_label TEXT NOT NULL,
    model_label    TEXT NOT NULL,
    mode           TEXT NOT NULL,
    prompt         TEXT NOT NULL,
    target_id      TEXT,
    target_type    TEXT NOT NULL DEFAULT 'page',
    target_title   TEXT NOT NULL DEFAULT '',
    selected_text  TEXT,
    status         TEXT NOT NULL,
    text           TEXT NOT NULL DEFAULT '',
    tools_json     TEXT NOT NULL DEFAULT '[]',
    errors_json    TEXT NOT NULL DEFAULT '[]',
    stderr_json    TEXT NOT NULL DEFAULT '[]',
    changes_json   TEXT,
    undone         INTEGER NOT NULL DEFAULT 0,
    inserted       INTEGER NOT NULL DEFAULT 0,
    exit_code      INTEGER,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_runs_thread ON agent_runs(thread_id, created_at ASC);
