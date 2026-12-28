import { useEffect, useRef, type ReactNode } from 'react';
import { BlockNoteSchema, defaultBlockSpecs, defaultInlineContentSpecs } from '@blocknote/core';
import { createReactBlockSpec, createReactInlineContentSpec } from '@blocknote/react';
import { ArrowUpRight, Database, Link2, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { useWorkspaceStore } from '../store/workspaceStore';
import { DatabaseHost } from '../components/database/DatabaseHost';
import { BlockIcon } from '../components/icons/BlockIcon';
import { InlineMathContent, MathBlock } from './MathBlocks';
import { CalloutBlock, MermaidBlock, ToggleBlock } from './RichBlocks';

const ISOLATED_EVENTS = [
  'keydown',
  'keyup',
  'keypress',
  'paste',
  'copy',
  'cut',
  'dragstart',
  'dragover',
  'drop',
  'mousedown',
] as const;

/**
 * 原生 DOM 事件隔离壳：
 * React 18 合成事件挂载在 #root 晚于 .ProseMirror 原生监听器，
 * 必须直接对 DOM ref 绑定原生 stopPropagation()，才能彻底防止内嵌表格/看板的按键与拖拽穿透给外层编辑器。
 */
function IsolatedEditorEmbed({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const stop = (e: Event) => {
      e.stopPropagation();
    };
    for (const evt of ISOLATED_EVENTS) {
      el.addEventListener(evt, stop);
    }
    return () => {
      for (const evt of ISOLATED_EVENTS) {
        el.removeEventListener(evt, stop);
      }
    };
  }, []);

  return (
    <div ref={ref} contentEditable={false} className="editor-embed-host">
      {children}
    </div>
  );
}

/**
 * 原子内联节点：@ 页面双向链接（pageMention）
 * 实时订阅 Zustand navItems：目标页改名自动同步，进回收站自动灰显删除线
 */
export const PageMentionInline = createReactInlineContentSpec(
  {
    type: 'pageMention',
    propSchema: {
      pageId: { default: '' },
      title: { default: '无标题' },
      icon: { default: '📄' },
    },
    content: 'none',
  },
  {
    render: (props) => {
      const pageId = props.inlineContent.props.pageId;
      const navItem = useWorkspaceStore((s) => s.navItems.find((n) => n.id === pageId));
      const isDeleted = useWorkspaceStore(
        (s) =>
          Boolean(pageId) &&
          (s.deletedIds.has(pageId) || s.trashItems.some((item) => item.id === pageId)),
      );
      const selectItem = useWorkspaceStore((s) => s.selectItem);
      const { t } = useI18n();

      const title = navItem?.title || props.inlineContent.props.title || t.untitled;
      const icon = navItem?.icon || props.inlineContent.props.icon || '📄';

      return (
        <span
          contentEditable={false}
          className={`page-mention-pill ${isDeleted ? 'deleted' : ''}`}
          title={isDeleted ? t.mentionDeletedTip : t.mentionJumpTip(title)}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!isDeleted && pageId) {
              void selectItem(pageId, navItem?.type ?? 'page');
            }
          }}
        >
          <span className="page-mention-icon">
            <BlockIcon icon={icon} fallback={navItem?.type ?? 'page'} size={13} />
          </span>
          <span className="page-mention-title">{title}</span>
        </span>
      );
    },
  },
);

/**
 * 容器边界 Custom Block 1：嵌套子页面入口（type = 'page'）
 */
export const SubPageBlock = createReactBlockSpec(
  {
    type: 'subPage',
    propSchema: {
      title: { default: '无标题页面' },
      icon: { default: '📄' },
    },
    content: 'none',
  },
  {
    render: (props) => {
      const blockId = props.block.id;
      const navItem = useWorkspaceStore((s) => s.navItems.find((n) => n.id === blockId));
      const selectItem = useWorkspaceStore((s) => s.selectItem);
      const { t } = useI18n();

      const title = navItem?.title || props.block.props.title || t.untitledPage;
      const icon = navItem?.icon || props.block.props.icon || '📄';

      return (
        <div
          contentEditable={false}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void selectItem(blockId, 'page');
          }}
          className="subpage-card"
        >
          <span className="subpage-card-icon">
            <BlockIcon icon={icon} fallback="page" size={16} />
          </span>
          <span className="subpage-card-title">{title}</span>
          <ArrowUpRight size={14} className="subpage-card-arrow" />
        </div>
      );
    },
  },
);

/** 安全移除编辑器内的自定义块（若为页内唯一块则替换为空段落，防 ProseMirror 空文档异常） */
function safeRemoveEditorBlock(editor: { document: unknown[]; removeBlocks: (b: unknown[]) => void; replaceBlocks: (a: unknown[], b: unknown[]) => void }, block: unknown) {
  if (editor.document.length <= 1) {
    editor.replaceBlocks([block], [{ type: 'paragraph' }]);
  } else {
    editor.removeBlocks([block]);
  }
}

/**
 * 容器边界 Custom Block 2：正文原地可编辑内嵌数据库（type = 'database'）
 */
export const InlineDatabaseBlock = createReactBlockSpec(
  {
    type: 'inlineDatabase',
    propSchema: {
      title: { default: '未命名数据库' },
      icon: { default: '🗂️' },
    },
    content: 'none',
  },
  {
    render: (props) => {
      return (
        <IsolatedEditorEmbed>
          <DatabaseHost
            dbId={props.block.id}
            mode="inline"
            onRemoveBlock={() => safeRemoveEditorBlock(props.editor as never, props.block)}
          />
        </IsolatedEditorEmbed>
      );
    },
  },
);

/**
 * 容器边界 Custom Block 3：关联数据库视图（type = 'linked_view'）
 * 同一份数据在任意页面以不同视图实时投影；删除本块仅删引用，绝不删除源数据库
 */
export const LinkedViewBlock = createReactBlockSpec(
  {
    type: 'linkedView',
    propSchema: {
      targetDbId: { default: '' },
      viewId: { default: '' },
    },
    content: 'none',
  },
  {
    render: (props) => {
      const targetDbId = props.block.props.targetDbId;
      const viewId = props.block.props.viewId;
      const navItems = useWorkspaceStore((s) => s.navItems);
      const { t } = useI18n();
      const databases = navItems.filter((n) => n.type === 'database');
      const removeThisBlock = () => safeRemoveEditorBlock(props.editor as never, props.block);

      if (!targetDbId) {
        return (
          <IsolatedEditorEmbed>
            <div className="linked-view-picker">
              <div
                className="linked-view-picker-title"
                style={{ justifyContent: 'space-between' }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <Link2 size={14} /> {t.linkedPickerTitle}
                </span>
                <button
                  type="button"
                  className="search-close"
                  title={t.dbRemoveLinked}
                  onClick={removeThisBlock}
                >
                  <X size={14} />
                </button>
              </div>
              {databases.length === 0 ? (
                <div className="linked-view-empty">{t.linkedPickerEmpty}</div>
              ) : (
                <div className="linked-view-db-list">
                  {databases.map((db) => (
                    <button
                      key={db.id}
                      type="button"
                      className="linked-view-db-opt"
                      onClick={() => {
                        props.editor.updateBlock(props.block, {
                          props: { targetDbId: db.id, viewId: '' },
                        });
                      }}
                    >
                      <BlockIcon icon={db.icon} fallback="database" size={14} />
                      <span>{db.title}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </IsolatedEditorEmbed>
        );
      }

      return (
        <IsolatedEditorEmbed>
          <DatabaseHost
            dbId={targetDbId}
            initialViewId={viewId || null}
            mode="linked"
            onRemoveBlock={removeThisBlock}
            onActiveViewChange={(nextViewId) => {
              if (nextViewId !== viewId) {
                props.editor.updateBlock(props.block, {
                  props: { targetDbId, viewId: nextViewId },
                });
              }
            }}
          />
        </IsolatedEditorEmbed>
      );
    },
  },
);

/**
 * 原生可编辑引用块（BlockNote 0.24 默认未内置 quote，注册为自定义 inline 内容块以完美支持 Markdown `>` 引用）
 */
export const QuoteBlock = createReactBlockSpec(
  {
    type: 'quote',
    propSchema: {},
    content: 'inline',
  },
  {
    render: (props) => {
      return <blockquote className="kerno-quote-block" ref={props.contentRef} />;
    },
  },
);

export const appBlockSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    quote: QuoteBlock,
    callout: CalloutBlock,
    toggle: ToggleBlock,
    math: MathBlock,
    mermaid: MermaidBlock,
    subPage: SubPageBlock,
    inlineDatabase: InlineDatabaseBlock,
    linkedView: LinkedViewBlock,
  },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    pageMention: PageMentionInline,
    inlineMath: InlineMathContent,
  },
});

export type AppBlockNoteEditor = typeof appBlockSchema.BlockNoteEditor;
