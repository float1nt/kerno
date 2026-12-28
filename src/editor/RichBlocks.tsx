import { useEffect, useId, useRef, useState } from 'react';
import { createReactBlockSpec } from '@blocknote/react';
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Code2,
  Copy,
  FileText,
  GitBranch,
  Info,
  Lightbulb,
  Maximize2,
  Plus,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import { v7 as uuidv7 } from 'uuid';
import { useI18n } from '../i18n';
import { useWorkspaceStore } from '../store/workspaceStore';

// ============================================================
// 1. Callout Block（高亮提示框：支持 5 种语义色板 + 点击切换 + 富文本与子块）
// ============================================================

export type CalloutVariant = 'info' | 'tip' | 'warning' | 'danger' | 'note';

interface CalloutMeta {
  id: CalloutVariant;
  zh: string;
  en: string;
  icon: typeof Info;
}

const CALLOUT_VARIANTS: CalloutMeta[] = [
  { id: 'info', zh: '信息', en: 'Info', icon: Info },
  { id: 'tip', zh: '提示', en: 'Tip', icon: Lightbulb },
  { id: 'warning', zh: '注意', en: 'Warning', icon: AlertTriangle },
  { id: 'danger', zh: '警示', en: 'Danger', icon: ShieldAlert },
  { id: 'note', zh: '笔记', en: 'Note', icon: FileText },
];

export const CalloutBlock = createReactBlockSpec(
  {
    type: 'callout',
    propSchema: {
      variant: {
        default: 'info',
        values: ['info', 'tip', 'warning', 'danger', 'note'] as const,
      },
    },
    content: 'inline',
  },
  {
    render: (props) => {
      const [pickerOpen, setPickerOpen] = useState(false);
      const { locale } = useI18n();
      const variant = (props.block.props.variant || 'info') as CalloutVariant;
      const meta = CALLOUT_VARIANTS.find((v) => v.id === variant) ?? CALLOUT_VARIANTS[0];
      const Icon = meta.icon;

      return (
        <div className={`kerno-callout-block is-${variant}`}>
          <div className="kerno-callout-aside" contentEditable={false}>
            <button
              type="button"
              className="kerno-callout-icon-btn"
              title={locale === 'zh' ? '切换提示框样式' : 'Change callout style'}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setPickerOpen((v) => !v);
              }}
            >
              <Icon size={16} />
            </button>
            {pickerOpen && (
              <div
                className="kerno-callout-picker"
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
              >
                {CALLOUT_VARIANTS.map((item) => {
                  const ItemIcon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`kerno-callout-pick-btn is-${item.id} ${
                        item.id === variant ? 'active' : ''
                      }`}
                      onClick={() => {
                        props.editor.updateBlock(props.block, {
                          props: { variant: item.id },
                        });
                        setPickerOpen(false);
                      }}
                    >
                      <ItemIcon size={13} />
                      <span>{locale === 'zh' ? item.zh : item.en}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <div className="kerno-callout-body" ref={props.contentRef} />
        </div>
      );
    },
  },
);

// ============================================================
// 2. Toggle Block（可折叠块：原生嵌套子块收纳，CSS :has 零侵入折叠）
// ============================================================

export const ToggleBlock = createReactBlockSpec(
  {
    type: 'toggle',
    propSchema: {
      collapsed: { default: false },
    },
    content: 'inline',
  },
  {
    render: (props) => {
      const { locale } = useI18n();
      const collapsed = Boolean(props.block.props.collapsed);
      const childCount = props.block.children?.length ?? 0;

      const toggleCollapsed = (e: React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        props.editor.updateBlock(props.block, {
          props: { collapsed: !collapsed },
        });
      };

      const addInnerChild = (e: React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        const childId = uuidv7();
        props.editor.updateBlock(props.block, {
          props: { collapsed: false },
          children: [
            ...(props.block.children ?? []),
            { id: childId, type: 'paragraph', content: [] },
          ] as never,
        });
        window.setTimeout(() => {
          try {
            props.editor.setTextCursorPosition(childId, 'start');
            props.editor.focus();
          } catch {}
        }, 20);
      };

      return (
        <div className="kerno-toggle-block" data-collapsed={collapsed ? 'true' : 'false'}>
          <div className="kerno-toggle-row">
            <button
              type="button"
              className={`kerno-toggle-btn ${collapsed ? 'is-collapsed' : 'is-open'}`}
              contentEditable={false}
              aria-expanded={!collapsed}
              title={
                collapsed
                  ? locale === 'zh'
                    ? '展开折叠内容'
                    : 'Expand toggle'
                  : locale === 'zh'
                    ? '收起折叠内容'
                    : 'Collapse toggle'
              }
              onMouseDown={(e) => e.preventDefault()}
              onClick={toggleCollapsed}
            >
              <ChevronRight size={14} />
            </button>
            <div className="kerno-toggle-summary" ref={props.contentRef} />
            {childCount > 0 && collapsed && (
              <span className="kerno-toggle-count" contentEditable={false}>
                {locale === 'zh' ? `${childCount} 项` : `${childCount}`}
              </span>
            )}
            {!collapsed && childCount === 0 && (
              <button
                type="button"
                className="kerno-toggle-add-child"
                contentEditable={false}
                onMouseDown={(e) => e.preventDefault()}
                onClick={addInnerChild}
              >
                <Plus size={11} />
                <span>{locale === 'zh' ? '添加折叠内容' : 'Add inside'}</span>
              </button>
            )}
          </div>
        </div>
      );
    },
  },
);

// ============================================================
// 3. Mermaid Block（原生矢量 SVG 流程图/时序图/架构图渲染 + 实时编辑 + 大图灯箱）
// ============================================================

const MERMAID_TEMPLATES: Array<{ labelZh: string; labelEn: string; code: string }> = [
  {
    labelZh: '流程图',
    labelEn: 'Flowchart',
    code: `flowchart LR
  A["采集与特征提取"] --> B["快速异常初筛"]
  B -->|高分信号| C["事件聚合与规则引擎"]
  B -->|正常流| D["分析库归档"]
  C --> E["告警与处置闭环"]`,
  },
  {
    labelZh: '时序图',
    labelEn: 'Sequence',
    code: `sequenceDiagram
  participant U as 用户
  participant K as Kerno 前端
  participant S as SQLite WAL
  U->>K: 编辑文档块
  K->>S: 原子提交 op_log 事务
  S-->>K: 返回新水位 & 触发索引`,
  },
  {
    labelZh: '状态图',
    labelEn: 'State',
    code: `stateDiagram-v2
  [*] --> 待处理
  待处理 --> 进行中: 开始执行
  进行中 --> 已完成: 验证通过
  进行中 --> 已阻塞: 发现异常
  已阻塞 --> 进行中: 解除阻塞
  已完成 --> [*]`,
  },
  {
    labelZh: '架构图',
    labelEn: 'Architecture',
    code: `flowchart TD
  subgraph UI["交互层"]
    E["BlockNote 编辑器"]
    D["多视图数据库"]
  end
  subgraph Core["Rust 原生内核"]
    M["Mutation Engine"]
    Q["Query Compiler"]
    F["FTS5 检索"]
  end
  UI --> Core`,
  },
];

let mermaidModulePromise: Promise<typeof import('mermaid')> | null = null;
function loadMermaid() {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid');
  }
  return mermaidModulePromise;
}

function MermaidBlockRenderer({
  code,
  caption,
  onCommit,
  onDelete,
}: {
  code: string;
  caption: string;
  onCommit: (nextCode: string, nextCaption: string) => void;
  onDelete: () => void;
}) {
  const theme = useWorkspaceStore((s) => s.theme);
  const { locale } = useI18n();
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');

  const [editing, setEditing] = useState(!code.trim());
  const [draft, setDraft] = useState(code || MERMAID_TEMPLATES[0].code);
  const [captionDraft, setCaptionDraft] = useState(caption);
  const [svgHtml, setSvgHtml] = useState<string>('');
  const [renderError, setRenderError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const renderSeqRef = useRef(0);

  useEffect(() => {
    if (!editing && code !== draft) {
      setDraft(code);
    }
  }, [code, editing]);

  useEffect(() => {
    if (!editing && caption !== captionDraft) {
      setCaptionDraft(caption);
    }
  }, [caption, editing]);

  useEffect(() => {
    if (editing) {
      window.setTimeout(() => textareaRef.current?.focus(), 20);
    }
  }, [editing]);

  const activeSource = (editing ? draft : code).trim();

  useEffect(() => {
    if (!activeSource) {
      setSvgHtml('');
      setRenderError(null);
      return;
    }

    const seq = ++renderSeqRef.current;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const mod = await loadMermaid();
          const m = mod.default;
          m.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            theme: theme === 'dark' ? 'dark' : 'neutral',
            fontFamily:
              "'Inter', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif",
            flowchart: { useMaxWidth: true, curve: 'basis' },
            sequence: { useMaxWidth: true },
          });
          const renderId = `kerno_mmd_${uid}_${seq}`;
          const { svg } = await m.render(renderId, activeSource);
          if (renderSeqRef.current === seq) {
            setSvgHtml(svg);
            setRenderError(null);
          }
        } catch (err) {
          if (renderSeqRef.current === seq) {
            const msg = err instanceof Error ? err.message : String(err);
            setRenderError(msg.split('\n')[0] || 'Mermaid 语法解析失败');
          }
        }
      })();
    }, editing ? 220 : 0);

    return () => window.clearTimeout(timer);
  }, [activeSource, theme, uid, editing]);

  useEffect(() => {
    if (!lightboxOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setLightboxOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxOpen]);

  const handleDone = () => {
    onCommit(draft.trim(), captionDraft.trim());
    setEditing(false);
  };

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(activeSource);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {}
  };

  return (
    <div
      className={`kerno-mermaid-block ${editing ? 'is-editing' : ''}`}
      contentEditable={false}
      onMouseDown={(e) => {
        if (editing) e.stopPropagation();
      }}
    >
      <div className="kerno-mermaid-stage" onDoubleClick={() => svgHtml && setLightboxOpen(true)}>
        <div className="kerno-mermaid-toolbar">
          <span className="kerno-mermaid-badge">
            <GitBranch size={11} />
            <span>Mermaid</span>
          </span>
          <div className="kerno-mermaid-tool-btns">
            <button
              type="button"
              className={`kerno-mermaid-tool-btn ${editing ? 'active' : ''}`}
              title={editing ? '完成编辑' : '编辑 Mermaid 源码'}
              onClick={(e) => {
                e.stopPropagation();
                if (editing) handleDone();
                else setEditing(true);
              }}
            >
              <Code2 size={12} />
              <span>{editing ? (locale === 'zh' ? '完成' : 'Done') : locale === 'zh' ? '编辑' : 'Edit'}</span>
            </button>
            {svgHtml && (
              <button
                type="button"
                className="kerno-mermaid-tool-btn icon-only"
                title={locale === 'zh' ? '放大查看矢量图' : 'Expand diagram'}
                onClick={(e) => {
                  e.stopPropagation();
                  setLightboxOpen(true);
                }}
              >
                <Maximize2 size={12} />
              </button>
            )}
            <button
              type="button"
              className="kerno-mermaid-tool-btn icon-only"
              title={locale === 'zh' ? '复制源码' : 'Copy source'}
              onClick={(e) => void handleCopy(e)}
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
            </button>
            <button
              type="button"
              className="kerno-mermaid-tool-btn icon-only danger"
              title={locale === 'zh' ? '删除图表' : 'Delete diagram'}
              onClick={(e) => {
                e.stopPropagation();
                onDelete();
              }}
            >
              <Trash2 size={12} />
            </button>
          </div>
        </div>

        <div
          className="kerno-mermaid-preview"
          onClick={() => {
            if (!editing && !svgHtml) setEditing(true);
          }}
        >
          {svgHtml ? (
            <div
              className="kerno-mermaid-svg"
              dangerouslySetInnerHTML={{ __html: svgHtml }}
            />
          ) : (
            <div className="kerno-mermaid-placeholder">
              <GitBranch size={16} />
              <span>
                {locale === 'zh'
                  ? '点击编辑输入 Mermaid 语法，实时渲染高清晰矢量架构图'
                  : 'Click Edit to write a Mermaid diagram'}
              </span>
            </div>
          )}
        </div>

        {!editing && caption && <div className="kerno-mermaid-caption">{caption}</div>}
      </div>

      {editing && (
        <div className="kerno-mermaid-editor">
          <div className="kerno-mermaid-templates">
            <span className="kerno-mermaid-tpl-label">
              {locale === 'zh' ? '快捷模板：' : 'Templates:'}
            </span>
            {MERMAID_TEMPLATES.map((tpl) => (
              <button
                key={tpl.labelEn}
                type="button"
                className="kerno-mermaid-tpl-btn"
                onClick={() => setDraft(tpl.code)}
              >
                {locale === 'zh' ? tpl.labelZh : tpl.labelEn}
              </button>
            ))}
          </div>

          <textarea
            ref={textareaRef}
            className="kerno-mermaid-textarea"
            rows={6}
            spellCheck={false}
            placeholder="flowchart LR&#10;  A[开始] --> B[处理] --> C[结束]"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Escape') {
                e.preventDefault();
                handleDone();
              } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                handleDone();
              }
            }}
          />

          {renderError && <div className="kerno-math-error">{renderError}</div>}

          <div className="kerno-mermaid-editor-foot">
            <input
              type="text"
              className="kerno-mermaid-caption-input"
              placeholder={locale === 'zh' ? '添加图表题注（可选）…' : 'Diagram caption (optional)…'}
              value={captionDraft}
              onChange={(e) => setCaptionDraft(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleDone();
                }
              }}
            />
            <button type="button" className="kerno-math-done-btn" onClick={handleDone}>
              <Check size={12} />
              <span>{locale === 'zh' ? '完成 (⌘↵)' : 'Done (⌘↵)'}</span>
            </button>
          </div>
        </div>
      )}

      {lightboxOpen && svgHtml && (
        <div className="mermaid-lightbox-backdrop" onClick={() => setLightboxOpen(false)}>
          <div className="mermaid-lightbox-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="mermaid-lightbox-head">
              <span>{caption || 'Mermaid 矢量架构图'}</span>
              <button
                type="button"
                className="mermaid-lightbox-close"
                onClick={() => setLightboxOpen(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div
              className="mermaid-lightbox-body"
              dangerouslySetInnerHTML={{ __html: svgHtml }}
            />
          </div>
        </div>
      )}
    </div>
  );
}

export const MermaidBlock = createReactBlockSpec(
  {
    type: 'mermaid',
    propSchema: {
      code: { default: '' },
      caption: { default: '' },
    },
    content: 'none',
  },
  {
    render: (props) => (
      <MermaidBlockRenderer
        code={props.block.props.code}
        caption={props.block.props.caption}
        onCommit={(nextCode, nextCaption) => {
          props.editor.updateBlock(props.block, {
            props: { code: nextCode, caption: nextCaption },
          });
        }}
        onDelete={() => {
          props.editor.removeBlocks([props.block]);
        }}
      />
    ),
  },
);
