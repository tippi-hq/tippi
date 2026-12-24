import { z } from 'zod';

/**
 * What the phone apps put on the page: the bridge to their encrypted link with the engine. It says
 * the same things as the link does, in tippi mobile's docs/architecture.md, but content isn't packed.
 */
export interface PhoneLink {
  postMessage(text: string): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

const Id = z.string();
const Body = z.base64().optional();
const More = z.boolean().optional();
const FromApp = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('response'),
    id: Id,
    status: z.int().min(200).max(599),
    headers: z.record(z.string(), z.string()),
    body: Body,
    more: More,
  }),
  z.object({ type: z.literal('part'), id: Id, body: Body, more: More }),
  z.object({ type: z.literal('cancel'), id: Id }),
]);
type FromApp = z.infer<typeof FromApp>;

const Permission = z.enum(['granted', 'denied', 'undetermined']);
export type NotificationPermission = z.infer<typeof Permission>;
const AboutNotifications = z.enum(['permission', 'request', 'settings']);
type AboutNotifications = z.infer<typeof AboutNotifications>;
const AnswerAboutNotifications = z.object({
  type: z.literal('notifications'),
  id: Id,
  permission: Permission,
});
/** An app from before notifications says nothing. */
const ANSWERS_WITHIN_MS = 2000;
const asking = new Map<string, (permission: NotificationPermission) => void>();

/** Statuses that never have content, which `Response` insists on. */
const WITHOUT_BODY = [204, 205, 304];

interface Waiting {
  /** Called with each message about one request, in order. */
  receive(message: FromApp): void;
}

/** The bridge, if this page runs in a phone app. */
export function phoneLink(): PhoneLink | undefined {
  return (globalThis as { tippiPhone?: PhoneLink }).tippiPhone;
}

/** `fetch` through a phone app, for the engine's API. An answer's content arrives as it comes. */
export function fetchThrough(link: PhoneLink): typeof fetch {
  const waiting = new Map<string, Waiting>();
  link.onmessage = ({ data }) => {
    const value = parse(data);
    const message = FromApp.safeParse(value);
    if (message.success) return waiting.get(message.data.id)?.receive(message.data);
    const about = AnswerAboutNotifications.safeParse(value);
    if (!about.success) return;
    asking.get(about.data.id)?.(about.data.permission);
  };

  return async (input, init) => {
    const { pathname, search } = new URL(String(input));
    const signal = init?.signal;
    const body = await base64Of(init?.body);
    signal?.throwIfAborted();
    const id = newId();
    let resolve = (_: Response) => {};
    let reject = (_: unknown) => {};
    // `Promise.withResolvers` came with iOS 17.4, and the app runs on 17.0.
    const answer = new Promise<Response>((...settle) => {
      [resolve, reject] = settle;
    });
    let content: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | undefined;

    const end = (reason: unknown) => {
      if (!waiting.delete(id)) return;
      signal?.removeEventListener('abort', cancel);
      reject(reason);
      content?.error(reason);
    };
    const cancel = () => {
      link.postMessage(JSON.stringify({ type: 'cancel', id }));
      end(signal?.reason);
    };
    const receive = (message: FromApp) => {
      if (message.type === 'cancel') return end(new TypeError('The connection was lost'));
      if (message.type === 'response') {
        const { status, headers } = message;
        const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
          start: (controller) => {
            content = controller;
          },
          cancel,
        });
        resolve(new Response(WITHOUT_BODY.includes(status) ? null : stream, { status, headers }));
      }
      if (message.body) content?.enqueue(fromBase64(message.body));
      if (message.more) return;
      waiting.delete(id);
      signal?.removeEventListener('abort', cancel);
      content?.close();
    };

    waiting.set(id, { receive });
    signal?.addEventListener('abort', cancel);
    const headers = Object.fromEntries(new Headers(init?.headers));
    const method = init?.method ?? 'GET';
    link.postMessage(
      JSON.stringify({ type: 'request', id, method, path: pathname + search, headers, body }),
    );
    return answer;
  };
}

/**
 * Asks a phone app about its notifications: whether they are allowed, to ask the user, or to open the
 * phone's own settings for them. Undefined if the app can't. Its answers come with those to `fetch`.
 */
export function askPhone(
  link: PhoneLink,
  ask: AboutNotifications,
): Promise<NotificationPermission | undefined> {
  return new Promise((resolve) => {
    const id = newId();
    const end = (permission?: NotificationPermission) => {
      asking.delete(id);
      resolve(permission);
    };
    asking.set(id, end);
    link.postMessage(JSON.stringify({ type: 'notifications', id, ask }));
    // The user takes as long as they like to answer.
    if (ask !== 'request') setTimeout(end, ANSWERS_WITHIN_MS);
  });
}

const newId = () => toBase64(crypto.getRandomValues(new Uint8Array(16)), { url: true });

function parse(data: unknown): unknown {
  try {
    return JSON.parse(String(data));
  } catch {
    return undefined;
  }
}

async function base64Of(body: BodyInit | null | undefined): Promise<string | undefined> {
  if (body === undefined || body === null) return undefined;
  return toBase64(new Uint8Array(await new Response(body).arrayBuffer()));
}

function toBase64(bytes: Uint8Array, { url = false } = {}): string {
  // In pieces, because a call takes only so many arguments.
  let text = '';
  for (let at = 0; at < bytes.length; at += 8192) {
    text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  }
  const base64 = btoa(text);
  if (!url) return base64;
  return base64.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));
}
