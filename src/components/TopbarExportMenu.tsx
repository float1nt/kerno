import { useEffect, useRef, useState } from 'react';
import {
  Copy,
  FileSpreadsheet,
  FileUp,
  FolderUp,
  Loader2,
  Printer,
  Upload,
} from 'lucide-react';
import type { HydratedRow, PropertyDef, SelectOption } from '../../shared/types';
import { apiClient } from '../api/client';
import { buildEditorDocumentFromRows } from '../editor/converters';
import { serializePageToMarkdown } from '../editor/markdownSmartPaste';
import { useI18n } from '../i18n';
import { ICON_SIZE } from '../styles/tokens';
import { useWorkspaceStore } from '../store/workspaceStore';

function sanitizeFileStem(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

function formatDateYmd(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatPropertyCell(row: HydratedRow, prop: PropertyDef): string {
  const cell = row.properties[prop.id];
  if (!cell) return '';
  const options: SelectOption[] = prop.config?.options ?? [];
  switch (prop.prop_type) {
    case 'select': {
      if (!cell.text) return '';
      return options.find((o) => o.id === cell.text)?.label ?? cell.text;
    }
    case 'multi_select':
      return (cell.multi ?? [])
        .map((id) => options.find((o) => o.id === id)?.label ?? id)
        .join(', ');
    case 'checkbox':
      return cell.num === 1 ? 'true' : 'false';
    case 'date': {
      if (typeof cell.num !== 'number') return '';
      const start = formatDateYmd(cell.num);
      if (typeof cell.date_end === 'number' && Math.abs(cell.date_end - cell.num) > 1) {
        return `${start} ~ ${formatDateYmd(cell.date_end)}`;
      }
      return start;
    }
    case 'number':
      return typeof cell.num === 'number' ? String(cell.num) : '';
    case 'relation':
      return (cell.relations ?? []).map((r) => r.target_title).join(', ');
    default:
      return cell.text ?? '';
  }
}

export function TopbarExportMenu() {
  const activeId = useWorkspaceStore((s) => s.activeId);
  const activeType = useWorkspaceStore((s) => s.activeType);
  const navItems = useWorkspaceStore((s) => s.navItems);
  const flushActiveEditor = useWorkspaceStore((s) => s.flushActiveEditor);
  const showToast = useWorkspaceStore((s) => s.showToast);
  const { locale, t } = useI18n();

  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (!activeId) return null;

  const buildCurrentPageMarkdown = async () => {
    if (!(await flushActiveEditor())) return null;
    const bundle = await apiClient.loadPage(activeId);
    const meta = bundle.page.content as { title?: string };
    const title = meta.title || bundle.page.plain_text || t.untitledPage;
    const { initialBlocks } = buildEditorDocumentFromRows(bundle.page.id, bundle.blocks);
    const md = serializePageToMarkdown(title, initialBlocks, bundle.parent_db?.title);
    return { title, md };
  };

  const handleExportPageMarkdown = async () => {
    setOpen(false);
    setBusy(true);
    try {
      const built = await buildCurrentPageMarkdown();
      if (!built) return;
      const { title, md } = built;
      const stem = sanitizeFileStem(title, 'kerno-page');
      const savedPath = await apiClient.saveTextExport(
        `${stem}.md`,
        'md',
        md,
        'text/markdown;charset=utf-8',
      );
      if (savedPath) {
        showToast(locale === 'zh' ? `已导出 → ${savedPath}` : `Exported → ${savedPath}`);
      }
    } catch (err) {
      showToast(t.toastExportFailed(err instanceof Error ? err.message : String(err)));
    } finally {
      setBusy(false);
    }
  };

  const handleCopyPageMarkdown = async () => {
    setOpen(false);
    setBusy(true);
    try {
      const built = await buildCurrentPageMarkdown();
      if (!built) return;
      await navigator.clipboard.writeText(built.md);
      showToast(locale === 'zh' ? '已复制 Markdown 到剪贴板' : 'Copied Markdown');
    } catch {
      showToast(t.toastCopyFailed);
    } finally {
      setBusy(false);
    }
  };

  const handlePrintPdf = () => {
    setOpen(false);
    window.setTimeout(() => window.print(), 60);
  };

  const handleExportDatabaseDocs = async () => {
    setOpen(false);
    setBusy(true);
    try {
      if (!(await flushActiveEditor())) return;
      const res = await apiClient.exportDatabaseMarkdown(activeId);
      if (res) {
        showToast(
          locale === 'zh'
            ? `已导出 ${res.page_count} 篇文档与表格 → ${res.export_dir}`
            : `Exported ${res.page_count} document(s) → ${res.export_dir}`,
        );
      }
    } catch (err) {
      showToast(t.toastExportFailed(err instanceof Error ? err.message : String(err)));
    } finally {
      setBusy(false);
    }
  };

  const handleExportDatabaseTable = async (format: 'csv' | 'md') => {
    setOpen(false);
    setBusy(true);
    try {
      if (!(await flushActiveEditor())) return;
      // 分批拉取数据库全部记录，杜绝超过 10,000 条时静默截断
      const PAGE_SIZE = 2000;
      const first = await apiClient.queryDatabaseView({
        db_id: activeId,
        sorts: [],
        limit: PAGE_SIZE,
        offset: 0,
      });
      const allRows: HydratedRow[] = [...first.rows];
      const seenIds = new Set(allRows.map((r) => r.block.id));
      let offset = allRows.length;
      while (allRows.length < first.total) {
        const batch = await apiClient.queryDatabaseView({
          db_id: activeId,
          sorts: [],
          limit: PAGE_SIZE,
          offset,
        });
        if (batch.rows.length === 0) break;
        offset += batch.rows.length;
        for (const r of batch.rows) {
          if (!seenIds.has(r.block.id)) {
            seenIds.add(r.block.id);
            allRows.push(r);
          }
        }
      }
      if (allRows.length !== first.total) {
        showToast(
          locale === 'zh'
            ? `导出中断：预期 ${first.total} 条，实际仅读取 ${allRows.length} 条`
            : `Incomplete export: expected ${first.total} rows, got ${allRows.length}`,
        );
        return;
      }

      const nav = navItems.find((n) => n.id === activeId);
      const dbTitle = nav?.title || t.untitledDb;
      const stem = sanitizeFileStem(dbTitle, 'kerno-database');
      const headers = [locale === 'zh' ? '标题' : 'Title', ...first.property_defs.map((p) => p.name)];

      const rowsData = allRows.map((row) => {
        const meta = row.block.content as { title?: string };
        const rowTitle = meta.title || row.block.plain_text || t.untitled;
        return [rowTitle, ...first.property_defs.map((p) => formatPropertyCell(row, p))];
      });

      if (format === 'csv') {
        const escCsv = (v: string) =>
          v.includes(',') || v.includes('"') || v.includes('\n')
            ? `"${v.replace(/"/g, '""')}"`
            : v;
        const csv =
          '\uFEFF' +
          [headers, ...rowsData].map((r) => r.map(escCsv).join(',')).join('\n') +
          '\n';
        const savedPath = await apiClient.saveTextExport(
          `${stem}.csv`,
          'csv',
          csv,
          'text/csv;charset=utf-8',
        );
        if (savedPath) {
          showToast(locale === 'zh' ? `已导出 → ${savedPath}` : `Exported → ${savedPath}`);
        }
      } else {
        const escMd = (v: string) => v.replace(/\|/g, '\\|').replace(/\n/g, ' ');
        const lines = [
          `# ${dbTitle}`,
          '',
          `| ${headers.map(escMd).join(' | ')} |`,
          `| ${headers.map(() => '---').join(' | ')} |`,
          ...rowsData.map((r) => `| ${r.map(escMd).join(' | ')} |`),
          '',
        ];
        const savedPath = await apiClient.saveTextExport(
          `${stem}.md`,
          'md',
          lines.join('\n'),
          'text/markdown;charset=utf-8',
        );
        if (savedPath) {
          showToast(locale === 'zh' ? `已导出 → ${savedPath}` : `Exported → ${savedPath}`);
        }
      }
    } catch (err) {
      showToast(t.toastExportFailed(err instanceof Error ? err.message : String(err)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={wrapRef} className="page-export-wrap">
      <button
        type="button"
        className={`topbar-icon-btn ${open ? 'active' : ''}`}
        disabled={busy}
        title={locale === 'zh' ? '导出' : 'Export'}
        aria-label={locale === 'zh' ? '导出' : 'Export'}
        onClick={() => setOpen((v) => !v)}
      >
        {busy ? <Loader2 size={ICON_SIZE.md} className="spin" /> : <Upload size={ICON_SIZE.md} />}
      </button>

      {open && (
        <div className="page-export-menu" role="menu">
          {activeType === 'page' ? (
            <>
              <button
                type="button"
                className="page-export-item"
                role="menuitem"
                onClick={() => void handleExportPageMarkdown()}
              >
                <FileUp size={14} />
                <span>{locale === 'zh' ? '导出 Markdown' : 'Export Markdown'}</span>
              </button>
              <button
                type="button"
                className="page-export-item"
                role="menuitem"
                onClick={() => void handleCopyPageMarkdown()}
              >
                <Copy size={14} />
                <span>{locale === 'zh' ? '复制为 Markdown' : 'Copy as Markdown'}</span>
              </button>
              <div className="page-export-sep" />
              <button
                type="button"
                className="page-export-item"
                role="menuitem"
                onClick={handlePrintPdf}
              >
                <Printer size={14} />
                <span>{locale === 'zh' ? '打印 / 导出 PDF' : 'Print / Export PDF'}</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="page-export-item"
                role="menuitem"
                onClick={() => void handleExportDatabaseDocs()}
              >
                <FolderUp size={14} />
                <span>{locale === 'zh' ? '导出全部文档' : 'Export all documents'}</span>
              </button>
              <div className="page-export-sep" />
              <button
                type="button"
                className="page-export-item"
                role="menuitem"
                onClick={() => void handleExportDatabaseTable('csv')}
              >
                <FileSpreadsheet size={14} />
                <span>{locale === 'zh' ? '导出表格 CSV' : 'Export table CSV'}</span>
              </button>
              <button
                type="button"
                className="page-export-item"
                role="menuitem"
                onClick={() => void handleExportDatabaseTable('md')}
              >
                <FileUp size={14} />
                <span>{locale === 'zh' ? '导出表格 Markdown' : 'Export table Markdown'}</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
