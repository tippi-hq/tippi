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

/** A file on the feed; `path` is relative to the feed's base URL. */
export const FeedFile = z.object({
  path: z.string().regex(/^[\w./-]+$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number().int().positive(),
});
export type FeedFile = z.infer<typeof FeedFile>;

export const UpdateManifest = z.object({
  /**
   * What it is for, such as `linux-x64`, so a feed host can't pass one system's off as another's.
   * The Mac's names none.
   */
  system: z.string().optional(),
  build: Build,
  version: z.string(),
  notesUrl: z.url(),
  /** The oldest app this build's engine runs in: the Mac's CFBundleVersion, else its build. */
  shell: z.object({ build: Build }),
  /** The engine, web UI and roles, as a .tar.xz (Mac) or .tar.zst. */
  engine: FeedFile,
  /**
   * That oldest app itself, on Windows and Linux: an AppImage, or a Velopack package. The Mac's is
   * in Sparkle's own feed.
   */
  app: FeedFile.optional(),
  /** Recent builds marked urgent. Any newer than the running one makes the update forced. */
  urgent: z.array(z.object({ build: Build, reason: z.string() })),
});
export type UpdateManifest = z.infer<typeof UpdateManifest>;

/**
 * Lines the engine writes on stdout for the app. `restart-engine`: the new engine is staged and
 * no step is running, so stop this engine and start the newest. `check-app` and `download-app`
 * drive Sparkle. On Windows and Linux the engine has fetched and checked the new app, and `file` is
 * where: `install-app` replaces the app and restarts it, `install-app-on-quit` waits until the user
 * quits, and `keep-app` calls that off. `update-ready` tells the menu bar what is waiting for the user, if anything.
 */
export const UpdateLine = z.discriminatedUnion('event', [
  z.object({
    event: z.literal('update'),
    action: z.enum([
      'restart-engine',
      'check-app',
      'download-app',
      'install-app',
      'install-app-on-quit',
      'keep-app',
    ]),
    file: z.string().optional(),
  }),
  z.object({
    event: z.literal('update-ready'),
    update: z.object({ build: Build, notesUrl: z.url() }).nullable(),
  }),
]);
export type UpdateLine = z.infer<typeof UpdateLine>;

/**
 * Lines the app writes on the engine's stdin: how replacing the app is going, the menu bar's
 * Install, and answers about master keys in the app's keychain.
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
