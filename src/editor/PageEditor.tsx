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
  ChevronRightSquare,
  Database,
  FilePlus2,
  GitBranch,
  Info,
  Link2,
  Loader2,
  PlusCircle,
  Quote,
  Sigma,
} from 'lucide-react';
import { v7 as uuidv7 } from 'uuid';
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';
import type { BacklinkItem, BlockRow, MutationOp } from '../../shared/types';
import { apiClient, resolveAssetUrl } from '../api/client';
import { getBlockNoteDictionary, getMessages, useI18n, type Locale } from '../i18n';
import { useWorkspaceStore } from '../store/workspaceStore';
import { appBlockSchema } from './customBlocks';
import { buildEditorDocumentFromRows } from './converters';
import { PageSyncController } from './syncController';
import type { BlockSnap, EditorBlockLike } from './treeDiff';
import { RowPropertiesPanel } from '../components/database/RowPropertiesPanel';
import { BlockIcon } from '../components/icons/BlockIcon';
import { IconPicker } from '../components/icons/IconPicker';
import { CodeLangPicker } from './CodeLangPicker';
import { ImageLightbox, type LightboxImage } from './ImageLightbox';
import {
  looksLikeRichMarkdown,
  parseMarkdownToEditorBlocks,
} from './markdownSmartPaste';

function buildDefaultDatabaseSchemaOps(dbId: string, locale: Locale): MutationOp[] {
  const t = getMessages(locale);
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
      name: t.defaultPropStatus,
      prop_type: 'select',
      config: {
        options: [
          { id: 'opt_todo', label: t.defaultOptTodo, color: '#e5e7eb' },
          { id: 'opt_doing', label: t.defaultOptDoing, color: '#dbeafe' },
          { id: 'opt_done', label: t.defaultOptDone, color: '#dcfce7' },
        ],
      },
      rank: rp1,
    },
    {
      op: 'upsert_property_def',
      id: pPriority,
      db_id: dbId,
      name: t.defaultPropPriority,
      prop_type: 'number',
      config: {},
      rank: rp2,
    },
    {
      op: 'upsert_property_def',
      id: pTags,
      db_id: dbId,
      name: t.defaultPropTags,
      prop_type: 'multi_select',
      config: {
        options: [
          { id: 'tag_work', label: t.defaultTagWork, color: '#ede9fe' },
          { id: 'tag_life', label: t.defaultTagLife, color: '#ffedd5' },
        ],
      },
      rank: rp3,
    },
    {
      op: 'upsert_view',
      id: uuidv7(),
      db_id: dbId,
      name: t.defaultTableView,
      view_type: 'table',
      config: { sorts: [] },
      rank: rv1,
    },
  ];
}

const pageScrollMemory = new Map<string, number>();

export function clearPageScrollMemory(): void {
  pageScrollMemory.clear();
}

interface PmLikeMark {
  type: { name: string };
  attrs?: Record<string, unknown>;
}
interface PmLikeNode {
  isText?: boolean;
  text?: string;
  marks?: PmLikeMark[];
  type: { name: string };
  attrs?: Record<string, unknown>;
  content?: { forEach: (fn: (child: PmLikeNode) => void) => void };
}

/** 将 ProseMirror 切片节点还原为 BlockNote 富文本内联数组，保留超链接、加粗/斜体/代码、双链与行内公式 */
function pmNodeContentToBlockNoteInline(node: PmLikeNode): unknown[] {
  const out: unknown[] = [];
  if (!node.content) return out;
  node.content.forEach((child) => {
    if (child.isText && typeof child.text === 'string') {
      const styles: Record<string, boolean> = {};
      let linkHref: string | null = null;
      for (const m of child.marks ?? []) {
        const name = m.type.name;
        if (name === 'bold') styles.bold = true;
        else if (name === 'italic') styles.italic = true;
        else if (name === 'strike') styles.strike = true;
        else if (name === 'code') styles.code = true;
        else if (name === 'underline') styles.underline = true;
        else if (name === 'link' && typeof m.attrs?.href === 'string') {
          linkHref = m.attrs.href;
        }
      }
      const textItem = { type: 'text', text: child.text, styles };
      if (linkHref !== null) {
        const prev = out[out.length - 1] as
          | { type?: string; href?: string; content?: unknown[] }
          | undefined;
        if (prev && prev.type === 'link' && prev.href === linkHref && Array.isArray(prev.content)) {
          prev.content.push(textItem);
        } else {
          out.push({ type: 'link', href: linkHref, content: [textItem] });
        }
      } else {
        out.push(textItem);
      }
    } else if (child.type.name === 'pageMention') {
      out.push({ type: 'pageMention', props: { ...(child.attrs ?? {}) } });
    } else if (child.type.name === 'inlineMath') {
      out.push({ type: 'inlineMath', props: { ...(child.attrs ?? {}) } });
    }
  });
  return out;
}

interface InnerEditorProps {
  page: BlockRow;
  initialBlocks: EditorBlockLike[];
  initialBaseline: Map<string, BlockSnap>;
  backlinks: BacklinkItem[];
  parentDb?: { id: string; title: string; icon: string } | null;
  paneId: 'primary' | 'secondary';
}

function InnerBlockNoteEditor({
  page,
  initialBlocks,
  initialBaseline,
  backlinks,
  parentDb,
  paneId,
}: InnerEditorProps) {
  const focusedPane = useWorkspaceStore((s) => s.focusedPane);
  const isFocusedPane = focusedPane === paneId;
  const setSaveStatus = useWorkspaceStore((s) => s.setSaveStatus);
  const refreshNav = useWorkspaceStore((s) => s.refreshNav);
  const notifyContainersDeleted = useWorkspaceStore((s) => s.notifyContainersDeleted);
  const notifyContainersRestored = useWorkspaceStore((s) => s.notifyContainersRestored);
  const bumpDbVersion = useWorkspaceStore((s) => s.bumpDbVersion);
  const updatePageMeta = useWorkspaceStore((s) => s.updatePageMeta);
  const registerFlushHandler = useWorkspaceStore((s) => s.registerFlushHandler);
  const registerDiscardHandler = useWorkspaceStore((s) => s.registerDiscardHandler);
  const registerEditorActions = useWorkspaceStore((s) => s.registerEditorActions);
  const setActiveBreadcrumb = useWorkspaceStore((s) => s.setActiveBreadcrumb);
  const selectItem = useWorkspaceStore((s) => s.selectItem);
  const navigateToBlock = useWorkspaceStore((s) => s.navigateToBlock);
  const pendingBlockAnchor = useWorkspaceStore((s) => s.pendingBlockAnchor);
  const clearPendingBlockAnchor = useWorkspaceStore((s) => s.clearPendingBlockAnchor);
  const showToast = useWorkspaceStore((s) => s.showToast);
  const theme = useWorkspaceStore((s) => s.theme);
  const fullWidth = useWorkspaceStore((s) => s.fullWidth);
  const tocOpen = useWorkspaceStore((s) => s.tocOpen);
  const { locale, t } = useI18n();

  const pageMeta = page.content as { title?: string; icon?: string };
  const navIconOverride = useWorkspaceStore((s) => s.navItems.find((n) => n.id === page.id)?.icon);
  const [title, setTitle] = useState(pageMeta.title || page.plain_text || '');
  const [icon, setIcon] = useState(pageMeta.icon || 'icon:file-text');
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const iconBtnRef = useRef<HTMLButtonElement | null>(null);
  const pageScrollRef = useRef<HTMLDivElement | null>(null);
  const editorSurfaceRef = useRef<HTMLDivElement | null>(null);
  const isComposingRef = useRef(false);
  const highlightCleanupRef = useRef<(() => void) | null>(null);
  const [jumpHighlightRect, setJumpHighlightRect] = useState<{
    top: number;
    left: number;
    width: number;
    height: number;
    key: number;
  } | null>(null);
  const [codeLangPicker, setCodeLangPicker] = useState<{
    blockId: string;
    language: string;
    selectEl: HTMLSelectElement;
  } | null>(null);
  const [lightboxGallery, setLightboxGallery] = useState<{
    images: LightboxImage[];
    index: number;
  } | null>(null);
  const [headings, setHeadings] = useState<Array<{ id: string; level: number; text: string }>>([]);
  const [docStats, setDocStats] = useState<{ chars: number; minutes: number }>({ chars: 0, minutes: 1 });

  // 当用户从侧边栏图标选择器直接修改了当前页图标时，同步更新页头图标
  useEffect(() => {
    if (navIconOverride && navIconOverride !== icon) {
      setIcon(navIconOverride);
    }
  }, [navIconOverride]);

  const editor = useCreateBlockNote({
    schema: appBlockSchema,
    dictionary: getBlockNoteDictionary(locale),
    initialContent: (initialBlocks.length > 0 ? initialBlocks : undefined) as never,
    uploadFile: async (file: File) => {
      const res = await apiClient.uploadAsset(file);
      return res.url;
    },
    resolveFileUrl: async (url: string) => resolveAssetUrl(url),
  });

  // Markdown 智能粘贴：从 AI 对话 / GitHub / Obsidian / 飞书复制带标题、公式、Mermaid、表格、代码块的纯文本 Markdown 时自动转为原生块
  useEffect(() => {
    const surface = editorSurfaceRef.current;
    if (!surface) return;

    const handleSmartPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target?.closest('.kerno-mermaid-editor, .kerno-math-editor-panel')
      ) {
        return;
      }
      const dt = e.clipboardData;
      if (!dt) return;
      // 若剪贴板含图片文件，交给 BlockNote 原生图片上传处理
      if (Array.from(dt.files).some((f) => f.type.startsWith('image/'))) return;

      const plain = dt.getData('text/plain');
      if (!plain || !looksLikeRichMarkdown(plain)) return;

      // 若光标当前在代码块内部，保持纯文本粘贴
      const view = editor.prosemirrorView;
      if (view && view.state.selection.$from.parent.type.spec.code) return;

      const parsed = parseMarkdownToEditorBlocks(plain);
      if (parsed.length === 0) return;

      e.preventDefault();
      e.stopPropagation();

      try {
        const selection = view?.state.selection;
        const hasNonEmptySelection = Boolean(selection && !selection.empty);
        if (hasNonEmptySelection && view) {
          const selBlocks = editor.getSelection()?.blocks ?? [];
          const coversFullSelectionBlocks =
            selBlocks.length > 0 &&
            selection!.$from.parentOffset === 0 &&
            selection!.$to.parentOffset === selection!.$to.parent.content.size;

          if (coversFullSelectionBlocks) {
            editor.replaceBlocks(selBlocks, parsed as never);
          } else {
            // 仅删除真正选中的字符范围，严格保留跨段/段内首尾未选中的文字
            view.dispatch(view.state.tr.deleteSelection());
            const afterState = view.state;
            const $pos = afterState.selection.$from;
            const offset = $pos.parentOffset;
            const totalSize = $pos.parent.content.size;
            const afterBlock = editor.getTextCursorPosition().block;

            if (totalSize === 0) {
              editor.replaceBlocks([afterBlock], parsed as never);
            } else if (offset === 0) {
              editor.insertBlocks(parsed as never, afterBlock, 'before');
            } else if (offset >= totalSize) {
              editor.insertBlocks(parsed as never, afterBlock, 'after');
            } else {
              // 光标前后均有未选中文本：将后缀切片还原为完整富文本（保留超链接/样式/双链），准确落在粘贴块之后
              const suffixNode = ($pos.parent as unknown as { cut: (from: number) => PmLikeNode }).cut(
                offset,
              );
              const suffixInline = pmNodeContentToBlockNoteInline(suffixNode);
              view.dispatch(afterState.tr.delete(afterState.selection.from, $pos.end()));
              const blocksToInsert =
                suffixInline.length > 0
                  ? [
                      ...parsed,
                      {
                        type: 'paragraph',
                        props: {},
                        content: suffixInline,
                        children: [],
                      },
                    ]
                  : parsed;
              editor.insertBlocks(blocksToInsert as never, afterBlock, 'after');
            }
          }
        } else {
          const currentBlock = editor.getTextCursorPosition().block;
          const isEmptyPara =
            currentBlock.type === 'paragraph' &&
            Array.isArray(currentBlock.content) &&
            currentBlock.content.length === 0;
          if (isEmptyPara) {
            editor.replaceBlocks([currentBlock], parsed as never);
          } else {
            editor.insertBlocks(parsed as never, currentBlock, 'after');
          }
        }
        controllerRef.current?.markDirty();
        showToast(
          locale === 'zh'
            ? `已智能转换粘贴的 Markdown（${parsed.length} 个块）`
            : `Smart-pasted ${parsed.length} Markdown block(s)`,
        );
      } catch (err) {
        console.error('[SmartPaste] failed:', err);
      }
    };

    surface.addEventListener('paste', handleSmartPaste, true);
    return () => surface.removeEventListener('paste', handleSmartPaste, true);
  }, [editor, locale, showToast]);

  useEffect(() => {
    const surface = editorSurfaceRef.current;
    if (!surface) return;

    const handleCodeSelectIntercept = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const selectEl = target?.closest(
        '.bn-block-content[data-content-type="codeBlock"] > div > select',
      ) as HTMLSelectElement | null;
      if (!selectEl) return;

      e.preventDefault();
      e.stopPropagation();

      if (e.type !== 'mousedown') return;
      const blockOuter = selectEl.closest('.bn-block-outer') as HTMLElement | null;
      const blockId = blockOuter?.getAttribute('data-id');
      if (!blockId) return;

      const block = editor.getBlock(blockId) as { props?: { language?: string } } | undefined;
      const currentLang = block?.props?.language || selectEl.value || 'text';
      setCodeLangPicker((prev) =>
        prev?.blockId === blockId ? null : { blockId, language: currentLang, selectEl },
      );
    };

    const handleImageDoubleClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const imgEl = target?.closest(
        '.bn-block-content[data-content-type="image"] img, .bn-visual-media',
      ) as HTMLImageElement | null;
      if (!imgEl || imgEl.tagName !== 'IMG' || !imgEl.src) return;

      e.preventDefault();
      e.stopPropagation();

      // 收集当前页面全部图片（按文档阅读顺序），支持在灯箱中左右快速切换上一张/下一张
      const allImgEls = Array.from(
        surface.querySelectorAll<HTMLImageElement>(
          '.bn-block-content[data-content-type="image"] img, .bn-visual-media',
        ),
      ).filter((el) => el.tagName === 'IMG' && Boolean(el.currentSrc || el.src));

      const toLightboxItem = (el: HTMLImageElement): LightboxImage => {
        const blockOuter = el.closest('.bn-block-outer') as HTMLElement | null;
        const blockId = blockOuter?.getAttribute('data-id');
        const block = blockId
          ? (editor.getBlock(blockId) as { props?: { caption?: string; name?: string } } | undefined)
          : undefined;
        const caption = block?.props?.caption || el.alt || block?.props?.name || '';
        return {
          src: el.currentSrc || el.src,
          caption,
          naturalWidth: el.naturalWidth || el.clientWidth,
          naturalHeight: el.naturalHeight || el.clientHeight,
        };
      };

      const clickedIdx = allImgEls.indexOf(imgEl);
      if (clickedIdx >= 0) {
        setLightboxGallery({
          images: allImgEls.map(toLightboxItem),
          index: clickedIdx,
        });
      } else {
        setLightboxGallery({
          images: [toLightboxItem(imgEl)],
          index: 0,
        });
      }
    };

    surface.addEventListener('mousedown', handleCodeSelectIntercept, true);
    surface.addEventListener('click', handleCodeSelectIntercept, true);
    surface.addEventListener('dblclick', handleImageDoubleClick, true);
    return () => {
      surface.removeEventListener('mousedown', handleCodeSelectIntercept, true);
      surface.removeEventListener('click', handleCodeSelectIntercept, true);
      surface.removeEventListener('dblclick', handleImageDoubleClick, true);
    };
  }, [editor]);

  // 修复 macOS WKWebView 中文输入法（IME）下 `/` 斜杠菜单与 `@` 双链菜单的三大痛点：
  // 1. 追踪 compositionstart / compositionend，防止拼音输入阶段被 BlockNote 连续 3 字符无匹配自动关闭；
  // 2. 拦截 WebKit IME 确认回车（keyCode=229 / isComposing），防止未上屏前误选候选；
  // 3. 当用户通过中文输入法输入全角 `＠` 或绕过 handleTextInput 输入 `/`、`@` 时自动唤起联想菜单。
  useEffect(() => {
    const dom = editor.domElement;
    if (!dom) return;

    const tryTriggerAfterIme = () => {
      if (isComposingRef.current || editor.suggestionMenus.shown) return;
      const view = editor.prosemirrorView;
      if (!view) return;
      const { state } = view;
      const { selection } = state;
      if (!selection.empty) return;
      const $from = selection.$from;
      if ($from.parent.type.spec.code) return;
      const before = $from.parent.textBetween(0, $from.parentOffset, '\0', '\0');
      if (!before) return;

      const lastChar = before[before.length - 1];
      if (lastChar === '＠' || lastChar === '@' || lastChar === '/') {
        const trigger = lastChar === '＠' ? '@' : lastChar;
        const from = selection.from - 1;
        const to = selection.from;
        view.dispatch(state.tr.delete(from, to));
        editor.openSuggestionMenu(trigger, {
          deleteTriggerCharacter: true,
          ignoreQueryLength: true,
        });
      }
    };

    const onCompStart = () => {
      isComposingRef.current = true;
    };
    const onCompEnd = () => {
      isComposingRef.current = false;
      window.requestAnimationFrame(tryTriggerAfterIme);
    };
    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (
        editor.suggestionMenus.shown &&
        e.key === 'Enter' &&
        (e.isComposing || e.keyCode === 229 || isComposingRef.current)
      ) {
        // 阻止 BlockNote 联想菜单抢先消费中文输入法确认回车，让 IME 正常上屏中文
        e.stopImmediatePropagation();
        return;
      }

      // Markdown 块级公式快捷触发：空段输入 `$$` 按回车/空格，或 `$$公式$$` 按回车直接转为 KaTeX 公式块
      if (
        !editor.suggestionMenus.shown &&
        !isComposingRef.current &&
        !e.isComposing &&
        (e.key === 'Enter' || e.key === ' ') &&
        !e.shiftKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        const view = editor.prosemirrorView;
        if (!view) return;
        const { selection } = view.state;
        if (!selection.empty) return;
        const $from = selection.$from;
        if ($from.parent.type.spec.code) return;
        const fullText = $from.parent.textContent.trim();
        let matchedLatex: string | null = null;
        if (fullText === '$$') {
          matchedLatex = '';
        } else if (
          e.key === 'Enter' &&
          fullText.startsWith('$$') &&
          fullText.endsWith('$$') &&
          fullText.length > 4
        ) {
          matchedLatex = fullText.slice(2, -2).trim();
        }
        if (matchedLatex !== null) {
          const curBlock = editor.getTextCursorPosition().block;
          if (curBlock.type === 'paragraph') {
            e.preventDefault();
            e.stopPropagation();
            editor.replaceBlocks([curBlock], [
              { id: uuidv7(), type: 'math', props: { latex: matchedLatex } },
            ]);
            controllerRef.current?.markDirty();
          }
        }
      }
    };

    dom.addEventListener('compositionstart', onCompStart);
    dom.addEventListener('compositionend', onCompEnd);
    dom.addEventListener('keydown', onKeyDownCapture, true);
    return () => {
      dom.removeEventListener('compositionstart', onCompStart);
      dom.removeEventListener('compositionend', onCompEnd);
      dom.removeEventListener('keydown', onKeyDownCapture, true);
    };
  }, [editor]);

  // 修复 BlockNote 0.24 在 Safari / macOS WKWebView 下的块拖拽 Bug：
  // WebKit 在 dragstart 阶段调用 dataTransfer.getData('blocknote/html') 恒返回空串，
  // 导致 BlockNote 的 document dragstart 监听器提前退出、pmView.dragging 始终为 null，
  // 进而使 ProseMirror 把拖拽落点退化成外部 text/html 粘贴（产生空标题壳与错误嵌套）。
  // 必须在 BlockNoteView 首次渲染前同步包装 sideMenu.blockDragStart，确保 SideMenuController 拿到补丁函数。
  useMemo(() => {
    const sideMenu = editor.sideMenu as unknown as {
      blockDragStart: (event: { dataTransfer: DataTransfer | null; clientY: number }, block: unknown) => void;
      blockDragEnd: () => void;
      __wkwebviewDragPatched?: boolean;
    };
    if (sideMenu.__wkwebviewDragPatched) return;
    sideMenu.__wkwebviewDragPatched = true;

    const origStart = sideMenu.blockDragStart;
    const origEnd = sideMenu.blockDragEnd;

    sideMenu.blockDragStart = (event, block) => {
      const pmView = editor.prosemirrorView;
      if (pmView?.dragging) {
        pmView.dragging = null;
      }
      origStart(event, block);
      const view = editor.prosemirrorView;
      if (!view) return;
      const slice = view.state.selection.content();
      // 在当前 dragstart 冒泡至 document 之后立刻执行微任务：
      // - Chromium 下 BlockNote 原生监听器已写入 view.dragging，此处自动跳过；
      // - Safari / WKWebView 下 view.dragging 仍为 null，补写完整的 blockContainer Slice 与 move: true。
      queueMicrotask(() => {
        if (!view.dragging && slice.content.childCount > 0) {
          view.dragging = { slice, move: true };
        }
      });
    };

    sideMenu.blockDragEnd = () => {
      origEnd();
      const view = editor.prosemirrorView;
      if (view) {
        window.setTimeout(() => {
          view.dragging = null;
        }, 0);
      }
    };
  }, [editor]);

  const refreshHeadings = useCallback(() => {
    const out: Array<{ id: string; level: number; text: string }> = [];
    let totalChars = 0;
    const extractInlineText = (content: unknown): string => {
      if (!Array.isArray(content)) return '';
      return content
        .map((c: unknown) =>
          c && typeof c === 'object' && 'text' in c ? String((c as { text: string }).text) : '',
        )
        .join('');
    };
    const walk = (blocks: EditorBlockLike[]) => {
      for (const b of blocks) {
        const txt = extractInlineText(b.content);
        totalChars += txt.replace(/\s+/g, '').length;
        if (b.type === 'heading') {
          const level = Number(b.props?.level || 1);
          const trimmed = txt.trim();
          if (trimmed) out.push({ id: b.id, level, text: trimmed });
        }
        if (b.children?.length) walk(b.children);
      }
    };
    walk(editor.document as unknown as EditorBlockLike[]);
    setHeadings(out);
    setDocStats({
      chars: totalChars,
      minutes: Math.max(1, Math.ceil(totalChars / 420)),
    });
  }, [editor]);

  useEffect(() => {
    refreshHeadings();
  }, [refreshHeadings]);

  // 记忆每个页面的阅读滚动位置，切页回来后无感恢复（若存在搜索/反链精准跳转锚点，优先跳目标块）
  useEffect(() => {
    const el = pageScrollRef.current;
    if (!el) return;
    const onScroll = () => {
      pageScrollMemory.set(page.id, el.scrollTop);
    };
    el.addEventListener('scroll', onScroll, { passive: true });

    const anchor = useWorkspaceStore.getState().pendingBlockAnchor;
    if (!anchor || anchor.pageId !== page.id) {
      const saved = pageScrollMemory.get(page.id);
      if (typeof saved === 'number' && saved > 0) {
        window.requestAnimationFrame(() => {
          if (pageScrollRef.current) {
            pageScrollRef.current.scrollTop = saved;
          }
        });
      }
    }

    const onRestored = () => clearPageScrollMemory();
    window.addEventListener('kerno:workspace-restored', onRestored);
    return () => {
      el.removeEventListener('scroll', onScroll);
      window.removeEventListener('kerno:workspace-restored', onRestored);
    };
  }, [page.id]);

  // 组件卸载时兜底清理可能仍在计时的跳转高亮，避免在 pendingBlockAnchor 清空时被提前清掉
  useEffect(() => {
    return () => {
      highlightCleanupRef.current?.();
      highlightCleanupRef.current = null;
    };
  }, []);

  // 全局搜索 / 反向链接精准定位：滚动至目标块并在编辑器外层 .page-scroll 渲染独立高亮覆盖层（完全免疫 ProseMirror DOM 重绘）
  useEffect(() => {
    if (!pendingBlockAnchor || pendingBlockAnchor.pageId !== page.id) return;
    const { blockId, nonce } = pendingBlockAnchor;
    let cancelled = false;
    let attempts = 0;

    const tryLocate = () => {
      if (cancelled) return;
      const surface = editorSurfaceRef.current;
      const scrollEl = pageScrollRef.current;
      const target = surface?.querySelector(`[data-id="${CSS.escape(blockId)}"]`) as HTMLElement | null;
      if (target && scrollEl) {
        highlightCleanupRef.current?.();
        const rect = target.getBoundingClientRect();
        const scrollRect = scrollEl.getBoundingClientRect();
        const top = rect.top - scrollRect.top + scrollEl.scrollTop;
        const left = rect.left - scrollRect.left + scrollEl.scrollLeft;
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setJumpHighlightRect({
          top: Math.max(0, top - 3),
          left: Math.max(0, left - 6),
          width: rect.width + 12,
          height: rect.height + 6,
          key: nonce,
        });
        const timer = window.setTimeout(() => {
          setJumpHighlightRect((cur) => (cur?.key === nonce ? null : cur));
          highlightCleanupRef.current = null;
        }, 1700);
        highlightCleanupRef.current = () => {
          window.clearTimeout(timer);
        };
        clearPendingBlockAnchor(nonce);
        return;
      }
      if (attempts < 12) {
        attempts += 1;
        window.requestAnimationFrame(tryLocate);
      } else {
        clearPendingBlockAnchor(nonce);
      }
    };

    window.requestAnimationFrame(tryLocate);
    return () => {
      cancelled = true;
    };
  }, [pendingBlockAnchor, page.id, clearPendingBlockAnchor]);

  // 数据库行页面不在侧边栏 navItems 中，同步顶栏面包屑为「所属数据库 / 当前行标题」
  useEffect(() => {
    if (!isFocusedPane) return;
    if (!parentDb) {
      setActiveBreadcrumb(null);
      return;
    }
    setActiveBreadcrumb({
      icon,
      title: title || t.untitledPage,
      parent: parentDb,
    });
    return () => setActiveBreadcrumb(null);
  }, [isFocusedPane, parentDb, icon, title, t.untitledPage, setActiveBreadcrumb]);

  // 将 BlockNote/TipTap 的撤销与重做能力暴露给顶栏按钮，并随每笔 ProseMirror 事务实时刷新可用态
  useEffect(() => {
    if (!isFocusedPane) return;
    const tiptap = editor._tiptapEditor as unknown as {
      can: () => { undo: () => boolean; redo: () => boolean };
      chain: () => {
        focus: () => {
          undo: () => { run: () => boolean };
          redo: () => { run: () => boolean };
        };
      };
      on: (event: string, fn: () => void) => void;
      off: (event: string, fn: () => void) => void;
    };

    const doUndo = () => {
      tiptap.chain().focus().undo().run();
      controllerRef.current?.markDirty();
    };
    const doRedo = () => {
      tiptap.chain().focus().redo().run();
      controllerRef.current?.markDirty();
    };

    const syncActions = () => {
      registerEditorActions({
        undo: doUndo,
        redo: doRedo,
        canUndo: Boolean(tiptap.can().undo()),
        canRedo: Boolean(tiptap.can().redo()),
      });
    };

    syncActions();
    tiptap.on('transaction', syncActions);
    return () => {
      tiptap.off('transaction', syncActions);
      registerEditorActions(null);
    };
  }, [editor, isFocusedPane, registerEditorActions]);

  const controllerRef = useRef<PageSyncController | null>(null);
  const titleTimerRef = useRef<number | null>(null);
  const pendingMetaRef = useRef<{ title: string; icon: string } | null>(null);
  const titleInFlightRef = useRef<Promise<boolean> | null>(null);
  const titleLastErrorRef = useRef<unknown>(null);

  const flushTitleNow = useCallback(
    async (throwOnError = false) => {
      if (titleTimerRef.current !== null) {
        window.clearTimeout(titleTimerRef.current);
        titleTimerRef.current = null;
      }

      while (true) {
        if (titleInFlightRef.current) {
          const ok = await titleInFlightRef.current;
          if (!ok) {
            if (throwOnError) {
              throw titleLastErrorRef.current ?? new Error('Failed to save page title');
            }
            return;
          }
          continue;
        }

        const pending = pendingMetaRef.current;
        if (!pending) return;
        pendingMetaRef.current = null;
        if (useWorkspaceStore.getState().deletedIds.has(page.id)) return;

        titleLastErrorRef.current = null;
        setSaveStatus('saving', undefined, paneId);
        const task = (async (): Promise<boolean> => {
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
                  content: {
                    ...page.content,
                    title: pending.title || t.untitledPage,
                    icon: pending.icon,
                  },
                  plain_text: pending.title || t.untitledPage,
                  mentions: [],
                },
              ],
              false,
            );
            if (!pendingMetaRef.current) {
              setSaveStatus('saved', 1, paneId);
            }
            return true;
          } catch (err) {
            if (!pendingMetaRef.current) {
              pendingMetaRef.current = pending;
            }
            titleLastErrorRef.current = err;
            setSaveStatus('error', undefined, paneId);
            return false;
          }
        })();
        titleInFlightRef.current = task;
        const ok = await task;
        titleInFlightRef.current = null;
        if (!ok) {
          if (throwOnError) {
            throw titleLastErrorRef.current ?? new Error('Failed to save page title');
          }
          return;
        }
      }
    },
    [page.id, page.parent_id, page.page_id, page.rank, page.content, paneId, setSaveStatus, t.untitledPage],
  );

  useEffect(() => {
    const controller = new PageSyncController(
      page.id,
      initialBaseline,
      () => editor.document as unknown as EditorBlockLike[],
      (status, opCount) => setSaveStatus(status, opCount, paneId),
      (deletedContainerIds, restoredContainerIds) => {
        if (deletedContainerIds.length > 0) {
          notifyContainersDeleted(deletedContainerIds);
        }
        if (restoredContainerIds.length > 0) {
          notifyContainersRestored(restoredContainerIds);
        }
        void refreshNav();
      },
    );
    controllerRef.current = controller;

    registerDiscardHandler(() => {
      if (titleTimerRef.current !== null) {
        window.clearTimeout(titleTimerRef.current);
        titleTimerRef.current = null;
      }
      pendingMetaRef.current = null;
      controller.dispose();
    }, paneId);

    registerFlushHandler(
      async () => {
        if (useWorkspaceStore.getState().deletedIds.has(page.id)) {
          if (titleTimerRef.current !== null) {
            window.clearTimeout(titleTimerRef.current);
            titleTimerRef.current = null;
          }
          pendingMetaRef.current = null;
          return;
        }
        await flushTitleNow(true);
        await controller.flush();
      },
      paneId,
      () =>
        !useWorkspaceStore.getState().deletedIds.has(page.id) &&
        Boolean(pendingMetaRef.current || titleInFlightRef.current || controller.hasPendingChanges()),
    );

    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (pendingMetaRef.current || titleInFlightRef.current || controller.hasPendingChanges()) {
        e.preventDefault();
        e.returnValue = '';
      }
      void flushTitleNow(false);
      void controller.flush().catch(() => {});
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      if (titleTimerRef.current !== null) {
        window.clearTimeout(titleTimerRef.current);
        titleTimerRef.current = null;
      }
      registerDiscardHandler(null, paneId);
      registerFlushHandler(null, paneId);
      controller.dispose();
    };
  }, [
    editor,
    page.id,
    paneId,
    initialBaseline,
    setSaveStatus,
    refreshNav,
    notifyContainersDeleted,
    notifyContainersRestored,
    registerDiscardHandler,
    registerFlushHandler,
    flushTitleNow,
  ]);

  const persistTitle = (nextTitle: string, nextIcon: string) => {
    updatePageMeta(page.id, nextTitle, nextIcon);
    pendingMetaRef.current = { title: nextTitle, icon: nextIcon };
    setSaveStatus('dirty', undefined, paneId);
    if (titleTimerRef.current !== null) window.clearTimeout(titleTimerRef.current);
    titleTimerRef.current = window.setTimeout(() => {
      void flushTitleNow(false);
    }, 200);
  };

  /** 插入子页面块（供顶部按钮和 /子页面 菜单复用） */
  const insertSubPageAtCursor = useCallback(
    async (atCursor: boolean) => {
      const subId = uuidv7();
      const newBlock = {
        id: subId,
        type: 'subPage' as const,
        props: { title: t.defaultNewSubPage, icon: '📄' },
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
      props: { title: t.untitledDb, icon: '🗂️' },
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
    await controllerRef.current?.flush(buildDefaultDatabaseSchemaOps(dbId, locale));
    bumpDbVersion(dbId);
    await refreshNav();
  }, [editor, refreshNav, bumpDbVersion, locale, t.untitledDb]);

  /** 插入块级 LaTeX 公式（$$ ... $$） */
  const insertMathBlockAtCursor = useCallback(
    (latex = '') => {
      const newBlock = {
        id: uuidv7(),
        type: 'math' as const,
        props: { latex },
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
    },
    [editor],
  );

  /** 插入高亮提示框（Callout） */
  const insertCalloutAtCursor = useCallback(
    (variant: 'info' | 'tip' | 'warning' | 'danger' | 'note' = 'info') => {
      const currentBlock = editor.getTextCursorPosition().block;
      editor.updateBlock(currentBlock, {
        type: 'callout' as const,
        props: { variant },
      } as never);
      controllerRef.current?.markDirty();
    },
    [editor],
  );

  /** 插入可折叠块（Toggle） */
  const insertToggleAtCursor = useCallback(() => {
    const currentBlock = editor.getTextCursorPosition().block;
    editor.updateBlock(currentBlock, {
      type: 'toggle' as const,
      props: { collapsed: false },
    } as never);
    controllerRef.current?.markDirty();
  }, [editor]);

  /** 插入原生 Mermaid 矢量流程图/时序图块 */
  const insertMermaidAtCursor = useCallback(
    (code = '') => {
      const newBlock = {
        id: uuidv7(),
        type: 'mermaid' as const,
        props: { code, caption: '' },
      };
      const currentBlock = editor.getTextCursorPosition().block;
      const isEmptyPara =
        currentBlock.type === 'paragraph' &&
        Array.isArray(currentBlock.content) &&
        currentBlock.content.length === 0;
      if (isEmptyPara) {
        editor.replaceBlocks([currentBlock], [newBlock] as never);
      } else {
        editor.insertBlocks([newBlock] as never, currentBlock, 'after');
      }
      controllerRef.current?.markDirty();
    },
    [editor],
  );

  /** 行内输入 `$公式$` 后自动转为可交互 KaTeX 行内公式节点（支持 Cmd+Z 撤销） */
  const tryConvertInlineMathAtCursor = useCallback(() => {
    if (isComposingRef.current || editor.suggestionMenus.shown) return;
    const view = editor.prosemirrorView;
    if (!view) return;
    const { state } = view;
    const { selection } = state;
    if (!selection.empty) return;
    const $from = selection.$from;
    if ($from.parent.type.spec.code) return;
    const inlineMathType = state.schema.nodes.inlineMath;
    if (!inlineMathType) return;

    const textBefore = $from.parent.textBetween(0, $from.parentOffset, '\uFFFC', '\uFFFC');
    if (!textBefore.endsWith('$') || textBefore.endsWith('$$') || textBefore.endsWith('\\$')) {
      return;
    }
    const match = textBefore.match(/(^|[^\\$])\$([^$\n\uFFFC]+)\$$/);
    if (!match) return;
    const expr = match[2];
    // 排除前后带空格（如价格 `$100 与 $200`）
    if (!expr || expr.startsWith(' ') || expr.endsWith(' ')) return;
    // 排除纯数字价格对（如 `$10` 到 `$20` 误拼）
    if (/^\d[\d,.]*$/.test(expr) && textBefore.indexOf('$') === textBefore.length - expr.length - 2) {
      // 单纯数字如 `$100$` 仍可能是用户想打公式，只在明显包含空格时已在上方排除
    }

    const matchLen = expr.length + 2; // `$` + expr + `$`
    const from = selection.from - matchLen;
    const to = selection.from;
    const node = inlineMathType.create({ latex: expr.trim() });
    const tr = state.tr.replaceWith(from, to, [node, state.schema.text(' ')]);
    view.dispatch(tr);
  }, [editor]);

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

  /** 自定义 `/` 斜杠菜单项（纯净单语展示，支持中英/全拼/简拼筛选且抗 IME 拼音预编辑误关闭） */
  const getSlashMenuItems = useCallback(
    async (query: string): Promise<DefaultReactSuggestionItem[]> => {
      const defaults = getDefaultReactSlashMenuItems(editor);

      const customItems: DefaultReactSuggestionItem[] = [
        {
          title: t.slashSubPageTitle,
          subtext: t.slashSubPageSub,
          group: t.slashGroupWorkspace,
          icon: <FilePlus2 size={16} />,
          aliases: ['page', 'subpage', '页面', '子页面', 'yemian', 'ziyemian', 'ym', 'zym'],
          onItemClick: () => {
            void insertSubPageAtCursor(true);
          },
        },
        {
          title: t.slashInlineDbTitle,
          subtext: t.slashInlineDbSub,
          group: t.slashGroupWorkspace,
          icon: <Database size={16} />,
          aliases: ['db', 'database', '数据库', 'shujuku', 'sjk', '看板', 'kanban'],
          onItemClick: () => {
            void insertInlineDatabaseAtCursor();
          },
        },
        {
          title: t.slashLinkedViewTitle,
          subtext: t.slashLinkedViewSub,
          group: t.slashGroupWorkspace,
          icon: <Link2 size={16} />,
          aliases: ['linked', 'view', '关联', '关联视图', '引用视图', 'guanlian', 'glst'],
          onItemClick: () => {
            insertLinkedViewAtCursor();
          },
        },
        {
          title: t.slashMentionTitle,
          subtext: t.slashMentionSub,
          group: t.slashGroupWorkspace,
          icon: <AtSign size={16} />,
          aliases: ['mention', 'link', '双链', '引用', 'shuanglian', 'lianjie', 'tj'],
          onItemClick: () => {
            window.setTimeout(() => {
              editor.openSuggestionMenu('@', {
                deleteTriggerCharacter: true,
                ignoreQueryLength: true,
              });
            }, 0);
          },
        },
        {
          title: t.slashQuoteTitle,
          subtext: t.slashQuoteSub,
          group: t.slashGroupWorkspace,
          icon: <Quote size={16} />,
          aliases: ['quote', 'blockquote', '引用', '引用块', 'yinyong', 'yinyongkuai', 'yy'],
          onItemClick: () => {
            const currentBlock = editor.getTextCursorPosition().block;
            editor.updateBlock(currentBlock, { type: 'quote' });
            controllerRef.current?.markDirty();
          },
        },
        {
          title: locale === 'zh' ? '高亮提示框' : 'Callout',
          subtext: locale === 'zh' ? '带语义底色与图标的重点提示块' : 'Highlighted info/tip/warning block',
          group: t.slashGroupWorkspace,
          icon: <Info size={16} />,
          aliases: ['callout', 'alert', 'note', 'tip', 'warning', '提示', '提示框', '高亮', 'tishi', 'gaoliang', 'ts'],
          onItemClick: () => {
            insertCalloutAtCursor('info');
          },
        },
        {
          title: locale === 'zh' ? '折叠块' : 'Toggle',
          subtext: locale === 'zh' ? '可展开/收起内部子块，收纳长细节与日志' : 'Collapsible section for nested blocks',
          group: t.slashGroupWorkspace,
          icon: <ChevronRightSquare size={16} />,
          aliases: ['toggle', 'collapse', 'details', '折叠', '折叠块', '收起', 'zhedie', 'zd'],
          onItemClick: () => {
            insertToggleAtCursor();
          },
        },
        {
          title: locale === 'zh' ? 'Mermaid 图表' : 'Mermaid Diagram',
          subtext: locale === 'zh' ? '原生渲染高清晰流程图、时序图、状态图与架构图' : 'Render crisp vector flowcharts & sequence diagrams',
          group: t.slashGroupWorkspace,
          icon: <GitBranch size={16} />,
          aliases: ['mermaid', 'diagram', 'flowchart', 'sequence', '流程图', '时序图', '架构图', '图表', 'liuchengtu', 'shixutu', 'jiagoutu', 'mmd'],
          onItemClick: () => {
            insertMermaidAtCursor('');
          },
        },
        {
          title: t.slashMathTitle,
          subtext: t.slashMathSub,
          group: t.slashGroupWorkspace,
          icon: <Sigma size={16} />,
          aliases: ['math', 'latex', 'equation', 'katex', 'formula', '公式', '数学', '块级公式', 'gongshi', 'gs', 'shuxue'],
          onItemClick: () => {
            insertMathBlockAtCursor('');
          },
        },
        {
          title: t.slashInlineMathTitle,
          subtext: t.slashInlineMathSub,
          group: t.slashGroupWorkspace,
          icon: <Sigma size={15} />,
          aliases: ['inlinemath', 'inline', '行内公式', '行内', 'hangneigongshi', 'hngs'],
          onItemClick: () => {
            editor.insertInlineContent([
              { type: 'inlineMath', props: { latex: '' } },
              ' ',
            ]);
            controllerRef.current?.markDirty();
          },
        },
      ];

      const allItems = [...customItems, ...defaults];
      const norm = query.replace(/['\s]+/g, '').toLowerCase();
      if (!norm) return allItems;

      const filtered = allItems.filter((item) => {
        if (item.title.toLowerCase().includes(norm)) return true;
        if (item.subtext && item.subtext.toLowerCase().includes(norm)) return true;
        if (item.aliases?.some((a) => a.toLowerCase().includes(norm))) return true;
        return false;
      });

      // 中文输入法拼音预编辑期间若暂未匹配，保持列表非空避免 BlockNote 连续 3 字符无匹配自动销毁菜单
      if (filtered.length === 0 && isComposingRef.current) {
        return allItems;
      }
      return filtered.length > 0 ? filtered : filterSuggestionItems(allItems, norm);
    },
    [
      editor,
      insertSubPageAtCursor,
      insertInlineDatabaseAtCursor,
      insertLinkedViewAtCursor,
      insertMathBlockAtCursor,
      insertCalloutAtCursor,
      insertToggleAtCursor,
      insertMermaidAtCursor,
      locale,
      t,
    ],
  );

  /** `@` 双向链接菜单项（融合本地目录与后端 CJK FTS5 全库检索，支持页面、数据库与数据库行文档） */
  const getMentionItems = useCallback(
    async (query: string): Promise<DefaultReactSuggestionItem[]> => {
      const navItems = useWorkspaceStore.getState().navItems;
      const trimmed = query.replace(/[']+/g, '').trim();
      const q = trimmed.toLowerCase();
      const isPinyinPreedit = isComposingRef.current && /^[a-zA-Z'\s]+$/.test(query);

      const seenPageIds = new Set<string>([page.id]);
      const items: DefaultReactSuggestionItem[] = [];

      const pushMentionCandidate = (cand: {
        id: string;
        title: string;
        icon: string;
        fallback: 'page' | 'database';
        subtext: string;
      }) => {
        if (seenPageIds.has(cand.id)) return;
        seenPageIds.add(cand.id);
        items.push({
          title: cand.title || t.untitled,
          subtext: cand.subtext,
          group: t.mentionGroupWorkspace,
          icon: <BlockIcon icon={cand.icon} fallback={cand.fallback} size={15} />,
          onItemClick: () => {
            editor.insertInlineContent([
              {
                type: 'pageMention',
                props: { pageId: cand.id, title: cand.title || t.untitled, icon: cand.icon },
              },
              ' ',
            ]);
            controllerRef.current?.markDirty();
          },
        });
      };

      // 1. 先匹配侧边栏页面与数据库（零延迟）
      for (const n of navItems) {
        if (n.id === page.id) continue;
        if (!q || n.title.toLowerCase().includes(q)) {
          pushMentionCandidate({
            id: n.id,
            title: n.title,
            icon: n.icon,
            fallback: n.type,
            subtext: n.type === 'database' ? t.mentionTypeDb : t.mentionTypePage,
          });
        }
        if (items.length >= 12) break;
      }

      // 2. 有关键词时调用 Rust FTS5 全库搜索，覆盖数据库行记录文档及正文关键词命中
      if (trimmed.length > 0) {
        try {
          const hits = await apiClient.searchBlocks(trimmed, 24);
          for (const hit of hits) {
            if (items.length >= 16) break;
            if (!hit.page_id || seenPageIds.has(hit.page_id)) continue;
            const navMatch = navItems.find((n) => n.id === hit.page_id);
            const fallback: 'page' | 'database' =
              navMatch?.type ?? (hit.block_type === 'database' ? 'database' : 'page');
            const kindLabel =
              fallback === 'database'
                ? t.mentionTypeDb
                : navMatch
                  ? t.mentionTypePage
                  : locale === 'zh'
                    ? '数据库文档'
                    : 'Record';
            const cleanSnippet = hit.snippet
              ? hit.snippet.replace(/<\/?mark>/g, '').replace(/\s+/g, ' ').trim().slice(0, 36)
              : '';
            pushMentionCandidate({
              id: hit.page_id,
              title: navMatch?.title || hit.page_title || t.untitled,
              icon: navMatch?.icon || hit.page_icon || 'icon:file-text',
              fallback,
              subtext: cleanSnippet ? `${kindLabel} · ${cleanSnippet}` : kindLabel,
            });
          }
        } catch (err) {
          console.error('[MentionSearch] searchBlocks failed:', err);
        }
      }

      // 拼音预编辑期间无命中时保留工作区列表，避免误关菜单或闪现拼音新建项
      if (items.length === 0 && isPinyinPreedit) {
        for (const n of navItems.slice(0, 12)) {
          if (n.id === page.id) continue;
          pushMentionCandidate({
            id: n.id,
            title: n.title,
            icon: n.icon,
            fallback: n.type,
            subtext: n.type === 'database' ? t.mentionTypeDb : t.mentionTypePage,
          });
        }
      }

      // 若输入了尚不存在的标题（且非拼音预编辑态），提供「快速新建顶层页面并建立双链」
      const exactExists =
        navItems.some((n) => n.title.toLowerCase() === q) ||
        items.some((it) => it.title.toLowerCase() === q);
      if (!isPinyinPreedit && trimmed.length > 0 && !exactExists) {
        items.push({
          title: t.mentionCreateTitle(trimmed),
          subtext: t.mentionCreateSub,
          group: t.mentionGroupCreate,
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
                    content: { title: trimmed, icon: 'icon:file-text' },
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
                  props: { pageId: newId, title: trimmed, icon: 'icon:file-text' },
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
    [editor, locale, page.id, refreshNav, t],
  );

  return (
    <div className="page-layout-with-toc">
      <div ref={pageScrollRef} className="page-scroll">
        {jumpHighlightRect && (
          <div
            key={jumpHighlightRect.key}
            className="kerno-block-jump-overlay"
            aria-hidden="true"
            style={{
              top: jumpHighlightRect.top,
              left: jumpHighlightRect.left,
              width: jumpHighlightRect.width,
              height: jumpHighlightRect.height,
            }}
          />
        )}
        <div className={`page-container ${fullWidth ? 'full-width' : ''}`}>
        {parentDb && (
          <div className="parent-db-banner">
            <button
              type="button"
              className="ghost-btn"
              onClick={() => void selectItem(parentDb.id, 'database')}
            >
              <ArrowLeft size={13} />
              <BlockIcon icon={parentDb.icon} fallback="database" size={14} />
              <span>{t.backToDbName(parentDb.title)}</span>
            </button>
          </div>
        )}

        {/* 页面 Header：矢量图标库 + 标题 + 快捷动作 */}
        <div className="page-header">
          <div className="page-icon-wrap">
            <button
              ref={iconBtnRef}
              type="button"
              className="page-icon-btn"
              onClick={() => setIconPickerOpen((v) => !v)}
              title={t.changeIcon}
              aria-label={t.changeIcon}
            >
              <BlockIcon icon={icon} fallback="page" size={24} badge />
            </button>
            <IconPicker
              open={iconPickerOpen}
              anchorEl={iconBtnRef.current}
              value={icon}
              fallback="page"
              onSelect={(nextIcon) => {
                setIcon(nextIcon);
                persistTitle(title, nextIcon);
              }}
              onClose={() => setIconPickerOpen(false)}
            />
          </div>

          <input
            className="page-title-input"
            value={title}
            placeholder={t.untitledPage}
            onChange={(e) => {
              const v = e.target.value;
              setTitle(v);
              persistTitle(v, icon);
            }}
          />

          <div className="page-meta-bar">
            <span>{t.editorHint}</span>
            <button
              type="button"
              className="ghost-btn"
              onClick={() => void insertSubPageAtCursor(false)}
            >
              <FilePlus2 size={14} /> {t.insertSubPage}
            </button>
          </div>
        </div>

        {/* 若当前页为数据库行记录，展示与 Notion 一致的可编辑属性面板 */}
        {parentDb && <RowPropertiesPanel dbId={parentDb.id} rowId={page.id} />}

        {/* 单实例 BlockNote 富文本编辑器（接管 / 与 @ 联想菜单 + 自定义代码块语言切换） */}
        <div ref={editorSurfaceRef} className="editor-surface">
          <BlockNoteView
            editor={editor}
            theme={theme}
            slashMenu={false}
            onChange={() => {
              tryConvertInlineMathAtCursor();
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

        <CodeLangPicker
          open={Boolean(codeLangPicker)}
          anchorEl={codeLangPicker?.selectEl ?? null}
          value={codeLangPicker?.language ?? 'text'}
          onSelect={(nextLang) => {
            if (!codeLangPicker) return;
            try {
              editor.updateBlock(codeLangPicker.blockId, {
                props: { language: nextLang },
              } as never);
              codeLangPicker.selectEl.value = nextLang;
              controllerRef.current?.markDirty();
            } catch (err) {
              console.error('[CodeLangPicker] failed to switch language:', err);
            }
          }}
          onClose={() => setCodeLangPicker(null)}
        />

        <ImageLightbox
          images={lightboxGallery?.images ?? []}
          currentIndex={lightboxGallery?.index ?? 0}
          onNavigate={(nextIndex) =>
            setLightboxGallery((prev) => (prev ? { ...prev, index: nextIndex } : null))
          }
          onClose={() => setLightboxGallery(null)}
        />

        {/* 双向链接（Backlinks）面板 */}
        {backlinks.length > 0 && (
          <section className="backlinks-section">
            <div className="backlinks-header">
              <Link2 size={14} />
              <span>{t.backlinksHeader(backlinks.length)}</span>
            </div>
            <div className="backlinks-list">
              {backlinks.map((bl) => (
                <button
                  key={`${bl.source_id}-${bl.link_type}`}
                  type="button"
                  className="backlink-item"
                  onClick={() => {
                    const targetType =
                      useWorkspaceStore.getState().navItems.find((n) => n.id === bl.source_page_id)
                        ?.type ?? 'page';
                    void navigateToBlock(bl.source_page_id, bl.source_id, targetType);
                  }}
                >
                  <div className="backlink-page">
                    <BlockIcon icon={bl.source_page_icon} fallback="page" size={14} />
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
          <div className="toc-title">{t.tocTitle}</div>
          {headings.length === 0 ? (
            <div className="toc-empty">{t.tocEmpty}</div>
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
          <div className="toc-stats">
            {locale === 'zh'
              ? `${docStats.chars.toLocaleString()} 字 · 约 ${docStats.minutes} 分钟`
              : `${docStats.chars.toLocaleString()} chars · ~${docStats.minutes} min`}
          </div>
        </aside>
      )}
    </div>
  );
}

export function PageEditor({
  pageId,
  paneId = 'primary',
}: {
  pageId: string;
  paneId?: 'primary' | 'secondary';
}) {
  const pageReloadKey = useWorkspaceStore((s) => s.paneReloadKey[paneId]);
  const recoverFromMissingPage = useWorkspaceStore((s) => s.recoverFromMissingPage);
  const { locale, t } = useI18n();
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
          const msg = err instanceof Error ? err.message : String(err);
          if (/page not found/i.test(msg)) {
            void recoverFromMissingPage(pageId);
            return;
          }
          setError(msg);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [pageId, pageReloadKey, recoverFromMissingPage]);

  const prepared = useMemo(() => {
    if (!bundle) return null;
    return buildEditorDocumentFromRows(bundle.page.id, bundle.blocks);
  }, [bundle]);

  if (loading) {
    return (
      <div className="center-state">
        <Loader2 size={20} className="spin" /> {t.loadingPage}
      </div>
    );
  }
  if (error || !bundle || !prepared) {
    return <div className="center-state error-text">{t.loadFailed(error || t.pageNotFound)}</div>;
  }

  // key 含 pageReloadKey 与 locale：切换语言或外部同步时强制重建编辑器词典与 Baseline
  return (
    <InnerBlockNoteEditor
      key={`${paneId}:${bundle.page.id}:${pageReloadKey}:${locale}`}
      page={bundle.page}
      initialBlocks={prepared.initialBlocks}
      initialBaseline={prepared.baseline}
      backlinks={bundle.backlinks}
      parentDb={bundle.parent_db}
      paneId={paneId}
    />
  );
}
