import { ScheduledJob } from '@tippi/protocol';
import { TippiApiError } from '@tippi/sdk';

/** What the engine last answered, by the path that was asked for. */
export interface AnswerStore {
  get(path: string): Promise<string | undefined>;
  put(path: string, text: string): Promise<void>;
}

const inStore = pageStore('tippi-answers', 'answers');
const JOB = '/v1/scheduled-jobs/';

/** On this phone, apart from every other machine's. */
export const savedAnswers = {
  async get(path: string) {
    const text = await inStore('readonly', (store) => store.get(path));
    return typeof text === 'string' ? text : undefined;
  },
  async put(path: string, text: string) {
    await inStore('readwrite', (store) => store.put(text, path));
  },
  /** Forgets what isn't in one of these, so what is deleted on the computer goes here too. */
  async keepOnly({ chats, projects }: { chats: Set<string>; projects: Set<string> | false }) {
    const paths = await inStore('readonly', (store) => store.getAllKeys());
    for (const path of Array.isArray(paths) ? paths.map(String) : []) {
      const [, , kind, id = ''] = path.split(/[/?]/);
      const isGone =
        (kind === 'sessions' && path.startsWith('/v1/sessions/') && !chats.has(id)) ||
        (kind === 'projects' &&
          path.startsWith('/v1/projects/') &&
          projects &&
          !projects.has(id)) ||
        (path.startsWith(JOB) && !chats.has(await chatOfJob(path)));
      if (isGone) await inStore('readwrite', (store) => store.delete(path));
    }
  },
} satisfies AnswerStore & Record<string, unknown>;

async function chatOfJob(path: string): Promise<string> {
  const text = await savedAnswers.get(path);
  return ScheduledJob.safeParse(JSON.parse(text ?? '{}')).data?.sessionId ?? '';
}

/** What is read again once the engine is connected, so an older answer can be shown until then. */
const READ_AGAIN =
  /^\/v1\/(sessions|agents|tasks|scheduled-jobs|preferences|permissions|projects(\?|$))/;
const EVENTS = '/v1/events';
/**
 * What agents know about the user can be deleted on the computer, and a phone wouldn't hear of it.
 * An old sign-in would pass for the one under way.
 */
const NOT_KEPT = /^\/v1\/(memories|models\/sign-in)/;

/** Whether the page shows anything from before the connection, and has to read it again. */
let isStale = false;
/** Says so once. */
export function takeStale(): boolean {
  const was = isStale;
  isStale = false;
  return was;
}

/**
 * `read`, keeping each answer for when the computer can't be reached. A phone then shows what it
 * was last told, and it opens with that instead of waiting for the connection.
 */
export function keepingAnswers(
  read: typeof fetch,
  store: AnswerStore,
  isConnected: () => boolean,
): typeof fetch {
  const saved = async (path: string) => {
    const text = await store.get(path).catch(() => undefined);
    if (text === undefined) return undefined;
    isStale = true;
    return new Response(text, { headers: { 'content-type': 'application/json' } });
  };

  const readAndKeep = async (path: string, ...asked: Parameters<typeof fetch>) => {
    const response = await read(...asked);
    const type = response.headers.get('content-type') ?? '';
    if (!response.ok || !type.startsWith('application/json')) return response;
    if (NOT_KEPT.test(path)) return response;
    const text = await response.text();
    // The answer is as good without a copy.
    await store.put(path, text).catch((error: unknown) => {
      console.warn('answers.save_failed', errorMessage(error));
    });
    return new Response(text, response);
  };

  return async (input, init) => {
    const { pathname, search } = new URL(String(input));
    const path = pathname + search;
    if ((init?.method ?? 'GET') !== 'GET' || path === EVENTS) return read(input, init);
    const early = !isConnected() && READ_AGAIN.test(path) && (await saved(path));
    if (early) return early;
    try {
      return await readAndKeep(path, input, init);
    } catch (error) {
      if (init?.signal?.aborted) throw error;
      // The relay may have dropped a part of it. Once connected, only a fresh answer will do.
      if (isConnected()) return readAndKeep(path, input, init);
      const last = await saved(path);
      if (last) return last;
      throw error;
    }
  };
}

/** Whether the engine never got to answer, rather than refusing. */
export const wasLost = (error: unknown) =>
  !(error instanceof TippiApiError) || error.status >= 500 || [408, 429].includes(error.status);
