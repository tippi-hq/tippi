import { z } from 'zod';
import { Timestamp } from './ids.js';

/** tippi's own relay (RLY-9). */
export const DEFAULT_RELAY_URL = 'wss://relay.tippi.dev';

const RELAY_ADDRESS = /^(wss:\/\/[a-z0-9.-]+|ws:\/\/(localhost|127\.0\.0\.1))(:\d+)?\/?$/;

/**
 * A relay's address, without a path. It has to be encrypted: messages are either way, but plain
 * `ws://` would show who is talking to whom. Only a relay on this computer may do without.
 */
export const RelayUrl = z
  .string()
  .trim()
  .toLowerCase()
  .regex(RELAY_ADDRESS, 'A relay address looks like wss://relay.example.com')
  .transform((address) => address.replace(/\/$/, ''))
  .pipe(z.url());

/** The ID the relay knows a device by: the fingerprint of its key. */
export const DeviceId = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'expected a device ID');

export const Phone = z.object({
  id: DeviceId,
  /** What the phone calls itself. Null until it has said so, right after pairing. */
  name: z.string().nullable(),
  pairedAt: Timestamp,
});
export type Phone = z.infer<typeof Phone>;

/**
 * Where pairing stands:
 * - `idle`: no code is showing
 * - `waiting`: codes are on screen
 * - `used`: a device has used one, and is pairing
 * - `paired`: it worked
 * - `failed`: a device used one and didn't finish. It may have been a guess
 * - `expired`: nobody used them in time
 * - `lost`: the relay connection dropped, which ends the codes
 */
export const PairingState = z.enum([
  'idle',
  'waiting',
  'used',
  'paired',
  'failed',
  'expired',
  'lost',
]);
export type PairingState = z.infer<typeof PairingState>;

/** The paired phones, and the relay that links them (RLY-1, RLY-5, RLY-9). */
export const PhonesStatus = z.object({
  relayUrl: z.string(),
  /** Whether the engine is connected to the relay. It only connects when there is a reason to. */
  connected: z.boolean(),
  pairing: PairingState,
  /** The codes `pairing` is about. A window that shows others is showing old ones. */
  showing: z.string().nullable(),
  phones: z.array(Phone),
});
export type PhonesStatus = z.infer<typeof PhonesStatus>;

/** What to show. Without a typed code, nobody can end a pairing by guessing one. */
export const ShowCodes = z.object({ typed: z.boolean() });
export type ShowCodes = z.infer<typeof ShowCodes>;

/** Two ways to pair the same phone. Whoever sees either can pair, once. */
export const PairingCodes = z.object({
  /** Tells these codes from any others, in `PhonesStatus`. */
  showing: z.string(),
  /** The text of the QR code. */
  scan: z.string(),
  /** Ten letters to type, such as `KQOMX-WITPB`. Null when only the QR code was asked for. */
  typed: z.string().nullable(),
});
export type PairingCodes = z.infer<typeof PairingCodes>;

export const SetRelay = z.object({ url: RelayUrl });
export type SetRelay = z.infer<typeof SetRelay>;

/** One file of the web UI. */
export const WebUiFile = z.object({
  /** Where the engine serves it, such as `/index.html`. */
  path: z.string().startsWith('/'),
  type: z.string(),
  size: z.int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type WebUiFile = z.infer<typeof WebUiFile>;

/** The web UI, for a phone to keep a copy of. It checks each file before using it. */
export const WebUi = z.object({
  /** The Content-Security-Policy that every page of it needs. */
  policy: z.string().min(1),
  files: z.array(WebUiFile),
});
export type WebUi = z.infer<typeof WebUi>;
