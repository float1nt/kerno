import type { BlockType, MutationOp } from '../../shared/types';
import { assignSiblingRanks } from './lcs.ts';

export interface EditorBlockLike {
  id: string;
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: EditorBlockLike[];
}

export interface BlockSnap {
  id: string;
  parentId: string;
  type: BlockType;
  rank: string;
  contentHash: string;
  plainText: string;
  mentions: string[];
  rawContent: Record<string, unknown>;
}

/** 轻量 FNV-1a 32-bit 哈希，用于毫秒级判定块内容是否发生变化 */
export function fastHash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

/** 从 BlockNote inlineContent / tableContent 中提取纯文本与 @mention 链接 */
export function extractBlockTextAndMentions(block: EditorBlockLike): {
  plainText: string;
  mentions: string[];
  contentPayload: Record<string, unknown>;
} {
  const mentions = new Set<string>();
  const textParts: string[] = [];

  // 容器边界块
  if (block.type === 'subPage') {
    const title = String(block.props?.title || '');
    const icon = String(block.props?.icon || '📄');
    return {
      plainText: title,
      mentions: [],
      contentPayload: { title, icon },
    };
  }
  if (block.type === 'inlineDatabase') {
    const title = String(block.props?.title || '');
    const icon = String(block.props?.icon || '🗂️');
    return {
      plainText: title,
      mentions: [],
      contentPayload: { title, icon },
    };
  }
  if (block.type === 'linkedView') {
    const targetDbId = String(block.props?.targetDbId || '');
    const viewId = String(block.props?.viewId || '');
    return {
      plainText: '',
      mentions: [],
      contentPayload: { targetDbId, viewId },
    };
  }
  if (block.type === 'math') {
    const latex = String(block.props?.latex || '');
    return {
      plainText: latex,
      mentions: [],
      contentPayload: { props: { latex }, inlineContent: [] },
    };
  }
  if (block.type === 'mermaid') {
    const code = String(block.props?.code || '');
    const caption = String(block.props?.caption || '');
    return {
      plainText: caption ? `${caption}\n${code}` : code,
      mentions: [],
      contentPayload: { props: { code, caption }, inlineContent: [] },
    };
  }

  const walkInline = (items: unknown) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      if (obj.type === 'text' && typeof obj.text === 'string') {
        textParts.push(obj.text);
      } else if (obj.type === 'link') {
        if (typeof obj.href === 'string' && obj.href.startsWith('notion://page/')) {
          mentions.add(obj.href.slice('notion://page/'.length));
        }
        walkInline(obj.content);
      } else if (obj.type === 'pageMention' && typeof (obj.props as { pageId?: string })?.pageId === 'string') {
        mentions.add((obj.props as { pageId: string }).pageId);
        const title = String((obj.props as { title?: string })?.title || '');
        if (title) textParts.push(`@${title} `);
      } else if (obj.type === 'inlineMath') {
        const latex = String((obj.props as { latex?: string })?.latex || '');
        if (latex) textParts.push(latex);
      }
    }
  };

  if (Array.isArray(block.content)) {
    walkInline(block.content);
  } else if (block.content && typeof block.content === 'object') {
    const tableObj = block.content as { type?: string; rows?: Array<{ cells?: unknown[] }> };
    if (tableObj.type === 'tableContent' && Array.isArray(tableObj.rows)) {
      for (const row of tableObj.rows) {
        if (!Array.isArray(row.cells)) continue;
        for (const cell of row.cells) {
          walkInline(cell);
        }
      }
    }
  }

  const cleanProps: Record<string, unknown> = {};
  if (block.props) {
    for (const [k, v] of Object.entries(block.props)) {
      if (v !== undefined) cleanProps[k] = v;
    }
  }

  return {
    plainText: textParts.join(''),
    mentions: Array.from(mentions).sort(),
    contentPayload: {
      props: cleanProps,
      inlineContent: block.content ?? [],
    },
  };
}

export function mapEditorTypeToDbType(editorType: string): BlockType {
  if (editorType === 'subPage') return 'page';
  if (editorType === 'inlineDatabase') return 'database';
  if (editorType === 'linkedView') return 'linked_view';
  return editorType;
}

/**
 * 核心树 Diff 算法（对齐 ARCHITECTURE.md 第五章）：
 * - 前序 DFS 扁平化 + 容器边界止步（不穿透 subPage / inlineDatabase）
 * - 同级 LCS 锚定 + Fractional Indexing（拖拽 1 块只写 1 行）
 * - 三阶段拓扑序：Create(父先于子) → Update/Move(先迁出存活子块) → SoftDelete(仅顶层消失节点)
 * - 容器块 Cmd+Z 复活走 restore_block + move_block
 */
export function diffDocumentToOps(
  pageId: string,
  editorBlocks: EditorBlockLike[],
  baseline: Map<string, BlockSnap>,
  recentlyDeletedContainers: Set<string>,
): { ops: MutationOp[]; nextBaseline: Map<string, BlockSnap> } {
  const orderedIds: string[] = [];
  const seenIds = new Set<string>();
  const nodeMap = new Map<string, Omit<BlockSnap, 'rank'>>();
  const newChildrenByParent = new Map<string, string[]>();

  function walk(blocks: EditorBlockLike[], parentId: string) {
    const childIds: string[] = [];
    for (const blk of blocks) {
      if (!blk.id || seenIds.has(blk.id)) continue;
      seenIds.add(blk.id);
      childIds.push(blk.id);
      orderedIds.push(blk.id);

      const dbType = mapEditorTypeToDbType(blk.type);
      const isBoundary = dbType === 'page' || dbType === 'database' || dbType === 'linked_view';
      const { plainText, mentions, contentPayload } = extractBlockTextAndMentions(blk);

      nodeMap.set(blk.id, {
        id: blk.id,
        parentId,
        type: dbType,
        contentHash: fastHash(JSON.stringify({ t: dbType, c: contentPayload, m: mentions })),
        plainText,
        mentions,
        rawContent: contentPayload,
      });

      if (!isBoundary && blk.children && blk.children.length > 0) {
        walk(blk.children, blk.id);
      }
    }
    newChildrenByParent.set(parentId, childIds);
  }
  walk(editorBlocks, pageId);

  // 旧 Baseline 按父节点分组并按 rank 排好序
  const oldChildrenByParent = new Map<string, string[]>();
  for (const snap of baseline.values()) {
    const list = oldChildrenByParent.get(snap.parentId) ?? [];
    list.push(snap.id);
    oldChildrenByParent.set(snap.parentId, list);
  }
  for (const list of oldChildrenByParent.values()) {
    list.sort((a, b) => (baseline.get(a)!.rank < baseline.get(b)!.rank ? -1 : 1));
  }

  // 为每个父节点用 LCS + Fractional Indexing 分配最小变更 rank
  const nextBaseline = new Map<string, BlockSnap>();
  for (const [parentId, newChildIds] of newChildrenByParent.entries()) {
    const oldChildIds = oldChildrenByParent.get(parentId) ?? [];
    const rankMap = assignSiblingRanks(newChildIds, oldChildIds, (id) => baseline.get(id)?.rank);
    for (const id of newChildIds) {
      const partial = nodeMap.get(id)!;
      nextBaseline.set(id, { ...partial, rank: rankMap.get(id)! });
    }
  }

  const createOps: MutationOp[] = [];
  const updateMoveOps: MutationOp[] = [];
  const deleteOps: MutationOp[] = [];

  const toUpsert = (snap: BlockSnap): MutationOp => ({
    op: 'upsert_block',
    id: snap.id,
    parent_id: snap.parentId,
    page_id: pageId,
    type: snap.type,
    rank: snap.rank,
    content: snap.rawContent,
    plain_text: snap.plainText,
    mentions: snap.mentions,
  });

  // Phase 1 & 2（按前序 orderedIds 遍历，Create 时天然父先于子）
  for (const id of orderedIds) {
    const next = nextBaseline.get(id)!;
    const prev = baseline.get(id);

    if (!prev) {
      if (recentlyDeletedContainers.has(id)) {
        createOps.push({ op: 'restore_block', id });
        updateMoveOps.push({
          op: 'move_block',
          id,
          new_parent_id: next.parentId,
          new_page_id: pageId,
          new_rank: next.rank,
        });
        recentlyDeletedContainers.delete(id);
      } else {
        createOps.push(toUpsert(next));
      }
      continue;
    }

    const posChanged = prev.parentId !== next.parentId || prev.rank !== next.rank;
    const contentChanged = prev.contentHash !== next.contentHash || prev.type !== next.type;
    const isContainer = next.type === 'page' || next.type === 'database';

    // 容器边界块（子页/数据库）的标题与图标归其自身所有：
    // 一旦已存在，父页 Diff 绝不再发 upsert_block 覆写，只允许 move_block 改位置
    if (isContainer) {
      if (posChanged) {
        updateMoveOps.push({
          op: 'move_block',
          id: next.id,
          new_parent_id: next.parentId,
          new_page_id: pageId,
          new_rank: next.rank,
        });
      }
      continue;
    }

    if (contentChanged) {
      updateMoveOps.push(toUpsert(next));
    } else if (posChanged) {
      updateMoveOps.push({
        op: 'move_block',
        id: next.id,
        new_parent_id: next.parentId,
        new_page_id: pageId,
        new_rank: next.rank,
      });
    }
  }

  // Phase 3: 软删除（先放最后，且仅对顶层消失节点发 op）
  const deletedSet = new Set<string>();
  for (const oldId of baseline.keys()) {
    if (!nextBaseline.has(oldId)) deletedSet.add(oldId);
  }
  for (const id of deletedSet) {
    const prev = baseline.get(id)!;
    if (deletedSet.has(prev.parentId)) continue;
    if (prev.type === 'page' || prev.type === 'database') {
      recentlyDeletedContainers.add(id);
    }
    deleteOps.push({ op: 'soft_delete_block', id });
  }

  return {
    ops: [...createOps, ...updateMoveOps, ...deleteOps],
    nextBaseline,
  };
}
