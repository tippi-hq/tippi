#!/usr/bin/env node
// dotkin-browser: runs one browser action against the sandbox's persistent Chromium.
// Usage: dotkin-browser '<json command>'. Prints exactly one JSON line to stdout.
// There is no guest daemon, so Chromium is started detached and outlives this process.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const CHROMIUM_PATH = '/usr/bin/chromium';
const DEBUGGING_PORT = 9222;
const CDP_URL = `http://127.0.0.1:${DEBUGGING_PORT}`;
// Outside /workspace so cookies and logins never appear among, or move with, the user's files.
const PROFILE_DIR = join(homedir(), '.cache', 'dotkin', 'browser');
const VIEWPORT = { width: 1280, height: 800 };
const ACTION_TIMEOUT_MS = 30_000;
const STARTUP_TIMEOUT_MS = 15_000;
const TEXT_LIMIT = 20_000;
const ERROR_LIMIT = 2_000;
const SCREENSHOT_QUALITY = 75;
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'file:', 'data:', 'about:']);
const ACTIONS = ['goto', 'click', 'type', 'screenshot', 'text', 'back', 'close'];

class CommandError extends Error {}

function readString(command, key, { required = true, allowEmpty = false } = {}) {
  const value = command[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || (!allowEmpty && value === '')) {
    throw new CommandError(`"${key}" must be a ${allowEmpty ? '' : 'non-empty '}string`);
  }
  return value;
}

function readUrl(command) {
  const url = readString(command, 'url');
  let protocol;
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw new CommandError(`"url" is not a valid URL`);
  }
  if (!ALLOWED_PROTOCOLS.has(protocol)) {
    throw new CommandError(`"url" must use one of: ${[...ALLOWED_PROTOCOLS].join(' ')}`);
  }
  return url;
}

/** Validates the raw argv JSON and returns a command with only the known fields. */
function parseCommand(raw) {
  if (raw === undefined) {
    throw new CommandError(`usage: dotkin-browser '{"action":"goto","url":"https://example.com"}'`);
  }
  let command;
  try {
    command = JSON.parse(raw);
  } catch {
    throw new CommandError('the command is not valid JSON');
  }
  if (typeof command !== 'object' || command === null || Array.isArray(command)) {
    throw new CommandError('the command must be a JSON object');
  }
  const { action } = command;
  switch (action) {
    case 'goto':
      return { action, url: readUrl(command) };
    case 'click': {
      const selector = readString(command, 'selector', { required: false });
      const text = readString(command, 'text', { required: false });
      if ((selector === undefined) === (text === undefined)) {
        throw new CommandError('click needs exactly one of "selector" or "text"');
      }
      return { action, selector, text };
    }
    case 'type': {
      const submit = command.submit ?? false;
      if (typeof submit !== 'boolean') throw new CommandError('"submit" must be a boolean');
      return {
        action,
        selector: readString(command, 'selector'),
        text: readString(command, 'text', { allowEmpty: true }),
        submit,
      };
    }
    case 'screenshot':
    case 'text':
    case 'back':
    case 'close':
      return { action };
    default:
      throw new CommandError(`"action" must be one of: ${ACTIONS.join(' ')}`);
  }
}

async function chromiumIsListening() {
  try {
    const response = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(2_000) });
    return response.ok;
  } catch {
    // Connection refused or no answer: nothing usable is listening.
    return false;
  }
}

async function ensureChromium() {
  if (await chromiumIsListening()) return;
  mkdirSync(PROFILE_DIR, { recursive: true });
  const child = spawn(
    CHROMIUM_PATH,
    [
      '--headless',
      // The sandbox itself is the isolation boundary, and container runtimes often deny the
      // kernel features Chromium's own sandbox needs.
      '--no-sandbox',
      // Docker gives /dev/shm only 64 MB, which crashes tabs on large pages.
      '--disable-dev-shm-usage',
      '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${DEBUGGING_PORT}`,
      `--user-data-dir=${PROFILE_DIR}`,
      `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    { detached: true, stdio: 'ignore' },
  );
  let spawnError;
  child.once('error', (error) => {
    spawnError = error;
  });
  child.unref();
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (spawnError) throw new Error(`could not start Chromium: ${spawnError.message}`);
    if (await chromiumIsListening()) return;
    await sleep(100);
  }
  throw new Error(`Chromium did not start within ${STARTUP_TIMEOUT_MS / 1000} s`);
}

// Headless Chromium reserves window space for browser UI it never draws, so --window-size alone
// leaves the page short. Grow the window until the page itself is exactly the viewport size.
async function fitViewport(context, page) {
  const inner = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  if (inner.width === VIEWPORT.width && inner.height === VIEWPORT.height) return;
  const session = await context.newCDPSession(page);
  const { windowId, bounds } = await session.send('Browser.getWindowForTarget');
  await session.send('Browser.setWindowBounds', {
    windowId,
    bounds: {
      width: bounds.width + VIEWPORT.width - inner.width,
      height: bounds.height + VIEWPORT.height - inner.height,
    },
  });
  await session.detach();
}

async function perform(page, command) {
  switch (command.action) {
    case 'goto':
      await page.goto(command.url);
      return {};
    case 'click': {
      const target =
        command.selector === undefined
          ? page.getByText(command.text)
          : page.locator(command.selector);
      await target.first().click();
      await page.waitForLoadState('domcontentloaded');
      return {};
    }
    case 'type': {
      const field = page.locator(command.selector).first();
      await field.fill(command.text);
      if (command.submit) {
        await field.press('Enter');
        await page.waitForLoadState('domcontentloaded');
      }
      return {};
    }
    case 'screenshot': {
      const image = await page.screenshot({ type: 'jpeg', quality: SCREENSHOT_QUALITY });
      return { screenshot: image.toString('base64') };
    }
    case 'text': {
      const text = await page.evaluate(
        // biome-ignore lint/performance/useDomNodeTextContent: the agent wants the rendered, visible text.
        () => document.body?.innerText ?? document.documentElement?.textContent ?? '',
      );
      return text.length > TEXT_LIMIT
        ? { text: text.slice(0, TEXT_LIMIT), truncated: true }
        : { text };
    }
    case 'back':
      await page.goBack();
      return {};
  }
}

async function closeChromium() {
  if (!(await chromiumIsListening())) return { ok: true };
  const browser = await chromium.connectOverCDP(CDP_URL, { timeout: ACTION_TIMEOUT_MS });
  const session = await browser.newBrowserCDPSession();
  await session.send('Browser.close');
  return { ok: true };
}

async function run(command) {
  if (command.action === 'close') return closeChromium();
  await ensureChromium();
  const browser = await chromium.connectOverCDP(CDP_URL, { timeout: ACTION_TIMEOUT_MS });
  try {
    const [context] = browser.contexts();
    if (!context) throw new Error('Chromium has no default browser context');
    const page = context.pages()[0] ?? (await context.newPage());
    page.setDefaultTimeout(ACTION_TIMEOUT_MS);
    await fitViewport(context, page);
    const result = await perform(page, command);
    return { ok: true, url: page.url(), title: await page.title(), ...result };
  } finally {
    // Disconnects only: Chromium keeps running with its pages for the next call.
    await browser.close();
  }
}

let output;
try {
  output = await run(parseCommand(process.argv[2]));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  output = { ok: false, error: message.slice(0, ERROR_LIMIT) };
}
process.stdout.write(`${JSON.stringify(output)}\n`);
