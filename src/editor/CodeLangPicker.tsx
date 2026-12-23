import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Search } from 'lucide-react';
import { defaultBlockSpecs } from '@blocknote/core';
import { useI18n } from '../i18n';

export interface CodeLangOption {
  id: string;
  label: string;
}

const LANG_LABELS: Record<string, string> = {
  text: 'Plain Text',
  typescript: 'TypeScript',
  javascript: 'JavaScript',
  tsx: 'TSX',
  jsx: 'JSX',
  python: 'Python',
  rust: 'Rust',
  sql: 'SQL',
  shellscript: 'Shell / Bash',
  json: 'JSON',
  jsonc: 'JSONC',
  yaml: 'YAML',
  markdown: 'Markdown',
  html: 'HTML',
  css: 'CSS',
  scss: 'SCSS',
  less: 'Less',
  c: 'C',
  cpp: 'C++',
  csharp: 'C#',
  java: 'Java',
  kotlin: 'Kotlin',
  swift: 'Swift',
  'objective-c': 'Objective-C',
  php: 'PHP',
  ruby: 'Ruby',
  lua: 'Lua',
  scala: 'Scala',
  haskell: 'Haskell',
  graphql: 'GraphQL',
  xml: 'XML',
  latex: 'LaTeX',
  mermaid: 'Mermaid',
  wasm: 'WebAssembly',
  regexp: 'RegExp',
};

const POPULAR_ORDER = [
  'text',
  'typescript',
  'javascript',
  'python',
  'rust',
  'sql',
  'shellscript',
  'json',
  'yaml',
  'markdown',
  'html',
  'css',
  'c',
  'cpp',
  'java',
  'mermaid',
];

const SUPPORTED_CODE_LANGS: CodeLangOption[] = (() => {
  const raw =
    (defaultBlockSpecs.codeBlock.config.propSchema.language.values as readonly string[] | undefined) ??
    ['text'];
  const unique = Array.from(new Set(raw));
  unique.sort((a, b) => {
    const ia = POPULAR_ORDER.indexOf(a);
    const ib = POPULAR_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
  return unique.map((id) => ({
    id,
    label: LANG_LABELS[id] ?? id.charAt(0).toUpperCase() + id.slice(1),
  }));
})();

interface CodeLangPickerProps {
  open: boolean;
  anchorEl: HTMLElement | null;
  value: string;
  onSelect: (langId: string) => void;
  onClose: () => void;
}

export function CodeLangPicker({
  open,
  anchorEl,
  value,
  onSelect,
  onClose,
}: CodeLangPickerProps) {
  const { locale } = useI18n();
  const [query, setQuery] = useState('');
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 80, left: 80 });
  const menuRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      window.setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !anchorEl) return;
    const rect = anchorEl.getBoundingClientRect();
    const width = 216;
    const maxHeight = 280;
    const margin = 10;
    let left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
    let top = rect.bottom + 6;
    if (top + maxHeight > window.innerHeight - margin) {
      top = Math.max(margin, rect.top - maxHeight - 6);
    }
    setPos({ top, left });
  }, [open, anchorEl]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || anchorEl?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open, anchorEl, onClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return SUPPORTED_CODE_LANGS;
    return SUPPORTED_CODE_LANGS.filter(
      (o) => o.id.toLowerCase().includes(q) || o.label.toLowerCase().includes(q),
    );
  }, [query]);

  if (!open) return null;

  return createPortal(
    <div
      ref={menuRef}
      className="code-lang-popover"
      style={{ top: pos.top, left: pos.left }}
      role="listbox"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="code-lang-search">
        <Search size={12} className="icon-lib-search-ic" />
        <input
          ref={inputRef}
          className="icon-lib-input"
          placeholder={locale === 'zh' ? '搜索代码语言...' : 'Search language...'}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && filtered[0]) {
              e.preventDefault();
              onSelect(filtered[0].id);
              onClose();
            }
          }}
        />
      </div>
      <div className="code-lang-list">
        {filtered.length === 0 ? (
          <div className="code-lang-empty">
            {locale === 'zh' ? '无匹配语言' : 'No matching language'}
          </div>
        ) : (
          filtered.map((opt) => {
            const active = opt.id === value;
            return (
              <button
                key={opt.id}
                type="button"
                className={`code-lang-item ${active ? 'active' : ''}`}
                onClick={() => {
                  onSelect(opt.id);
                  onClose();
                }}
              >
                <span>{opt.label}</span>
                {active && <Check size={13} />}
              </button>
            );
          })
        )}
      </div>
    </div>,
    document.body,
  );
}
