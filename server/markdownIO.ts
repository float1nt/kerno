import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { v7 as uuidv7 } from 'uuid';
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type {
  BlockRow,
  MarkdownExportResult,
  MarkdownImportAsset,
  MarkdownImportFile,
  MarkdownImportResult,
  MutationOp,
} from '../shared/types.ts';
import type { MutationEngine } from './mutationEngine.ts';
import type { QueryEngine } from './queryEngine.ts';
import { parseBlockRow } from './queryCompiler.ts';

/** 清洗文件名，杜绝路径穿越与非法字符 */
export function sanitizeFilename(raw: string, fallback = 'Untitled'): string {
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\.\.+/g, '_')
    .replace(/_+/g, '_')
    .trim()
    .slice(0, 80);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned;
}

function assertInsideRoot(rootDir: string, targetPath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`Unsafe export path outside root: ${targetPath}`);
  }
  return resolvedTarget;
}

// ============================================================
// 一、真实 Markdown 目录树导出
// ============================================================

function renderTableBlockMarkdown(
  content: Record<string, unknown>,
  renderInline: (inlineContent: unknown) => string,
  outLines: string[],
): void {
  const ic = content.inlineContent as { type?: string; rows?: unknown } | undefined;
  const tc = content.tableContent as { rows?: unknown } | undefined;
  const rows =
    ic && ic.type === 'tableContent' && Array.isArray(ic.rows)
      ? ic.rows
      : tc && Array.isArray(tc.rows)
        ? tc.rows
        : null;
  if (!rows || rows.length === 0) return;

  const escCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const renderedRows: string[][] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const cells = Array.isArray((row as { cells?: unknown }).cells)
      ? ((row as { cells: unknown[] }).cells)
      : [];
    renderedRows.push(
      cells.map((cell) => {
        if (Array.isArray(cell)) return escCell(renderInline(cell));
        if (cell && typeof cell === 'object' && 'content' in cell) {
          return escCell(renderInline((cell as { content?: unknown }).content));
        }
        return '';
      }),
    );
  }
  const colCount = renderedRows.reduce((max, r) => Math.max(max, r.length), 0);
  if (colCount === 0) return;
  for (let i = 0; i < renderedRows.length; i++) {
    const padded = [...renderedRows[i]];
    while (padded.length < colCount) padded.push('');
    outLines.push(`| ${padded.join(' | ')} |`);
    if (i === 0) {
      outLines.push(`| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`);
    }
  }
  outLines.push('');
}

export function exportDatabaseMarkdownDirectory(
  db: DatabaseSync,
  query: QueryEngine,
  dbId: string,
  assetsDir: string,
  exportsBaseDir: string,
): MarkdownExportResult {
  const allRowsRaw = db
    .prepare('SELECT * FROM blocks WHERE deleted_at IS NULL ORDER BY rank ASC')
    .all() as Array<Record<string, unknown>>;
  const allBlocks = allRowsRaw.map((r) => parseBlockRow(r));
  const dbBlock = allBlocks.find((b) => b.id === dbId && b.type === 'database');
  if (!dbBlock) {
    throw new Error(`Database not found: ${dbId}`);
  }

  const dbTitle =
    String((dbBlock.content as { title?: string }).title || dbBlock.plain_text || '未命名数据库');
  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const folderStem = sanitizeFilename(dbTitle, 'database-export');
  const exportRoot = path.join(exportsBaseDir, `${folderStem}-${stamp}`);
  fs.mkdirSync(exportRoot, { recursive: true });

  const byParent = new Map<string, BlockRow[]>();
  for (const b of allBlocks) {
    const key = b.parent_id ?? '__ROOT__';
    const list = byParent.get(key) ?? [];
    list.push(b);
    byParent.set(key, list);
  }

  const PAGE_SIZE = 2000;
  const first = query.queryDatabaseView({ db_id: dbId, sorts: [], limit: PAGE_SIZE, offset: 0 });
  const rows = [...first.rows];
  const seen = new Set(rows.map((r) => r.block.id));
  let offset = rows.length;
  while (rows.length < first.total) {
    const batch = query.queryDatabaseView({ db_id: dbId, sorts: [], limit: PAGE_SIZE, offset });
    if (batch.rows.length === 0) break;
    offset += batch.rows.length;
    for (const r of batch.rows) {
      if (!seen.has(r.block.id)) {
        seen.add(r.block.id);
        rows.push(r);
      }
    }
  }

  const exportAssetsDir = path.join(exportRoot, 'assets');
  const copiedAssets = new Set<string>();
  const copyAssetAndGetRel = (assetUrl: string, mdAbsPath: string): string => {
    const match = /^\/api\/assets\/([a-zA-Z0-9._-]+)$/.exec(assetUrl.trim());
    if (!match) return assetUrl;
    const filename = path.basename(match[1]);
    const srcFile = path.join(assetsDir, filename);
    const dstFile = assertInsideRoot(exportRoot, path.join(exportAssetsDir, filename));
    if (fs.existsSync(srcFile)) {
      fs.mkdirSync(exportAssetsDir, { recursive: true });
      if (!copiedAssets.has(filename)) {
        fs.copyFileSync(srcFile, dstFile);
        copiedAssets.add(filename);
      }
      const rel = path.relative(path.dirname(mdAbsPath), dstFile).split(path.sep).join('/');
      return rel.startsWith('.') ? rel : `./${rel}`;
    }
    return assetUrl;
  };

  const renderInline = (inlineContent: unknown, mdAbsPath: string): string => {
    if (!Array.isArray(inlineContent)) return '';
    const out: string[] = [];
    for (const item of inlineContent) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      if (obj.type === 'text' && typeof obj.text === 'string') {
        let txt = obj.text;
        const styles = (obj.styles ?? {}) as Record<string, unknown>;
        if (styles.code) txt = `\`${txt}\``;
        if (styles.bold) txt = `**${txt}**`;
        if (styles.italic) txt = `*${txt}*`;
        if (styles.strike) txt = `~~${txt}~~`;
        out.push(txt);
      } else if (obj.type === 'link') {
        const label = renderInline(obj.content, mdAbsPath) || String(obj.href || '');
        const href = copyAssetAndGetRel(String(obj.href || ''), mdAbsPath);
        out.push(`[${label}](${href})`);
      } else if (obj.type === 'pageMention') {
        const props = (obj.props ?? {}) as { title?: string };
        out.push(`[[${props.title || '无标题'}]]`);
      } else if (obj.type === 'inlineMath') {
        const latex = String((obj.props as { latex?: string } | undefined)?.latex || '').trim();
        if (latex) out.push(`$${latex}$`);
      }
    }
    return out.join('');
  };

  const headers = ['标题', ...first.property_defs.map((p) => p.name)];
  const escMd = (v: string) => v.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const escCsv = (v: string) =>
    v.includes(',') || v.includes('"') || v.includes('\n') ? `"${v.replace(/"/g, '""')}"` : v;
  const mdLines = [
    `# ${dbTitle}`,
    '',
    `| ${headers.map(escMd).join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
  ];
  const csvLines = [headers.map(escCsv).join(',')];
  const files: string[] = [];
  const usedStems = new Set<string>([folderStem.toLowerCase()]);

  for (const row of rows) {
    const rowTitle = String(
      (row.block.content as { title?: string }).title || row.block.plain_text || '无标题',
    );
    const base = sanitizeFilename(rowTitle, row.block.id.slice(0, 8));
    let stem = base;
    let idx = 2;
    while (usedStems.has(stem.toLowerCase())) {
      stem = `${base}-${idx++}`;
    }
    usedStems.add(stem.toLowerCase());
    const rel = `${stem}.md`;
    const abs = assertInsideRoot(exportRoot, path.join(exportRoot, rel));

    const bodyLines: string[] = [`# ${rowTitle}`, ''];
    const walk = (pid: string, depth: number) => {
      const indent = '  '.repeat(depth);
      for (const blk of byParent.get(pid) ?? []) {
        if (blk.type === 'page' || blk.type === 'database') continue;
        if (blk.type === 'image') {
          const props = (blk.content as { props?: { url?: string; caption?: string } }).props;
          if (props?.url) {
            const relUrl = copyAssetAndGetRel(props.url, abs);
            bodyLines.push(`${indent}![${props.caption || ''}](${relUrl})`);
            bodyLines.push('');
          }
          continue;
        }
        if (blk.type === 'table') {
          renderTableBlockMarkdown(
            blk.content as Record<string, unknown>,
            (ic) => renderInline(ic, abs),
            bodyLines,
          );
          continue;
        }
        const inlineMd =
          'inlineContent' in blk.content
            ? renderInline((blk.content as { inlineContent?: unknown }).inlineContent, abs)
            : blk.plain_text;
        if (blk.type === 'heading') {
          const lvl = Math.min(
            6,
            Math.max(1, Number((blk.content as { props?: { level?: number } }).props?.level ?? 2)),
          );
          bodyLines.push(`${'#'.repeat(lvl)} ${inlineMd}`);
          bodyLines.push('');
        } else if (blk.type === 'bulletListItem') {
          bodyLines.push(`${indent}- ${inlineMd}`);
        } else if (blk.type === 'numberedListItem') {
          bodyLines.push(`${indent}1. ${inlineMd}`);
        } else if (blk.type === 'checkListItem') {
          const checked = Boolean((blk.content as { props?: { checked?: boolean } }).props?.checked);
          bodyLines.push(`${indent}- [${checked ? 'x' : ' '}] ${inlineMd}`);
        } else if (blk.type === 'codeBlock') {
          const lang = String((blk.content as { props?: { language?: string } }).props?.language || '');
          bodyLines.push(`${indent}\`\`\`${lang}`);
          bodyLines.push(blk.plain_text);
          bodyLines.push(`${indent}\`\`\``);
          bodyLines.push('');
        } else if (blk.type === 'quote') {
          bodyLines.push(`${indent}> ${inlineMd}`);
          bodyLines.push('');
        } else if (blk.type === 'toggle') {
          bodyLines.push(`${indent}<details><summary>${inlineMd}</summary>`);
          bodyLines.push('');
          walk(blk.id, depth + 1);
          bodyLines.push(`${indent}</details>`);
          bodyLines.push('');
          continue;
        } else if (inlineMd.trim()) {
          bodyLines.push(`${indent}${inlineMd}`);
          bodyLines.push('');
        }
        walk(blk.id, depth + 1);
      }
    };
    walk(row.block.id, 0);
    fs.writeFileSync(abs, `${bodyLines.join('\n')}\n`, 'utf-8');
    files.push(rel);

    const vals = first.property_defs.map((p) => {
      const c = row.properties[p.id];
      if (!c) return '';
      if (p.prop_type === 'select') {
        return p.config.options?.find((o) => o.id === c.text)?.label ?? c.text ?? '';
      }
      if (p.prop_type === 'multi_select') {
        return (c.multi ?? [])
          .map((id) => p.config.options?.find((o) => o.id === id)?.label ?? id)
          .join(', ');
      }
      if (p.prop_type === 'date') {
        if (c.num === null) return '';
        const start = new Date(c.num).toISOString().slice(0, 10);
        if (c.date_end !== null && c.date_end !== c.num) {
          return `${start} ~ ${new Date(c.date_end).toISOString().slice(0, 10)}`;
        }
        return start;
      }
      if (p.prop_type === 'number') return c.num !== null ? String(c.num) : '';
      if (p.prop_type === 'checkbox') return c.num === 1 ? 'true' : 'false';
      if (p.prop_type === 'relation') return (c.relations ?? []).map((r) => r.target_title).join(', ');
      return c.text ?? (c.multi ?? []).join(', ');
    });
    mdLines.push(`| ${[`[${escMd(rowTitle)}](./${rel})`, ...vals.map(escMd)].join(' | ')} |`);
    csvLines.push([rowTitle, ...vals].map(escCsv).join(','));
  }

  const indexMd = `${folderStem}.md`;
  fs.writeFileSync(assertInsideRoot(exportRoot, path.join(exportRoot, indexMd)), `${mdLines.join('\n')}\n`, 'utf-8');
  files.push(indexMd);
  const indexCsv = `${folderStem}.csv`;
  fs.writeFileSync(
    assertInsideRoot(exportRoot, path.join(exportRoot, indexCsv)),
    `\uFEFF${csvLines.join('\n')}\n`,
    'utf-8',
  );
  files.push(indexCsv);

  return {
    export_dir: exportRoot,
    exported_at: now.toISOString(),
    page_count: rows.length,
    database_count: 1,
    asset_count: copiedAssets.size,
    files,
  };
}

export function exportMarkdownDirectory(
  db: DatabaseSync,
  queryEngine: QueryEngine,
  assetsDir: string,
  exportsBaseDir: string,
): MarkdownExportResult {
  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace('T', '-')
    .slice(0, 15);
  const exportRoot = path.resolve(exportsBaseDir, `export-${stamp}`);
  const exportAssetsDir = path.join(exportRoot, 'assets');
  fs.mkdirSync(exportRoot, { recursive: true });

  const allBlocks = (
    db.prepare('SELECT * FROM blocks WHERE deleted_at IS NULL ORDER BY rank ASC').all() as Array<
      Record<string, unknown>
    >
  ).map(parseBlockRow);

  const blockById = new Map(allBlocks.map((b) => [b.id, b]));
  const byParent = new Map<string, BlockRow[]>();
  for (const b of allBlocks) {
    const key = b.parent_id ?? '__ROOT__';
    const list = byParent.get(key) ?? [];
    list.push(b);
    byParent.set(key, list);
  }

  // 找出所有需要在目录树导出的页面与数据库（排除数据库行记录，数据库行作为表内容导在数据库表格中）
  const navNodes = allBlocks.filter((b) => {
    if (b.type !== 'page' && b.type !== 'database') return false;
    if (b.parent_id !== null) {
      const parent = blockById.get(b.parent_id);
      if (parent?.type === 'database') return false;
    }
    return true;
  });

  // 按逻辑父节点（nav_parent_id = page_id === id ? null : page_id）构建页面/数据库树
  const navChildren = new Map<string, BlockRow[]>();
  for (const node of navNodes) {
    const parentKey = node.page_id === node.id ? '__ROOT__' : node.page_id;
    const list = navChildren.get(parentKey) ?? [];
    list.push(node);
    navChildren.set(parentKey, list);
  }

  // 统计标题重复情况，决定双链是否需要带路径消歧
  const titleCount = new Map<string, number>();
  const getTitle = (b: BlockRow): string =>
    String((b.content as { title?: string }).title || b.plain_text || '无标题');

  for (const n of navNodes) {
    const t = getTitle(n);
    titleCount.set(t, (titleCount.get(t) ?? 0) + 1);
  }

  // 预分配每个节点的导出相对文件路径与双链展示路径
  const nodeFileRelPath = new Map<string, string>();
  const nodeWikiTarget = new Map<string, string>();

  function planPaths(parentKey: string, relDir: string) {
    const children = navChildren.get(parentKey) ?? [];
    const usedNames = new Set<string>();

    for (const node of children) {
      const title = getTitle(node);
      const base = sanitizeFilename(title, node.id.slice(0, 8));
      let stem = base;
      let suffix = 2;
      while (usedNames.has(stem.toLowerCase())) {
        stem = `${base}-${suffix++}`;
      }
      usedNames.add(stem.toLowerCase());

      const relFile = relDir ? path.posix.join(relDir, `${stem}.md`) : `${stem}.md`;
      nodeFileRelPath.set(node.id, relFile);

      const isDup = (titleCount.get(title) ?? 0) > 1;
      nodeWikiTarget.set(node.id, isDup && relDir ? `${relDir}/${title}` : title);

      const subNavs = navChildren.get(node.id) ?? [];
      if (subNavs.length > 0) {
        const nextDir = relDir ? path.posix.join(relDir, stem) : stem;
        planPaths(node.id, nextDir);
      }
    }
  }
  planPaths('__ROOT__', '');

  const copiedAssets = new Set<string>();
  const copyAssetAndGetRel = (assetUrl: string, mdAbsPath: string): string => {
    const match = /^\/api\/assets\/([a-zA-Z0-9._-]+)$/.exec(assetUrl.trim());
    if (!match) return assetUrl;
    const filename = path.basename(match[1]);
    const srcFile = path.join(assetsDir, filename);
    const dstFile = assertInsideRoot(exportRoot, path.join(exportAssetsDir, filename));
    if (fs.existsSync(srcFile)) {
      fs.mkdirSync(exportAssetsDir, { recursive: true });
      if (!copiedAssets.has(filename)) {
        fs.copyFileSync(srcFile, dstFile);
        copiedAssets.add(filename);
      }
      const rel = path.relative(path.dirname(mdAbsPath), dstFile).split(path.sep).join('/');
      return rel.startsWith('.') ? rel : `./${rel}`;
    }
    return assetUrl;
  };

  const renderInline = (inlineContent: unknown, mdAbsPath: string): string => {
    if (!Array.isArray(inlineContent)) return '';
    const out: string[] = [];
    for (const item of inlineContent) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      if (obj.type === 'text' && typeof obj.text === 'string') {
        let txt = obj.text;
        const styles = (obj.styles ?? {}) as Record<string, unknown>;
        if (styles.code) txt = `\`${txt}\``;
        if (styles.bold) txt = `**${txt}**`;
        if (styles.italic) txt = `*${txt}*`;
        if (styles.strike) txt = `~~${txt}~~`;
        out.push(txt);
      } else if (obj.type === 'link') {
        const label = renderInline(obj.content, mdAbsPath) || String(obj.href || '');
        const href = copyAssetAndGetRel(String(obj.href || ''), mdAbsPath);
        out.push(`[${label}](${href})`);
      } else if (obj.type === 'pageMention') {
        const props = (obj.props ?? {}) as { pageId?: string; title?: string };
        const wiki = (props.pageId && nodeWikiTarget.get(props.pageId)) || props.title || '无标题';
        out.push(`[[${wiki}]]`);
      } else if (obj.type === 'inlineMath') {
        const latex = String((obj.props as { latex?: string } | undefined)?.latex || '').trim();
        if (latex) out.push(`$${latex}$`);
      }
    }
    return out.join('');
  };

  const exportedFiles: string[] = [];
  let pageCount = 0;
  let dbCount = 0;

  for (const node of navNodes) {
    const relFile = nodeFileRelPath.get(node.id);
    if (!relFile) continue;
    const absPath = assertInsideRoot(exportRoot, path.join(exportRoot, relFile));
    fs.mkdirSync(path.dirname(absPath), { recursive: true });

    const title = getTitle(node);
    const icon = String((node.content as { icon?: string }).icon || (node.type === 'database' ? '🗂️' : '📄'));

    if (node.type === 'database') {
      dbCount++;
      const DB_EXPORT_PAGE_SIZE = 2000;
      const firstBatch = queryEngine.queryDatabaseView({
        db_id: node.id,
        sorts: [],
        limit: DB_EXPORT_PAGE_SIZE,
        offset: 0,
      });
      const allDbRows = [...firstBatch.rows];
      const seenDbRowIds = new Set(allDbRows.map((r) => r.block.id));
      let dbOffset = allDbRows.length;
      while (allDbRows.length < firstBatch.total) {
        const batch = queryEngine.queryDatabaseView({
          db_id: node.id,
          sorts: [],
          limit: DB_EXPORT_PAGE_SIZE,
          offset: dbOffset,
        });
        if (batch.rows.length === 0) break;
        dbOffset += batch.rows.length;
        for (const r of batch.rows) {
          if (!seenDbRowIds.has(r.block.id)) {
            seenDbRowIds.add(r.block.id);
            allDbRows.push(r);
          }
        }
      }
      if (allDbRows.length !== firstBatch.total) {
        throw new Error(
          `Incomplete database export for ${node.id}: expected ${firstBatch.total} rows, got ${allDbRows.length}`,
        );
      }
      const viewRes = { ...firstBatch, rows: allDbRows };

      const headers = ['标题', ...viewRes.property_defs.map((p) => p.name)];
      const escapeMdCell = (v: string) => v.replace(/\|/g, '\\|').replace(/\n/g, ' ');
      const escapeCsvCell = (v: string) =>
        /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;

      const mdLines = [
        '---',
        `id: ${node.id}`,
        `type: database`,
        `icon: "${icon}"`,
        `updated_at: ${new Date(node.updated_at).toISOString()}`,
        '---',
        '',
        `# ${title}`,
        '',
        `| ${headers.map(escapeMdCell).join(' | ')} |`,
        `| ${headers.map(() => '---').join(' | ')} |`,
      ];
      const csvLines = [headers.map(escapeCsvCell).join(',')];

      for (const row of viewRes.rows) {
        const rowTitle = String((row.block.content as { title?: string }).title || row.block.plain_text || '');
        const cells = [
          rowTitle,
          ...viewRes.property_defs.map((p) => {
            const c = row.properties[p.id];
            if (!c) return '';
            if (p.prop_type === 'select') {
              return p.config.options?.find((o) => o.id === c.text)?.label ?? c.text ?? '';
            }
            if (p.prop_type === 'multi_select') {
              return c.multi
                .map((id) => p.config.options?.find((o) => o.id === id)?.label ?? id)
                .join(', ');
            }
            if (p.prop_type === 'checkbox') return c.num === 1 ? 'true' : 'false';
            if (p.prop_type === 'date') {
              if (c.num === null) return '';
              const start = new Date(c.num).toISOString().slice(0, 10);
              if (c.date_end !== null && c.date_end !== c.num) {
                return `${start} ~ ${new Date(c.date_end).toISOString().slice(0, 10)}`;
              }
              return start;
            }
            if (p.prop_type === 'number') return c.num !== null ? String(c.num) : '';
            if (p.prop_type === 'relation') return c.relations.map((r) => r.target_title).join(', ');
            return c.text ?? '';
          }),
        ];
        mdLines.push(`| ${cells.map(escapeMdCell).join(' | ')} |`);
        csvLines.push(cells.map(escapeCsvCell).join(','));
      }

      fs.writeFileSync(absPath, mdLines.join('\n') + '\n', 'utf-8');
      exportedFiles.push(relFile);

      const csvRel = relFile.replace(/\.md$/, '.csv');
      const csvAbs = assertInsideRoot(exportRoot, path.join(exportRoot, csvRel));
      fs.writeFileSync(csvAbs, csvLines.join('\n') + '\n', 'utf-8');
      exportedFiles.push(csvRel);
      continue;
    }

    // Page 节点导出
    pageCount++;
    const lines: string[] = [
      '---',
      `id: ${node.id}`,
      `icon: "${icon}"`,
      `created_at: ${new Date(node.created_at).toISOString()}`,
      `updated_at: ${new Date(node.updated_at).toISOString()}`,
      '---',
      '',
      `# ${title}`,
      '',
    ];

    const renderBlocks = (parentId: string, depth: number) => {
      const children = byParent.get(parentId) ?? [];
      const indent = '  '.repeat(depth);

      for (const blk of children) {
        if (blk.type === 'page' || blk.type === 'database') {
          const wiki = nodeWikiTarget.get(blk.id) ?? getTitle(blk);
          lines.push(`${indent}- [[${wiki}]]`);
          continue; // 子页独立文件导出
        }
        if (blk.type === 'linked_view') {
          const targetDbId = String((blk.content as { targetDbId?: string }).targetDbId || '');
          const targetBlock = targetDbId ? blockById.get(targetDbId) : undefined;
          const targetTitle = targetBlock ? getTitle(targetBlock) : '未绑定数据库';
          lines.push(`${indent}- [关联视图: ${targetTitle}]`);
          continue;
        }

        const c = blk.content as { props?: Record<string, unknown>; inlineContent?: unknown };
        if (blk.type === 'image') {
          const rawUrl = String(c.props?.url || '');
          const caption = String(c.props?.caption || '');
          if (rawUrl) {
            const relUrl = copyAssetAndGetRel(rawUrl, absPath);
            lines.push(`${indent}![${caption}](${relUrl})`, '');
          }
          continue;
        }
        if (blk.type === 'table') {
          renderTableBlockMarkdown(
            blk.content as Record<string, unknown>,
            (ic) => renderInline(ic, absPath),
            lines,
          );
          continue;
        }

        const inlineMd =
          c.inlineContent !== undefined ? renderInline(c.inlineContent, absPath) : blk.plain_text;

        if (blk.type === 'heading') {
          const lvl = Math.min(Math.max(Number(c.props?.level || 2), 1), 6);
          lines.push(`${'#'.repeat(lvl)} ${inlineMd}`, '');
        } else if (blk.type === 'bulletListItem') {
          lines.push(`${indent}- ${inlineMd}`);
        } else if (blk.type === 'numberedListItem') {
          lines.push(`${indent}1. ${inlineMd}`);
        } else if (blk.type === 'checkListItem') {
          const checked = Boolean(c.props?.checked);
          lines.push(`${indent}- [${checked ? 'x' : ' '}] ${inlineMd}`);
        } else if (blk.type === 'codeBlock') {
          const lang = String(c.props?.language || '');
          lines.push(`${indent}\`\`\`${lang}`, blk.plain_text, `${indent}\`\`\``, '');
        } else if (blk.type === 'quote') {
          lines.push(`${indent}> ${inlineMd}`, '');
        } else if (blk.type === 'toggle') {
          lines.push(`${indent}<details><summary>${inlineMd}</summary>`, '');
          renderBlocks(blk.id, depth);
          lines.push(`${indent}</details>`, '');
          continue;
        } else if (blk.type === 'math') {
          const latex = String(c.props?.latex || blk.plain_text || '').trim();
          if (latex) {
            lines.push(`${indent}$$`, latex, `${indent}$$`, '');
          }
        } else if (inlineMd.trim().length > 0) {
          lines.push(`${indent}${inlineMd}`, '');
        }

        renderBlocks(blk.id, depth + 1);
      }
    };

    renderBlocks(node.id, 0);
    fs.writeFileSync(absPath, lines.join('\n').replace(/\n{3,}/g, '\n\n'), 'utf-8');
    exportedFiles.push(relFile);
  }

  return {
    export_dir: exportRoot,
    exported_at: now.toISOString(),
    page_count: pageCount,
    database_count: dbCount,
    asset_count: copiedAssets.size,
    files: exportedFiles,
  };
}

// ============================================================
// 二、批量 Markdown 导入（两遍解析：Pass 1 建树 → Pass 2 解析块与 [[双链]]）
// ============================================================

interface ParsedFrontmatter {
  icon?: string;
  title?: string;
  body: string;
}

function parseFrontmatter(raw: string): ParsedFrontmatter {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { body: normalized };
  const endIdx = normalized.indexOf('\n---\n', 4);
  if (endIdx === -1) return { body: normalized };

  const yaml = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 5);
  let icon: string | undefined;
  let title: string | undefined;

  for (const line of yaml.split('\n')) {
    const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
    if (!m) continue;
    const val = m[2].trim().replace(/^["']|["']$/g, '');
    if (m[1] === 'icon' && val) icon = val;
    if (m[1] === 'title' && val) title = val;
  }
  return { icon, title, body };
}

interface MdAstNode {
  type: string;
  depth?: number;
  ordered?: boolean;
  checked?: boolean | null;
  lang?: string | null;
  value?: string;
  url?: string;
  alt?: string | null;
  children?: MdAstNode[];
}

export function importMarkdownFiles(
  db: DatabaseSync,
  mutation: MutationEngine,
  assetsDir: string,
  files: MarkdownImportFile[],
  assets: MarkdownImportAsset[] = [],
): MarkdownImportResult {
  // 0. 附件 SHA-256 去重入库
  fs.mkdirSync(assetsDir, { recursive: true });
  const assetUrlByPath = new Map<string, string>();
  const assetUrlByBase = new Map<string, string>();
  let importedAssets = 0;

  for (const a of assets) {
    const norm = a.path.replace(/\\/g, '/').replace(/^\.\//, '');
    const buf = Buffer.from(a.data_base64, 'base64');
    const ext = path.extname(norm).slice(1).replace(/[^a-zA-Z0-9]/g, '') || 'bin';
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    const filename = `${hash}.${ext}`;
    const dst = path.join(assetsDir, filename);
    if (!fs.existsSync(dst)) {
      fs.writeFileSync(dst, buf);
      importedAssets++;
    }
    const url = `/api/assets/${filename}`;
    assetUrlByPath.set(norm.toLowerCase(), url);
    assetUrlByBase.set(path.posix.basename(norm).toLowerCase(), url);
  }

  // 查询现有顶层最后一个 rank，确保新导入页排在末尾
  const existingRoots = db
    .prepare("SELECT rank FROM blocks WHERE parent_id IS NULL AND deleted_at IS NULL ORDER BY rank DESC LIMIT 1")
    .get() as { rank: string } | undefined;
  let lastRootRank: string | null = existingRoots?.rank ?? null;

  // 载入已有页面标题，支持导入文档直接双链到工作区已有页面
  const globalTitleMap = new Map<string, { id: string; title: string; icon: string }>();
  const existingPages = db
    .prepare("SELECT id, content, plain_text FROM blocks WHERE type IN ('page', 'database') AND deleted_at IS NULL")
    .all() as Array<{ id: string; content: string; plain_text: string }>;
  for (const ep of existingPages) {
    const c = JSON.parse(ep.content || '{}') as { title?: string; icon?: string };
    const t = c.title || ep.plain_text;
    if (t) globalTitleMap.set(t.toLowerCase(), { id: ep.id, title: t, icon: c.icon || '📄' });
  }

  // Pass 1: 整理文件路径并创建目录/页面骨架
  interface PlannedPage {
    id: string;
    parentId: string | null;
    dirPath: string;
    stem: string;
    title: string;
    icon: string;
    rank: string;
    body: string;
  }

  const folderPageId = new Map<string, string>();
  const childLastRank = new Map<string, string | null>();
  const nextRankFor = (parentId: string | null): string => {
    const key = parentId ?? '__ROOT__';
    const prev = parentId === null ? lastRootRank : (childLastRank.get(key) ?? null);
    const next = generateKeyBetween(prev, null);
    if (parentId === null) lastRootRank = next;
    else childLastRank.set(key, next);
    return next;
  };

  const plannedPages: PlannedPage[] = [];
  const pathLookup = new Map<string, { id: string; title: string; icon: string }>();
  const dirTitleLookup = new Map<string, { id: string; title: string; icon: string }>();
  const rootPageIds: string[] = [];

  // 排序使父文件（如 A.md）先于子目录（A/B.md）处理，实现同名文件+目录合并为同一个父 Page！
  const normalizedFiles = files
    .filter((f) => /\.m(d|arkdown)$/i.test(f.path))
    .map((f) => ({
      relPath: f.path.replace(/\\/g, '/').replace(/^\/+|^\.\//g, ''),
      content: f.content,
    }))
    .sort((a, b) => a.relPath.split('/').length - b.relPath.split('/').length || a.relPath.localeCompare(b.relPath));

  const ensureFolder = (dirPath: string): string | null => {
    if (!dirPath || dirPath === '.') return null;
    const existing = folderPageId.get(dirPath);
    if (existing) return existing;

    const parentDir = path.posix.dirname(dirPath);
    const parentId = parentDir === '.' ? null : ensureFolder(parentDir);
    const folderName = path.posix.basename(dirPath);
    const id = uuidv7();
    const rank = nextRankFor(parentId);
    folderPageId.set(dirPath, id);
    plannedPages.push({
      id,
      parentId,
      dirPath: parentDir === '.' ? '' : parentDir,
      stem: folderName,
      title: folderName,
      icon: '📁',
      rank,
      body: '',
    });
    if (parentId === null) rootPageIds.push(id);
    const meta = { id, title: folderName, icon: '📁' };
    pathLookup.set(dirPath.toLowerCase(), meta);
    globalTitleMap.set(folderName.toLowerCase(), meta);
    return id;
  };

  for (const f of normalizedFiles) {
    const dir = path.posix.dirname(f.relPath);
    const dirPath = dir === '.' ? '' : dir;
    const stem = path.posix.basename(f.relPath).replace(/\.m(d|arkdown)$/i, '');
    const fm = parseFrontmatter(f.content);

    // 若正文第一行是一级标题 "# xxx"，提取为页面标题并避免在正文中重复显示
    let body = fm.body.trimStart();
    let title = fm.title || stem;
    const h1Match = /^#\s+(.+)\n?/.exec(body);
    if (h1Match) {
      if (!fm.title) title = h1Match[1].trim();
      body = body.slice(h1Match[0].length).trimStart();
    }

    const parentId = dirPath ? ensureFolder(dirPath) : null;
    const id = uuidv7();
    const rank = nextRankFor(parentId);
    const icon = fm.icon || '📄';

    // 如果后续有与本文件同名的子目录（如 Foo.md + Foo/Bar.md），直接复用本页 ID 作为目录父节点！
    const possibleSubDir = dirPath ? `${dirPath}/${stem}` : stem;
    folderPageId.set(possibleSubDir, id);

    plannedPages.push({ id, parentId, dirPath, stem, title, icon, rank, body });
    if (parentId === null) rootPageIds.push(id);

    const meta = { id, title, icon };
    pathLookup.set((dirPath ? `${dirPath}/${title}` : title).toLowerCase(), meta);
    pathLookup.set(possibleSubDir.toLowerCase(), meta);
    dirTitleLookup.set(`${dirPath}::${title}`.toLowerCase(), meta);
    globalTitleMap.set(title.toLowerCase(), meta);
  }

  const resolveWikiLink = (
    targetRaw: string,
    curDir: string,
  ): { id: string; title: string; icon: string } | null => {
    const target = targetRaw.split('|')[0].trim();
    if (!target) return null;
    const lower = target.toLowerCase();
    // 1. 路径精确匹配
    if (pathLookup.has(lower)) return pathLookup.get(lower)!;
    // 2. 同目录标题匹配
    const sameDirKey = `${curDir}::${lower}`;
    if (dirTitleLookup.has(sameDirKey)) return dirTitleLookup.get(sameDirKey)!;
    // 3. 全局标题匹配
    if (globalTitleMap.has(lower)) return globalTitleMap.get(lower)!;
    return null;
  };

  const resolveAssetUrl = (rawUrl: string, curDir: string): string => {
    if (/^https?:\/\//i.test(rawUrl) || rawUrl.startsWith('/api/assets/')) return rawUrl;
    const joined = path.posix.normalize(curDir ? `${curDir}/${rawUrl}` : rawUrl).replace(/^\.\//, '');
    return (
      assetUrlByPath.get(joined.toLowerCase()) ||
      assetUrlByBase.get(path.posix.basename(joined).toLowerCase()) ||
      rawUrl
    );
  };

  // Pass 2: 构建全部 Page 与块级 Op，在单事务中原子落盘
  const ops: MutationOp[] = [];
  let importedBlocks = 0;
  let resolvedMentions = 0;

  // 先发射所有 Page 块（父先于子）
  for (const p of plannedPages) {
    ops.push({
      op: 'upsert_block',
      id: p.id,
      parent_id: p.parentId,
      page_id: p.parentId ?? p.id,
      type: 'page',
      rank: p.rank,
      content: { title: p.title, icon: p.icon },
      plain_text: p.title,
      mentions: [],
    });
  }

  const parser = unified()
    .use(remarkParse as never)
    .use(remarkGfm as never);

  const convertInlineNodes = (
    nodes: MdAstNode[] | undefined,
    curDir: string,
    styles: Record<string, boolean>,
    out: unknown[],
    plainParts: string[],
    mentions: Set<string>,
  ) => {
    if (!nodes) return;
    for (const n of nodes) {
      if (n.type === 'text' && typeof n.value === 'string') {
        const regex = /\[\[([^\[\]]+)\]\]/g;
        let lastIdx = 0;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(n.value)) !== null) {
          if (match.index > lastIdx) {
            const seg = n.value.slice(lastIdx, match.index);
            out.push({ type: 'text', text: seg, styles: { ...styles } });
            plainParts.push(seg);
          }
          const resolved = resolveWikiLink(match[1], curDir);
          if (resolved) {
            out.push({
              type: 'pageMention',
              props: { pageId: resolved.id, title: resolved.title, icon: resolved.icon },
            });
            plainParts.push(`@${resolved.title}`);
            mentions.add(resolved.id);
            resolvedMentions++;
          } else {
            out.push({ type: 'text', text: match[0], styles: { ...styles } });
            plainParts.push(match[0]);
          }
          lastIdx = match.index + match[0].length;
        }
        if (lastIdx < n.value.length) {
          const rest = n.value.slice(lastIdx);
          out.push({ type: 'text', text: rest, styles: { ...styles } });
          plainParts.push(rest);
        }
      } else if (n.type === 'strong') {
        convertInlineNodes(n.children, curDir, { ...styles, bold: true }, out, plainParts, mentions);
      } else if (n.type === 'emphasis') {
        convertInlineNodes(n.children, curDir, { ...styles, italic: true }, out, plainParts, mentions);
      } else if (n.type === 'delete') {
        convertInlineNodes(n.children, curDir, { ...styles, strike: true }, out, plainParts, mentions);
      } else if (n.type === 'inlineCode' && typeof n.value === 'string') {
        out.push({ type: 'text', text: n.value, styles: { ...styles, code: true } });
        plainParts.push(n.value);
      } else if (n.type === 'link') {
        const linkContent: unknown[] = [];
        convertInlineNodes(n.children, curDir, styles, linkContent, plainParts, mentions);
        out.push({
          type: 'link',
          href: resolveAssetUrl(n.url || '', curDir),
          content: linkContent,
        });
      } else if (n.type === 'break') {
        out.push({ type: 'text', text: '\n', styles: { ...styles } });
        plainParts.push('\n');
      } else if (n.children) {
        convertInlineNodes(n.children, curDir, styles, out, plainParts, mentions);
      }
    }
  };

  for (const p of plannedPages) {
    if (!p.body.trim()) continue;
    const ast = parser.parse(p.body) as unknown as MdAstNode;
    const astChildren = ast.children ?? [];

    const emitChildren = (nodes: MdAstNode[], parentBlockId: string) => {
      // 收集本层级将生成的块，批量分配均匀 rank
      const pending: Array<{
        type: string;
        props: Record<string, unknown>;
        inlineContent: unknown[];
        plainText: string;
        mentions: string[];
        subLists: MdAstNode[];
      }> = [];

      for (const n of nodes) {
        if (n.type === 'heading') {
          const ic: unknown[] = [];
          const pt: string[] = [];
          const m = new Set<string>();
          convertInlineNodes(n.children, p.dirPath, {}, ic, pt, m);
          pending.push({
            type: 'heading',
            props: { level: Math.min(Math.max(n.depth ?? 2, 1), 3) },
            inlineContent: ic,
            plainText: pt.join(''),
            mentions: Array.from(m),
            subLists: [],
          });
        } else if (n.type === 'paragraph') {
          // 独立图片段落转成 image 块
          if (n.children?.length === 1 && n.children[0].type === 'image') {
            const img = n.children[0];
            pending.push({
              type: 'image',
              props: { url: resolveAssetUrl(img.url || '', p.dirPath), caption: img.alt || '' },
              inlineContent: [],
              plainText: img.alt || '',
              mentions: [],
              subLists: [],
            });
          } else {
            const ic: unknown[] = [];
            const pt: string[] = [];
            const m = new Set<string>();
            convertInlineNodes(n.children, p.dirPath, {}, ic, pt, m);
            pending.push({
              type: 'paragraph',
              props: {},
              inlineContent: ic,
              plainText: pt.join(''),
              mentions: Array.from(m),
              subLists: [],
            });
          }
        } else if (n.type === 'code') {
          pending.push({
            type: 'codeBlock',
            props: { language: n.lang || 'text' },
            inlineContent: n.value ? [{ type: 'text', text: n.value, styles: {} }] : [],
            plainText: n.value || '',
            mentions: [],
            subLists: [],
          });
        } else if (n.type === 'blockquote') {
          const ic: unknown[] = [];
          const pt: string[] = [];
          const m = new Set<string>();
          for (const child of n.children ?? []) {
            convertInlineNodes(child.children, p.dirPath, {}, ic, pt, m);
          }
          pending.push({
            type: 'quote',
            props: {},
            inlineContent: ic,
            plainText: pt.join(''),
            mentions: Array.from(m),
            subLists: [],
          });
        } else if (n.type === 'list') {
          for (const item of n.children ?? []) {
            if (item.type !== 'listItem') continue;
            const ic: unknown[] = [];
            const pt: string[] = [];
            const m = new Set<string>();
            const subLists: MdAstNode[] = [];
            for (const sub of item.children ?? []) {
              if (sub.type === 'list') subLists.push(sub);
              else convertInlineNodes(sub.children, p.dirPath, {}, ic, pt, m);
            }
            const isTask = typeof item.checked === 'boolean';
            pending.push({
              type: isTask ? 'checkListItem' : n.ordered ? 'numberedListItem' : 'bulletListItem',
              props: isTask ? { checked: item.checked } : {},
              inlineContent: ic,
              plainText: pt.join(''),
              mentions: Array.from(m),
              subLists,
            });
          }
        }
      }

      if (pending.length === 0) return;
      // 若挂载在页面根下，需排在该页已规划的子页面之后，避免与子页 rank 冲突
      const startRank = parentBlockId === p.id ? (childLastRank.get(p.id) ?? null) : null;
      const ranks = generateNKeysBetween(startRank, null, pending.length);
      if (parentBlockId === p.id) {
        childLastRank.set(p.id, ranks[ranks.length - 1]);
      }

      pending.forEach((item, idx) => {
        const blkId = uuidv7();
        importedBlocks++;
        ops.push({
          op: 'upsert_block',
          id: blkId,
          parent_id: parentBlockId,
          page_id: p.id,
          type: item.type,
          rank: ranks[idx],
          content: { props: item.props, inlineContent: item.inlineContent },
          plain_text: item.plainText,
          mentions: item.mentions,
        });
        if (item.subLists.length > 0) {
          emitChildren(item.subLists, blkId);
        }
      });
    };

    emitChildren(astChildren, p.id);
  }

  mutation.applyOps(ops, false);

  return {
    imported_pages: plannedPages.length,
    imported_blocks: importedBlocks,
    imported_assets: importedAssets,
    resolved_mentions: resolvedMentions,
    root_page_ids: rootPageIds,
  };
}
