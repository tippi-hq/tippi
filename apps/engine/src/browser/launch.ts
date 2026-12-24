import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserContext, Page } from 'patchright-core';
import { z } from 'zod';
import { log } from '../log.js';
import { ChromeUnusable } from './chrome.js';

export interface LaunchOptions {
  executable: string;
  profile: string;
  /** Popped out: a real window. Otherwise headless, shown only in tippi's live view. */
  window: boolean;
}

/** Starts Chrome for one project; tests stand in for it. */
export type LaunchChrome = (options: LaunchOptions) => Promise<BrowserContext>;

/** A common screen, so headless Chrome doesn't report the 800×600 that marks it out. */
const SCREEN =
  process.platform === 'darwin'
    ? '--screen-info={0,0 3024x1964 devicePixelRatio=2}'
    : '--screen-info={0,0 1920x1080}';
/** Chrome trims each profile's cache to this itself, so profiles stay small; logins are kept. */
const CACHE_CAP = `--disk-cache-size=${100 * 1024 * 1024}`;
/** tippi's Chrome, popped out, is themed so it can be told from the user's own. */
const THEME_COLOR = 0xffe8a33d;

/**
 * Launch Chrome over a private pipe (patchright drives it without the automation flags and
 * protocol leaks bot checks look for). Cookies stay sealed with Chrome's own key in the Keychain or
 * keyring, or for the Windows account, so logins are tied to this computer. Chrome is loaded only when a browser is first needed.
 */
export const launchChrome: LaunchChrome = async ({ executable, profile, window }) => {
  await seedPreferences(profile);
  const { chromium } = await import('patchright-core');
  const start = chromium.launchPersistentContext(profile, {
    executablePath: executable,
    headless: !window,
    // patchright turns Chrome's own sandbox off by default; pages are untrusted, so it stays on.
    chromiumSandbox: true,
    viewport: null,
    // Playwright's fake key stores would keep logins readable by anything that copies the profile.
    ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic'],
    args: [CACHE_CAP, ...(window ? ['--window-name=tippi'] : ['--window-size=1280,800', SCREEN])],
    acceptDownloads: true,
  });
  const context = await start.catch((error: unknown) => {
    // Ubuntu lets only programs it knows make a sandbox: the app's setup adds this one.
    if (!/No usable sandbox/i.test(String(error))) throw error;
    throw new ChromeUnusable(
      'Chrome can’t start safely until tippi is set up on this computer. Ask the user to press Set up in Settings, General. If that isn’t there, installing Google Chrome with the system’s package manager works too.',
      error,
    );
  });
  if (!window) {
    const identity = await chromeIdentity(context);
    for (const page of context.pages()) void looksLikeChrome(context, page, identity);
    context.on('page', (page) => void looksLikeChrome(context, page, identity));
  }
  return context;
};

/** What headless Chrome says about itself, without the "HeadlessChrome" that gives it away. */
interface Identity {
  userAgent: string;
  metadata: UserAgentMetadata;
}

const Brand = z.object({ brand: z.string(), version: z.string() });
const UserAgentMetadata = z.object({
  brands: z.array(Brand),
  fullVersionList: z.array(Brand),
  platform: z.string(),
  platformVersion: z.string(),
  architecture: z.string(),
  model: z.string(),
  mobile: z.boolean(),
  bitness: z.string(),
  wow64: z.boolean(),
});
type UserAgentMetadata = z.infer<typeof UserAgentMetadata>;

/**
 * Read on a page of its own: the client hints are only there in a secure context, which
 * Chrome's first blank page isn't. Opened before any tab exists, so it is nobody's.
 */
async function chromeIdentity(context: BrowserContext): Promise<Identity> {
  const page = await context.newPage();
  try {
    await page.goto('chrome://version');
    return await readIdentity(page);
  } finally {
    await page.close();
  }
}

async function readIdentity(page: Page): Promise<Identity> {
  const seen = await page.evaluate(async () => ({
    userAgent: navigator.userAgent,
    metadata: await (
      navigator as Navigator & {
        userAgentData: { getHighEntropyValues(hints: string[]): Promise<unknown> };
      }
    ).userAgentData.getHighEntropyValues([
      'architecture',
      'bitness',
      'model',
      'platformVersion',
      'fullVersionList',
      'wow64',
    ]),
  }));
  return {
    userAgent: seen.userAgent.replace('HeadlessChrome/', 'Chrome/'),
    metadata: UserAgentMetadata.parse(seen.metadata),
  };
}

/** Each page reports the Chrome it is, as soon as it opens: popups included. */
async function looksLikeChrome(
  context: BrowserContext,
  page: Page,
  identity: Identity,
): Promise<void> {
  try {
    const session = await context.newCDPSession(page);
    await session.send('Emulation.setUserAgentOverride', {
      userAgent: identity.userAgent,
      userAgentMetadata: identity.metadata,
    });
  } catch (error) {
    // A page that closed at once needs nothing.
    if (!page.isClosed()) log.warn('browser.identity_failed', { error: String(error) });
  }
}

const Preferences = z.record(z.string(), z.unknown());

/**
 * Before each start: no password manager or autofill (passwords are typed by the user in the
 * live view and never kept), and the theme that marks tippi's Chrome when it is popped out.
 * Chrome rewrites the file as it runs, so this merges into what it kept.
 */
async function seedPreferences(profile: string): Promise<void> {
  const dir = join(profile, 'Default');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'Preferences');
  let current: Record<string, unknown> = {};
  try {
    current = Preferences.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    // First start, or a file Chrome will rewrite anyway.
  }
  const section = (name: string) => Preferences.catch({}).parse(current[name]);
  const next = {
    ...current,
    credentials_enable_service: false,
    credentials_enable_autosignin: false,
    profile: { ...section('profile'), password_manager_enabled: false },
    autofill: { ...section('autofill'), profile_enabled: false, credit_card_enabled: false },
    browser: {
      ...section('browser'),
      theme: { ...Preferences.catch({}).parse(section('browser').theme), user_color: THEME_COLOR },
    },
  };
  await writeFile(file, JSON.stringify(next));
}
