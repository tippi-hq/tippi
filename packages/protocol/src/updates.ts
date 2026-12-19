import { z } from 'zod';
import { Timestamp } from './ids.js';
import { KeychainAnswerLine } from './keychain.js';

/** A release's number: one more for each release, so "30 builds behind" means 30 releases. */
export const Build = z.number().int().nonnegative();
export type Build = z.infer<typeof Build>;

/** Ask first waits for the user's go-ahead; auto installs at the next safe point. */
export const UpdateMode = z.enum(['ask', 'auto']);
export type UpdateMode = z.infer<typeof UpdateMode>;

export const UpdateSettings = z.object({ install: UpdateMode });
export type UpdateSettings = z.infer<typeof UpdateSettings>;

/** Why an update installs without waiting for the user, even in ask-first mode. */
export const ForcedReason = z.discriminatedUnion('kind', [
  /** Too old for the cloud and relay: more than 30 builds behind. */
  z.object({ kind: z.literal('behind'), builds: z.number().int().positive() }),
  /** A build marked urgent, with the one-line reason it was marked. */
  z.object({ kind: z.literal('urgent'), reason: z.string() }),
]);
export type ForcedReason = z.infer<typeof ForcedReason>;

/** The newest build, waiting to be installed. */
export const PendingUpdate = z.object({
  build: Build,
  version: z.string(),
  notesUrl: z.url(),
  /** The app itself changes, so tippi restarts; otherwise only the engine does. */
  restart: z.boolean(),
  forced: ForcedReason.nullable(),
});
export type PendingUpdate = z.infer<typeof PendingUpdate>;

export const UpdateState = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('idle') }),
  z.object({ kind: z.literal('checking') }),
  z.object({ kind: z.literal('check-failed') }),
  z.object({
    kind: z.literal('downloading'),
    update: PendingUpdate,
    /** 0 to 1, or null while the size is unknown. */
    progress: z.number().min(0).max(1).nullable(),
  }),
  z.object({ kind: z.literal('download-failed'), update: PendingUpdate }),
  z.object({ kind: z.literal('ready'), update: PendingUpdate }),
  /** Installing as soon as no agent is mid-step; `busy` is how many steps are running. */
  z.object({
    kind: z.literal('waiting'),
    update: PendingUpdate,
    busy: z.number().int().nonnegative(),
  }),
  z.object({ kind: z.literal('installing'), update: PendingUpdate }),
  /** The new engine did not start, so the app went back to the one before. */
  z.object({ kind: z.literal('rolled-back'), build: Build }),
]);
export type UpdateState = z.infer<typeof UpdateState>;

/** One banner for every update since the user last dismissed one. */
export const UpdatedBanner = z.object({
  from: Build,
  to: Build,
  notesUrl: z.url(),
  forced: ForcedReason.nullable(),
});
export type UpdatedBanner = z.infer<typeof UpdatedBanner>;

export const UpdateStatus = z.object({
  version: z.string(),
  build: Build,
  /** False where there is nothing to update from, such as a local build. */
  enabled: z.boolean(),
  install: UpdateMode,
  /** The last check that reached the update server. */
  checkedAt: Timestamp.nullable(),
  /** Release notes for the running build. */
  notesUrl: z.url(),
  state: UpdateState,
  updated: UpdatedBanner.nullable(),
});
export type UpdateStatus = z.infer<typeof UpdateStatus>;

/**
 * The published feed, `<base>/stable/latest.json`: a signed payload, so a feed host that is
 * taken over can neither swap the engine nor force an install. The payload is UpdateManifest
 * as JSON; the signature is Ed25519 over its UTF-8 bytes, in base64.
 */
export const SignedManifest = z.object({ payload: z.string(), signature: z.string() });
export type SignedManifest = z.infer<typeof SignedManifest>;

export const UpdateManifest = z.object({
  build: Build,
  version: z.string(),
  notesUrl: z.url(),
  /** The oldest app (CFBundleVersion) this build's engine runs in. */
  shell: z.object({ build: Build }),
  /** The engine, web UI and roles, as a .tar.xz; `path` is relative to the feed's base URL. */
  engine: z.object({
    path: z.string().regex(/^[\w./-]+$/),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    size: z.number().int().positive(),
  }),
  /** Recent builds marked urgent. Any newer than the running one makes the update forced. */
  urgent: z.array(z.object({ build: Build, reason: z.string() })),
});
export type UpdateManifest = z.infer<typeof UpdateManifest>;

/**
 * Lines the engine writes on stdout for the Mac app. `restart-engine`: the new engine is staged
 * and no step is running, so stop this engine and start the newest. The `*-app` actions drive
 * Sparkle. `update-ready` tells the menu bar what is waiting for the user, if anything.
 */
export const UpdateLine = z.discriminatedUnion('event', [
  z.object({
    event: z.literal('update'),
    action: z.enum(['restart-engine', 'check-app', 'download-app', 'install-app']),
  }),
  z.object({
    event: z.literal('update-ready'),
    update: z.object({ build: Build, notesUrl: z.url() }).nullable(),
  }),
]);
export type UpdateLine = z.infer<typeof UpdateLine>;

/**
 * Lines the Mac app writes on the engine's stdin: Sparkle's progress, the menu bar's Install, and
 * answers about master keys in the app's keychain.
 */
export const ShellLine = z.discriminatedUnion('event', [
  z.object({
    event: z.literal('app-update'),
    state: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('found'), build: Build }),
      z.object({ kind: z.literal('none') }),
      z.object({ kind: z.literal('downloading'), progress: z.number().min(0).max(1).nullable() }),
      z.object({ kind: z.literal('ready') }),
      z.object({ kind: z.literal('failed') }),
    ]),
  }),
  z.object({ event: z.literal('install-update') }),
  KeychainAnswerLine,
]);
export type ShellLine = z.infer<typeof ShellLine>;
