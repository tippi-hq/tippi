import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AvailableModel } from '@tippi/protocol';
import { z } from 'zod';
import { log } from '../log.js';
import type { SignInSandbox } from '../sandbox/sandbox.js';
import {
  CliMissingError,
  DEFAULT_MODEL,
  FREE_OPENCODE_MODEL,
  installFolder,
  openCodePath,
} from './cli-agents.js';

const run = promisify(execFile);

const TIMEOUT_MS = 20_000;

/** What `auth list` says: the accounts of each service OpenCode can use. */
const Accounts = z.array(
  z.object({
    id: z.string(),
    connections: z.array(
      z.object({
        type: z.string(),
        id: z.string().optional(),
        status: z.object({ status: z.string() }).optional(),
      }),
    ),
  }),
);

/** OpenCode's two own services. Models it reaches through the user's other accounts aren't offered. */
const SERVICES = [
  { prefix: 'opencode-go/', name: 'Go' },
  { prefix: 'opencode/', name: 'Zen' },
];

/** tippi's sign-ins at OpenCode, by OpenCode's own ID. One that `expired` needs the browser again. */
export async function openCodeSignIns(
  path: string,
  sandbox: SignInSandbox,
  signal: AbortSignal,
): Promise<{ id: string; expired: boolean }[]> {
  const answer = await ask(path, ['auth', 'list', '--format', 'json'], sandbox, signal);
  const own = Accounts.parse(JSON.parse(answer)).find(({ id }) => id === 'opencode');
  return (own?.connections ?? []).flatMap(({ type, id, status }) =>
    type === 'credential' && id ? [{ id, expired: status?.status === 'needs_auth' }] : [],
  );
}

/**
 * The models of OpenCode's own services, named after the one that pays: Go is the subscription,
 * and Zen has free models and ones that use credits. Agents start on the first.
 */
export async function openCodeModels(sandbox: SignInSandbox): Promise<AvailableModel[]> {
  const path = await openCodePath();
  if (!path) throw new CliMissingError('opencode');
  let answer: string;
  try {
    answer = await ask(path, ['models'], sandbox, AbortSignal.timeout(TIMEOUT_MS));
  } catch (error) {
    // Offline, say. The other subscriptions are still offered, and a run picks a model itself.
    log.warn('opencode.no_models', { error: error instanceof Error ? error.name : 'unknown' });
    return [DEFAULT_MODEL];
  }
  const ids = answer.split('\n').map((line) => line.trim());
  const first = (id: string) => (id === FREE_OPENCODE_MODEL ? 0 : 1);
  return SERVICES.flatMap(({ prefix, name }) =>
    ids
      .filter((id) => id.startsWith(prefix))
      .sort((a, b) => first(a) - first(b))
      .map((id) => ({ id, name: `${id.slice(prefix.length)} · ${name}` })),
  );
}

/** Ends tippi's sign-in at OpenCode, and deletes it here with the history of its runs. */
export async function signOutOfOpenCode(sandbox: SignInSandbox): Promise<void> {
  try {
    const path = await openCodePath();
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const signIns = path ? await openCodeSignIns(path, sandbox, signal) : [];
    for (const { id } of signIns) {
      if (path) await ask(path, ['auth', 'logout', 'opencode', id], sandbox, signal);
    }
  } catch (error) {
    // Offline, say. What is deleted below can't be used any more, and OpenCode lets it expire.
    log.warn('opencode.sign_out_failed', {
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
  await sandbox.forgetOpenCode();
}

/** What one of OpenCode's commands prints, run where its sign-in is, without its background server. */
async function ask(
  path: string,
  args: string[],
  sandbox: SignInSandbox,
  signal: AbortSignal,
): Promise<string> {
  const argv = [path, ...args, '--standalone'];
  const launch = await sandbox.launchSignIn('opencode', argv, [await installFolder(path)]);
  const { env, cwd } = launch;
  try {
    return (await run(launch.command, launch.args, { env, cwd, signal })).stdout;
  } catch (cause) {
    // Its own message quotes the whole command, sandbox included.
    throw new Error('OpenCode didn’t answer', { cause });
  }
}
