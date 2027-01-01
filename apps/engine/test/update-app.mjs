// Updates an installed Windows or Linux app from a feed on this computer, as a user would see it:
// a new engine, one that doesn't start, a new app, and one that doesn't work.
// Usage: node test/update-app.mjs <system> <stage> <app> <broken-app> -- <command to start tippi>
//   The installed app is build 1, and `stage` and `app` are build 4. Both were made to trust
//   PUBLIC_KEY, and to update from UPDATES_URL. SIGNING_KEY is the private half (see
//   update-key.mjs). Leaves tippi running.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { removeFolder } from './run-folder.ts';

const [system, stage, app, brokenApp, , ...start] = process.argv.slice(2);
const root = resolve(import.meta.dirname, '../../..');
const work = await mkdtemp(join(tmpdir(), 'tippi-update-'));
process.once('exit', () => removeFolder(work));
const port = 38_211;
const token = randomBytes(32).toString('hex');
let live = '';

createServer((request, response) => {
  const file = join(live, new URL(request.url ?? '/', 'http://feed').pathname);
  if (!existsSync(file)) return response.writeHead(404).end();
  createReadStream(file).pipe(response);
}).listen(Number(new URL(process.env.UPDATES_URL).port), '127.0.0.1');

/** Puts a release on the feed. `shell` is the build of the app it needs. */
async function release(build, shell, appFile, change = async () => {}) {
  const folder = join(work, String(build));
  const files = join(work, 'stage');
  await rm(files, { recursive: true, force: true });
  await cp(stage, files, { recursive: true, verbatimSymlinks: true });
  const about = { build, version: `0.0.${build}`, minShellBuild: shell };
  await writeFile(join(files, 'build.json'), JSON.stringify(about));
  await change(files);
  const last = { system, shell: { build: shell, hash: 'test' }, urgent: [] };
  // Any app will do where this one isn't updated.
  await writeFile(join(work, 'shell.json'), JSON.stringify(last));
  const node = (script, ...args) =>
    execFileSync(process.execPath, [join(root, script), ...args], {
      encoding: 'utf8',
      env: { ...process.env, PACK_LEVEL: '1' },
    });
  node('apps/engine/scripts/pack-update.mjs', join(work, 'shell.json'), files, appFile, folder);
  const payload = await readFile(join(folder, 'payload.json'), 'utf8');
  const signature = node('apps/macos/scripts/sign-update.mjs', join(folder, 'payload.json'));
  await writeFile(
    join(folder, 'stable', system, 'latest.json'),
    JSON.stringify({ payload, signature }),
  );
  live = folder;
}

async function ask(path, method = 'GET') {
  const answer = await fetch(`http://127.0.0.1:${port}/v1/updates${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
  });
  if (!answer.ok) throw new Error(`${path} answered ${answer.status}`);
  return method === 'GET' ? answer.json() : undefined;
}

/** The engine goes away while it is replaced, so no answer is as good as not yet. */
async function until(what, done) {
  const deadline = Date.now() + 180_000;
  let last;
  while (Date.now() < deadline) {
    last = await ask('').catch(() => last);
    if (last && done(last)) {
      console.log(`ok: ${what}`);
      return;
    }
    await sleep(500);
  }
  throw new Error(`Never happened: ${what}. Last: ${JSON.stringify(last)}`);
}

const ready =
  (build) =>
  ({ state }) =>
    state.kind === 'ready' && state.update.build === build;
const rolledBack = (build, to) => (status) =>
  status.build === to && status.state.kind === 'rolled-back' && status.state.build === build;

async function install(build) {
  await ask('/check', 'POST');
  await until(`build ${build} is ready`, ready(build));
  await ask('/install', 'POST');
}

const env = { ...process.env, TIPPI_PORT: String(port), TIPPI_TOKEN: token };
spawn(start[0], start.slice(1), { env, detached: true, stdio: 'ignore' }).unref();
await until('the installed app runs', (status) => status.build === 1 && status.enabled);

await release(2, 1, brokenApp);
await install(2);
await until('it runs the new engine', (status) => status.build === 2);

await release(3, 1, brokenApp, (files) =>
  writeFile(join(files, 'engine/app/dist/main.js'), 'process.exit(1);'),
);
await install(3);
await until('it goes back from an engine that doesn’t start', rolledBack(3, 2));

await release(4, 4, app);
await install(4);
await until('it runs the new app', (status) => status.build === 4);

await release(5, 5, brokenApp);
await install(5);
await until('it stays on its app when the new one doesn’t work', rolledBack(5, 4));

process.exit(0);
