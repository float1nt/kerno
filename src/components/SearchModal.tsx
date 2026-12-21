import { useEffect, useRef, useState } from 'react';
import { Search, CornerDownLeft, X } from 'lucide-react';
import type { SearchHit } from '../../shared/types';
import { apiClient } from '../api/client';
import { useWorkspaceStore } from '../store/workspaceStore';

export function SearchModal() {
  const open = useWorkspaceStore((s) => s.searchOpen);
  const setOpen = useWorkspaceStore((s) => s.setSearchOpen);
  const selectItem = useWorkspaceStore((s) => s.selectItem);

  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen(!useWorkspaceStore.getState().searchOpen);
      } else if (e.key === 'Escape' && useWorkspaceStore.getState().searchOpen) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setOpen]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setHits([]);
      setSelectedIdx(0);
      setLatencyMs(null);
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      setLatencyMs(null);
      return;
    }
    let cancelled = false;
    const t0 = performance.now();
    apiClient
      .searchBlocks(trimmed, 25)
      .then((res) => {
        if (!cancelled) {
          setHits(res);
          setSelectedIdx(0);
          setLatencyMs(Number((performance.now() - t0).toFixed(1)));
        }
      })
      .catch(console.error);
    return () => {
      cancelled = true;
    };
  }, [query, open]);

  if (!open) return null;

  const choose = (hit: SearchHit) => {
    const type = hit.block_type === 'database' ? 'database' : 'page';
    void selectItem(hit.page_id, type);
    setOpen(false);
  };

  return (
    <div className="modal-backdrop" onClick={() => setOpen(false)}>
      <div className="search-modal" onClick={(e) => e.stopPropagation()}>
        <div className="search-input-row">
          <Search size={16} className="search-icon" />
          <input
            ref={inputRef}
            className="search-input"
            placeholder="输入任意 1~2 字中文或英文关键词（FTS5 毫秒检索）..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIdx((i) => Math.min(i + 1, Math.max(hits.length - 1, 0)));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIdx((i) => Math.max(i - 1, 0));
              } else if (e.key === 'Enter' && hits[selectedIdx]) {
                e.preventDefault();
                choose(hits[selectedIdx]);
              }
            }}
          />
          {latencyMs !== null && <span className="search-latency">{latencyMs} ms</span>}
          <button type="button" className="search-close" onClick={() => setOpen(false)}>
            <X size={15} />
          </button>
        </div>

        <div className="search-results">
          {query.trim() === '' ? (
            <div className="search-hint">试试搜索：周报、预算、AI、OKR、FTS5 或任务名称</div>
          ) : hits.length === 0 ? (
            <div className="search-hint">未找到匹配块</div>
          ) : (
            hits.map((hit, idx) => (
              <button
                key={`${hit.block_id}-${idx}`}
                type="button"
                className={`search-hit ${idx === selectedIdx ? 'selected' : ''}`}
                onMouseEnter={() => setSelectedIdx(idx)}
                onClick={() => choose(hit)}
              >
                <div className="search-hit-top">
                  <span className="search-hit-page">
                    {hit.page_icon} {hit.page_title}
                  </span>
                  <span className="search-hit-type">{hit.block_type}</span>
                </div>
                <div className="search-hit-snippet">{hit.snippet}</div>
              </button>
            ))
          )}
        </div>

        <div className="search-footer">
          <span>↑↓ 选择</span>
          <span>
            <CornerDownLeft size={11} /> 跳转
          </span>
          <span>ESC 关闭</span>
        </div>
      </div>
    </div>
  );
}
