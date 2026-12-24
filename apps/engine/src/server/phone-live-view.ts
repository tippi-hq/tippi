import { Id, LIVE_VIEW_PATH } from '@tippi/protocol';
import type { FrameSize } from '../browser/browsers.js';
import { liveView } from '../browser/live-view.js';
import type { Engine } from '../engine.js';
import { log } from '../log.js';
import type { PhoneAnswer } from '../phones/link-requests.js';
import { KEEP_ALIVE_MS, pause } from './pause.js';

/** Sharp enough to read when zoomed in, and about a third of what the computer's live view gets. */
const PHONE_FRAMES: FrameSize = { quality: 50, maxWidth: 1024, maxHeight: 1024 };
/** A frame is several messages, and the relay carries about 50 a second for a device. */
const FRAME_MS = 150;

/** The query of a phone's request for the live view, or undefined if it asks for something else. */
export function liveViewQuery(method: string, path: string): URLSearchParams | undefined {
  const start = `${LIVE_VIEW_PATH}?`;
  if (method !== 'GET' || !path.startsWith(start)) return undefined;
  return new URLSearchParams(path.slice(start.length));
}

/**
 * What the computer's live view gets from its socket (TP-334), one JSON object a line. `session` is
 * the chat, and `tab` the one of its tabs to show. The phone gets the newest frame once it has the
 * one before, so on a slow connection it sees fewer of them, but never old ones. Chrome doesn't wait
 * for the phone: it never makes up for a frame it left out, and that may be the last one.
 */
export async function liveBrowser(
  engine: Engine,
  query: URLSearchParams,
  signal: AbortSignal,
): Promise<PhoneAnswer> {
  const id = Id.safeParse(query.get('session'));
  const session = id.success
    ? await engine.chat.getSession(engine.tenantId, id.data).catch(() => undefined)
    : undefined;
  signal.throwIfAborted();
  if (!session) return { status: 404, headers: { 'content-length': '0' }, body: nothing() };

  let tabs = '';
  let frame = '';
  const { wait, wake } = pause();
  const view = liveView({
    browsers: engine.browser.browsers,
    projectId: session.projectId,
    sessionId: session.id,
    tabId: query.get('tab'),
    frames: PHONE_FRAMES,
    send: (message) => {
      const line = `${JSON.stringify(message)}\n`;
      if (message.type === 'tabs') tabs = line;
      else frame = line;
      wake();
      return Promise.resolve();
    },
    subscribe: (listener) =>
      engine.events.subscribe(({ tenantId, event }) => {
        if (tenantId === engine.tenantId) listener(event);
      }),
  });
  signal.addEventListener('abort', () => {
    wake();
    view
      .close()
      .catch((error: unknown) => log.warn('phones.live_view_failed', { error: String(error) }));
  });

  async function* body() {
    while (!signal.aborted) {
      if (tabs === '' && frame === '') await wait(KEEP_ALIVE_MS);
      if (signal.aborted) return;
      const lines = tabs + frame;
      const next = frame === '' ? 0 : Date.now() + FRAME_MS;
      tabs = '';
      frame = '';
      yield Buffer.from(lines);
      while (!signal.aborted && Date.now() < next) await wait(next - Date.now());
    }
  }
  const headers = { 'content-type': 'application/x-ndjson' };
  return { status: 200, headers, body: body(), live: 'browser' };
}

async function* nothing(): AsyncGenerator<Uint8Array> {}
