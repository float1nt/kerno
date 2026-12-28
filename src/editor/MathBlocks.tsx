import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createReactBlockSpec, createReactInlineContentSpec } from '@blocknote/react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { Check, CornerDownLeft, Sigma, Trash2 } from 'lucide-react';
import { useI18n } from '../i18n';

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

function renderKatexHtml(
  latex: string,
  displayMode: boolean,
): { html: string; error: string | null } {
  const trimmed = latex.trim();
  if (!trimmed) return { html: '', error: null };
  try {
    const html = katex.renderToString(trimmed, {
      displayMode,
      throwOnError: true,
      strict: false,
      trust: false,
    });
    return { html, error: null };
  } catch (err) {
    const fallbackHtml = katex.renderToString(trimmed, {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
    });
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cleanMsg = rawMsg.replace(/^KaTeX parse error:\s*/i, '');
    return { html: fallbackHtml, error: cleanMsg };
  }
}

function safeRemoveMathBlock(
  editor: {
    document: unknown[];
    removeBlocks: (b: unknown[]) => void;
    replaceBlocks: (a: unknown[], b: unknown[]) => void;
  },
  block: unknown,
) {
  if (editor.document.length <= 1) {
    editor.replaceBlocks([block], [{ type: 'paragraph' }]);
  } else {
    editor.removeBlocks([block]);
  }
}

/**
 * 块级公式组件（type = 'math'，对应 Markdown `$$ ... $$`）
 * 展示态居中渲染 KaTeX，点击展开独立隔离编辑态（实时预览 + ⌘/Ctrl+Enter 完成）
 */
export const MathBlock = createReactBlockSpec(
  {
    type: 'math',
    propSchema: {
      latex: { default: '' },
    },
    content: 'none',
  },
  {
    render: (props) => {
      const { locale } = useI18n();
      const savedLatex = props.block.props.latex ?? '';
      const [editing, setEditing] = useState<boolean>(() => savedLatex.trim() === '');
      const [draft, setDraft] = useState<string>(savedLatex);
      const hostRef = useRef<HTMLDivElement | null>(null);
      const textareaRef = useRef<HTMLTextAreaElement | null>(null);

      useEffect(() => {
        if (!editing) {
          setDraft(savedLatex);
        }
      }, [savedLatex, editing]);

      // 原生事件隔离：防止编辑器 ProseMirror 抢走编辑态的按键与粘贴事件
      useEffect(() => {
        const el = hostRef.current;
        if (!el || !editing) return;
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
      }, [editing]);

      useEffect(() => {
        if (!editing) return;
        const raf = window.requestAnimationFrame(() => {
          const ta = textareaRef.current;
          if (!ta) return;
          ta.focus();
          ta.setSelectionRange(ta.value.length, ta.value.length);
        });
        return () => window.cancelAnimationFrame(raf);
      }, [editing]);

      const commitEdit = () => {
        const next = draft.trim();
        if (next !== savedLatex) {
          props.editor.updateBlock(props.block, {
            props: { latex: next },
          });
        }
        setEditing(false);
      };

      // 点击公式编辑框外部自动保存退出
      useEffect(() => {
        if (!editing) return;
        const onDocMouseDown = (e: MouseEvent) => {
          if (hostRef.current?.contains(e.target as Node)) return;
          commitEdit();
        };
        document.addEventListener('mousedown', onDocMouseDown, true);
        return () => document.removeEventListener('mousedown', onDocMouseDown, true);
      });

      const rendered = useMemo(
        () => renderKatexHtml(editing ? draft : savedLatex, true),
        [editing, draft, savedLatex],
      );

      return (
        <div
          ref={hostRef}
          contentEditable={false}
          className={`kerno-math-block ${editing ? 'is-editing' : ''} ${
            !savedLatex.trim() && !editing ? 'is-empty' : ''
          }`}
          onClick={() => {
            if (!editing) setEditing(true);
          }}
        >
          <div className="kerno-math-preview">
            {rendered.html ? (
              <div
                className="kerno-math-katex"
                dangerouslySetInnerHTML={{ __html: rendered.html }}
              />
            ) : (
              <div className="kerno-math-placeholder">
                <Sigma size={15} />
                <span>
                  {locale === 'zh'
                    ? '点击输入 LaTeX 公式，例如 \\sum_{i=1}^{n} x_i^2'
                    : 'Click to add a LaTeX equation, e.g. \\sum_{i=1}^{n} x_i^2'}
                </span>
              </div>
            )}
          </div>

          {editing && (
            <div className="kerno-math-editor-panel">
              <textarea
                ref={textareaRef}
                className="kerno-math-textarea"
                rows={Math.min(Math.max(draft.split('\n').length, 2), 8)}
                spellCheck={false}
                placeholder={
                  locale === 'zh'
                    ? '输入 LaTeX 表达式（支持 aligned / cases / 矩阵）…'
                    : 'Enter LaTeX expression…'
                }
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    commitEdit();
                  } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    commitEdit();
                  }
                }}
              />
              {rendered.error && <div className="kerno-math-error">{rendered.error}</div>}
              <div className="kerno-math-editor-bar">
                <span className="kerno-math-hint">
                  <CornerDownLeft size={11} />
                  <span>
                    {locale === 'zh' ? '⌘/Ctrl + Enter 完成 · Esc 收起' : '⌘/Ctrl + Enter to save'}
                  </span>
                </span>
                <div className="kerno-math-editor-actions">
                  <button
                    type="button"
                    className="kerno-math-del-btn"
                    title={locale === 'zh' ? '删除公式块' : 'Delete equation'}
                    onClick={() => safeRemoveMathBlock(props.editor as never, props.block)}
                  >
                    <Trash2 size={12} />
                  </button>
                  <button
                    type="button"
                    className="kerno-math-done-btn"
                    onClick={commitEdit}
                  >
                    <Check size={12} />
                    <span>{locale === 'zh' ? '完成' : 'Done'}</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    },
  },
);

/**
 * 行内公式内联节点（type = 'inlineMath'，对应 Markdown `$...$`）
 * 展示态无缝嵌入正文，点击弹出紧凑浮层实时编辑
 */
export const InlineMathContent = createReactInlineContentSpec(
  {
    type: 'inlineMath',
    propSchema: {
      latex: { default: '' },
    },
    content: 'none',
  },
  {
    render: (props) => {
      const { locale } = useI18n();
      const savedLatex = props.inlineContent.props.latex ?? '';
      const [open, setOpen] = useState<boolean>(() => savedLatex.trim() === '');
      const [draft, setDraft] = useState<string>(savedLatex);
      const [coords, setCoords] = useState<{ left: number; top: number; width: number } | null>(null);

      const pillRef = useRef<HTMLSpanElement | null>(null);
      const popRef = useRef<HTMLDivElement | null>(null);
      const inputRef = useRef<HTMLInputElement | null>(null);

      useEffect(() => {
        if (!open) setDraft(savedLatex);
      }, [savedLatex, open]);

      const updateCoords = () => {
        const el = pillRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const width = Math.min(340, window.innerWidth - 20);
        const left = Math.max(10, Math.min(rect.left, window.innerWidth - width - 10));
        const spaceBelow = window.innerHeight - rect.bottom;
        const top = spaceBelow >= 132 ? rect.bottom + 6 : Math.max(10, rect.top - 124);
        setCoords({ left, top, width });
      };

      useLayoutEffect(() => {
        if (!open) return;
        updateCoords();
        const raf = window.requestAnimationFrame(() => {
          const inp = inputRef.current;
          if (!inp) return;
          inp.focus();
          inp.setSelectionRange(inp.value.length, inp.value.length);
        });
        return () => window.cancelAnimationFrame(raf);
      }, [open]);

      const commitInline = () => {
        const next = draft.trim();
        if (next !== savedLatex && props.updateInlineContent) {
          props.updateInlineContent({
            type: 'inlineMath',
            props: { latex: next },
          });
        }
        setOpen(false);
      };

      useEffect(() => {
        if (!open) return;
        const onMouseDown = (e: MouseEvent) => {
          const target = e.target as Node;
          if (pillRef.current?.contains(target) || popRef.current?.contains(target)) return;
          commitInline();
        };
        const onResize = () => updateCoords();
        document.addEventListener('mousedown', onMouseDown, true);
        window.addEventListener('resize', onResize);
        return () => {
          document.removeEventListener('mousedown', onMouseDown, true);
          window.removeEventListener('resize', onResize);
        };
      });

      const pillRender = useMemo(
        () => renderKatexHtml(open ? draft : savedLatex, false),
        [open, draft, savedLatex],
      );

      return (
        <>
          <span
            ref={pillRef}
            contentEditable={false}
            className={`kerno-inline-math ${open ? 'is-open' : ''} ${
              !savedLatex.trim() && !open ? 'is-empty' : ''
            }`}
            title={savedLatex || (locale === 'zh' ? '点击编辑行内公式' : 'Click to edit formula')}
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setOpen(true);
            }}
          >
            {pillRender.html ? (
              <span dangerouslySetInnerHTML={{ __html: pillRender.html }} />
            ) : (
              <span className="kerno-inline-math-empty">
                <Sigma size={12} />
                <span>{locale === 'zh' ? '公式' : 'Math'}</span>
              </span>
            )}
          </span>

          {open &&
            coords &&
            createPortal(
              <div
                ref={popRef}
                className="kerno-inline-math-popover"
                style={{ left: coords.left, top: coords.top, width: coords.width }}
                onMouseDown={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
              >
                <div className="kerno-inline-math-pop-row">
                  <input
                    ref={inputRef}
                    type="text"
                    className="kerno-inline-math-input"
                    spellCheck={false}
                    placeholder={locale === 'zh' ? '输入行内 LaTeX，如 E = mc^2' : 'e.g. E = mc^2'}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === 'Escape') {
                        e.preventDefault();
                        commitInline();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="kerno-math-done-btn"
                    onClick={commitInline}
                  >
                    <Check size={12} />
                    <span>{locale === 'zh' ? '完成' : 'Done'}</span>
                  </button>
                </div>
                {pillRender.error && <div className="kerno-math-error">{pillRender.error}</div>}
                {pillRender.html && !pillRender.error && (
                  <div
                    className="kerno-inline-math-pop-preview"
                    dangerouslySetInnerHTML={{ __html: pillRender.html }}
                  />
                )}
              </div>,
              document.body,
            )}
        </>
      );
    },
  },
);
