import type { DatabaseSync } from 'node:sqlite';
import type {
  BacklinkItem,
  BlockRow,
  BoardQueryResult,
  BoardQuerySpec,
  DatabaseRowOption,
  NavItem,
  PageBundle,
  SearchHit,
  TrashItem,
  ViewQueryResult,
  ViewQuerySpec,
} from '../shared/types.ts';
import { buildFtsMatchQuery } from '../shared/fts.ts';
import {
  executeBoardViewQuery,
  executeTwoStageViewQuery,
  parseBlockRow,
} from './queryCompiler.ts';

export class QueryEngine {
  constructor(private readonly db: DatabaseSync) {}

  /** 侧边栏目录树（仅查 page / database 边界节点，不拉正文块） */
  public getNavTree(): NavItem[] {
    const rows = this.db
      .prepare(`
        SELECT
          b.id,
          b.parent_id,
          b.page_id,
          CASE WHEN b.page_id = b.id THEN NULL ELSE b.page_id END AS nav_parent_id,
          b.type,
          b.rank,
          b.content,
          b.plain_text,
          b.updated_at
        FROM blocks b
        LEFT JOIN blocks p ON p.id = b.parent_id
        WHERE b.type IN ('page', 'database')
          AND b.deleted_at IS NULL
          AND (b.parent_id IS NULL OR p.type != 'database')
        ORDER BY b.rank ASC
      `)
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const content = JSON.parse(String(r.content || '{}')) as { title?: string; icon?: string };
      return {
        id: String(r.id),
        parent_id: r.parent_id === null ? null : String(r.parent_id),
        page_id: String(r.page_id),
        nav_parent_id: r.nav_parent_id === null ? null : String(r.nav_parent_id),
        type: String(r.type) as 'page' | 'database',
        rank: String(r.rank),
        title: content.title || String(r.plain_text || '') || '无标题',
        icon: content.icon || (r.type === 'database' ? '🗂️' : '📄'),
        updated_at: Number(r.updated_at),
      };
    });
  }

  /** 按 page_id 边界加载整页（绝不穿透子页面或数据库内部块） */
  public loadPage(pageId: string): PageBundle {
    const rawRows = this.db
      .prepare(`
        SELECT * FROM blocks
        WHERE (id = ? OR page_id = ?) AND deleted_at IS NULL
        ORDER BY rank ASC
      `)
      .all(pageId, pageId) as Array<Record<string, unknown>>;

    const all = rawRows.map(parseBlockRow);
    const page = all.find((b) => b.id === pageId);
    if (!page) {
      throw new Error(`Page not found: ${pageId}`);
    }

    const blocks = all.filter((b) => b.id !== pageId);

    // 反向链接（JOIN blocks 自动过滤已进回收站的源块）
    const rawLinks = this.db
      .prepare(`
        SELECT
          l.source_id,
          l.link_type,
          s.page_id AS source_page_id,
          s.plain_text AS snippet,
          p.content AS page_content,
          p.plain_text AS page_plain
        FROM block_links l
        JOIN blocks s ON s.id = l.source_id AND s.deleted_at IS NULL
        LEFT JOIN blocks p ON p.id = s.page_id AND p.deleted_at IS NULL
        WHERE l.target_id = ?
      `)
      .all(pageId) as Array<Record<string, unknown>>;

    const backlinks: BacklinkItem[] = rawLinks.map((r) => {
      const pContent = JSON.parse(String(r.page_content || '{}')) as { title?: string; icon?: string };
      return {
        source_id: String(r.source_id),
        source_page_id: String(r.source_page_id),
        source_page_title: pContent.title || String(r.page_plain || '') || '无标题',
        source_page_icon: pContent.icon || '📄',
        snippet: String(r.snippet || '').slice(0, 120),
        link_type: String(r.link_type) as BacklinkItem['link_type'],
      };
    });

    // 若当前页面是数据库中的某条行记录，附带返回所属数据库元信息供顶部返回面包屑使用
    let parent_db: { id: string; title: string; icon: string } | null = null;
    if (page.parent_id) {
      const parentRaw = this.db
        .prepare("SELECT id, type, content, plain_text FROM blocks WHERE id = ? AND deleted_at IS NULL")
        .get(page.parent_id) as
        | { id: string; type: string; content: string; plain_text: string }
        | undefined;
      if (parentRaw?.type === 'database') {
        const c = JSON.parse(parentRaw.content || '{}') as { title?: string; icon?: string };
        parent_db = {
          id: parentRaw.id,
          title: c.title || parentRaw.plain_text || '未命名数据库',
          icon: c.icon || '🗂️',
        };
      }
    }

    return { page, blocks, backlinks, parent_db };
  }

  /** 两阶段多视图数据库查询 */
  public queryDatabaseView(spec: ViewQuerySpec): ViewQueryResult {
    return executeTwoStageViewQuery(this.db, spec);
  }

  /** 看板多列分组查询（每列限流 + 未分组孤儿兜底） */
  public queryBoardView(spec: BoardQuerySpec): BoardQueryResult {
    return executeBoardViewQuery(this.db, spec);
  }

  /** Relation 关联选择器：拉取目标数据库的行记录候选项 */
  public getDatabaseRowOptions(dbId: string, query = '', limit = 50): DatabaseRowOption[] {
    const q = query.trim();
    const rows = q
      ? (this.db
          .prepare(`
            SELECT id, content, plain_text FROM blocks
            WHERE parent_id = ? AND type = 'page' AND deleted_at IS NULL
              AND plain_text LIKE ? ESCAPE '\\'
            ORDER BY rank ASC LIMIT ?
          `)
          .all(dbId, '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%', limit) as Array<{
          id: string;
          content: string;
          plain_text: string;
        }>)
      : (this.db
          .prepare(`
            SELECT id, content, plain_text FROM blocks
            WHERE parent_id = ? AND type = 'page' AND deleted_at IS NULL
            ORDER BY rank ASC LIMIT ?
          `)
          .all(dbId, limit) as Array<{ id: string; content: string; plain_text: string }>);

    return rows.map((r) => {
      const c = JSON.parse(r.content || '{}') as { title?: string; icon?: string };
      return {
        id: r.id,
        title: c.title || r.plain_text || '无标题',
        icon: c.icon || '📄',
      };
    });
  }

  /** 毫秒级 FTS5 全文搜索（通过 blocks_fts.rowid = blocks.seq 零全表扫回表） */
  public searchFts(rawQuery: string, limit = 30): SearchHit[] {
    const matchExpr = buildFtsMatchQuery(rawQuery);
    if (!matchExpr) return [];

    const rows = this.db
      .prepare(`
        SELECT
          b.id AS block_id,
          CASE WHEN b.type IN ('page', 'database') THEN b.id ELSE b.page_id END AS target_page_id,
          b.type AS block_type,
          b.plain_text AS snippet,
          bm25(blocks_fts) AS score,
          p.content AS page_content,
          p.plain_text AS page_plain
        FROM blocks_fts
        JOIN blocks b ON b.seq = blocks_fts.rowid
        LEFT JOIN blocks p ON p.id = (CASE WHEN b.type IN ('page', 'database') THEN b.id ELSE b.page_id END)
        WHERE blocks_fts MATCH ? AND b.deleted_at IS NULL
        ORDER BY score ASC
        LIMIT ?
      `)
      .all(matchExpr, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const pContent = JSON.parse(String(r.page_content || '{}')) as { title?: string; icon?: string };
      return {
        block_id: String(r.block_id),
        page_id: String(r.target_page_id),
        page_title: pContent.title || String(r.page_plain || '') || '无标题',
        page_icon: pContent.icon || (r.block_type === 'database' ? '🗂️' : '📄'),
        block_type: String(r.block_type),
        snippet: String(r.snippet || '').slice(0, 160),
        score: Number(r.score),
      };
    });
  }

  /** 回收站列表（仅展示主动删除的根节点） */
  public getTrash(): TrashItem[] {
    const rows = this.db
      .prepare(`
        SELECT
          b.id, b.type, b.content, b.plain_text, b.deleted_at,
          (SELECT COUNT(*) - 1 FROM blocks c WHERE c.trashed_by = b.id) AS descendant_count
        FROM blocks b
        WHERE b.deleted_at IS NOT NULL AND b.trashed_by = b.id
        ORDER BY b.deleted_at DESC
      `)
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const content = JSON.parse(String(r.content || '{}')) as { title?: string; icon?: string };
      return {
        id: String(r.id),
        type: String(r.type),
        title: content.title || String(r.plain_text || '').slice(0, 40) || '无标题',
        icon: content.icon || '📄',
        deleted_at: Number(r.deleted_at),
        descendant_count: Math.max(0, Number(r.descendant_count || 0)),
      };
    });
  }

  /** 一键全库逃生舱导出：标准 Markdown 集合 + 完整 JSON 备份 */
  public exportWorkspace(): {
    exported_at: string;
    markdown_files: Array<{ filename: string; page_id: string; markdown: string }>;
    json_backup: {
      blocks: BlockRow[];
      property_defs: unknown[];
      property_values: unknown[];
      database_views: unknown[];
      block_links: unknown[];
    };
  } {
    const blocks = (
      this.db.prepare('SELECT * FROM blocks WHERE deleted_at IS NULL ORDER BY rank ASC').all() as Array<
        Record<string, unknown>
      >
    ).map(parseBlockRow);

    const byParent = new Map<string, BlockRow[]>();
    for (const b of blocks) {
      const key = b.parent_id ?? '__ROOT__';
      const list = byParent.get(key) ?? [];
      list.push(b);
      byParent.set(key, list);
    }

    const pages = blocks.filter((b) => b.type === 'page');
    const markdownFiles = pages.map((page) => {
      const title = String((page.content as { title?: string }).title || page.plain_text || 'Untitled');
      const lines: string[] = [`# ${title}`, ''];

      const renderChildren = (parentId: string, depth: number) => {
        const children = byParent.get(parentId) ?? [];
        const indent = '  '.repeat(depth);
        for (const c of children) {
          if (c.type === 'page') {
            const subTitle = String((c.content as { title?: string }).title || c.plain_text || 'Untitled');
            lines.push(`${indent}- [[${subTitle}]]`);
            continue; // 子页面单独导出为文件
          }
          if (c.type === 'database') {
            const dbTitle = String((c.content as { title?: string }).title || c.plain_text || 'Database');
            lines.push(`${indent}- [Database: ${dbTitle}]`);
            continue;
          }
          const txt = c.plain_text;
          if (c.type === 'heading') {
            const lvl = Number((c.content as { props?: { level?: number } }).props?.level || 2);
            lines.push(`${'#'.repeat(Math.min(Math.max(lvl, 1), 6))} ${txt}`);
          } else if (c.type === 'bulletListItem') {
            lines.push(`${indent}- ${txt}`);
          } else if (c.type === 'numberedListItem') {
            lines.push(`${indent}1. ${txt}`);
          } else if (c.type === 'checkListItem') {
            const checked = Boolean((c.content as { props?: { checked?: boolean } }).props?.checked);
            lines.push(`${indent}- [${checked ? 'x' : ' '}] ${txt}`);
          } else if (c.type === 'codeBlock') {
            lines.push('```', txt, '```');
          } else if (c.type === 'quote') {
            lines.push(`> ${txt}`);
          } else if (txt.trim().length > 0) {
            lines.push(`${indent}${txt}`);
          }
          renderChildren(c.id, depth + 1);
        }
      };

      renderChildren(page.id, 0);
      const safeName = title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || page.id;
      return {
        filename: `${safeName}.md`,
        page_id: page.id,
        markdown: lines.join('\n') + '\n',
      };
    });

    return {
      exported_at: new Date().toISOString(),
      markdown_files: markdownFiles,
      json_backup: {
        blocks,
        property_defs: this.db.prepare('SELECT * FROM property_defs').all(),
        property_values: this.db.prepare('SELECT * FROM property_values').all(),
        database_views: this.db.prepare('SELECT * FROM database_views').all(),
        block_links: this.db.prepare('SELECT * FROM block_links').all(),
      },
    };
  }
}
