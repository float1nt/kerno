import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openWorkspace } from './db.ts';
import {
  exportDatabaseMarkdownDirectory,
  exportMarkdownDirectory,
  importMarkdownFiles,
} from './markdownIO.ts';
import type {
  BoardQuerySpec,
  MarkdownImportAsset,
  MarkdownImportFile,
  MutationOp,
  ViewQuerySpec,
} from '../shared/types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.NOTION_DB_PATH || path.join(__dirname, '..', 'data', 'workspace.db');
const EXPORTS_DIR = path.join(path.dirname(DB_PATH), 'exports');
const PORT = Number(process.env.PORT || 3456);
const MAX_JSON_BYTES = 20 * 1024 * 1024;  // 20MB 文本/批量导入上限，防 OOM
const MAX_ASSET_BYTES = 50 * 1024 * 1024; // 50MB 单附件上限

const runtime = openWorkspace(DB_PATH, true);

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(payload);
}

class PayloadTooLargeError extends Error {}

async function readBody(req: http.IncomingMessage, maxBytes = MAX_JSON_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError(`Payload exceeds limit (${Math.round(maxBytes / 1024 / 1024)}MB)`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    const pathname = url.pathname;

    // GET /api/nav
    if (req.method === 'GET' && pathname === '/api/nav') {
      sendJson(res, 200, runtime.query.getNavTree());
      return;
    }

    // GET /api/pages/:id
    if (req.method === 'GET' && pathname.startsWith('/api/pages/')) {
      const pageId = decodeURIComponent(pathname.slice('/api/pages/'.length));
      sendJson(res, 200, runtime.query.loadPage(pageId));
      return;
    }

    // POST /api/ops  （唯一写库入口，与 Tauri apply_ops 协议完全一致）
    if (req.method === 'POST' && pathname === '/api/ops') {
      const raw = (await readBody(req)).toString('utf-8');
      const { ops, recordUndo = true } = JSON.parse(raw) as { ops: MutationOp[]; recordUndo?: boolean };
      const result = runtime.mutation.applyOps(ops, recordUndo);
      sendJson(res, 200, result);
      return;
    }

    // POST /api/undo
    if (req.method === 'POST' && pathname === '/api/undo') {
      const raw = (await readBody(req)).toString('utf-8');
      const { tx_id } = JSON.parse(raw) as { tx_id: string };
      sendJson(res, 200, runtime.mutation.undoTx(tx_id));
      return;
    }

    // POST /api/database/query  （两阶段多视图查询编译器）
    if (req.method === 'POST' && pathname === '/api/database/query') {
      const raw = (await readBody(req)).toString('utf-8');
      const spec = JSON.parse(raw) as ViewQuerySpec;
      sendJson(res, 200, runtime.query.queryDatabaseView(spec));
      return;
    }

    // POST /api/database/board  （看板多列分组查询）
    if (req.method === 'POST' && pathname === '/api/database/board') {
      const raw = (await readBody(req)).toString('utf-8');
      const spec = JSON.parse(raw) as BoardQuerySpec;
      sendJson(res, 200, runtime.query.queryBoardView(spec));
      return;
    }

    // GET /api/database/:id/options?q=...&limit=50  （Relation 关联候选项）
    if (req.method === 'GET' && pathname.startsWith('/api/database/') && pathname.endsWith('/options')) {
      const dbId = decodeURIComponent(
        pathname.slice('/api/database/'.length, -'/options'.length),
      );
      const q = url.searchParams.get('q') || '';
      const limit = Number(url.searchParams.get('limit') || 50);
      sendJson(res, 200, runtime.query.getDatabaseRowOptions(dbId, q, limit));
      return;
    }

    // GET /api/search?q=...&limit=30
    if (req.method === 'GET' && pathname === '/api/search') {
      const q = url.searchParams.get('q') || '';
      const limit = Number(url.searchParams.get('limit') || 30);
      sendJson(res, 200, runtime.query.searchFts(q, limit));
      return;
    }

    // GET /api/trash
    if (req.method === 'GET' && pathname === '/api/trash') {
      sendJson(res, 200, runtime.query.getTrash());
      return;
    }

    // GET /api/export  （JSON 全量备份）
    if (req.method === 'GET' && pathname === '/api/export') {
      sendJson(res, 200, runtime.query.exportWorkspace());
      return;
    }

    // POST /api/databases/:id/export/markdown  （单库全部文档导出）
    const dbExportMatch =
      req.method === 'POST' && pathname.match(/^\/api\/databases\/([^/]+)\/export\/markdown$/);
    if (dbExportMatch) {
      const dbId = decodeURIComponent(dbExportMatch[1]);
      const result = exportDatabaseMarkdownDirectory(
        runtime.db,
        runtime.query,
        dbId,
        runtime.assetsDir,
        EXPORTS_DIR,
      );
      sendJson(res, 200, result);
      return;
    }

    // POST /api/export/markdown  （导出真实本地 Markdown 目录树 + 附件 + 数据库表格）
    if (req.method === 'POST' && pathname === '/api/export/markdown') {
      const result = exportMarkdownDirectory(
        runtime.db,
        runtime.query,
        runtime.assetsDir,
        EXPORTS_DIR,
      );
      sendJson(res, 200, result);
      return;
    }

    // POST /api/import/markdown  （两遍解析批量导入 Markdown 与双链）
    if (req.method === 'POST' && pathname === '/api/import/markdown') {
      const raw = (await readBody(req, MAX_JSON_BYTES)).toString('utf-8');
      const { files = [], assets = [] } = JSON.parse(raw) as {
        files?: MarkdownImportFile[];
        assets?: MarkdownImportAsset[];
      };
      const result = importMarkdownFiles(
        runtime.db,
        runtime.mutation,
        runtime.assetsDir,
        files,
        assets,
      );
      sendJson(res, 200, result);
      return;
    }

    // GET /api/workspace/info  （存储与运行内核元信息）
    if (req.method === 'GET' && pathname === '/api/workspace/info') {
      const dbSize = fs.existsSync(runtime.dbPath) ? fs.statSync(runtime.dbPath).size : 0;
      let assetCount = 0;
      let assetBytes = 0;
      if (fs.existsSync(runtime.assetsDir)) {
        for (const entry of fs.readdirSync(runtime.assetsDir)) {
          const full = path.join(runtime.assetsDir, entry);
          const st = fs.statSync(full);
          if (st.isFile()) {
            assetCount++;
            assetBytes += st.size;
          }
        }
      }
      const counts = runtime.db
        .prepare(
          "SELECT COUNT(*) AS blocks, SUM(CASE WHEN type IN ('page', 'database') THEN 1 ELSE 0 END) AS pages FROM blocks WHERE deleted_at IS NULL",
        )
        .get() as { blocks: number; pages: number };

      sendJson(res, 200, {
        runtime: 'web',
        db_path: runtime.dbPath,
        db_size_bytes: dbSize,
        assets_dir: runtime.assetsDir,
        asset_count: assetCount,
        asset_bytes: assetBytes,
        device_id: runtime.deviceId,
        block_count: Number(counts.blocks || 0),
        page_count: Number(counts.pages || 0),
      });
      return;
    }

    // POST /api/assets/gc  （附件离线垃圾回收：含回收站内引用保护 + 宽限期）
    if (req.method === 'POST' && pathname === '/api/assets/gc') {
      const raw = (await readBody(req)).toString('utf-8');
      const { grace_days = 7 } = raw ? (JSON.parse(raw) as { grace_days?: number }) : {};
      const rows = runtime.db.prepare('SELECT content FROM blocks').all() as Array<{ content: string }>;
      const referenced = new Set<string>();
      const re = /\/api\/assets\/([a-zA-Z0-9._-]+)/g;
      for (const r of rows) {
        let m: RegExpExecArray | null;
        while ((m = re.exec(r.content)) !== null) {
          referenced.add(m[1]);
        }
      }
      const cutoff = Date.now() - Math.max(0, Number(grace_days)) * 86400_000;
      let scanned = 0;
      let deletedCount = 0;
      let freedBytes = 0;
      if (fs.existsSync(runtime.assetsDir)) {
        for (const name of fs.readdirSync(runtime.assetsDir)) {
          const full = path.join(runtime.assetsDir, name);
          const st = fs.statSync(full);
          if (!st.isFile()) continue;
          scanned++;
          if (!referenced.has(name) && st.mtimeMs <= cutoff) {
            fs.unlinkSync(full);
            deletedCount++;
            freedBytes += st.size;
          }
        }
      }
      sendJson(res, 200, { scanned, deleted_count: deletedCount, freed_bytes: freedBytes });
      return;
    }

    // POST /api/assets  （本地 SHA-256 去重附件存储，不进 SQLite BLOB）
    if (req.method === 'POST' && pathname === '/api/assets') {
      const buf = await readBody(req, MAX_ASSET_BYTES);
      const ext = (url.searchParams.get('ext') || 'bin').replace(/[^a-zA-Z0-9]/g, '').slice(0, 10) || 'bin';
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      const filename = `${hash}.${ext}`;
      const target = path.join(runtime.assetsDir, filename);
      if (!fs.existsSync(target)) {
        fs.writeFileSync(target, buf);
      }
      sendJson(res, 200, { url: `/api/assets/${filename}`, hash, size: buf.length });
      return;
    }

    // GET /api/assets/:filename
    if (req.method === 'GET' && pathname.startsWith('/api/assets/')) {
      const filename = path.basename(pathname.slice('/api/assets/'.length));
      const target = path.join(runtime.assetsDir, filename);
      if (!fs.existsSync(target)) {
        sendJson(res, 404, { error: 'Asset not found' });
        return;
      }
      const ext = path.extname(filename).toLowerCase();
      const mimeMap: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.pdf': 'application/pdf',
      };
      res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
      fs.createReadStream(target).pipe(res);
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendJson(res, 413, { error: err.message });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, 500, { error: message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[private-notion] Local SQLite engine ready at http://127.0.0.1:${PORT}`);
  console.log(`[private-notion] DB: ${runtime.dbPath} (device=${runtime.deviceId})`);
});

process.on('SIGINT', () => {
  runtime.close();
  process.exit(0);
});
