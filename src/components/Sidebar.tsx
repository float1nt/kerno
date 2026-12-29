import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronDown,
  ChevronRight,
  Columns2,
  Database,
  Download,
  FileDown,
  FilePlus,
  FolderDown,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Search,
  Settings,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import type { MarkdownImportAsset, MarkdownImportFile, NavItem } from '../../shared/types';
import { apiClient } from '../api/client';
import { useI18n } from '../i18n';
import { formatShortcut } from '../utils/platform';
import { useWorkspaceStore, type DropPlacement } from '../store/workspaceStore';
import { BlockIcon } from './icons/BlockIcon';
import { IconPicker } from './icons/IconPicker';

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
  const primaryId = useWorkspaceStore((s) => s.primaryId);
  const splitId = useWorkspaceStore((s) => s.splitId);
  const favoriteIds = useWorkspaceStore((s) => s.favoriteIds);
  const trashItems = useWorkspaceStore((s) => s.trashItems);
  const trashOpen = useWorkspaceStore((s) => s.trashOpen);
  const selectItem = useWorkspaceStore((s) => s.selectItem);
  const openTab = useWorkspaceStore((s) => s.openTab);
  const openInSplit = useWorkspaceStore((s) => s.openInSplit);
  const toggleFavorite = useWorkspaceStore((s) => s.toggleFavorite);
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
  const updateItemIcon = useWorkspaceStore((s) => s.updateItemIcon);
  const sidebarOpen = useWorkspaceStore((s) => s.sidebarOpen);
  const sidebarWidth = useWorkspaceStore((s) => s.sidebarWidth);
  const setSidebarOpen = useWorkspaceStore((s) => s.setSidebarOpen);
  const setSidebarWidth = useWorkspaceStore((s) => s.setSidebarWidth);
  const { locale, t } = useI18n();

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [favoritesCollapsed, setFavoritesCollapsed] = useState(false);
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [iconPickerTarget, setIconPickerTarget] = useState<{
    id: string;
    type: 'page' | 'database';
    icon: string;
    anchorEl: HTMLElement;
  } | null>(null);
  const [rowMenu, setRowMenu] = useState<{
    item: NavItem;
    x: number;
    y: number;
  } | null>(null);

  // 侧边栏拖拽状态
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string | null; placement: DropPlacement } | null>(
    null,
  );

  const mdFileInputRef = useRef<HTMLInputElement | null>(null);
  const mdDirInputRef = useRef<HTMLInputElement | null>(null);
  const importMenuRef = useRef<HTMLDivElement | null>(null);
  const rowMenuRef = useRef<HTMLDivElement | null>(null);

  const openRowMenuAtPoint = (item: NavItem, rawX: number, rawY: number) => {
    const menuW = 164;
    const menuH = item.type === 'page' ? 168 : 136;
    const x = Math.max(8, Math.min(rawX, window.innerWidth - menuW - 8));
    const y = Math.max(8, Math.min(rawY, window.innerHeight - menuH - 8));
    setRowMenu({ item, x, y });
  };

  const openRowMenuFromButton = (item: NavItem, anchorEl: HTMLElement) => {
    if (rowMenu?.item.id === item.id) {
      setRowMenu(null);
      return;
    }
    const rect = anchorEl.getBoundingClientRect();
    openRowMenuAtPoint(item, rect.right + 4, rect.top);
  };

  useEffect(() => {
    if (!rowMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rowMenuRef.current && !rowMenuRef.current.contains(e.target as Node)) {
        setRowMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setRowMenu(null);
    };
    const onScroll = () => setRowMenu(null);
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [rowMenu]);

  useEffect(() => {
    if (!importMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (importMenuRef.current && !importMenuRef.current.contains(e.target as Node)) {
        setImportMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setImportMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [importMenuOpen]);

  // 使用 nav_parent_id 组装树（包含位于缩进块内的子页面，绝不丢失节点）
  const navById = new Map(navItems.map((n) => [n.id, n]));
  const favoriteItems = favoriteIds
    .map((id) => navById.get(id))
    .filter((n): n is NavItem => Boolean(n));
  const favoriteSet = new Set(favoriteIds);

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

  const handleImportFileList = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setBusyAction(true);
    try {
      if (!(await flushActiveEditor())) return;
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
        showToast(t.toastNoMdFiles);
        return;
      }

      const res = await apiClient.importMarkdownFiles(mdFiles, assets);
      await refreshNav();
      if (res.root_page_ids[0]) {
        await selectItem(res.root_page_ids[0], 'page');
      }
      showToast(t.toastMdImported(res.imported_pages, res.imported_blocks, res.resolved_mentions));
    } catch (err) {
      showToast(t.toastImportFailed(err instanceof Error ? err.message : String(err)));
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
              rowMenu?.item.id === item.id ? 'menu-open' : '',
              isDragging ? 'dragging' : '',
              activeDrop ? `drop-${activeDrop}` : '',
            ]
              .filter(Boolean)
              .join(' ')}
            style={{ paddingLeft: 10 + depth * 14 }}
            onContextMenu={(e) => {
              e.preventDefault();
              openRowMenuAtPoint(item, e.clientX, e.clientY);
            }}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey) {
                void openTab(item.id, item.type, { background: e.shiftKey });
                return;
              }
              void selectItem(item.id, item.type);
            }}
            onAuxClick={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                void openTab(item.id, item.type, { background: true });
              }
            }}
            onDragStart={(e) => {
              setDragId(item.id);
              (window as unknown as { __kernoDragNavId?: string }).__kernoDragNavId = item.id;
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', item.id);
              e.dataTransfer.setData(
                'application/x-kerno-nav',
                JSON.stringify({ id: item.id, type: item.type }),
              );
            }}
            onDragEnd={() => {
              setDragId(null);
              (window as unknown as { __kernoDragNavId?: string }).__kernoDragNavId = undefined;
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

            <button
              type="button"
              className="nav-icon-btn"
              title={t.changeIcon}
              aria-label={t.changeIcon}
              onClick={(e) => {
                e.stopPropagation();
                const el = e.currentTarget;
                setIconPickerTarget((prev) =>
                  prev?.id === item.id
                    ? null
                    : { id: item.id, type: item.type, icon: item.icon, anchorEl: el },
                );
              }}
            >
              <BlockIcon icon={item.icon} fallback={item.type} size={15} />
            </button>
            <span className="nav-title">{item.title}</span>

            <div className="nav-actions" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                title={locale === 'zh' ? '更多操作' : 'More actions'}
                aria-label={locale === 'zh' ? '更多操作' : 'More actions'}
                onClick={(e) => openRowMenuFromButton(item, e.currentTarget)}
              >
                <MoreHorizontal size={14} />
              </button>
            </div>
          </div>
          {hasChildren && !isCollapsed && renderTree(item.id, depth + 1)}
        </div>
      );
    });
  };

  const handleStartResize = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = sidebarWidth;
    setResizing(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMouseMove = (ev: MouseEvent) => {
      const next = startWidth + (ev.clientX - startX);
      if (next < 120) {
        setSidebarOpen(false);
        cleanup();
        return;
      }
      setSidebarWidth(next);
    };

    const cleanup = () => {
      setResizing(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', cleanup);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', cleanup);
  };

  return (
    <aside
      className={`sidebar ${sidebarOpen ? '' : 'is-collapsed'} ${resizing ? 'is-resizing' : ''}`}
      style={sidebarOpen ? { width: sidebarWidth, minWidth: sidebarWidth } : undefined}
      aria-hidden={!sidebarOpen}
    >
      <div className="sidebar-brand">
        <svg
          className="brand-dot"
          viewBox="88 88 848 848"
          width="30"
          height="30"
          role="img"
          aria-label="Kerno"
        >
          <defs>
            <linearGradient id="kerno-brand-bg" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#FDFCFA" />
              <stop offset="55%" stopColor="#F2EFE9" />
              <stop offset="100%" stopColor="#E3DFD6" />
            </linearGradient>
            <linearGradient id="kerno-brand-ink" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#2E3036" />
              <stop offset="100%" stopColor="#131418" />
            </linearGradient>
            <linearGradient id="kerno-brand-coral" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#FF784E" />
              <stop offset="55%" stopColor="#F04E30" />
              <stop offset="100%" stopColor="#C8331B" />
            </linearGradient>
          </defs>
          <rect x="88" y="88" width="848" height="848" rx="192" fill="url(#kerno-brand-bg)" />
          <g transform="translate(0, 14)" opacity="0.11" fill="#1C1917">
            <rect x="292" y="252" width="124" height="520" rx="34" />
            <path d="M 454 476 L 636 270 C 653 250 683 248 703 265 L 728 287 C 748 304 750 334 733 354 L 548 564 C 531 584 501 586 481 569 L 456 547 C 436 530 437 496 454 476 Z" />
          </g>
          <rect x="292" y="252" width="124" height="520" rx="34" fill="url(#kerno-brand-ink)" />
          <path
            d="M 454 476 L 636 270 C 653 250 683 248 703 265 L 728 287 C 748 304 750 334 733 354 L 548 564 C 531 584 501 586 481 569 L 456 547 C 436 530 437 496 454 476 Z"
            fill="url(#kerno-brand-ink)"
          />
          <rect
            x="526"
            y="544"
            width="212"
            height="212"
            rx="48"
            transform="translate(0, 14) rotate(14 632 650)"
            fill="#EA580C"
            opacity="0.18"
          />
          <rect
            x="526"
            y="544"
            width="212"
            height="212"
            rx="48"
            transform="rotate(14 632 650)"
            fill="url(#kerno-brand-coral)"
          />
          <rect
            x="90"
            y="90"
            width="844"
            height="844"
            rx="190"
            fill="none"
            stroke="#000000"
            strokeOpacity="0.08"
            strokeWidth="8"
          />
        </svg>
        <div>
          <div className="brand-name">Kerno</div>
          <div className="brand-sub">{t.brandSub}</div>
        </div>
        <button
          type="button"
          className="brand-settings-btn"
          title={t.settingsTitle}
          onClick={() => setSettingsOpen(true)}
        >
          <Settings size={15} />
        </button>
      </div>

      <button type="button" className="sidebar-search-btn" onClick={() => setSearchOpen(true)}>
        <Search size={14} />
        <span>{t.globalSearch}</span>
        <kbd>{formatShortcut('K')}</kbd>
      </button>

      {favoriteItems.length > 0 && (
        <div className="sidebar-favorites-block">
          <button
            type="button"
            className="sidebar-section-toggle"
            onClick={() => setFavoritesCollapsed((v) => !v)}
          >
            <span className="sidebar-section-left">
              {favoritesCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
              <Star size={11} className="sidebar-fav-star-ic" fill="currentColor" />
              <span>{locale === 'zh' ? '收藏置顶' : 'Favorites'}</span>
            </span>
            <span className="sidebar-section-count">{favoriteItems.length}</span>
          </button>

          {!favoritesCollapsed && (
            <div className="sidebar-favorites-list">
              {favoriteItems.map((fav) => {
                const isActive = activeId === fav.id;
                return (
                  <div
                    key={fav.id}
                    className={`nav-row fav-row ${isActive ? 'active' : ''} ${rowMenu?.item.id === fav.id ? 'menu-open' : ''}`}
                    style={{ paddingLeft: 12 }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      openRowMenuAtPoint(fav, e.clientX, e.clientY);
                    }}
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey) {
                        void openTab(fav.id, fav.type, { background: e.shiftKey });
                        return;
                      }
                      void selectItem(fav.id, fav.type);
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        void openTab(fav.id, fav.type, { background: true });
                      }
                    }}
                  >
                    <span className="nav-icon-btn static">
                      <BlockIcon icon={fav.icon} fallback={fav.type} size={14} />
                    </span>
                    <span className="nav-title">{fav.title}</span>
                    <div className="nav-actions" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        title={locale === 'zh' ? '更多操作' : 'More actions'}
                        aria-label={locale === 'zh' ? '更多操作' : 'More actions'}
                        onClick={(e) => openRowMenuFromButton(fav, e.currentTarget)}
                      >
                        <MoreHorizontal size={14} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div className="sidebar-section-header">
        <span>{t.workspaceSection}</span>
        <div className="sidebar-create-btns">
          <button type="button" title={t.newPage} onClick={() => void createPage(null)}>
            <FilePlus size={14} />
          </button>
          <button type="button" title={t.newDatabase} onClick={() => void createDatabase(null)}>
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
            {t.dropToRoot}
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

      <div ref={importMenuRef} className="sidebar-footer">
        <button
          type="button"
          className="sidebar-footer-btn"
          onClick={() => {
            setImportMenuOpen(false);
            setTrashOpen(!trashOpen);
          }}
        >
          <Trash2 size={13} /> {t.trash}
        </button>
        <button
          type="button"
          className="sidebar-footer-btn"
          disabled={busyAction}
          onClick={() => {
            setTrashOpen(false);
            setImportMenuOpen((v) => !v);
          }}
        >
          <Download size={13} /> {busyAction ? t.processing : t.importBtn}
        </button>

        {importMenuOpen && (
          <div className="io-popover" role="menu">
            <button
              type="button"
              className="io-menu-item"
              role="menuitem"
              onClick={() => {
                setImportMenuOpen(false);
                mdDirInputRef.current?.click();
              }}
            >
              <FolderDown size={14} />
              <span>{t.importFolderTitle}</span>
            </button>
            <button
              type="button"
              className="io-menu-item"
              role="menuitem"
              onClick={() => {
                setImportMenuOpen(false);
                mdFileInputRef.current?.click();
              }}
            >
              <FileDown size={14} />
              <span>{t.importFilesTitle}</span>
            </button>
          </div>
        )}
      </div>

      {trashOpen && (
        <div className="trash-popover">
          <div className="trash-header">
            <strong>{t.trashHeader(trashItems.length)}</strong>
            <button type="button" onClick={() => setTrashOpen(false)}>
              <X size={14} />
            </button>
          </div>
          <div className="trash-list">
            {trashItems.length === 0 ? (
              <div className="trash-empty">{t.trashEmpty}</div>
            ) : (
              trashItems.map((tItem) => (
                <div key={tItem.id} className="trash-row">
                  <div className="trash-info">
                    <BlockIcon
                      icon={tItem.icon}
                      fallback={tItem.type === 'database' ? 'database' : 'page'}
                      size={14}
                    />
                    <span className="trash-title">{tItem.title}</span>
                    {tItem.descendant_count > 0 && (
                      <span className="trash-sub">{t.trashSubBlocks(tItem.descendant_count)}</span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="restore-btn"
                    title={t.restoreTooltip}
                    onClick={() => void restoreItem(tItem.id)}
                  >
                    <RotateCcw size={13} /> {t.restore}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}
      {rowMenu &&
        createPortal(
          <div
            ref={rowMenuRef}
            className="nav-context-menu"
            role="menu"
            style={{ left: rowMenu.x, top: rowMenu.y }}
          >
            {rowMenu.item.type === 'page' && (
              <button
                type="button"
                className="nav-context-item"
                role="menuitem"
                onClick={() => {
                  const targetId = rowMenu.item.id;
                  setRowMenu(null);
                  setCollapsed((prev) => ({ ...prev, [targetId]: false }));
                  void createPage(targetId);
                }}
              >
                <Plus size={14} />
                <span>{t.newSubPage}</span>
              </button>
            )}
            {(!splitId ? rowMenu.item.id !== primaryId : rowMenu.item.id !== splitId) && (
              <button
                type="button"
                className="nav-context-item"
                role="menuitem"
                onClick={() => {
                  const target = rowMenu.item;
                  setRowMenu(null);
                  void openInSplit(target.id, target.type);
                }}
              >
                <Columns2 size={14} />
                <span>{locale === 'zh' ? '分屏打开' : 'Open in split'}</span>
              </button>
            )}
            <button
              type="button"
              className="nav-context-item"
              role="menuitem"
              onClick={() => {
                const targetId = rowMenu.item.id;
                setRowMenu(null);
                toggleFavorite(targetId);
              }}
            >
              <Star
                size={14}
                fill={favoriteSet.has(rowMenu.item.id) ? 'currentColor' : 'none'}
                className={favoriteSet.has(rowMenu.item.id) ? 'is-favorited' : ''}
              />
              <span>
                {favoriteSet.has(rowMenu.item.id)
                  ? locale === 'zh'
                    ? '取消收藏'
                    : 'Remove favorite'
                  : locale === 'zh'
                    ? '收藏置顶'
                    : 'Add to favorites'}
              </span>
            </button>
            <div className="nav-context-sep" />
            <button
              type="button"
              className="nav-context-item danger"
              role="menuitem"
              onClick={() => {
                const targetId = rowMenu.item.id;
                setRowMenu(null);
                void deleteItem(targetId);
              }}
            >
              <Trash2 size={14} />
              <span>{t.moveToTrash}</span>
            </button>
          </div>,
          document.body,
        )}
      <IconPicker
        open={Boolean(iconPickerTarget)}
        anchorEl={iconPickerTarget?.anchorEl ?? null}
        value={
          iconPickerTarget
            ? navItems.find((n) => n.id === iconPickerTarget.id)?.icon ?? iconPickerTarget.icon
            : null
        }
        fallback={iconPickerTarget?.type ?? 'page'}
        onSelect={(nextIcon) => {
          if (iconPickerTarget) {
            void updateItemIcon(iconPickerTarget.id, nextIcon);
          }
        }}
        onClose={() => setIconPickerTarget(null)}
      />
      {sidebarOpen && (
        <div
          className={`sidebar-resizer ${resizing ? 'active' : ''}`}
          title={t.sidebarResizeTip}
          onMouseDown={handleStartResize}
          onDoubleClick={() => setSidebarWidth(260)}
        />
      )}
    </aside>
  );
}
