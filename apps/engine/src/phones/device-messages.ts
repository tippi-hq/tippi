import { z } from 'zod';

const MAX_NAME_LENGTH = 64;

const RequestId = z.string().regex(/^[A-Za-z0-9_-]{22}$/, 'expected 16 bytes as base64url');
/** One part of the content, by itself raw deflate, as base64. */
const Body = z.base64().optional();
const More = z.boolean().optional();
const Headers = z.record(z.string(), z.string());

/**
 * What devices say to each other inside the encrypted link: JSON objects with a `type`. Listed in
 * tippi mobile's docs/architecture.md, which both apps follow.
 */
const DeviceMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('name'), name: z.string() }),
  z.object({
    type: z.literal('request'),
    id: RequestId,
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    path: z.string().startsWith('/').max(8192),
    headers: Headers.default({}),
    body: Body,
    more: More,
  }),
  z.object({
    type: z.literal('response'),
    id: RequestId,
    status: z.int(),
    headers: Headers,
    body: Body,
    more: More,
  }),
  z.object({
    type: z.literal('part'),
    id: RequestId,
    /** Counts up from 1. What starts the request or answer is number 0. */
    n: z.int().positive(),
    body: Body,
    more: More,
  }),
  z.object({ type: z.literal('cancel'), id: RequestId }),
]);
export type DeviceMessage = z.infer<typeof DeviceMessage>;

export function encodeMessage(message: DeviceMessage): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(message));
}

/** Undefined for anything this engine doesn't know: a newer phone may say more. */
export function decodeMessage(bytes: Uint8Array): DeviceMessage | undefined {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return DeviceMessage.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

/** A device's name on one line, cut to what fits. Undefined if nothing is left to show. */
export function cleanName(name: string): string | undefined {
  // Control and direction characters could make one phone's row in Settings read as another's.
  const line = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  return [...line].slice(0, MAX_NAME_LENGTH).join('').trim() || undefined;
}
