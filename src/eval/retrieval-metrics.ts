/**
 * Pure, deterministic ranking metrics for retrieval evaluation.
 *
 * All functions take the ranked list of retrieved ids (best first) and ground truth, and return
 * `null` when a metric is undefined for the input (for example, recall with no relevant items).
 * Callers must skip `null` values in aggregates rather than treating them as 0 or 1.
 *
 * Definitions (standard information-retrieval definitions, 1-based ranks):
 *  - Recall@K    = |relevant ∩ top-K| / |relevant|
 *  - Precision@K = |relevant ∩ top-K| / |top-K|   (denominator is the number of results actually
 *                  returned within the cut-off, not K: this retriever may legitimately return fewer
 *                  than K results, and returning nothing is reported as `null`, not as 0)
 *  - MRR         = mean over scenarios of 1 / rank of the first relevant item (0 if none retrieved)
 *  - nDCG@K      = DCG@K / IDCG@K, with gain 2^grade - 1 and discount log2(rank + 1)
 */

/** Graded relevance by id: 0 or absent = irrelevant, 1 = partially relevant, 2 = fully relevant. */
export type RelevanceGrades = Readonly<Record<string, number>>;

function topK(ranked: readonly string[], k: number): string[] {
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`k must be a positive integer, got ${k}`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ranked) {
    if (seen.has(id)) continue; // a duplicate id never earns credit twice
    seen.add(id);
    out.push(id);
    if (out.length === k) break;
  }
  return out;
}

export function relevantIds(grades: RelevanceGrades): string[] {
  return Object.keys(grades).filter((id) => grades[id] > 0);
}

export function recallAtK(ranked: readonly string[], grades: RelevanceGrades, k: number): number | null {
  const relevant = new Set(relevantIds(grades));
  if (relevant.size === 0) return null;
  const hits = topK(ranked, k).filter((id) => relevant.has(id)).length;
  return hits / relevant.size;
}

export function precisionAtK(ranked: readonly string[], grades: RelevanceGrades, k: number): number | null {
  const cut = topK(ranked, k);
  if (cut.length === 0) return null;
  const relevant = new Set(relevantIds(grades));
  return cut.filter((id) => relevant.has(id)).length / cut.length;
}

/** 1-based rank of the first relevant item within the full ranking, or null if none. */
export function firstRelevantRank(ranked: readonly string[], grades: RelevanceGrades): number | null {
  const relevant = new Set(relevantIds(grades));
  const dedup = topK(ranked, Math.max(ranked.length, 1));
  const idx = dedup.findIndex((id) => relevant.has(id));
  return idx === -1 ? null : idx + 1;
}

/** Reciprocal rank for one scenario (0 when no relevant item was retrieved; null when none exist). */
export function reciprocalRank(ranked: readonly string[], grades: RelevanceGrades): number | null {
  if (relevantIds(grades).length === 0) return null;
  const rank = firstRelevantRank(ranked, grades);
  return rank === null ? 0 : 1 / rank;
}

function dcg(gradesInOrder: readonly number[]): number {
  return gradesInOrder.reduce((sum, g, i) => sum + (Math.pow(2, Math.max(g, 0)) - 1) / Math.log2(i + 2), 0);
}

export function ndcgAtK(ranked: readonly string[], grades: RelevanceGrades, k: number): number | null {
  const ideal = Object.values(grades)
    .filter((g) => g > 0)
    .sort((a, b) => b - a)
    .slice(0, k);
  if (ideal.length === 0) return null;
  const actual = topK(ranked, k).map((id) => grades[id] ?? 0);
  return dcg(actual) / dcg(ideal);
}

/** Mean of the defined (non-null) values; null if there are none. */
export function meanDefined(values: ReadonlyArray<number | null | undefined>): number | null {
  const defined = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (defined.length === 0) return null;
  return defined.reduce((a, b) => a + b, 0) / defined.length;
}

/** Collapses a ranked message list into a ranked thread list (first occurrence wins). */
export function toThreadRanking(
  rankedMessageIds: readonly string[],
  threadOf: (messageId: string) => string | undefined,
): string[] {
  const out: string[] = [];
  for (const id of rankedMessageIds) {
    const thread = threadOf(id);
    if (thread && !out.includes(thread)) out.push(thread);
  }
  return out;
}
