import { createServer as createNetServer } from 'node:net';
import { createInterface } from 'node:readline';
import {
  type BrowsersLine,
  type DesktopNotice,
  type PowerLine,
  type RecentChatsLine,
  ShellLine,
  type UpdateLine,
} from '@tippi/protocol';
import { loadConfig } from './config.js';
import { Engine } from './engine.js';
import { log } from './log.js';
import { startPower } from './schedules/power.js';
import { AppKeychain, movingFrom } from './secrets/app-keychain.js';
import { macosKeychain } from './secrets/keychain.js';
import { createServer } from './server/server.js';

const PARENT_CHECK_MS = 2000;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but belongs to someone else; only ESRCH means it is gone.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Pick a free loopback port when none is configured. */
async function freePort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, host, () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === 'object' && address
          ? resolve(address.port)
          : reject(new Error('no port')),
      );
    });
  });
}

async function main(): Promise<void> {
  const config = loadConfig();
  // Master-key requests go out at once, even before the ready line: opening the engine may
  // need the key, and the app answers them whenever they come.
  const appKeychain =
    config.keychain === 'app'
      ? new AppKeychain((line) => process.stdout.write(`${JSON.stringify(line)}\n`))
      : undefined;
  const fromShell = config.parentPid || appKeychain ? listenToShell(appKeychain) : undefined;
  const engine = await Engine.open(config, {
    // Only the Mac had an older place for the key.
    keychain:
      appKeychain && process.platform === 'darwin'
        ? movingFrom(macosKeychain(), appKeychain)
        : appKeychain,
  });
  fromShell?.(engine);
  const port = config.port || (await freePort(config.host));
  const app = await createServer(engine, port);
  // Notifications and the menu bar's chats go to the app, which started the engine and reads
  // its stdout. Subscribe before start, so tasks resumed at boot count too, and hold the lines
  // until the ready line is out. Power lines (when to wake the computer for a scheduled run) go the
  // same way.
  let held: string[] | undefined = [];
  const toShell = (
    value: DesktopNotice | PowerLine | RecentChatsLine | UpdateLine | BrowsersLine,
  ) => {
    const line = `${JSON.stringify(value)}\n`;
    if (held) held.push(line);
    else process.stdout.write(line);
  };
  if (config.parentPid) {
    engine.notifier.start(engine.tenantId, toShell);
    engine.recentChats.start(engine.tenantId, toShell);
    startPower(engine, engine.tenantId, toShell);
    await engine.updater.start(toShell);
    engine.browser.toShell(toShell);
  }
  await engine.start();
  await app.listen(port, config.host);
  const bootMs = Math.round(performance.now());
  log.info('engine.ready', { port, bootMs, database: config.database.kind });
  // The first line on stdout: the shell reads it to find the engine and open the UI.
  process.stdout.write(
    `${JSON.stringify({ event: 'ready', port, url: `http://127.0.0.1:${port}/?token=${config.token}` })}\n`,
  );
  for (const line of held) process.stdout.write(line);
  held = undefined;

  const shutdown = async (signal: string) => {
    log.info('engine.stopping', { signal });
    // First, because a request may be waiting for the relay, and `close` waits for requests.
    engine.phones.stop();
    await app.close();
    await engine.stop();
    process.exit(0);
  };
  let stopping = false;
  const onSignal = (signal: string) => {
    if (stopping) return;
    stopping = true;
    shutdown(signal).catch((error: unknown) => {
      log.error('engine.stop_failed', error);
      process.exit(1);
    });
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  // Windows has no signal the app could send: it closes our input to stop us. Elsewhere that isn't
  // a sign to stop: older Mac apps started the engine with no input at all.
  if (process.platform === 'win32' && config.parentPid) {
    if (process.stdin.readableEnded) onSignal('parent-exit');
    else process.stdin.once('end', () => onSignal('parent-exit'));
  }
  // Lines go to stdout for the engine's whole life. If the app died, the pipe is closed:
  // stop as if it had quit, rather than crash on the write error.
  process.stdout.on('error', (error) => {
    log.error('engine.stdout_failed', error);
    onSignal('parent-exit');
  });
  const { parentPid } = config;
  if (parentPid) {
    const watch = setInterval(() => {
      if (isRunning(parentPid)) return;
      clearInterval(watch);
      onSignal('parent-exit');
    }, PARENT_CHECK_MS);
  }
}

/**
 * The app writes JSON lines on stdin: keychain answers, which may come while the engine is
 * still opening, then Sparkle's progress and the menu bar's Install. Returns where to send the
 * rest once the engine is open.
 */
function listenToShell(keychain: AppKeychain | undefined): (engine: Engine) => void {
  let engine: Engine | undefined;
  createInterface({ input: process.stdin }).on('line', (text) => {
    let line: ShellLine;
    try {
      line = ShellLine.parse(JSON.parse(text));
    } catch (error) {
      log.error('shell.bad_line', error);
      return;
    }
    if (line.event === 'keychain') {
      keychain?.answer(line);
      return;
    }
    if (!engine) {
      log.warn('shell.line_before_open', { event: line.event });
      return;
    }
    engine.updater
      .fromShell(line)
      .catch((error: unknown) => log.error('updates.shell_line_failed', error));
  });
  return (opened) => {
    engine = opened;
  };
}

main().catch((error: unknown) => {
  log.error('engine.failed', error);
  process.exit(1);
});
