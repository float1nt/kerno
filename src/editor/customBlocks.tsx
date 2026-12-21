import { useEffect, useRef, type ReactNode } from 'react';
import { BlockNoteSchema, defaultBlockSpecs, defaultInlineContentSpecs } from '@blocknote/core';
import { createReactBlockSpec, createReactInlineContentSpec } from '@blocknote/react';
import { ArrowUpRight, Database, Link2 } from 'lucide-react';
import { useWorkspaceStore } from '../store/workspaceStore';
import { DatabaseHost } from '../components/database/DatabaseHost';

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
      const selectItem = useWorkspaceStore((s) => s.selectItem);

      const isDeleted = Boolean(pageId) && !navItem;
      const title = navItem?.title || props.inlineContent.props.title || '无标题';
      const icon = navItem?.icon || props.inlineContent.props.icon || '📄';

      return (
        <span
          contentEditable={false}
          className={`page-mention-pill ${isDeleted ? 'deleted' : ''}`}
          title={isDeleted ? '目标页面已移入回收站' : `跳转到「${title}」`}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!isDeleted && pageId) {
              void selectItem(pageId, navItem?.type ?? 'page');
            }
          }}
        >
          <span className="page-mention-icon">{icon}</span>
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

      const title = navItem?.title || props.block.props.title || '无标题页面';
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
          <span className="subpage-card-icon">{icon}</span>
          <span className="subpage-card-title">{title}</span>
          <ArrowUpRight size={14} className="subpage-card-arrow" />
        </div>
      );
    },
  },
);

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
          <DatabaseHost dbId={props.block.id} mode="inline" />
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
      const databases = navItems.filter((n) => n.type === 'database');

      if (!targetDbId) {
        return (
          <IsolatedEditorEmbed>
            <div className="linked-view-picker">
              <div className="linked-view-picker-title">
                <Link2 size={14} /> 选择要嵌入的关联数据库视图
              </div>
              {databases.length === 0 ? (
                <div className="linked-view-empty">工作区暂无数据库，请先新建一个数据库</div>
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
                      <Database size={13} />
                      <span>
                        {db.icon} {db.title}
                      </span>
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

export const appBlockSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    subPage: SubPageBlock,
    inlineDatabase: InlineDatabaseBlock,
    linkedView: LinkedViewBlock,
  },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    pageMention: PageMentionInline,
  },
});

export type AppBlockNoteEditor = typeof appBlockSchema.BlockNoteEditor;
