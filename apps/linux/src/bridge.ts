import WebKit from 'gi://WebKit?version=6.0';
import { z } from 'zod';
import { logError } from './log.js';

/** What the page can ask the app for, by name (`shellHandler` in the web UI). */
export type Handlers = Record<string, (body: unknown) => unknown>;

const Request = z.object({ name: z.string(), body: z.unknown() });
const WORLD = 'tippi';

/**
 * Gives the page `window.tippiShell`. WebKit's own message handlers are in every frame's reach, and
 * a page an agent wrote runs in one, and WebKitGTK doesn't say which frame asked. So the handler
 * lives in a script world pages can't see, whose script runs in tippi's own page only. The two talk
 * through events on that page's document, which another origin's frame can't touch.
 */
export function installBridge(manager: WebKit.UserContentManager, handlers: Handlers): void {
  manager.connect('script-message-with-reply-received::shell', (_manager, value, reply) => {
    const context = value.get_context();
    const answer = (result: unknown) =>
      reply.return_value(context.evaluate(`(${JSON.stringify(result ?? null)})`, -1));
    const refuse = (error: unknown) =>
      reply.return_error_message(error instanceof Error ? error.message : 'That didn’t work');
    try {
      const { name, body } = Request.parse(JSON.parse(value.to_string()));
      const handler = handlers[name];
      if (!handler) throw new Error(`tippi’s app can’t do “${name}”`);
      Promise.resolve(handler(body)).then(answer, refuse);
    } catch (error) {
      logError('bridge.bad_request', error);
      refuse(error);
    }
    return true;
  });
  manager.register_script_message_handler_with_reply('shell', WORLD);
  const { TOP_FRAME } = WebKit.UserContentInjectedFrames;
  const { START } = WebKit.UserScriptInjectionTime;
  manager.add_script(WebKit.UserScript.new_for_world(RELAY, TOP_FRAME, START, WORLD, null, null));
  manager.add_script(
    WebKit.UserScript.new(pageScript(Object.keys(handlers)), TOP_FRAME, START, null, null),
  );
}

/** Runs beside the page, where the handler is: passes each request on and its answer back. */
const RELAY = `
document.addEventListener('tippi-shell-ask', async ({ detail }) => {
  const { id, request } = JSON.parse(detail);
  let answer;
  try {
    answer = { id, value: await webkit.messageHandlers.shell.postMessage(request) };
  } catch (error) {
    answer = { id, error: String(error?.message ?? error) };
  }
  document.dispatchEvent(new CustomEvent('tippi-shell-answer', { detail: JSON.stringify(answer) }));
});`;

/** Runs in the page: the same handlers the Mac app has, each answering with a promise. */
const pageScript = (names: string[]) => `
document.documentElement.dataset.shell = 'linux';
{
  const waiting = new Map();
  let last = 0;
  document.addEventListener('tippi-shell-answer', ({ detail }) => {
    const { id, value, error } = JSON.parse(detail);
    const { resolve, reject } = waiting.get(id);
    waiting.delete(id);
    if (error === undefined) resolve(value);
    else reject(new Error(error));
  });
  const ask = (name, body) => new Promise((resolve, reject) => {
    const id = ++last;
    waiting.set(id, { resolve, reject });
    const detail = JSON.stringify({ id, request: JSON.stringify({ name, body }) });
    document.dispatchEvent(new CustomEvent('tippi-shell-ask', { detail }));
  });
  window.tippiShell = Object.fromEntries(
    ${JSON.stringify(names)}.map((name) => [name, { postMessage: (body) => ask(name, body) }]),
  );
}`;
