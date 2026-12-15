import { createServer as createNetServer } from 'node:net';
import { loadConfig } from './config.js';
import { Engine } from './engine.js';
import { log } from './log.js';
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
  const engine = await Engine.open(config);
  const port = config.port || (await freePort(config.host));
  const app = await createServer(engine, port);
  await engine.start();
  await app.listen(port, config.host);
  const bootMs = Math.round(performance.now());
  log.info('engine.ready', { port, bootMs, database: config.database.kind });
  // The one line on stdout: the shell reads it to find the engine and open the UI.
  process.stdout.write(
    `${JSON.stringify({ event: 'ready', port, url: `http://127.0.0.1:${port}/?token=${config.token}` })}\n`,
  );

  const shutdown = async (signal: string) => {
    log.info('engine.stopping', { signal });
    await app.close();
    await engine.stop();
    process.exit(0);
  };
  const onSignal = (signal: string) =>
    shutdown(signal).catch((error: unknown) => {
      log.error('engine.stop_failed', error);
      process.exit(1);
    });
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  const { parentPid } = config;
  if (parentPid) {
    const watch = setInterval(() => {
      if (isRunning(parentPid)) return;
      clearInterval(watch);
      onSignal('parent-exit');
    }, PARENT_CHECK_MS);
  }
}

main().catch((error: unknown) => {
  log.error('engine.failed', error);
  process.exit(1);
});
