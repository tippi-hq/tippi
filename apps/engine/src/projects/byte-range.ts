/** Both ends included. */
export interface ByteRange {
  start: number;
  end: number;
}

/** The part of a file a `Range` header asks for; undefined for the whole file. */
export function byteRange(header: string | undefined, size: number): ByteRange | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!match) return undefined;
  const [, from, to] = match;
  if (!from && !to) return undefined;
  // `bytes=-500`: the last 500.
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  return start <= end ? { start, end } : undefined;
}
