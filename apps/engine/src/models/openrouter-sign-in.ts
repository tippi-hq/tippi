import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { z } from 'zod';

const AUTH_URL = 'https://openrouter.ai/auth';
const KEYS_URL = 'https://openrouter.ai/api/v1/auth/keys';
const Exchanged = z.object({ key: z.string().min(8).max(500) });

const DONE_PAGE =
  '<!doctype html><meta charset="utf-8"><title>tippi</title><p style="font:15px system-ui;text-align:center;margin-top:20vh">You’re signed in. You can close this tab and go back to tippi.</p>';

/**
 * Signs in to OpenRouter in the browser (OAuth with PKCE) and returns the API key it makes for
 * tippi. The browser comes back to a server on this machine that lives only as long as the sign-in.
 */
export async function openRouterKey(options: {
  signal: AbortSignal;
  fetchUrl: typeof fetch;
  onUrl: (url: string) => void;
}): Promise<string> {
  const { signal, fetchUrl, onUrl } = options;
  const verifier = randomBytes(32).toString('base64url');
  // In the address itself: anything on this machine can call the port, but only the browser
  // OpenRouter sends back knows the path.
  const callbackPath = `/callback/${randomBytes(32).toString('base64url')}`;
  const code = Promise.withResolvers<string>();
  // Awaited only once the page is open; a cancel before that throws from `signal` instead.
  code.promise.catch(() => undefined);
  const server = createServer((request, response) => {
    const [path = '', query] = (request.url ?? '').split('?');
    const received = new URLSearchParams(query).get('code');
    if (!received || !same(path, callbackPath)) {
      response.writeHead(400).end();
      return;
    }
    response
      .writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
      .end(DONE_PAGE);
    code.resolve(received);
  });
  const stop = () => code.reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('The sign-in server has no port');
    const url = new URL(AUTH_URL);
    url.search = new URLSearchParams({
      callback_url: `http://localhost:${address.port}${callbackPath}`,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      key_label: 'tippi',
    }).toString();
    onUrl(url.toString());
    const response = await fetchUrl(KEYS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: await code.promise,
        code_verifier: verifier,
        code_challenge_method: 'S256',
      }),
      signal,
    });
    if (!response.ok) throw new Error(`OpenRouter answered ${response.status}`);
    return Exchanged.parse(await response.json()).key;
  } finally {
    signal.removeEventListener('abort', stop);
    server.close();
  }
}

function same(given: string, expected: string): boolean {
  const [a, b] = [Buffer.from(given), Buffer.from(expected)];
  return a.length === b.length && timingSafeEqual(a, b);
}
