import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { type AvailableModel, OPENCODE_ZEN_URL } from '@tippi/protocol';
import { z } from 'zod';
import { log } from '../log.js';
import { getJson } from '../models/get-json.js';
import type { SignInSandbox } from '../sandbox/sandbox.js';
import { CliMissingError, DEFAULT_MODEL, installFolder, openCodePath } from './cli-agents.js';

const run = promisify(execFile);

const TIMEOUT_MS = 20_000;
const DETAILS_TIMEOUT_MS = 5_000;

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
const GO = { prefix: 'opencode-go/', name: 'Go', list: 'https://opencode.ai/zen/go/v1/models' };
const ZEN = { prefix: 'opencode/', name: 'Zen', list: `${OPENCODE_ZEN_URL}/models` };

/** For who has no Go subscription: free, and its prompts aren't kept or trained on. */
const FREE_MODEL = 'opencode/deepseek-v4.1-flash-free';

/**
 * Zen's free models whose prompts aren't trained on, by https://opencode.ai/docs/zen#privacy. Its
 * list doesn't say, so a free one that isn't here counts as one that may.
 */
const PRIVATE_FREE_MODELS = [
  FREE_MODEL,
  'opencode/hy4-flash-free',
  'opencode/mimo-v2.6-flash-free',
  'opencode/muse-ember-1.1-free',
];

/** What a service's public list adds to the IDs the CLI prints. Only Go's has `go`. */
const Detail = z.object({
  id: z.string(),
  name: z.string(),
  go: z.object({ training: z.boolean(), featured: z.boolean() }).optional(),
});
type Detail = z.infer<typeof Detail>;
type Details = ReadonlyMap<string, Detail>;

/** As its list says, or else by its name: Go's "contributor" models are free in exchange for it. */
const mayTrain = (id: string, details: Details) =>
  details.get(id)?.go?.training ??
  (id.includes('contributor') ||
    ((id === 'opencode/big-pickle' || id.endsWith('-free')) && !PRIVATE_FREE_MODELS.includes(id)));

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
 * The models of OpenCode's own services: Go is the subscription, and Zen has free models and ones
 * that use credits. Agents start on the first. Each service's that may train on prompts come last.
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
  const details = await publicDetails(ids);
  const start = startingModel(ids, details);
  const services = [GO, ZEN].map(({ prefix, name: service }) =>
    ids
      .filter((id) => id.startsWith(prefix))
      .map((id) => ({
        id,
        name: details.get(id)?.name ?? id.slice(prefix.length),
        service,
        trainsOnPrompts: mayTrain(id, details),
      }))
      .sort(
        (a, b) =>
          Number(a.trainsOnPrompts) - Number(b.trainsOnPrompts) || a.name.localeCompare(b.name),
      ),
  );
  return services.flat().sort((a, b) => Number(b.id === start) - Number(a.id === start));
}

/** The model for a job that names none, out of those the user has. */
export async function startingOpenCodeModel(offered: readonly string[]): Promise<string> {
  return startingModel(offered, await publicDetails(offered));
}

/** One of Go's that OpenCode recommends, or else any of Go's, or a free one: none that may train. */
function startingModel(offered: readonly string[], details: Details): string {
  const go = offered.filter((id) => id.startsWith(GO.prefix) && !mayTrain(id, details));
  const recommended = [...details.keys()].find(
    (id) => go.includes(id) && details.get(id)?.go?.featured,
  );
  const free = PRIVATE_FREE_MODELS.find((id) => offered.includes(id));
  return recommended ?? go[0] ?? free ?? FREE_MODEL;
}

/** What the public lists of the services these models are from say, by the CLI's IDs. */
async function publicDetails(ids: readonly string[]): Promise<Details> {
  const services = [GO, ZEN].filter(({ prefix }) => ids.some((id) => id.startsWith(prefix)));
  const lists = await Promise.all(
    services.map(async ({ prefix, list }) =>
      (await publicList(list)).map((detail) => [prefix + detail.id, detail] as const),
    ),
  );
  return new Map(lists.flat());
}

async function publicList(list: string): Promise<Detail[]> {
  try {
    const { data } = z
      .object({ data: z.array(z.unknown()) })
      .parse(await getJson(list, {}, DETAILS_TIMEOUT_MS));
    // One we can't read mustn't hide the rest.
    return data.flatMap((entry) => Detail.safeParse(entry).data ?? []);
  } catch (error) {
    // The models still work, by their IDs.
    log.warn('opencode.no_details', { error: error instanceof Error ? error.name : 'unknown' });
    return [];
  }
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
