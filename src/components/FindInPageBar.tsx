import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { useWorkspaceStore } from '../store/workspaceStore';

interface CssHighlightRegistry {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => void;
}

function getHighlightRegistry(): CssHighlightRegistry | null {
  const cssObj = (window as unknown as { CSS?: { highlights?: CssHighlightRegistry } }).CSS;
  return cssObj?.highlights ?? null;
}

function clearCssHighlights(): void {
  const reg = getHighlightRegistry();
  if (!reg) return;
  reg.delete('kerno-find-match');
  reg.delete('kerno-find-active');
}

function collectTextRanges(root: HTMLElement, query: string, caseSensitive: boolean): Range[] {
  if (!query) return [];
  const needle = caseSensitive ? query : query.toLowerCase();
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (
        parent.closest(
          '.find-in-page-bar, .page-toc-rail, .agent-drawer, script, style, noscript',
        )
      ) {
        return NodeFilter.FILTER_REJECT;
      }
      if (!node.nodeValue || !node.nodeValue.trim()) {
        return NodeFilter.FILTER_SKIP;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let node: Node | null;
  while ((node = walker.nextNode())) {
    const raw = node.nodeValue ?? '';
    const haystack = caseSensitive ? raw : raw.toLowerCase();
    let idx = 0;
    while ((idx = haystack.indexOf(needle, idx)) !== -1) {
      const range = document.createRange();
      range.setStart(node, idx);
      range.setEnd(node, idx + query.length);
      ranges.push(range);
      idx += Math.max(1, query.length);
      if (ranges.length >= 600) return ranges;
    }
  }
  return ranges;
}

function scrollRangeIntoView(range: Range): void {
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    const el = range.startContainer.parentElement;
    el?.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    return;
  }
  const el = range.startContainer.parentElement;
  if (!el) return;
  const scrollParent = el.closest('.workspace-pane-body, .workspace-content, .page-scroll');
  if (scrollParent instanceof HTMLElement) {
    const parentRect = scrollParent.getBoundingClientRect();
    const above = rect.top < parentRect.top + 48;
    const below = rect.bottom > parentRect.bottom - 48;
    if (above || below) {
      const delta = rect.top - parentRect.top - parentRect.height * 0.38;
      scrollParent.scrollBy({ top: delta, behavior: 'smooth' });
    }
  } else {
    el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
  }
}

export function FindInPageBar() {
  const open = useWorkspaceStore((s) => s.findInPageOpen);
  const seed = useWorkspaceStore((s) => s.findInPageSeed);
  const setOpen = useWorkspaceStore((s) => s.setFindInPageOpen);
  const activeId = useWorkspaceStore((s) => s.activeId);
  const focusedPane = useWorkspaceStore((s) => s.focusedPane);
  const pageReloadKey = useWorkspaceStore((s) => s.pageReloadKey);
  const { locale } = useI18n();

  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [matchCount, setMatchCount] = useState(0);
  const [activeIndex, setActiveIndex] = useState(-1);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const rangesRef = useRef<Range[]>([]);

  const applyHighlights = useCallback((ranges: Range[], currentIdx: number) => {
    const reg = getHighlightRegistry();
    const HighlightCtor = (window as unknown as { Highlight?: new (...r: Range[]) => unknown })
      .Highlight;
    if (reg && HighlightCtor) {
      if (ranges.length === 0) {
        clearCssHighlights();
        return;
      }
      reg.set('kerno-find-match', new HighlightCtor(...ranges));
      if (currentIdx >= 0 && currentIdx < ranges.length) {
        reg.set('kerno-find-active', new HighlightCtor(ranges[currentIdx]));
      } else {
        reg.delete('kerno-find-active');
      }
    }
  }, []);

  const runSearch = useCallback(
    (q: string, cs: boolean, jumpToFirst: boolean) => {
      const root =
        (document.querySelector('[data-pane-focused="true"]') as HTMLElement | null) ??
        (document.querySelector('.workspace-content') as HTMLElement | null);
      if (!root || !q.trim()) {
        rangesRef.current = [];
        setMatchCount(0);
        setActiveIndex(-1);
        clearCssHighlights();
        return;
      }
      const ranges = collectTextRanges(root, q, cs);
      rangesRef.current = ranges;
      setMatchCount(ranges.length);
      if (ranges.length > 0) {
        const nextIdx = 0;
        setActiveIndex(nextIdx);
        applyHighlights(ranges, nextIdx);
        if (jumpToFirst) {
          scrollRangeIntoView(ranges[nextIdx]);
        }
      } else {
        setActiveIndex(-1);
        clearCssHighlights();
      }
    },
    [applyHighlights],
  );

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      const ranges = rangesRef.current;
      if (ranges.length === 0) return;
      const nextIdx = (activeIndex + delta + ranges.length) % ranges.length;
      setActiveIndex(nextIdx);
      applyHighlights(ranges, nextIdx);
      scrollRangeIntoView(ranges[nextIdx]);
    },
    [activeIndex, applyHighlights],
  );

  const handleClose = useCallback(() => {
    clearCssHighlights();
    rangesRef.current = [];
    setMatchCount(0);
    setActiveIndex(-1);
    setOpen(false);
  }, [setOpen]);

  useEffect(() => {
    if (!open) {
      clearCssHighlights();
      return;
    }
    if (seed) {
      setQuery(seed);
    }
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, seed]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      runSearch(query, caseSensitive, true);
    }, 60);
    return () => window.clearTimeout(timer);
  }, [open, query, caseSensitive, activeId, focusedPane, pageReloadKey, runSearch]);

  useEffect(() => {
    return () => clearCssHighlights();
  }, []);

  if (!open) return null;

  return (
    <div className="find-in-page-bar" role="search" aria-label={locale === 'zh' ? '页内查找' : 'Find in page'}>
      <Search size={13} className="find-bar-ic" />
      <input
        ref={inputRef}
        type="text"
        className="find-bar-input"
        placeholder={locale === 'zh' ? '在当前页查找…' : 'Find in page…'}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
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
}
