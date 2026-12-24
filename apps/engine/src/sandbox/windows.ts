import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SandboxPolicy } from './policy.js';
import type { BackendCheck } from './sandbox.js';

/** What the helper exits with when the user has no sandbox accounts yet. */
const NOT_SET_UP = 126;

/** The program that runs commands sandboxed on Windows (apps/windows/sandbox), beside Node. */
const HELPER =
  process.env.TIPPI_SANDBOX_HELPER ?? join(dirname(process.execPath), 'tippi-sandbox.exe');

/**
 * `argv`, run under the policy with tippi's sandbox helper. See docs/windows-sandbox.md. The policy
 * goes in a file: a folder of many repositories has more than a command line can hold.
 */
export function windowsCommand(
  helper: string,
  policy: SandboxPolicy,
  argv: readonly string[],
): string[] {
  const { temporary } = policy;
  const lists: [string, readonly string[]][] = [
    ['--write', policy.writable.filter((path) => !temporary.includes(path))],
    ['--temp', temporary],
    ['--read', [...policy.readable, ...policy.revealed, dirname(helper)]],
    ['--keep', policy.readOnly],
    ['--fixed', policy.fixed],
    ['--hide', policy.hidden],
    ['--home', [policy.home]],
    // Should this engine crash, the command goes with it.
    ['--parent', [String(process.pid)]],
  ];
  // Beside the project's temp folder, where commands can't write.
  const folder = temporary[0] ? dirname(temporary[0]) : tmpdir();
  return [helper, 'run', settingsFile(folder, lists), '--', ...argv];
}

/**
 * Named by what is in it, and kept: the same policy then starts the same command line, which is how
 * a coding agent left open is known to be usable again.
 */
function settingsFile(folder: string, lists: [string, readonly string[]][]): string {
  const text = lists
    .flatMap(([name, values]) => values.flatMap((value) => [name, value]))
    .join('\n');
  const file = join(folder, `policy-${createHash('sha256').update(text).digest('hex')}.txt`);
  if (existsSync(file)) return file;
  // Whole or not at all: another command may be reading it.
  const draft = `${file}.${randomUUID()}`;
  writeFileSync(draft, text);
  renameSync(draft, file);
  return file;
}

/** Whether commands can run sandboxed here: tippi's helper has to be there and set up. */
export async function detectWindows(home: string): Promise<BackendCheck> {
  try {
    await access(HELPER);
  } catch {
    return { problem: 'tippi’s sandbox is missing from the app. Reinstall tippi.' };
  }
  const nothing = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
  const settings = settingsFile(tmpdir(), [
    ['--read', [dirname(HELPER)]],
    ['--home', [home]],
  ]);
  const args = ['run', settings, '--', nothing, '/c', 'exit 0'];
  const problem = await new Promise<string | undefined>((resolve) => {
    execFile(HELPER, args, { timeout: 30_000 }, (error, _stdout, stderr) => {
      if (!error) resolve(undefined);
      else if (error.code === NOT_SET_UP) {
        resolve('Commands need tippi’s sandbox, which an administrator sets up once.');
      } else
        resolve(
          `tippi’s sandbox can’t start here: ${stderr.trim() || `it ended with ${error.code}`}`,
        );
    });
  });
  if (problem) return { problem };
  return {
    backend: {
      name: 'windows',
      command: (policy, argv) => windowsCommand(HELPER, policy, argv),
    },
  };
}
