import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { useWorkspaceStore } from '../store/workspaceStore';

interface HighlightBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface MatchItem {
  boxes: HighlightBox[];
  top: number;
  left: number;
  ratio: number;
}

const BLOCK_SELECTOR =
  '.bn-block-content, h1, h2, h3, h4, h5, h6, p, li, td, th, pre, blockquote, .kerno-callout-body, .kerno-toggle-header, .row-prop-row, .board-card-title, .board-col-head, .cal-event-pill';

const SKIP_SELECTOR =
  '.find-in-page-bar, .find-highlights-layer, .find-scrollbar-ticks, .page-toc-rail, .agent-drawer, .page-meta-actions, script, style, noscript, svg';

let measureCanvas: HTMLCanvasElement | null = null;
function measureInputTextWidth(text: string, font: string): number {
  if (!text) return 0;
  if (!measureCanvas) {
    measureCanvas = document.createElement('canvas');
  }
  const ctx = measureCanvas.getContext('2d');
  if (!ctx) return text.length * 8;
  ctx.font = font;
  return ctx.measureText(text).width;
}

function collectMatches(
  scrollContainer: HTMLElement,
  query: string,
  caseSensitive: boolean,
): MatchItem[] {
  if (!query) return [];
  const needle = caseSensitive ? query : query.toLowerCase();
  const containerRect = scrollContainer.getBoundingClientRect();
  const scrollLeft = scrollContainer.scrollLeft;
  const scrollTop = scrollContainer.scrollTop;
  const scrollHeight = Math.max(scrollContainer.scrollHeight, scrollContainer.clientHeight, 1);

  const matches: MatchItem[] = [];

  // 1. 匹配页面/数据库标题输入框（<input> 内部文字无法通过 TreeWalker 获取）
  const titleInputs = scrollContainer.querySelectorAll<HTMLInputElement>(
    'input.page-title-input, input.db-title-input',
  );
  for (const input of Array.from(titleInputs)) {
    const val = input.value;
    if (!val) continue;
    const cs = window.getComputedStyle(input);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const inputRect = input.getBoundingClientRect();
    if (inputRect.width === 0 || inputRect.height === 0) continue;

    const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const padLeft = parseFloat(cs.paddingLeft) || 0;
    const fontSize = parseFloat(cs.fontSize) || 28;
    const boxHeight = Math.min(inputRect.height, fontSize * 1.24);
    const boxTop =
      inputRect.top -
      containerRect.top +
      scrollTop +
      Math.max(0, (inputRect.height - boxHeight) / 2);

    const hay = caseSensitive ? val : val.toLowerCase();
    let idx = 0;
    while ((idx = hay.indexOf(needle, idx)) !== -1) {
      const beforeW = measureInputTextWidth(val.slice(0, idx), font);
      const matchW = measureInputTextWidth(val.slice(idx, idx + query.length), font);
      const left = inputRect.left - containerRect.left + scrollLeft + padLeft + beforeW - input.scrollLeft;
      if (matchW > 0) {
        matches.push({
          boxes: [{ left: left - 1, top: boxTop, width: matchW + 2, height: boxHeight }],
          top: boxTop,
          left,
          ratio: Math.max(0, Math.min(1, boxTop / scrollHeight)),
        });
      }
      idx += Math.max(1, query.length);
      if (matches.length >= 500) break;
    }
  }

  // 2. 按块级容器聚合文本节点，支持跨加粗/斜体/行内代码的连续词组查找
  const blockMap = new Map<HTMLElement, Text[]>();
  const walker = document.createTreeWalker(scrollContainer, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
      if (!node.nodeValue) return NodeFilter.FILTER_SKIP;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let textNode: Node | null;
  while ((textNode = walker.nextNode())) {
    const t = textNode as Text;
    const parent = t.parentElement;
    if (!parent) continue;
    const block = (parent.closest(BLOCK_SELECTOR) as HTMLElement | null) ?? parent;
    const list = blockMap.get(block);
    if (list) {
      list.push(t);
    } else {
      blockMap.set(block, [t]);
    }
  }

  for (const [block, nodes] of blockMap.entries()) {
    const cs = window.getComputedStyle(block);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;

    let combined = '';
    const segments: Array<{ node: Text; start: number; end: number }> = [];
    for (const n of nodes) {
      const val = n.nodeValue ?? '';
      if (!val) continue;
      const start = combined.length;
      combined += val;
      segments.push({ node: n, start, end: combined.length });
    }
    if (!combined) continue;

    const hay = caseSensitive ? combined : combined.toLowerCase();
    let idx = 0;
    while ((idx = hay.indexOf(needle, idx)) !== -1) {
      const endIdx = idx + query.length;
      const startSeg = segments.find((s) => idx >= s.start && idx < s.end);
      const endSeg = segments.find((s) => endIdx > s.start && endIdx <= s.end);
      if (startSeg && endSeg) {
        try {
          const range = document.createRange();
          range.setStart(startSeg.node, idx - startSeg.start);
          range.setEnd(endSeg.node, endIdx - endSeg.start);
          const rawRects = Array.from(range.getClientRects());
          const boxes: HighlightBox[] = [];
          for (const r of rawRects) {
            if (r.width < 1 || r.height < 1) continue;
            boxes.push({
              left: r.left - containerRect.left + scrollLeft - 1,
              top: r.top - containerRect.top + scrollTop - 0.5,
              width: r.width + 2,
              height: r.height + 1,
            });
          }
          if (boxes.length > 0) {
            const first = boxes[0];
            matches.push({
              boxes,
              top: first.top,
              left: first.left,
              ratio: Math.max(0, Math.min(1, first.top / scrollHeight)),
            });
          }
        } catch {
          // 忽略并发编辑导致的瞬态 Range 偏移
        }
      }
      idx += Math.max(1, query.length);
      if (matches.length >= 500) break;
    }
    if (matches.length >= 500) break;
  }

  // 按视觉从上到下、从左到右排序，确保 1 / N 严格对应页面阅读顺序
  matches.sort((a, b) => (Math.abs(a.top - b.top) > 4 ? a.top - b.top : a.left - b.left));
  return matches;
}

function scrollMatchIntoView(scrollContainer: HTMLElement, match: MatchItem): void {
  const viewTop = scrollContainer.scrollTop;
  const viewHeight = scrollContainer.clientHeight;
  const margin = Math.min(72, viewHeight * 0.18);
  const above = match.top < viewTop + margin;
  const below = match.top > viewTop + viewHeight - margin;
  if (above || below) {
    const targetTop = Math.max(0, match.top - viewHeight * 0.36);
    scrollContainer.scrollTo({ top: targetTop, behavior: 'smooth' });
  }
}

function clearLegacyCssHighlights(): void {
  const cssObj = (
    window as unknown as { CSS?: { highlights?: { delete: (k: string) => void } } }
  ).CSS;
  cssObj?.highlights?.delete('kerno-find-match');
  cssObj?.highlights?.delete('kerno-find-active');
}

export function FindInPageBar() {
  const open = useWorkspaceStore((s) => s.findInPageOpen);
  const seed = useWorkspaceStore((s) => s.findInPageSeed);
  const setOpen = useWorkspaceStore((s) => s.setFindInPageOpen);
  const activeId = useWorkspaceStore((s) => s.activeId);
  const activeType = useWorkspaceStore((s) => s.activeType);
  const focusedPane = useWorkspaceStore((s) => s.focusedPane);
  const splitId = useWorkspaceStore((s) => s.splitId);
  const pageReloadKey = useWorkspaceStore((s) => s.pageReloadKey);
  const { locale } = useI18n();

  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [matches, setMatches] = useState<MatchItem[]>([]);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [paneHost, setPaneHost] = useState<HTMLElement | null>(null);
  const [scrollHost, setScrollHost] = useState<HTMLElement | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const activeIndexRef = useRef(-1);
  const matchesRef = useRef<MatchItem[]>([]);
  const scrollHostRef = useRef<HTMLElement | null>(null);

  activeIndexRef.current = activeIndex;
  matchesRef.current = matches;
  scrollHostRef.current = scrollHost;

  useEffect(() => {
    clearLegacyCssHighlights();
  }, []);

  const resolveHosts = useCallback(() => {
    const paneBody =
      (document.querySelector('[data-pane-focused="true"] .workspace-pane-body') as HTMLElement | null) ??
      (document.querySelector('.workspace-pane-body') as HTMLElement | null) ??
      (document.querySelector('.workspace-content') as HTMLElement | null);
    const scroller =
      (paneBody?.querySelector('.page-scroll') as HTMLElement | null) ?? paneBody;
    setPaneHost(paneBody);
    setScrollHost(scroller);
    return { paneBody, scroller };
  }, []);

  const runSearch = useCallback(
    (q: string, cs: boolean, mode: 'reset' | 'preserve') => {
      const { scroller } = resolveHosts();
      if (!scroller || !q) {
        setMatches([]);
        setActiveIndex(-1);
        return;
      }
      const nextMatches = collectMatches(scroller, q, cs);
      setMatches(nextMatches);
      if (nextMatches.length === 0) {
        setActiveIndex(-1);
        return;
      }
      const nextIdx =
        mode === 'preserve' && activeIndexRef.current >= 0
          ? Math.min(activeIndexRef.current, nextMatches.length - 1)
          : 0;
      setActiveIndex(nextIdx);
      if (mode === 'reset') {
        scrollMatchIntoView(scroller, nextMatches[nextIdx]);
      }
    },
    [resolveHosts],
  );

  const stepMatch = useCallback((delta: 1 | -1) => {
    const list = matchesRef.current;
    const scroller = scrollHostRef.current;
    if (list.length === 0) return;
    const cur = activeIndexRef.current;
    const nextIdx =
      cur < 0 ? (delta > 0 ? 0 : list.length - 1) : (cur + delta + list.length) % list.length;
    setActiveIndex(nextIdx);
    if (scroller) {
      scrollMatchIntoView(scroller, list[nextIdx]);
    }
  }, []);

  const handleClose = useCallback(() => {
    setMatches([]);
    setActiveIndex(-1);
    setOpen(false);
  }, [setOpen]);

  // 打开或再次按 Cmd+F 时聚焦并全选查找框
  useEffect(() => {
    if (!open) {
      setMatches([]);
      setActiveIndex(-1);
      return;
    }
    resolveHosts();
    if (seed) {
      setQuery(seed);
    }
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    const onRefocus = () => {
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener('kerno:find-focus', onRefocus);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('kerno:find-focus', onRefocus);
    };
  }, [open, seed, resolveHosts]);

  // 关键词 / 大小写 / 切换页面或焦点分屏时立即重新查找
  useEffect(() => {
    if (!open) return;
    if (composingRef.current) return;
    const timer = window.setTimeout(() => {
      runSearch(query, caseSensitive, 'reset');
    }, 40);
    return () => window.clearTimeout(timer);
  }, [open, query, caseSensitive, activeId, activeType, focusedPane, splitId, pageReloadKey, runSearch]);

  // 文档编辑、异步加载切页或尺寸变化时自动刷新高亮坐标，绝不残留错位/旧高亮
  useEffect(() => {
    if (!open || !paneHost || !query) return;
    let rafId = 0;
    const scheduleRefresh = () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        if (!composingRef.current) {
          runSearch(query, caseSensitive, 'preserve');
        }
      });
    };

    const mo = new MutationObserver((records) => {
      for (const r of records) {
        const targetEl =
          r.target instanceof HTMLElement ? r.target : r.target.parentElement;
        if (targetEl?.closest('.find-highlights-layer, .find-in-page-bar, .find-scrollbar-ticks')) {
          continue;
        }
        scheduleRefresh();
        return;
      }
    });
    mo.observe(paneHost, {
      subtree: true,
      childList: true,
      characterData: true,
    });

    const ro = new ResizeObserver(scheduleRefresh);
    ro.observe(paneHost);
    if (scrollHost && scrollHost !== paneHost) {
      ro.observe(scrollHost);
    }
    const onNestedScroll = (ev: Event) => {
      // 主滚轴 .page-scroll 内的高亮随内容原生滚动，仅内层横向表格滚动时需要重算坐标
      if (ev.target && ev.target !== scrollHostRef.current) {
        scheduleRefresh();
      }
    };
    paneHost.addEventListener('scroll', onNestedScroll, true);
    window.addEventListener('resize', scheduleRefresh);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      mo.disconnect();
      ro.disconnect();
      paneHost.removeEventListener('scroll', onNestedScroll, true);
      window.removeEventListener('resize', scheduleRefresh);
    };
  }, [open, paneHost, scrollHost, query, caseSensitive, runSearch]);

  // 全局 Cmd+G / Cmd+Shift+G / Esc 支持（即使焦点已切回正文编辑）
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        stepMatch(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, stepMatch, handleClose]);

  if (!open) return null;

  const matchCount = matches.length;

  const barEl = (
    <div
      className="find-in-page-bar"
      role="search"
      aria-label={locale === 'zh' ? '页内查找' : 'Find in page'}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <Search size={13} className="find-bar-ic" />
      <input
        ref={inputRef}
        type="text"
        className="find-bar-input"
        placeholder={locale === 'zh' ? '页内查找…' : 'Find in page…'}
        value={query}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          const val = e.currentTarget.value;
          setQuery(val);
          runSearch(val, caseSensitive, 'reset');
        }}
        onChange={(e) => {
          const val = e.target.value;
          setQuery(val);
          if (!val) {
            setMatches([]);
            setActiveIndex(-1);
          }
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            handleClose();
          } else if (e.key === 'Enter') {
            e.preventDefault();
            stepMatch(e.shiftKey ? -1 : 1);
          }
        }}
      />
      <span className={`find-bar-count ${query && matchCount === 0 ? 'is-empty' : ''}`}>
        {!query
          ? ''
          : matchCount > 0
            ? `${activeIndex + 1} / ${matchCount}`
            : locale === 'zh'
              ? '无匹配'
              : '0 / 0'}
      </span>
      <button
        type="button"
        className={`find-bar-btn ${caseSensitive ? 'active' : ''}`}
        title={locale === 'zh' ? '区分大小写' : 'Match case'}
        onClick={() => setCaseSensitive((v) => !v)}
      >
        <span className="find-bar-aa">Aa</span>
      </button>
      <span className="find-bar-sep" />
      <button
        type="button"
        className="find-bar-btn"
        disabled={matchCount === 0}
        title={locale === 'zh' ? '上一个 (Shift+Enter)' : 'Previous (Shift+Enter)'}
        onClick={() => stepMatch(-1)}
      >
        <ChevronUp size={14} />
      </button>
      <button
        type="button"
        className="find-bar-btn"
        disabled={matchCount === 0}
        title={locale === 'zh' ? '下一个 (Enter)' : 'Next (Enter)'}
        onClick={() => stepMatch(1)}
      >
        <ChevronDown size={14} />
      </button>
      <button
        type="button"
        className="find-bar-btn"
        title={locale === 'zh' ? '关闭 (Esc)' : 'Close (Esc)'}
        onClick={handleClose}
      >
        <X size={14} />
      </button>
    </div>
  );

  const highlightsEl =
    scrollHost && matches.length > 0
      ? createPortal(
          <div className="find-highlights-layer" aria-hidden="true">
            {matches.map((m, idx) =>
              m.boxes.map((box, bIdx) => (
                <span
                  key={`${idx}-${bIdx}`}
                  className={`find-hl-rect ${idx === activeIndex ? 'is-active' : ''}`}
                  style={{
                    left: box.left,
                    top: box.top,
                    width: box.width,
                    height: box.height,
                  }}
                />
              )),
            )}
          </div>,
          scrollHost,
        )
      : null;

  const ticksEl =
    paneHost && matches.length > 0
      ? createPortal(
          <div className="find-scrollbar-ticks" aria-hidden="true">
            {matches.map((m, idx) => (
              <span
                key={idx}
                className={`find-tick ${idx === activeIndex ? 'is-active' : ''}`}
                style={{ top: `${(m.ratio * 100).toFixed(2)}%` }}
              />
            ))}
          </div>,
          paneHost,
        )
      : null;

  return (
    <>
      {paneHost ? createPortal(barEl, paneHost) : barEl}
      {highlightsEl}
      {ticksEl}
    </>
  );
}
