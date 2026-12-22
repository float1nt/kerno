import { useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  FilePlus,
  FolderOutput,
  FolderUp,
  Plus,
  RotateCcw,
  Search,
  Settings,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { MarkdownImportAsset, MarkdownImportFile, NavItem } from '../../shared/types';
import { apiClient } from '../api/client';
import { useWorkspaceStore, type DropPlacement } from '../store/workspaceStore';

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg)$/i;
const MD_EXT_RE = /\.m(d|arkdown)$/i;

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function Sidebar() {
  const navItems = useWorkspaceStore((s) => s.navItems);
  const activeId = useWorkspaceStore((s) => s.activeId);
  const trashItems = useWorkspaceStore((s) => s.trashItems);
  const trashOpen = useWorkspaceStore((s) => s.trashOpen);
  const selectItem = useWorkspaceStore((s) => s.selectItem);
  const createPage = useWorkspaceStore((s) => s.createPage);
  const createDatabase = useWorkspaceStore((s) => s.createDatabase);
  const moveNavItem = useWorkspaceStore((s) => s.moveNavItem);
  const deleteItem = useWorkspaceStore((s) => s.deleteItem);
  const restoreItem = useWorkspaceStore((s) => s.restoreItem);
  const refreshNav = useWorkspaceStore((s) => s.refreshNav);
  const setSearchOpen = useWorkspaceStore((s) => s.setSearchOpen);
  const setTrashOpen = useWorkspaceStore((s) => s.setTrashOpen);
  const setSettingsOpen = useWorkspaceStore((s) => s.setSettingsOpen);
  const showToast = useWorkspaceStore((s) => s.showToast);
  const flushActiveEditor = useWorkspaceStore((s) => s.flushActiveEditor);

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [busyAction, setBusyAction] = useState(false);

  // 侧边栏拖拽状态
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string | null; placement: DropPlacement } | null>(
    null,
  );

  const mdFileInputRef = useRef<HTMLInputElement | null>(null);
  const mdDirInputRef = useRef<HTMLInputElement | null>(null);

  // 使用 nav_parent_id 组装树（包含位于缩进块内的子页面，绝不丢失节点）
  const byParent = new Map<string, NavItem[]>();
  for (const item of navItems) {
    const key = item.nav_parent_id ?? '__ROOT__';
    const list = byParent.get(key) ?? [];
    list.push(item);
    byParent.set(key, list);
  }
  for (const list of byParent.values()) {
    list.sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
  }

  const handleExportJson = async () => {
    setExportMenuOpen(false);
    setBusyAction(true);
    try {
      await flushActiveEditor();
      const payload = await apiClient.exportWorkspace();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `private-notion-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('已下载 JSON 全量结构化备份');
    } finally {
      setBusyAction(false);
    }
  };

  const handleExportMarkdownDir = async () => {
    setExportMenuOpen(false);
    setBusyAction(true);
    try {
      await flushActiveEditor();
      const res = await apiClient.exportMarkdownDirectory();
      showToast(
        `已导出 ${res.page_count} 页面 / ${res.database_count} 数据库 / ${res.asset_count} 附件 → ${res.export_dir}`,
      );
    } catch (err) {
      showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(false);
    }
  };

  const handleImportFileList = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setBusyAction(true);
    try {
      await flushActiveEditor();
      const mdFiles: MarkdownImportFile[] = [];
      const assets: MarkdownImportAsset[] = [];

      for (const file of Array.from(fileList)) {
        const relPath =
          (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        if (MD_EXT_RE.test(file.name)) {
          mdFiles.push({ path: relPath, content: await file.text() });
        } else if (IMAGE_EXT_RE.test(file.name) && file.size <= 10 * 1024 * 1024) {
          assets.push({
            path: relPath,
            data_base64: arrayBufferToBase64(await file.arrayBuffer()),
          });
        }
      }

      if (mdFiles.length === 0) {
        showToast('未找到可导入的 .md / .markdown 文件');
        return;
      }

      const res = await apiClient.importMarkdownFiles(mdFiles, assets);
      await refreshNav();
      if (res.root_page_ids[0]) {
        await selectItem(res.root_page_ids[0], 'page');
      }
      showToast(
        `导入完成：${res.imported_pages} 页面、${res.imported_blocks} 块、自动建立 ${res.resolved_mentions} 条双向链接`,
      );
    } catch (err) {
      showToast(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(false);
      if (mdFileInputRef.current) mdFileInputRef.current.value = '';
      if (mdDirInputRef.current) mdDirInputRef.current.value = '';
    }
  };

  const renderTree = (parentKey: string, depth: number) => {
    const children = byParent.get(parentKey) ?? [];
    return children.map((item) => {
      const subItems = byParent.get(item.id) ?? [];
      const hasChildren = subItems.length > 0;
      const isCollapsed = Boolean(collapsed[item.id]);
      const isActive = activeId === item.id;
      const isDragging = dragId === item.id;
      const activeDrop = dropTarget?.id === item.id ? dropTarget.placement : null;

      return (
        <div key={item.id}>
          <div
            draggable
            className={[
              'nav-row',
              isActive ? 'active' : '',
              isDragging ? 'dragging' : '',
              activeDrop ? `drop-${activeDrop}` : '',
            ]
              .filter(Boolean)
              .join(' ')}
            style={{ paddingLeft: 10 + depth * 14 }}
            onClick={() => void selectItem(item.id, item.type)}
            onDragStart={(e) => {
              setDragId(item.id);
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', item.id);
            }}
            onDragEnd={() => {
              setDragId(null);
              setDropTarget(null);
            }}
            onDragOver={(e) => {
              if (!dragId || dragId === item.id) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';

              const rect = e.currentTarget.getBoundingClientRect();
              const ratio = (e.clientY - rect.top) / Math.max(rect.height, 1);

              let placement: DropPlacement;
              if (item.type === 'database') {
                // 数据库禁止 inside 落点，只允许同级上下重排
                placement = ratio < 0.5 ? 'before' : 'after';
              } else if (ratio < 0.25) {
                placement = 'before';
              } else if (ratio > 0.75) {
                placement = 'after';
              } else {
                placement = 'inside';
              }

              setDropTarget({ id: item.id, placement });
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              setDropTarget((prev) => (prev?.id === item.id ? null : prev));
            }}
            onDrop={(e) => {
              e.preventDefault();
              const currentDrag = dragId || e.dataTransfer.getData('text/plain');
              const placement = dropTarget?.id === item.id ? dropTarget.placement : 'after';
              setDragId(null);
              setDropTarget(null);
              if (currentDrag && currentDrag !== item.id) {
                if (placement === 'inside') {
                  setCollapsed((prev) => ({ ...prev, [item.id]: false }));
                }
                void moveNavItem(currentDrag, item.id, placement);
              }
            }}
          >
            <button
              type="button"
              className="nav-toggle-btn"
              style={{ visibility: hasChildren ? 'visible' : 'hidden' }}
              onClick={(e) => {
                e.stopPropagation();
                setCollapsed((prev) => ({ ...prev, [item.id]: !prev[item.id] }));
              }}
            >
              {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
            </button>

            <span className="nav-icon">{item.icon}</span>
            <span className="nav-title">{item.title}</span>

            <div className="nav-actions" onClick={(e) => e.stopPropagation()}>
              {item.type === 'page' && (
                <button
                  type="button"
                  title="新建子页面"
                  onClick={() => {
                    setCollapsed((prev) => ({ ...prev, [item.id]: false }));
                    void createPage(item.id);
                  }}
                >
                  <Plus size={13} />
                </button>
              )}
              <button type="button" title="移入回收站" onClick={() => void deleteItem(item.id)}>
                <Trash2 size={13} />
              </button>
            </div>
          </div>
          {hasChildren && !isCollapsed && renderTree(item.id, depth + 1)}
        </div>
      );
    });
  };

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">
        <img src="/kerno-icon.svg" alt="Kerno" className="brand-dot" />
        <div>
          <div className="brand-name">Kerno</div>
          <div className="brand-sub">Local-First SQLite</div>
        </div>
        <button
          type="button"
          className="brand-settings-btn"
          title="设置与本地存储"
          onClick={() => setSettingsOpen(true)}
        >
          <Settings size={15} />
        </button>
      </div>

      <button type="button" className="sidebar-search-btn" onClick={() => setSearchOpen(true)}>
        <Search size={14} />
        <span>全局检索...</span>
        <kbd>⌘K</kbd>
      </button>

      <div className="sidebar-section-header">
        <span>工作区</span>
        <div className="sidebar-create-btns">
          <button type="button" title="新建页面" onClick={() => void createPage(null)}>
            <FilePlus size={14} />
          </button>
          <button type="button" title="新建数据库" onClick={() => void createDatabase(null)}>
            <Database size={14} />
          </button>
        </div>
      </div>

      <nav className="sidebar-tree">
        {renderTree('__ROOT__', 0)}

        {/* 拖放至此区域可将深层子页面移回工作区根目录 */}
        {dragId && (
          <div
            className={`root-drop-zone ${dropTarget?.id === null ? 'active' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDropTarget({ id: null, placement: 'after' });
            }}
            onDragLeave={() => setDropTarget((prev) => (prev?.id === null ? null : prev))}
            onDrop={(e) => {
              e.preventDefault();
              const currentDrag = dragId || e.dataTransfer.getData('text/plain');
              setDragId(null);
              setDropTarget(null);
              if (currentDrag) void moveNavItem(currentDrag, null, 'after');
            }}
          >
            松手移回工作区根目录
          </div>
        )}
      </nav>

      {/* 隐藏文件/目录选择器（批量导入 Markdown） */}
      <input
        ref={mdFileInputRef}
        type="file"
        multiple
        accept=".md,.markdown,image/*"
        style={{ display: 'none' }}
        onChange={(e) => void handleImportFileList(e.target.files)}
      />
      <input
        ref={mdDirInputRef}
        type="file"
        // @ts-expect-error webkitdirectory 为标准 Chromium/Safari 目录选择属性
        webkitdirectory=""
        multiple
        style={{ display: 'none' }}
        onChange={(e) => void handleImportFileList(e.target.files)}
      />

      <div className="sidebar-footer">
        <button
          type="button"
          className="sidebar-footer-btn"
          onClick={() => {
            setExportMenuOpen(false);
            setTrashOpen(!trashOpen);
          }}
        >
          <Trash2 size={13} /> 回收站
        </button>
        <button
          type="button"
          className="sidebar-footer-btn"
          disabled={busyAction}
          onClick={() => {
            setTrashOpen(false);
            setExportMenuOpen((v) => !v);
          }}
        >
          <FolderOutput size={13} /> {busyAction ? '处理中...' : '导入/导出'}
        </button>
      </div>

      {exportMenuOpen && (
        <div className="io-popover">
          <div className="trash-header">
            <strong>Markdown 迁移与备份</strong>
            <button type="button" onClick={() => setExportMenuOpen(false)}>
              <X size={14} />
            </button>
          </div>
          <div className="io-menu-list">
            <button
              type="button"
              className="io-menu-item"
              onClick={() => {
                setExportMenuOpen(false);
                mdDirInputRef.current?.click();
              }}
            >
              <FolderUp size={15} />
              <div>
                <strong>导入 Markdown 文件夹</strong>
                <span>保留目录层级、附件与 [[双链]]</span>
              </div>
            </button>
            <button
              type="button"
              className="io-menu-item"
              onClick={() => {
                setExportMenuOpen(false);
                mdFileInputRef.current?.click();
              }}
            >
              <Upload size={15} />
              <div>
                <strong>导入单个或多个 .md 文件</strong>
                <span>支持 GFM 任务列表、代码块与双链</span>
              </div>
            </button>
            <div className="io-divider" />
            <button
              type="button"
              className="io-menu-item"
              onClick={() => void handleExportMarkdownDir()}
            >
              <FolderOutput size={15} />
              <div>
                <strong>导出到本地 Markdown 目录</strong>
                <span>写入 data/exports/ 含层级 .md、表格与 assets</span>
              </div>
            </button>
            <button type="button" className="io-menu-item" onClick={() => void handleExportJson()}>
              <Download size={15} />
              <div>
                <strong>下载 JSON 全量备份</strong>
                <span>包含数据库 Schema 与全部属性值</span>
              </div>
            </button>
          </div>
        </div>
      )}

      {trashOpen && (
        <div className="trash-popover">
          <div className="trash-header">
            <strong>回收站 ({trashItems.length})</strong>
            <button type="button" onClick={() => setTrashOpen(false)}>
              <X size={14} />
            </button>
          </div>
          <div className="trash-list">
            {trashItems.length === 0 ? (
              <div className="trash-empty">回收站为空</div>
            ) : (
              trashItems.map((t) => (
                <div key={t.id} className="trash-row">
                  <div className="trash-info">
                    <span>{t.icon}</span>
                    <span className="trash-title">{t.title}</span>
                    {t.descendant_count > 0 && (
                      <span className="trash-sub">含 {t.descendant_count} 块</span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="restore-btn"
                    title="精准恢复子树与 FTS5 索引"
                    onClick={() => void restoreItem(t.id)}
                  >
                    <RotateCcw size={13} /> 恢复
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
