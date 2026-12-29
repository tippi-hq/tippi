import { timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = 'tippi_session';

export interface RequestFacts {
  method: string;
  path: string;
  host: string | undefined;
  origin: string | undefined;
  authorization: string | undefined;
  cookie: string | undefined;
  /** Token from a `?token=` bootstrap link, if present. */
  queryToken: string | undefined;
}

export type AuthDecision =
  { kind: 'allow' } | { kind: 'bootstrap' } | { kind: 'deny'; status: 401 | 403; reason: string };

/**
 * Paths served without the token: the static UI shell holds no data but the theme's name, and a
 * connector's sign-in comes back with a secret of its own.
 */
function isPublicAsset(method: string, path: string): boolean {
  return method === 'GET' && !path.startsWith('/v1/');
}

/**
 * Local engine access rules: the Host must be loopback (blocks DNS rebinding), any Origin
 * must be our own, and API calls need the per-launch token as a bearer header or cookie.
 */
export function decide(facts: RequestFacts, token: string, port: number): AuthDecision {
  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!facts.host || !allowedHosts.includes(facts.host)) {
    return { kind: 'deny', status: 403, reason: 'host' };
  }
  if (facts.origin && !allowedHosts.some((host) => facts.origin === `http://${host}`)) {
    return { kind: 'deny', status: 403, reason: 'origin' };
  }
  if (facts.queryToken !== undefined && facts.method === 'GET' && facts.path === '/') {
    return safeEqual(facts.queryToken, token)
      ? { kind: 'bootstrap' }
      : { kind: 'deny', status: 401, reason: 'token' };
  }
  if (isPublicAsset(facts.method, facts.path)) return { kind: 'allow' };
  // Tool grants for CLI agents carry their own token, checked by the MCP handler.
  if (facts.path === '/mcp') return { kind: 'allow' };
  const presented = bearer(facts.authorization) ?? cookieValue(facts.cookie, SESSION_COOKIE);
  if (presented !== undefined && safeEqual(presented, token)) return { kind: 'allow' };
  return { kind: 'deny', status: 401, reason: 'token' };
}

function bearer(header: string | undefined): string | undefined {
  const match = header?.match(/^Bearer (.+)$/);
  return match?.[1];
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of header?.split(';') ?? []) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return undefined;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
