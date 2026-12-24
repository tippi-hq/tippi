import { z } from 'zod';
import { fromBase64, newId, toBase64 } from './base64.js';
import { hearApp } from './phone-app.js';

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
    hearApp(value);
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
