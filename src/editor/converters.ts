import type { BlockRow } from '../../shared/types';
import {
  extractBlockTextAndMentions,
  fastHash,
  type BlockSnap,
  type EditorBlockLike,
} from './treeDiff';

const SUPPORTED_EDITOR_TYPES = new Set([
  'paragraph',
  'heading',
  'bulletListItem',
  'numberedListItem',
  'checkListItem',
  'codeBlock',
  'quote',
  'table',
  'image',
  'video',
  'audio',
  'file',
]);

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
          props: c.props ?? {},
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
