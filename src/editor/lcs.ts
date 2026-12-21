import { generateNKeysBetween } from 'fractional-indexing';

/**
 * 计算两个去重字符串序列的最长公共子序列（LCS）集合。
 * 用 Patience/LIS 思路在 O(n log n) 内求出最小移动锚点集合，
 * 避免传统 DP 的 O(n^2) 内存开销。
 */
export function computeLcsSet(oldSeq: string[], newSeq: string[]): Set<string> {
  if (oldSeq.length === 0 || newSeq.length === 0) return new Set();

  const oldIndex = new Map<string, number>();
  for (let i = 0; i < oldSeq.length; i++) {
    oldIndex.set(oldSeq[i], i);
  }

  // 把 newSeq 映射为在 oldSeq 中的下标序列，再求最长严格递增子序列（LIS）
  const pairs: Array<{ id: string; pos: number }> = [];
  for (const id of newSeq) {
    const pos = oldIndex.get(id);
    if (pos !== undefined) {
      pairs.push({ id, pos });
    }
  }
  if (pairs.length === 0) return new Set();

  const tailsIdx: number[] = [];
  const prevIdx: number[] = new Array(pairs.length).fill(-1);

  for (let i = 0; i < pairs.length; i++) {
    const target = pairs[i].pos;
    let lo = 0;
    let hi = tailsIdx.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tailsIdx[mid]].pos < target) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prevIdx[i] = tailsIdx[lo - 1];
    tailsIdx[lo] = i;
  }

  const anchors = new Set<string>();
  let cur = tailsIdx[tailsIdx.length - 1];
  while (cur !== -1) {
    anchors.add(pairs[cur].id);
    cur = prevIdx[cur];
  }
  return anchors;
}

/**
 * 为同一父节点下的新子块序列计算最小 rank 变更：
 * 1. LCS 锚点严格保留旧 rank（0 次写盘）；
 * 2. 仅对连续的非锚点区间批量生成均匀 Fractional Indexing 键。
 */
export function assignSiblingRanks(
  newIds: string[],
  oldOrderedIds: string[],
  rankLookup: (id: string) => string | undefined,
): Map<string, string> {
  const newSet = new Set(newIds);
  const oldSet = new Set(oldOrderedIds);

  const oldCommon = oldOrderedIds.filter((id) => newSet.has(id));
  const newCommon = newIds.filter((id) => oldSet.has(id));
  const anchors = computeLcsSet(oldCommon, newCommon);

  const result = new Map<string, string>();
  for (const id of anchors) {
    const r = rankLookup(id);
    if (r !== undefined) result.set(id, r);
  }

  let i = 0;
  while (i < newIds.length) {
    if (result.has(newIds[i])) {
      i++;
      continue;
    }
    let j = i;
    while (j < newIds.length && !result.has(newIds[j])) {
      j++;
    }
    const leftRank = i > 0 ? (result.get(newIds[i - 1]) ?? null) : null;
    const rightRank = j < newIds.length ? (result.get(newIds[j]) ?? null) : null;
    const keys = generateNKeysBetween(leftRank, rightRank, j - i);

    for (let k = 0; k < keys.length; k++) {
      result.set(newIds[i + k], keys[k]);
    }
    i = j;
  }

  return result;
}
