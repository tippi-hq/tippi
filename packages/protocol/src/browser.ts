import { z } from 'zod';
import { Id, Timestamp } from './ids.js';

/**
 * The Chrome agents browse with (TP-301): the Mac's own Google Chrome, run with tippi's own
 * profiles, or a copy tippi downloaded from Google when there is none.
 */
export const ChromeSetup = z.object({
  /** `missing`: there is no Chrome to use until one is downloaded. */
  state: z.enum(['missing', 'downloading', 'cancelled', 'failed', 'ready']),
  source: z.enum(['installed', 'downloaded']).nullable(),
  version: z.string().nullable(),
  /** A downloaded copy's size on disk; null for the Mac's own Chrome. */
  diskBytes: z.number().int().nonnegative().nullable(),
  /** Google's own installer puts it among the user's programs, instead of a copy inside tippi. */
  installs: z.boolean(),
  /** About how large it is, before the download says so. */
  expected: z.object({
    download: z.number().int().positive(),
    disk: z.number().int().positive(),
  }),
  /** Downloaded so far, or where a failed download stopped. */
  received: z.number().int().nonnegative(),
  /** The download's size, once Google has said it. */
  total: z.number().int().nonnegative().nullable(),
  /** A newer downloaded copy, which takes over the next time the browser restarts. */
  updateVersion: z.string().nullable(),
  /** Why the Mac's own Chrome can't be used, when it is there but blocked. */
  blocked: z.string().nullable(),
  checkedAt: Timestamp.nullable(),
});
export type ChromeSetup = z.infer<typeof ChromeSetup>;

/**
 * The first browser task's message that Chrome is downloading. Its card follows the download,
 * with Cancel while it runs and Retry once cancelled or failed.
 */
export const ChromeDownloadPart = z.object({ type: z.literal('chrome-download') });

/** One of a chat's tabs in its project's browser. */
export const BrowserTab = z.object({
  id: z.string(),
  sessionId: Id,
  url: z.string(),
  title: z.string(),
  /**
   * The handover the user has it under, if any: the agent neither clicks nor types in it until
   * that is answered. A popup of a handed-over tab shares its handover.
   */
  handoverId: z.string().nullable(),
});
export type BrowserTab = z.infer<typeof BrowserTab>;

/**
 * A project's browser. `window`: popped out into a real window. `reopening`: restarting with the
 * same profile, to pop out or come back.
 */
export const BrowserState = z.object({
  projectId: Id,
  state: z.enum(['closed', 'running', 'window', 'reopening']),
  tabs: z.array(BrowserTab),
});
export type BrowserState = z.infer<typeof BrowserState>;

/** What the user must do in a handed-over tab. */
export const HandoverReason = z.enum(['sign-in', 'passkey', 'code', 'human-check']);
export type HandoverReason = z.infer<typeof HandoverReason>;

export const Handover = z.object({
  reason: HandoverReason,
  /** The site, e.g. `supplies.example`. */
  site: z.string(),
  tabId: z.string(),
});
export type Handover = z.infer<typeof Handover>;

/** Chrome never answers a mouse that is too far away, and then takes no more input. */
const Place = z.number().min(-1_000_000).max(1_000_000);

/** Mouse and keyboard from the live view, sent to the tab only while the user has it. */
const Modifiers = z.number().int().min(0).max(15);
export const LiveInput = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('mouse'),
    event: z.enum(['down', 'up', 'move', 'wheel']),
    /** In the page's CSS pixels. */
    x: Place,
    y: Place,
    button: z.enum(['none', 'left', 'middle', 'right']),
    /** The buttons held, as `MouseEvent.buttons`: a drag moves with one down. */
    buttons: z.number().int().min(0).max(31),
    clickCount: z.number().int().min(0).max(3),
    deltaX: z.number(),
    deltaY: z.number(),
    modifiers: Modifiers,
  }),
  z.object({
    type: z.literal('key'),
    event: z.enum(['down', 'up']),
    key: z.string().max(32),
    code: z.string().max(32),
    /** What a key down types, if anything. */
    text: z.string().max(4),
    modifiers: Modifiers,
  }),
  /** Text pasted or composed in one piece. */
  z.object({ type: z.literal('text'), text: z.string().max(10_000) }),
]);
export type LiveInput = z.infer<typeof LiveInput>;

/** What the user did in a tab, in order. Phones send it as a request: they have no socket. */
export const BrowserInput = z.object({
  tabId: z.string(),
  inputs: z.array(LiveInput).min(1).max(100),
});
export type BrowserInput = z.infer<typeof BrowserInput>;

/** App → engine on the live view socket. */
export const LiveClientMessage = z.discriminatedUnion('type', [
  /** Which of the chat's tabs to show. */
  z.object({ type: z.literal('select'), tabId: z.string() }),
  z.object({ type: z.literal('input'), tabId: z.string(), input: LiveInput }),
]);
export type LiveClientMessage = z.infer<typeof LiveClientMessage>;

/** Engine → app on the live view socket: the chat's tabs, then frames of the one shown. */
export const LiveServerMessage = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('tabs'),
    state: BrowserState.shape.state,
    tabs: z.array(BrowserTab),
    shown: z.string().nullable(),
  }),
  z.object({
    type: z.literal('frame'),
    tabId: z.string(),
    /** Base64 JPEG. */
    data: z.string(),
    /** The page's size in CSS pixels, to map clicks back onto it. */
    width: z.number(),
    height: z.number(),
  }),
]);
export type LiveServerMessage = z.infer<typeof LiveServerMessage>;

/** The live view's socket, with `?session=<chat id>`. Phones read the same messages line by line. */
export const LIVE_VIEW_PATH = '/v1/browser/live';

/** Engine → Mac app on stdout: the projects whose browser runs, for the menu bar's Stop. */
export const BrowsersLine = z.object({
  event: z.literal('browsers'),
  projects: z.array(z.object({ projectId: Id, name: z.string() })),
});
export type BrowsersLine = z.infer<typeof BrowsersLine>;
