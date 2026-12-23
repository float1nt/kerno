import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { RotateCcw, Search, Shuffle, X } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useWorkspaceStore } from '../../store/workspaceStore';
import {
  CURATED_ICONS,
  ICON_COLORS,
  ICON_COLOR_MAP,
  formatIconSpec,
  parseIconSpec,
  pickRandomIconSpec,
  type IconCategoryId,
  type IconColorKey,
} from './iconRegistry';

interface IconPickerProps {
  open: boolean;
  anchorEl: HTMLElement | null;
  value?: string | null;
  fallback?: 'page' | 'database';
  onSelect: (nextIcon: string) => void;
  onClose: () => void;
}

const POPOVER_WIDTH = 336;
const POPOVER_MAX_HEIGHT = 388;

export function IconPicker({
  open,
  anchorEl,
  value,
  fallback = 'page',
  onSelect,
  onClose,
}: IconPickerProps) {
  const { locale, t } = useI18n();
  const theme = useWorkspaceStore((s) => s.theme);
  const fallbackId = fallback === 'database' ? 'database' : 'file-text';
  const parsed = useMemo(() => parseIconSpec(value, fallbackId), [value, fallbackId]);

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<IconCategoryId>('all');
  const [color, setColor] = useState<IconColorKey>(parsed.color);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 80, left: 80 });

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setColor(parsed.color);
      setQuery('');
      setCategory('all');
      window.setTimeout(() => searchRef.current?.focus(), 0);
    }
  }, [open, parsed.color]);

  useLayoutEffect(() => {
    if (!open || !anchorEl) return;
    const rect = anchorEl.getBoundingClientRect();
    const margin = 12;
    let left = rect.left;
    let top = rect.bottom + 8;

    if (left + POPOVER_WIDTH > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - POPOVER_WIDTH - margin);
    }
    if (left < margin) left = margin;

    if (top + POPOVER_MAX_HEIGHT > window.innerHeight - margin) {
      const aboveTop = rect.top - POPOVER_MAX_HEIGHT - 8;
      top = aboveTop >= margin ? aboveTop : Math.max(margin, window.innerHeight - POPOVER_MAX_HEIGHT - margin);
    }
    setPos({ top, left });
  }, [open, anchorEl]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorEl?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, anchorEl, onClose]);

  const categories: Array<{ id: IconCategoryId; label: string }> = [
    { id: 'all', label: t.iconCatAll },
    { id: 'docs', label: t.iconCatDocs },
    { id: 'data', label: t.iconCatData },
    { id: 'tech', label: t.iconCatTech },
    { id: 'security', label: t.iconCatSecurity },
    { id: 'general', label: t.iconCatGeneral },
  ];

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return CURATED_ICONS.filter((item) => {
      if (category !== 'all' && item.category !== category) return false;
      if (!q) return true;
      return (
        item.id.includes(q) ||
        item.labelZh.toLowerCase().includes(q) ||
        item.labelEn.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q)
      );
    });
  }, [query, category]);

  if (!open) return null;

  const activeColorToken = ICON_COLOR_MAP.get(color);
  const previewTint =
    color === 'default'
      ? undefined
      : theme === 'dark'
        ? activeColorToken?.dark
        : activeColorToken?.light;

  return createPortal(
    <div
      ref={popoverRef}
      className="icon-library-popover"
      style={{ top: pos.top, left: pos.left, width: POPOVER_WIDTH }}
      role="dialog"
      aria-label={t.iconPickerTitle}
      onClick={(e) => e.stopPropagation()}
    >
      {/* 顶栏：搜索 + 随机 + 重置 */}
      <div className="icon-lib-head">
        <div className="icon-lib-search">
          <Search size={13} className="icon-lib-search-ic" />
          <input
            ref={searchRef}
            className="icon-lib-input"
            placeholder={t.iconPickerSearchPlaceholder}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="icon-lib-clear"
              onClick={() => setQuery('')}
              aria-label="Clear"
            >
              <X size={12} />
            </button>
          )}
        </div>
        <button
          type="button"
          className="icon-lib-tool-btn"
          title={t.iconPickerRandom}
          onClick={() => {
            onSelect(pickRandomIconSpec(value));
            onClose();
          }}
        >
          <Shuffle size={13} />
        </button>
        <button
          type="button"
          className="icon-lib-tool-btn"
          title={t.iconPickerReset}
          onClick={() => {
            onSelect(formatIconSpec(fallbackId, 'default'));
            onClose();
          }}
        >
          <RotateCcw size={13} />
        </button>
      </div>

      {/* 分类筛选胶囊 */}
      <div className="icon-lib-cats" role="tablist">
        {categories.map((cat) => (
          <button
            key={cat.id}
            type="button"
            role="tab"
            aria-selected={category === cat.id}
            className={`icon-lib-cat ${category === cat.id ? 'active' : ''}`}
            onClick={() => setCategory(cat.id)}
          >
            {cat.label}
          </button>
        ))}
      </div>

      {/* 色调选择器 */}
      <div className="icon-lib-colors">
        <span className="icon-lib-colors-label">{t.iconPickerColorLabel}</span>
        <div className="icon-lib-swatches">
          {ICON_COLORS.map((c) => {
            const isSelected = color === c.key;
            return (
              <button
                key={c.key}
                type="button"
                className={`icon-lib-swatch ${isSelected ? 'active' : ''}`}
                title={locale === 'zh' ? c.labelZh : c.labelEn}
                onClick={() => {
                  setColor(c.key);
                  // 若当前已是矢量图标，切换颜色立即生效以便所见即所得
                  if (parsed.kind === 'lucide') {
                    onSelect(formatIconSpec(parsed.id, c.key));
                  }
                }}
              >
                <span
                  className={`icon-lib-swatch-dot ${c.key === 'default' ? 'is-default' : ''}`}
                  style={c.key === 'default' ? undefined : { background: c.swatch }}
                />
              </button>
            );
          })}
        </div>
      </div>

      {/* 图标网格 */}
      <div className="icon-lib-grid">
        {filtered.length === 0 ? (
          <div className="icon-lib-empty">{t.iconPickerEmpty}</div>
        ) : (
          filtered.map((item) => {
            const IconComp = item.component;
            const isActive = parsed.kind === 'lucide' && parsed.id === item.id;
            const label = locale === 'zh' ? item.labelZh : item.labelEn;
            return (
              <button
                key={item.id}
                type="button"
                className={`icon-lib-cell ${isActive ? 'active' : ''}`}
                title={label}
                aria-label={label}
                onClick={() => {
                  onSelect(formatIconSpec(item.id, color));
                  onClose();
                }}
              >
                <span
                  className="icon-lib-cell-svg"
                  style={previewTint ? { color: previewTint } : undefined}
                >
                  <IconComp size={17} strokeWidth={1.85} />
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>,
    document.body,
  );
}
