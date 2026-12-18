import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { UpdateLine, UpdateManifest, UpdateStatus } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import { systemClock } from '../clock.js';
import { openDatabase } from '../db/database.js';
import { EngineEvents } from '../events.js';
import { StepGate } from '../tasks/step-gate.js';
import { EngineFolders, FAILED_MARKER } from './feed.js';
import { Updater } from './updater.js';

const FEED = 'https://updates.test/';
const keys = generateKeyPairSync('ed25519');

/** An engine archive as CI makes it: build.json beside engine/, web/ and roles/. */
async function archive(build: number): Promise<Buffer> {
  const dir = mkdtempSync(join(tmpdir(), 'tippi-archive-'));
  await mkdir(join(dir, 'engine'));
  await writeFile(join(dir, 'engine', 'main.js'), `// build ${build}`);
  await writeFile(
    join(dir, 'build.json'),
    JSON.stringify({ build, version: `0.1.${build}`, minShellBuild: 1 }),
  );
  const file = join(dir, 'engine.tar.xz');
  await promisify(execFile)('/usr/bin/tar', ['-cJf', file, '-C', dir, 'build.json', 'engine']);
  return readFile(file);
}

function signed(manifest: UpdateManifest, key: KeyObject = keys.privateKey) {
  const payload = JSON.stringify(manifest);
  return { payload, signature: sign(null, Buffer.from(payload), key).toString('base64') };
}

interface Release {
  build: number;
  shellBuild?: number;
  urgent?: UpdateManifest['urgent'];
  key?: KeyObject;
  /** Serve a different archive than the manifest describes. */
  tampered?: boolean;
}

/** A feed with one release on it, served from memory. */
async function feed(release: Release): Promise<typeof fetch> {
  const body = await archive(release.build);
  const manifest: UpdateManifest = {
    build: release.build,
    version: `0.1.${release.build}`,
    notesUrl: `https://github.com/tippi-hq/tippi/releases/tag/v0.1.${release.build}`,
    shell: { build: release.shellBuild ?? 1 },
    engine: {
      path: `stable/engines/${release.build}.tar.xz`,
      sha256: createHash('sha256').update(body).digest('hex'),
      size: body.length,
    },
    urgent: release.urgent ?? [],
  };
  const files: Record<string, Buffer | object> = {
    'stable/latest.json': signed(manifest, release.key),
    [manifest.engine.path]: release.tampered
      ? Buffer.concat([body.subarray(1), Buffer.from('x')])
      : body,
  };
  return async (input) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname.slice(1);
    const file = files[path];
    if (!file) return new Response('missing', { status: 404 });
    return Buffer.isBuffer(file) ? new Response(new Uint8Array(file)) : Response.json(file);
  };
}

async function setup(
  running: { build: number; shellBuild?: number; home?: string },
  release: Release,
) {
  const home = running.home ?? mkdtempSync(join(tmpdir(), 'tippi-updates-'));
  const db = await openDatabase({ kind: 'sqlite', path: join(home, 'engine.db') });
  const gate = new StepGate();
  const lines: UpdateLine[] = [];
  const folders = new EngineFolders(join(home, 'engines'));
  const updater = new Updater({
    db,
    clock: systemClock,
    events: new EngineEvents(),
    tenantId: 'T1',
    release: {
      version: `0.1.${running.build}`,
      build: running.build,
      shellBuild: running.shellBuild ?? 1,
    },
    feedUrl: FEED,
    folders,
    key: keys.publicKey,
    fetch: await feed(release),
    gate,
  });
  const actions = () => lines.flatMap((line) => (line.event === 'update' ? [line.action] : []));
  const close = async () => {
    updater.stop();
    await db.close();
  };
  return { home, updater, gate, lines, actions, folders, close };
}

async function until(
  updater: Updater,
  done: (status: UpdateStatus) => boolean,
): Promise<UpdateStatus> {
  for (let tries = 0; tries < 200; tries++) {
    const status = await updater.status();
    if (done(status)) return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`gave up waiting; last state ${(await updater.status()).state.kind}`);
}

const is = (kind: UpdateStatus['state']['kind']) => (status: UpdateStatus) =>
  status.state.kind === kind;

describe('engine updates', () => {
  it('downloads and verifies a new engine, then waits for the go-ahead in ask-first mode', async () => {
    const { updater, actions, folders, lines, close } = await setup({ build: 10 }, { build: 11 });
    await updater.start((line) => lines.push(line));

    const status = await until(updater, is('ready'));
    expect(status.state).toMatchObject({ update: { build: 11, restart: false, forced: null } });
    expect(await folders.list()).toEqual([{ build: 11, failed: false }]);
    expect(actions()).toEqual([]);
    // The menu bar offers it, since it waits for the user.
    expect(lines.at(-1)).toMatchObject({ event: 'update-ready', update: { build: 11 } });

    await updater.install();
    await until(updater, is('installing'));
    expect(actions()).toEqual(['restart-engine']);
    await close();
  });

  it('installs on its own in automatic mode, once no agent is mid-step', async () => {
    const { updater, gate, actions, lines, close } = await setup({ build: 10 }, { build: 11 });
    await updater.setInstall('auto');
    let finishStep = () => {};
    const step = gate.pass(
      new AbortController().signal,
      () => new Promise<void>((done) => (finishStep = done)),
    );

    await updater.start((line) => lines.push(line));
    const waiting = await until(updater, is('waiting'));
    expect(waiting.state).toMatchObject({ busy: 1 });
    expect(actions()).toEqual([]);

    finishStep();
    await step;
    await until(updater, is('installing'));
    expect(actions()).toEqual(['restart-engine']);
    await close();
  });

  it('refuses a feed the update key did not sign', async () => {
    const forged = generateKeyPairSync('ed25519').privateKey;
    const { updater, lines, folders, close } = await setup(
      { build: 10 },
      { build: 11, key: forged },
    );
    await updater.start((line) => lines.push(line));
    await until(updater, is('check-failed'));
    expect(await folders.list()).toEqual([]);
    await close();
  });

  it('refuses an engine download that does not match the manifest', async () => {
    const { updater, lines, home, close } = await setup(
      { build: 10 },
      { build: 11, tampered: true },
    );
    await updater.start((line) => lines.push(line));
    await until(updater, is('download-failed'));
    expect(await readdir(join(home, 'engines'))).toEqual([]);
    await close();
  });

  it('stays put when it is up to date', async () => {
    const { updater, lines, close } = await setup({ build: 11 }, { build: 11 });
    await updater.start((line) => lines.push(line));
    const status = await until(updater, (each) => each.checkedAt !== null);
    expect(status.state.kind).toBe('idle');
    await close();
  });
});

describe('updates that do not wait for the user', () => {
  it('installs a build more than 30 behind even in ask-first mode, and says why afterwards', async () => {
    const old = await setup({ build: 10 }, { build: 41 });
    await old.updater.start((line) => old.lines.push(line));
    const installing = await until(old.updater, is('installing'));
    expect(installing.state).toMatchObject({ update: { forced: { kind: 'behind', builds: 31 } } });
    await old.close();

    // The app restarts on the new engine, with the same data.
    const updated = await setup({ build: 41, home: old.home }, { build: 41 });
    await updated.updater.start((line) => updated.lines.push(line));
    expect((await updated.updater.status()).updated).toMatchObject({
      from: 10,
      to: 41,
      forced: { kind: 'behind', builds: 31 },
    });
    await updated.updater.dismiss();
    expect((await updated.updater.status()).updated).toBeNull();
    await updated.close();
  });

  it('installs an urgent build even in ask-first mode', async () => {
    const urgent = [{ build: 11, reason: 'fixes connector sign-in' }];
    const { updater, lines, close } = await setup({ build: 10 }, { build: 12, urgent });
    await updater.start((line) => lines.push(line));
    const status = await until(updater, is('installing'));
    expect(status.state).toMatchObject({
      update: { forced: { kind: 'urgent', reason: 'fixes connector sign-in' } },
    });
    await close();
  });

  it('ignores an urgent build that is already installed', async () => {
    const urgent = [{ build: 9, reason: 'old' }];
    const { updater, lines, close } = await setup({ build: 10 }, { build: 11, urgent });
    await updater.start((line) => lines.push(line));
    const status = await until(updater, is('ready'));
    expect(status.state).toMatchObject({ update: { forced: null } });
    await close();
  });
});

describe('app updates', () => {
  it('asks Sparkle for the app, and restarts tippi once the user says go', async () => {
    const { updater, lines, actions, close } = await setup(
      { build: 10, shellBuild: 10 },
      { build: 11, shellBuild: 11 },
    );
    await updater.start((line) => lines.push(line));
    await until(updater, () => actions().includes('check-app'));

    await updater.fromShell({ event: 'app-update', state: { kind: 'found', build: 11 } });
    const ready = await updater.status();
    expect(ready.state).toMatchObject({ kind: 'ready', update: { restart: true } });

    await updater.install();
    expect(actions()).toEqual(['check-app', 'download-app']);
    await updater.fromShell({ event: 'app-update', state: { kind: 'downloading', progress: 0.5 } });
    expect((await updater.status()).state).toMatchObject({ kind: 'downloading', progress: 0.5 });

    await updater.fromShell({ event: 'app-update', state: { kind: 'ready' } });
    await until(updater, is('installing'));
    expect(actions()).toEqual(['check-app', 'download-app', 'install-app']);
    await close();
  });

  it('lets agents carry on when Sparkle fails to install the app', async () => {
    const { updater, gate, lines, actions, close } = await setup(
      { build: 10, shellBuild: 10 },
      { build: 11, shellBuild: 11 },
    );
    await updater.start((line) => lines.push(line));
    await until(updater, () => actions().includes('check-app'));
    await updater.fromShell({ event: 'app-update', state: { kind: 'found', build: 11 } });
    await updater.install();
    await updater.fromShell({ event: 'app-update', state: { kind: 'ready' } });
    await until(updater, is('installing'));

    await updater.fromShell({ event: 'app-update', state: { kind: 'failed' } });
    expect((await updater.status()).state.kind).toBe('download-failed');
    expect(await gate.pass(new AbortController().signal, async () => 'ran')).toBe('ran');
    await close();
  });

  it('downloads the app in automatic mode and leaves the install for the next quit', async () => {
    const { updater, lines, actions, close } = await setup(
      { build: 10, shellBuild: 10 },
      { build: 11, shellBuild: 11 },
    );
    await updater.setInstall('auto');
    await updater.start((line) => lines.push(line));
    await until(updater, () => actions().includes('check-app'));
    await updater.fromShell({ event: 'app-update', state: { kind: 'found', build: 11 } });
    await updater.fromShell({ event: 'app-update', state: { kind: 'ready' } });
    expect((await updater.status()).state).toMatchObject({
      kind: 'ready',
      update: { restart: true },
    });
    expect(actions()).toEqual(['check-app', 'download-app']);
    await close();
  });

  it('menu bar Install goes ahead like the in-app button', async () => {
    const { updater, lines, actions, close } = await setup({ build: 10 }, { build: 11 });
    await updater.start((line) => lines.push(line));
    await until(updater, is('ready'));
    await updater.fromShell({ event: 'install-update' });
    await until(updater, is('installing'));
    expect(actions()).toEqual(['restart-engine']);
    await close();
  });
});

describe('rolling back', () => {
  it('reports a build the app could not start, and downloads it again on Try again', async () => {
    const { updater, lines, folders, home, close } = await setup({ build: 10 }, { build: 11 });
    await mkdir(join(home, 'engines', '11'), { recursive: true });
    await writeFile(join(home, 'engines', '11', FAILED_MARKER), '');

    await updater.start((line) => lines.push(line));
    // The check at launch finds the same build: it doesn't try it again by itself.
    const checked = await until(
      updater,
      (status) => status.checkedAt !== null && status.state.kind !== 'checking',
    );
    expect(checked.state).toEqual({ kind: 'rolled-back', build: 11 });

    await updater.check(true);
    await until(updater, is('ready'));
    expect(await folders.list()).toEqual([{ build: 11, failed: false }]);
    await close();
  });

  it('keeps one older engine to go back to and removes the rest', async () => {
    const { updater, lines, home, close } = await setup({ build: 12 }, { build: 12 });
    for (const build of ['9', '10', '11', '13.partial'])
      await mkdir(join(home, 'engines', build), { recursive: true });
    await updater.start((line) => lines.push(line));
    expect((await readdir(join(home, 'engines'))).sort()).toEqual(['11']);
    await close();
  });
});
