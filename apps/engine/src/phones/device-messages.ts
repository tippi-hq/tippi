import { z } from 'zod';

const MAX_NAME_LENGTH = 64;

/**
 * What devices say to each other inside the encrypted link: JSON objects with a `type`. Listed in
 * tippi mobile's docs/architecture.md, which both apps follow.
 */
const DeviceMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('name'), name: z.string() }),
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
