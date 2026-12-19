import { log } from '../log.js';

/** Signal every process in a group. */
export function killGroup(group: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-group, signal);
  } catch (error) {
    // Gone already is what we wanted; anything else leaves it running, so say so.
    if (code(error) !== 'ESRCH') log.warn('sandbox.kill_failed', { group, code: code(error) });
  }
}

function code(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined;
}
