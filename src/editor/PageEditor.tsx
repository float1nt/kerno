import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BlockNoteView } from '@blocknote/mantine';
import {
  getDefaultReactSlashMenuItems,
  SuggestionMenuController,
  useCreateBlockNote,
  type DefaultReactSuggestionItem,
} from '@blocknote/react';
import { filterSuggestionItems } from '@blocknote/core';
import '@blocknote/core/fonts/inter.css';
import '@blocknote/mantine/style.css';
import {
  ArrowLeft,
  ArrowUpRight,
  AtSign,
  Database,
  FilePlus2,
  Link2,
  Loader2,
  PlusCircle,
} from 'lucide-react';
import { v7 as uuidv7 } from 'uuid';
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';
import type { BacklinkItem, BlockRow, MutationOp } from '../../shared/types';
import { apiClient, resolveAssetUrl } from '../api/client';
import { useWorkspaceStore } from '../store/workspaceStore';
import { appBlockSchema } from './customBlocks';
import { buildEditorDocumentFromRows } from './converters';
import { PageSyncController } from './syncController';
import type { BlockSnap, EditorBlockLike } from './treeDiff';

const QUICK_ICONS = ['📄', '⚡', '📝', '🧠', '🧱', '🚀', '📌', '📚', '💡', '🎯'];

/** 为内置斜杠菜单追加常用中文别名，输入 /待办 /标题 /代码 即可命中 */
const ZH_SLASH_ALIASES: Record<string, string[]> = {
  'Heading 1': ['标题1', '一级标题', 'bt1'],
  'Heading 2': ['标题2', '二级标题', 'bt2'],
  'Heading 3': ['标题3', '三级标题', 'bt3'],
  'Bullet List': ['无序列表', '列表', 'lb'],
  'Numbered List': ['有序列表', '编号', 'bh'],
  'Check List': ['待办', '任务', 'todo', 'db'],
  'Code Block': ['代码', '代码块', 'dm'],
  Paragraph: ['段落', '正文', 'dl'],
  Table: ['表格', 'bg'],
  Image: ['图片', 'tp'],
};

function buildDefaultDatabaseSchemaOps(dbId: string): MutationOp[] {
  const pStatus = `p_${uuidv7()}`;
  const pPriority = `p_${uuidv7()}`;
  const pTags = `p_${uuidv7()}`;
  const [rp1, rp2, rp3] = generateNKeysBetween(null, null, 3);
  const [rv1] = generateNKeysBetween(null, null, 1);

  return [
    {
      op: 'upsert_property_def',
      id: pStatus,
      db_id: dbId,
      name: '状态',
      prop_type: 'select',
      config: {
        options: [
          { id: 'opt_todo', label: '待办', color: '#e5e7eb' },
          { id: 'opt_doing', label: '进行中', color: '#dbeafe' },
          { id: 'opt_done', label: '已完成', color: '#dcfce7' },
        ],
      },
      rank: rp1,
    },
    {
      op: 'upsert_property_def',
      id: pPriority,
      db_id: dbId,
      name: '优先级',
      prop_type: 'number',
      config: {},
      rank: rp2,
    },
    {
      op: 'upsert_property_def',
      id: pTags,
      db_id: dbId,
      name: '标签',
      prop_type: 'multi_select',
      config: {
        options: [
          { id: 'tag_work', label: '工作', color: '#ede9fe' },
          { id: 'tag_life', label: '生活', color: '#ffedd5' },
        ],
      },
      rank: rp3,
    },
    {
      op: 'upsert_view',
      id: uuidv7(),
      db_id: dbId,
      name: '表格视图',
      view_type: 'table',
      config: { sorts: [] },
      rank: rv1,
    },
  ];
}

interface InnerEditorProps {
  page: BlockRow;
  initialBlocks: EditorBlockLike[];
  initialBaseline: Map<string, BlockSnap>;
  backlinks: BacklinkItem[];
  parentDb?: { id: string; title: string; icon: string } | null;
}

function InnerBlockNoteEditor({
  page,
  initialBlocks,
  initialBaseline,
  backlinks,
  parentDb,
}: InnerEditorProps) {
  const setSaveStatus = useWorkspaceStore((s) => s.setSaveStatus);
  const refreshNav = useWorkspaceStore((s) => s.refreshNav);
  const bumpDbVersion = useWorkspaceStore((s) => s.bumpDbVersion);
  const updatePageMeta = useWorkspaceStore((s) => s.updatePageMeta);
  const registerFlushHandler = useWorkspaceStore((s) => s.registerFlushHandler);
  const selectItem = useWorkspaceStore((s) => s.selectItem);
  const theme = useWorkspaceStore((s) => s.theme);
  const fullWidth = useWorkspaceStore((s) => s.fullWidth);
  const tocOpen = useWorkspaceStore((s) => s.tocOpen);

  const pageMeta = page.content as { title?: string; icon?: string };
  const [title, setTitle] = useState(pageMeta.title || page.plain_text || '');
  const [icon, setIcon] = useState(pageMeta.icon || '📄');
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [headings, setHeadings] = useState<Array<{ id: string; level: number; text: string }>>([]);

  const editor = useCreateBlockNote({
    schema: appBlockSchema,
    initialContent: (initialBlocks.length > 0 ? initialBlocks : undefined) as never,
    uploadFile: async (file: File) => {
      const res = await apiClient.uploadAsset(file);
      return res.url;
    },
    resolveFileUrl: async (url: string) => resolveAssetUrl(url),
  });

  const refreshHeadings = useCallback(() => {
    const out: Array<{ id: string; level: number; text: string }> = [];
    const walk = (blocks: EditorBlockLike[]) => {
      for (const b of blocks) {
        if (b.type === 'heading') {
          const level = Number(b.props?.level || 1);
          const text = Array.isArray(b.content)
            ? b.content
                .map((c: unknown) =>
                  c && typeof c === 'object' && 'text' in c ? String((c as { text: string }).text) : '',
                )
                .join('')
                .trim()
            : '';
          if (text) out.push({ id: b.id, level, text });
        }
        if (b.children?.length) walk(b.children);
      }
    };
    walk(editor.document as unknown as EditorBlockLike[]);
    setHeadings(out);
  }, [editor]);

  useEffect(() => {
    refreshHeadings();
  }, [refreshHeadings]);

  const controllerRef = useRef<PageSyncController | null>(null);
  const titleTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const controller = new PageSyncController(
      page.id,
      initialBaseline,
      () => editor.document as unknown as EditorBlockLike[],
      (status, opCount) => setSaveStatus(status, opCount),
      () => void refreshNav(),
    );
    controllerRef.current = controller;

    registerFlushHandler(async () => {
      if (titleTimerRef.current !== null) {
        window.clearTimeout(titleTimerRef.current);
        titleTimerRef.current = null;
      }
      await controller.flush();
    });

    const onBeforeUnload = () => {
      void controller.flush();
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      registerFlushHandler(null);
      controller.dispose();
    };
  }, [editor, page.id, initialBaseline, setSaveStatus, refreshNav, registerFlushHandler]);

  const persistTitle = (nextTitle: string, nextIcon: string) => {
    updatePageMeta(page.id, nextTitle, nextIcon);
    setSaveStatus('dirty');
    if (titleTimerRef.current !== null) window.clearTimeout(titleTimerRef.current);
    titleTimerRef.current = window.setTimeout(async () => {
      setSaveStatus('saving');
      try {
        await apiClient.applyOps(
          [
            {
              op: 'upsert_block',
              id: page.id,
              parent_id: page.parent_id,
              page_id: page.page_id,
              type: 'page',
              rank: page.rank,
              content: { ...page.content, title: nextTitle || '无标题页面', icon: nextIcon },
              plain_text: nextTitle || '无标题页面',
              mentions: [],
            },
          ],
          false,
        );
        setSaveStatus('saved', 1);
      } catch {
        setSaveStatus('error');
      }
    }, 200);
  };

  /** 插入子页面块（供顶部按钮和 /子页面 菜单复用） */
  const insertSubPageAtCursor = useCallback(
    async (atCursor: boolean) => {
      const subId = uuidv7();
      const newBlock = {
        id: subId,
        type: 'subPage' as const,
        props: { title: '新建子页面', icon: '📄' },
      };
      const currentBlock = atCursor
        ? editor.getTextCursorPosition().block
        : editor.document[editor.document.length - 1];

      if (currentBlock) {
        const isCurrentEmptyPara =
          atCursor &&
          currentBlock.type === 'paragraph' &&
          Array.isArray(currentBlock.content) &&
          currentBlock.content.length === 0;
        if (isCurrentEmptyPara) {
          editor.replaceBlocks([currentBlock], [newBlock]);
        } else {
          editor.insertBlocks([newBlock], currentBlock, 'after');
        }
      } else {
        editor.replaceBlocks(editor.document, [newBlock]);
      }

      controllerRef.current?.markDirty();
      await controllerRef.current?.flush();
      await refreshNav();
    },
    [editor, refreshNav],
  );

  /** 插入内嵌数据库（与默认列/视图在单次 SQLite 事务内原子落盘） */
  const insertInlineDatabaseAtCursor = useCallback(async () => {
    const dbId = uuidv7();
    const newBlock = {
      id: dbId,
      type: 'inlineDatabase' as const,
      props: { title: '未命名数据库', icon: '🗂️' },
    };
    const currentBlock = editor.getTextCursorPosition().block;
    const isEmptyPara =
      currentBlock.type === 'paragraph' &&
      Array.isArray(currentBlock.content) &&
      currentBlock.content.length === 0;

    if (isEmptyPara) {
      editor.replaceBlocks([currentBlock], [newBlock]);
    } else {
      editor.insertBlocks([newBlock], currentBlock, 'after');
    }

    controllerRef.current?.markDirty();
    await controllerRef.current?.flush(buildDefaultDatabaseSchemaOps(dbId));
    bumpDbVersion(dbId);
    await refreshNav();
  }, [editor, refreshNav, bumpDbVersion]);

  /** 插入关联数据库视图（Linked View） */
  const insertLinkedViewAtCursor = useCallback(() => {
    const newBlock = {
      id: uuidv7(),
      type: 'linkedView' as const,
      props: { targetDbId: '', viewId: '' },
    };
    const currentBlock = editor.getTextCursorPosition().block;
    const isEmptyPara =
      currentBlock.type === 'paragraph' &&
      Array.isArray(currentBlock.content) &&
      currentBlock.content.length === 0;
    if (isEmptyPara) {
      editor.replaceBlocks([currentBlock], [newBlock]);
    } else {
      editor.insertBlocks([newBlock], currentBlock, 'after');
    }
    controllerRef.current?.markDirty();
  }, [editor]);

  /** 自定义 `/` 斜杠菜单项 */
  const getSlashMenuItems = useCallback(
    async (query: string): Promise<DefaultReactSuggestionItem[]> => {
      const defaults = getDefaultReactSlashMenuItems(editor).map((item) => ({
        ...item,
        aliases: [...(item.aliases ?? []), ...(ZH_SLASH_ALIASES[item.title] ?? [])],
      }));

      const customItems: DefaultReactSuggestionItem[] = [
        {
          title: '子页面 (Sub-page)',
          subtext: '在当前位置嵌入一个独立子页面',
          group: '工作区',
          icon: <FilePlus2 size={16} />,
          aliases: ['page', 'subpage', '页面', '子页面', 'ym', 'zym'],
          onItemClick: () => {
            void insertSubPageAtCursor(true);
          },
        },
        {
          title: '内嵌数据库 (Inline Database)',
          subtext: '原地创建带状态/优先级/标签列的可编辑数据库',
          group: '工作区',
          icon: <Database size={16} />,
          aliases: ['db', 'database', '数据库', 'sjk', '看板'],
          onItemClick: () => {
            void insertInlineDatabaseAtCursor();
          },
        },
        {
          title: '关联视图 (Linked View)',
          subtext: '在当前页实时引用已有数据库的多视图投影',
          group: '工作区',
          icon: <Link2 size={16} />,
          aliases: ['linked', 'view', '关联', '关联视图', '引用视图', 'glst'],
          onItemClick: () => {
            insertLinkedViewAtCursor();
          },
        },
        {
          title: '提及页面 (@Mention)',
          subtext: '插入页面双向链接',
          group: '工作区',
          icon: <AtSign size={16} />,
          aliases: ['mention', 'link', '双链', '引用', 'tj'],
          onItemClick: () => {
            editor.insertInlineContent(['@']);
          },
        },
      ];

      const allItems = [...customItems, ...defaults];
      if (!query.trim()) return allItems;
      return filterSuggestionItems(allItems, query);
    },
    [editor, insertSubPageAtCursor, insertInlineDatabaseAtCursor, insertLinkedViewAtCursor],
  );

  /** `@` 双向链接菜单项（支持模糊筛选与快速新建顶层页面并引用） */
  const getMentionItems = useCallback(
    async (query: string): Promise<DefaultReactSuggestionItem[]> => {
      const navItems = useWorkspaceStore.getState().navItems;
      const q = query.trim().toLowerCase();

      const matched = navItems
        .filter((n) => n.id !== page.id)
        .filter((n) => !q || n.title.toLowerCase().includes(q));

      const items: DefaultReactSuggestionItem[] = matched.slice(0, 12).map((n) => ({
        title: n.title,
        subtext: n.type === 'database' ? '数据库' : '页面',
        group: '链接到工作区页面',
        icon: <span style={{ fontSize: 15 }}>{n.icon}</span>,
        onItemClick: () => {
          editor.insertInlineContent([
            {
              type: 'pageMention',
              props: { pageId: n.id, title: n.title, icon: n.icon },
            },
            ' ',
          ]);
          controllerRef.current?.markDirty();
        },
      }));

      // 若输入了尚不存在的标题，提供「快速新建顶层页面并建立双链」（不污染当前页正文块树）
      const trimmed = query.trim();
      const exactExists = navItems.some((n) => n.title.toLowerCase() === q);
      if (trimmed.length > 0 && !exactExists) {
        items.push({
          title: `创建并链接「${trimmed}」`,
          subtext: '新建顶层页面并在当前位置插入双向链接',
          group: '快速新建',
          icon: <PlusCircle size={15} />,
          onItemClick: () => {
            void (async () => {
              const allRoots = useWorkspaceStore
                .getState()
                .navItems.filter((n) => n.nav_parent_id === null)
                .sort((a, b) => (a.rank < b.rank ? -1 : 1));
              const lastRank = allRoots.length > 0 ? allRoots[allRoots.length - 1].rank : null;
              const newId = uuidv7();
              await apiClient.applyOps(
                [
                  {
                    op: 'upsert_block',
                    id: newId,
                    parent_id: null,
                    page_id: newId,
                    type: 'page',
                    rank: generateKeyBetween(lastRank, null),
                    content: { title: trimmed, icon: '📄' },
                    plain_text: trimmed,
                    mentions: [],
                  },
                ],
                false,
              );
              await refreshNav();
              editor.insertInlineContent([
                {
                  type: 'pageMention',
                  props: { pageId: newId, title: trimmed, icon: '📄' },
                },
                ' ',
              ]);
              controllerRef.current?.markDirty();
            })();
          },
        });
      }

      return items;
    },
    [editor, page.id, refreshNav],
  );

  return (
    <div className="page-layout-with-toc">
      <div className="page-scroll">
        <div className={`page-container ${fullWidth ? 'full-width' : ''}`}>
        {parentDb && (
          <div className="parent-db-banner">
            <button
              type="button"
              className="subtle-btn"
              onClick={() => void selectItem(parentDb.id, 'database')}
            >
              <ArrowLeft size={13} /> 返回数据库「{parentDb.icon} {parentDb.title}」
            </button>
          </div>
        )}

        {/* 页面 Header：图标 + 标题 + 快捷动作 */}
        <div className="page-header">
          <div className="page-icon-wrap">
            <button
              type="button"
              className="page-icon-btn"
              onClick={() => setIconPickerOpen((v) => !v)}
              title="更换图标"
            >
              {icon}
            </button>
            {iconPickerOpen && (
              <div className="icon-popover">
                {QUICK_ICONS.map((em) => (
                  <button
                    key={em}
                    type="button"
                    className="icon-option"
                    onClick={() => {
                      setIcon(em);
                      setIconPickerOpen(false);
                      persistTitle(title, em);
                    }}
                  >
                    {em}
                  </button>
                ))}
              </div>
            )}
          </div>

          <input
            className="page-title-input"
            value={title}
            placeholder="无标题页面"
            onChange={(e) => {
              const v = e.target.value;
              setTitle(v);
              persistTitle(v, icon);
            }}
          />

          <div className="page-meta-bar">
            <span>提示：输入 / 插入块或子页，输入 @ 关联页面</span>
            <button
              type="button"
              className="subtle-btn"
              onClick={() => void insertSubPageAtCursor(false)}
            >
              <FilePlus2 size={14} /> 插入子页面
            </button>
          </div>
        </div>

        {/* 单实例 BlockNote 富文本编辑器（接管 / 与 @ 联想菜单） */}
        <div className="editor-surface">
          <BlockNoteView
            editor={editor}
            theme={theme}
            slashMenu={false}
            onChange={() => {
              controllerRef.current?.markDirty();
              refreshHeadings();
            }}
          >
            <SuggestionMenuController
              triggerCharacter="/"
              getItems={getSlashMenuItems}
            />
            <SuggestionMenuController
              triggerCharacter="@"
              getItems={getMentionItems}
            />
          </BlockNoteView>
        </div>

        {/* 双向链接（Backlinks）面板 */}
        {backlinks.length > 0 && (
          <section className="backlinks-section">
            <div className="backlinks-header">
              <Link2 size={14} />
              <span>反向链接 ({backlinks.length})</span>
            </div>
            <div className="backlinks-list">
              {backlinks.map((bl) => (
                <button
                  key={`${bl.source_id}-${bl.link_type}`}
                  type="button"
                  className="backlink-item"
                  onClick={() => void selectItem(bl.source_page_id, 'page')}
                >
                  <div className="backlink-page">
                    <span>{bl.source_page_icon}</span>
                    <strong>{bl.source_page_title}</strong>
                    <ArrowUpRight size={13} />
                  </div>
                  {bl.snippet && <p className="backlink-snippet">{bl.snippet}</p>}
                </button>
              ))}
            </div>
          </section>
        )}
        </div>
      </div>

      {tocOpen && (
        <aside className="toc-rail">
          <div className="toc-title">页面大纲</div>
          {headings.length === 0 ? (
            <div className="toc-empty">暂无标题块（输入 # 或 /标题）</div>
          ) : (
            <div className="toc-list">
              {headings.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  className={`toc-item level-${Math.min(h.level, 3)}`}
                  onClick={() => {
                    const el = document.querySelector(`[data-id="${h.id}"]`);
                    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  }}
                >
                  {h.text}
                </button>
              ))}
            </div>
          )}
        </aside>
      )}
    </div>
  );
}

export function PageEditor({ pageId }: { pageId: string }) {
  const pageReloadKey = useWorkspaceStore((s) => s.pageReloadKey);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [bundle, setBundle] = useState<{
    page: BlockRow;
    blocks: BlockRow[];
    backlinks: BacklinkItem[];
    parent_db?: { id: string; title: string; icon: string } | null;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    apiClient
      .loadPage(pageId)
      .then((res) => {
        if (!cancelled) {
          setBundle(res);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [pageId, pageReloadKey]);

  const prepared = useMemo(() => {
    if (!bundle) return null;
    return buildEditorDocumentFromRows(bundle.page.id, bundle.blocks);
  }, [bundle]);

  if (loading) {
    return (
      <div className="center-state">
        <Loader2 size={20} className="spin" /> 正在按 page_id 边界加载块树...
      </div>
    );
  }
  if (error || !bundle || !prepared) {
    return <div className="center-state error-text">加载失败：{error || '页面不存在'}</div>;
  }

  // key 含 pageReloadKey：当侧边栏拖拽移入/移出当前页子页时强制重建编辑器与 Baseline，防脏回写
  return (
    <InnerBlockNoteEditor
      key={`${bundle.page.id}:${pageReloadKey}`}
      page={bundle.page}
      initialBlocks={prepared.initialBlocks}
      initialBaseline={prepared.baseline}
      backlinks={bundle.backlinks}
      parentDb={bundle.parent_db}
    />
  );
}
