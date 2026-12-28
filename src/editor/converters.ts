import { defaultBlockSpecs } from '@blocknote/core';
import type { BlockRow } from '../../shared/types';
import {
  extractBlockTextAndMentions,
  fastHash,
  type BlockSnap,
  type EditorBlockLike,
} from './treeDiff';

// 严格从 @blocknote/core 实际注册的 defaultBlockSpecs 派生 + 我们自定义注册的 quote/callout/toggle/math/mermaid，彻底杜绝 Schema 漂移导致白屏/黑屏
const SUPPORTED_EDITOR_TYPES = new Set<string>([
  ...Object.keys(defaultBlockSpecs),
  'quote',
  'callout',
  'toggle',
  'math',
  'mermaid',
]);

const ALLOWED_CODE_LANGUAGES = new Set<string>(
  (defaultBlockSpecs.codeBlock.config.propSchema.language.values as readonly string[] | undefined) ?? [
    'text',
  ],
);

const CODE_LANG_ALIASES: Record<string, string> = {
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  shell: 'shellscript',
  js: 'javascript',
  ts: 'typescript',
  py: 'python',
  rs: 'rust',
  md: 'markdown',
  yml: 'yaml',
  cs: 'csharp',
  objc: 'objective-c',
};

function sanitizeBlockProps(
  editorType: string,
  rawProps: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const props: Record<string, unknown> = rawProps ? { ...rawProps } : {};
  if (editorType === 'heading') {
    const rawLevel = Number(props.level ?? 1);
    props.level = Number.isFinite(rawLevel) ? Math.min(Math.max(Math.round(rawLevel), 1), 3) : 1;
  } else if (editorType === 'codeBlock') {
    const rawLang = typeof props.language === 'string' ? props.language.trim().toLowerCase() : 'text';
    const mapped = CODE_LANG_ALIASES[rawLang] ?? rawLang;
    props.language = ALLOWED_CODE_LANGUAGES.has(mapped) ? mapped : 'text';
  } else if (editorType === 'callout') {
    const rawVariant = typeof props.variant === 'string' ? props.variant.trim().toLowerCase() : 'info';
    props.variant = ['info', 'tip', 'warning', 'danger', 'note'].includes(rawVariant)
      ? rawVariant
      : 'info';
  } else if (editorType === 'toggle') {
    props.collapsed = Boolean(props.collapsed);
  } else if (editorType === 'mermaid') {
    props.code = typeof props.code === 'string' ? props.code : '';
    props.caption = typeof props.caption === 'string' ? props.caption : '';
  }
  return props;
}

/**
 * 将 SQLite loadPage 返回的扁平 BlockRow[] 组装为 BlockNote 树结构 + Baseline 快照
 */
export function buildEditorDocumentFromRows(
  pageId: string,
  rows: BlockRow[],
): {
  initialBlocks: EditorBlockLike[];
  baseline: Map<string, BlockSnap>;
} {
  const byParent = new Map<string, BlockRow[]>();
  for (const row of rows) {
    const pid = row.parent_id ?? pageId;
    const list = byParent.get(pid) ?? [];
    list.push(row);
    byParent.set(pid, list);
  }
  for (const list of byParent.values()) {
    list.sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
  }

  const baseline = new Map<string, BlockSnap>();

  function buildChildren(parentId: string): EditorBlockLike[] {
    const children = byParent.get(parentId) ?? [];
    const result: EditorBlockLike[] = [];

    for (const row of children) {
      let editorBlock: EditorBlockLike;

      if (row.type === 'page') {
        const c = row.content as { title?: string; icon?: string };
        editorBlock = {
          id: row.id,
          type: 'subPage',
          props: {
            title: c.title || row.plain_text || '无标题',
            icon: c.icon || '📄',
          },
          children: [],
        };
      } else if (row.type === 'database') {
        const c = row.content as { title?: string; icon?: string };
        editorBlock = {
          id: row.id,
          type: 'inlineDatabase',
          props: {
            title: c.title || row.plain_text || '未命名数据库',
            icon: c.icon || '🗂️',
          },
          children: [],
        };
      } else if (row.type === 'linked_view') {
        const c = row.content as { targetDbId?: string; viewId?: string };
        editorBlock = {
          id: row.id,
          type: 'linkedView',
          props: {
            targetDbId: c.targetDbId || '',
            viewId: c.viewId || '',
          },
          children: [],
        };
      } else {
        const editorType = SUPPORTED_EDITOR_TYPES.has(row.type) ? row.type : 'paragraph';
        const c = row.content as {
          props?: Record<string, unknown>;
          inlineContent?: unknown;
        };
        const inlineContent =
          c.inlineContent !== undefined
            ? c.inlineContent
            : row.plain_text
              ? [{ type: 'text', text: row.plain_text, styles: {} }]
              : [];

        editorBlock = {
          id: row.id,
          type: editorType,
          props: sanitizeBlockProps(editorType, c.props),
          content: inlineContent,
          children: buildChildren(row.id),
        };
      }

      const { plainText, mentions, contentPayload } = extractBlockTextAndMentions(editorBlock);
      baseline.set(row.id, {
        id: row.id,
        parentId: row.parent_id ?? pageId,
        type: row.type,
        rank: row.rank,
        contentHash: fastHash(JSON.stringify({ t: row.type, c: contentPayload, m: mentions })),
        plainText,
        mentions,
        rawContent: contentPayload,
      });

      result.push(editorBlock);
    }

    return result;
  }

  const initialBlocks = buildChildren(pageId);
  return { initialBlocks, baseline };
}
