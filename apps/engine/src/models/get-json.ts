export class SourceAuthError extends Error {
  constructor(source: string) {
    super(`${source} rejected the key`);
    this.name = 'SourceAuthError';
  }
}

/** What a model source answers, or why it didn't: a key it refused is a `SourceAuthError`. */
export async function getJson(url: string, headers: Record<string, string>, timeoutMs: number) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (response.status === 401 || response.status === 403) throw new SourceAuthError(url);
  if (!response.ok) throw new Error(`Listing models failed with HTTP ${response.status}`);
  return response.json();
}
