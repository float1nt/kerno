import { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import type { SearchHit } from '../../shared/types';
import { apiClient } from '../api/client';
import { useI18n } from '../i18n';
import { ICON_SIZE } from '../styles/tokens';
import { useWorkspaceStore } from '../store/workspaceStore';
import { BlockIcon } from './icons/BlockIcon';

export function SearchModal() {
  const open = useWorkspaceStore((s) => s.searchOpen);
  const setOpen = useWorkspaceStore((s) => s.setSearchOpen);
  const selectItem = useWorkspaceStore((s) => s.selectItem);
  const navigateToBlock = useWorkspaceStore((s) => s.navigateToBlock);
  const { t } = useI18n();

  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [selectedIdx, setSelectedIdx] = useState(0);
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
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      return;
    }
    let cancelled = false;
    apiClient
      .searchBlocks(trimmed, 25)
      .then((res) => {
        if (!cancelled) {
          setHits(res);
          setSelectedIdx(0);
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
    if (hit.block_id && hit.block_id !== hit.page_id) {
      void navigateToBlock(hit.page_id, hit.block_id, type);
    } else {
      void selectItem(hit.page_id, type);
    }
    setOpen(false);
  };

  return (
    <div className="modal-backdrop" onClick={() => setOpen(false)}>
      <div className="search-modal" onClick={(e) => e.stopPropagation()}>
        <div className="search-input-row">
          <Search size={ICON_SIZE.md} className="search-icon" />
          <input
            ref={inputRef}
            className="search-input"
            placeholder={t.searchPlaceholder}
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
          <button type="button" className="search-close" onClick={() => setOpen(false)}>
            <X size={ICON_SIZE.md} />
          </button>
        </div>

        <div className="search-results">
          {query.trim() === '' ? (
            <div className="search-hint">{t.searchHint}</div>
          ) : hits.length === 0 ? (
            <div className="search-hint">{t.searchEmpty}</div>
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
                    <BlockIcon
                      icon={hit.page_icon}
                      fallback={hit.block_type === 'database' ? 'database' : 'page'}
                      size={14}
                    />
                    <span>{hit.page_title}</span>
                  </span>
                  <span className="search-hit-type">{t.blockTypeLabel(hit.block_type)}</span>
                </div>
                <div className="search-hit-snippet">{hit.snippet}</div>
              </button>
            ))
          )}
        </div>

        <div className="search-footer">
          <span className="search-footer-item">
            <kbd className="kbd-key">↑↓</kbd>
            <span>{t.searchNavSelect}</span>
          </span>
          <span className="search-footer-item">
            <kbd className="kbd-key">↵</kbd>
            <span>{t.searchNavOpen}</span>
          </span>
          <span className="search-footer-item">
            <kbd className="kbd-key">ESC</kbd>
            <span>{t.searchNavClose}</span>
          </span>
        </div>
      </div>
    </div>
  );
}
