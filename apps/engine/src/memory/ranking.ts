/** Most words taken from a query; enough for any question a person or model asks. */
const MAX_WORDS = 16;

/** Standard reciprocal rank fusion constant: damps the advantage of the very top ranks. */
const RRF_K = 60;

/**
 * The query's distinct words, lowercased. Only letters and digits survive, so the words are
 * safe to place inside an FTS5 or tsquery expression.
 */
export function searchWords(query: string): string[] {
  const words = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words)].slice(0, MAX_WORDS);
}

/**
 * Merge ranked ID lists with reciprocal rank fusion: each list adds 1 / (k + rank) to an ID's
 * score, so an ID near the top of both keyword and vector results beats one found by only one.
 * Ties go to the newer memory: ULIDs sort by time.
 */
export function fuseRankings(rankings: readonly (readonly string[])[]): string[] {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((id, index) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + index + 1));
    });
  }
  return [...scores.entries()]
    .sort(([idA, scoreA], [idB, scoreB]) => scoreB - scoreA || (idA < idB ? 1 : -1))
    .map(([id]) => id);
}
