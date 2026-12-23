import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, X } from 'lucide-react';
import { ICON_SIZE } from '../../styles/tokens';

export interface KernoSelectOption {
  value: string;
  label: string;
  /** 彩色胶囊底色（用于数据库单选列与筛选选项） */
  color?: string;
}

export interface KernoSelectProps {
  value: string;
  options: KernoSelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  /** 'pill' = 数据库单选胶囊单元格; 'field' = 弹窗表单字段; 'inline' = 筛选/工具栏紧凑下拉 */
  variant?: 'pill' | 'field' | 'inline';
  allowClear?: boolean;
  clearLabel?: string;
  disabled?: boolean;
  title?: string;
  className?: string;
}

interface MenuCoords {
  left: number;
  top?: number;
  bottom?: number;
  minWidth: number;
}

export function KernoSelect({
  value,
  options,
  onChange,
  placeholder = '—',
  variant = 'inline',
  allowClear = false,
  clearLabel = '清空',
  disabled = false,
  title,
  className = '',
}: KernoSelectProps) {
  const [open, setOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selectedOpt = options.find((o) => o.value === value) ?? null;

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const minWidth = variant === 'field' ? rect.width : Math.max(rect.width, 152);
    const estHeight = Math.min(options.length * 32 + (allowClear && value ? 42 : 12), 260);
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUpward = spaceBelow < estHeight + 12 && rect.top > spaceBelow;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - minWidth - 8));

    setCoords(
      openUpward
        ? { left, bottom: window.innerHeight - rect.top + 4, minWidth }
        : { left, top: rect.bottom + 4, minWidth },
    );
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const idx = options.findIndex((o) => o.value === value);
    setHighlightIdx(idx >= 0 ? idx : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, value, options.length]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightIdx((i) => (options.length > 0 ? (i + 1) % options.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightIdx((i) => (options.length > 0 ? (i - 1 + options.length) % options.length : 0));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const opt = options[highlightIdx];
        if (opt) {
          onChange(opt.value);
          setOpen(false);
          triggerRef.current?.focus();
        }
      }
    };
    const onScroll = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      setOpen(false);
    };
    const onResize = () => setOpen(false);

    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open, options, highlightIdx, onChange]);

  const triggerClass = [
    'kerno-select-trigger',
    `variant-${variant}`,
    open ? 'is-open' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        title={title ?? selectedOpt?.label}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={triggerClass}
        onClick={(e) => {
          e.stopPropagation();
          if (!disabled) setOpen((v) => !v);
        }}
      >
        {variant === 'pill' ? (
          selectedOpt ? (
            <span
              className="kerno-select-pill"
              style={selectedOpt.color ? { backgroundColor: selectedOpt.color } : undefined}
            >
              {selectedOpt.label}
            </span>
          ) : (
            <span className="kerno-select-placeholder">{placeholder}</span>
          )
        ) : (
          <>
            <span className={`kerno-select-value ${selectedOpt ? '' : 'is-placeholder'}`}>
              {selectedOpt ? (
                selectedOpt.color ? (
                  <span
                    className="kerno-select-pill"
                    style={{ backgroundColor: selectedOpt.color }}
                  >
                    {selectedOpt.label}
                  </span>
                ) : (
                  selectedOpt.label
                )
              ) : (
                placeholder
              )}
            </span>
            <ChevronDown size={ICON_SIZE.xs} className="kerno-select-chevron" />
          </>
        )}
      </button>

      {open &&
        coords &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            className="kerno-select-menu"
            style={{
              left: coords.left,
              top: coords.top,
              bottom: coords.bottom,
              minWidth: coords.minWidth,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="kerno-select-list">
              {options.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isHighlighted = idx === highlightIdx;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={[
                      'kerno-select-option',
                      isSelected ? 'is-selected' : '',
                      isHighlighted ? 'is-highlighted' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    onMouseEnter={() => setHighlightIdx(idx)}
                    onClick={() => {
                      onChange(opt.value);
                      setOpen(false);
                    }}
                  >
                    {opt.color ? (
                      <span
                        className="kerno-select-pill"
                        style={{ backgroundColor: opt.color }}
                      >
                        {opt.label}
                      </span>
                    ) : (
                      <span className="kerno-select-option-label">{opt.label}</span>
                    )}
                    {isSelected && <Check size={ICON_SIZE.sm} className="kerno-select-check" />}
                  </button>
                );
              })}
            </div>

            {allowClear && value !== '' && (
              <>
                <div className="kerno-select-divider" />
                <button
                  type="button"
                  className="kerno-select-option kerno-select-clear"
                  onClick={() => {
                    onChange('');
                    setOpen(false);
                  }}
                >
                  <X size={ICON_SIZE.xs} />
                  <span>{clearLabel}</span>
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}

export interface KernoMultiSelectProps {
  values: string[];
  options: KernoSelectOption[];
  onChange: (values: string[]) => void;
  placeholder?: string;
  allowClear?: boolean;
  clearLabel?: string;
  disabled?: boolean;
  className?: string;
}

export function KernoMultiSelect({
  values,
  options,
  onChange,
  placeholder = '—',
  allowClear = true,
  clearLabel = '清空',
  disabled = false,
  className = '',
}: KernoMultiSelectProps) {
  const [open, setOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selectedSet = new Set(values);
  const selectedOpts = options.filter((o) => selectedSet.has(o.value));

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const minWidth = Math.max(rect.width, 180);
    const estHeight = Math.min(options.length * 32 + (allowClear && values.length > 0 ? 42 : 12), 280);
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUpward = spaceBelow < estHeight + 12 && rect.top > spaceBelow;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - minWidth - 8));

    setCoords(
      openUpward
        ? { left, bottom: window.innerHeight - rect.top + 4, minWidth }
        : { left, top: rect.bottom + 4, minWidth },
    );
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    setHighlightIdx(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, options.length, values.length]);

  const toggleValue = (val: string) => {
    const next = new Set(values);
    if (next.has(val)) next.delete(val);
    else next.add(val);
    // 按字段定义的选项顺序保持稳定展示顺序
    const ordered = options.map((o) => o.value).filter((v) => next.has(v));
    onChange(ordered);
  };

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightIdx((i) => (options.length > 0 ? (i + 1) % options.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightIdx((i) => (options.length > 0 ? (i - 1 + options.length) % options.length : 0));
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const opt = options[highlightIdx];
        if (opt) toggleValue(opt.value);
      }
    };
    const onScroll = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      setOpen(false);
    };
    const onResize = () => setOpen(false);

    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, options, highlightIdx, values]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        title={selectedOpts.map((o) => o.label).join(', ') || undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={[
          'kerno-select-trigger',
          'variant-pill',
          'kerno-multi-trigger',
          open ? 'is-open' : '',
          className,
        ]
          .filter(Boolean)
          .join(' ')}
        onClick={(e) => {
          e.stopPropagation();
          if (!disabled) setOpen((v) => !v);
        }}
      >
        {selectedOpts.length > 0 ? (
          <span className="kerno-multi-chips">
            {selectedOpts.map((opt) => (
              <span
                key={opt.value}
                className="kerno-select-pill"
                style={opt.color ? { backgroundColor: opt.color } : undefined}
              >
                {opt.label}
              </span>
            ))}
          </span>
        ) : (
          <span className="kerno-select-placeholder">{placeholder}</span>
        )}
      </button>

      {open &&
        coords &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            aria-multiselectable="true"
            className="kerno-select-menu"
            style={{
              left: coords.left,
              top: coords.top,
              bottom: coords.bottom,
              minWidth: coords.minWidth,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="kerno-select-list">
              {options.map((opt, idx) => {
                const isSelected = selectedSet.has(opt.value);
                const isHighlighted = idx === highlightIdx;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={[
                      'kerno-select-option',
                      isSelected ? 'is-selected' : '',
                      isHighlighted ? 'is-highlighted' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    onMouseEnter={() => setHighlightIdx(idx)}
                    onClick={() => toggleValue(opt.value)}
                  >
                    {opt.color ? (
                      <span
                        className="kerno-select-pill"
                        style={{ backgroundColor: opt.color }}
                      >
                        {opt.label}
                      </span>
                    ) : (
                      <span className="kerno-select-option-label">{opt.label}</span>
                    )}
                    {isSelected && <Check size={ICON_SIZE.sm} className="kerno-select-check" />}
                  </button>
                );
              })}
            </div>

            {allowClear && values.length > 0 && (
              <>
                <div className="kerno-select-divider" />
                <button
                  type="button"
                  className="kerno-select-option kerno-select-clear"
                  onClick={() => {
                    onChange([]);
                    setOpen(false);
                  }}
                >
                  <X size={ICON_SIZE.xs} />
                  <span>{clearLabel}</span>
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
