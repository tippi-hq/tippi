/**
 * Structured logs: one JSON object per line on stderr. Fields carry IDs and codes only,
 * never message content, tokens or file contents.
 */
export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, error: unknown, fields?: LogFields): void;
}

function write(level: string, event: string, fields: LogFields | undefined): void {
  process.stderr.write(`${JSON.stringify({ t: Date.now(), level, event, ...fields })}\n`);
}

export const log: Logger = {
  info: (event, fields) => write('info', event, fields),
  warn: (event, fields) => write('warn', event, fields),
  error: (event, error, fields) =>
    write('error', event, {
      ...fields,
      error: error instanceof Error ? error.name : 'unknown',
      reason: error instanceof Error ? error.message.slice(0, 200) : undefined,
    }),
};
