/** Lines added and removed between two texts, as an instructions card shows them. */
export function lineChanges(before: string, after: string): { added: string[]; removed: string[] } {
  const lines = (text: string) => text.split('\n').filter((line) => line.trim() !== '');
  const unmatched = (from: string[], against: string[]) => {
    const left = [...against];
    return from.filter((line) => {
      const at = left.indexOf(line);
      if (at === -1) return true;
      left.splice(at, 1);
      return false;
    });
  };
  const old = lines(before);
  const next = lines(after);
  return { added: unmatched(next, old), removed: unmatched(old, next) };
}
