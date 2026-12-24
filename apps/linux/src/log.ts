/** One structured line: IDs and states only, never a chat's text. */
export function logError(event: string, error?: unknown): void {
  const detail = error instanceof Error ? error.message : error === undefined ? '' : String(error);
  printerr(JSON.stringify({ level: 'error', event, error: detail }));
}
