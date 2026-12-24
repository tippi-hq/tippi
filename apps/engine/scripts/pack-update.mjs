// Packs a Windows or Linux release for the update feed. What it writes is not signed yet.
// Usage: node scripts/pack-update.mjs <shell.json> <stage> <app-file> <out-dir>
//   shell.json  from release-shell.mjs
//   stage       the folder stage.mjs made
//   app-file    the app itself: an AppImage, or a Velopack package
//   URGENT      why the build can't wait for the user, if it can't
//   PACK_LEVEL  how hard to compress, 1 to 19 (default 19: small, and slow to make)
// Makes <out-dir>/payload.json, the manifest to sign, and the files it names beside it.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { constants, createZstdCompress } from 'node:zlib';

const [shellFile, stage, appFile, out] = process.argv.slice(2);
if (!out) throw new Error('usage: pack-update.mjs <shell.json> <stage> <app-file> <out-dir>');
const { system, shell, app, urgent } = JSON.parse(await readFile(shellFile, 'utf8'));
const { build, version } = JSON.parse(await readFile(join(stage, 'build.json'), 'utf8'));
const reason = process.env.URGENT;

await rm(out, { recursive: true, force: true });
const engine = `stable/${system}/engines/${build}.tar.zst`;
await mkdir(dirname(join(out, engine)), { recursive: true });
// Windows' own tar: Git's takes the C: of a path for a remote machine.
const tar =
  process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
const files = ['build.json', 'engine', 'web', 'roles'];
const packing = spawn(tar, ['-cf', '-', '-C', stage, ...files], {
  stdio: ['ignore', 'pipe', 'inherit'],
});
const ended = once(packing, 'close');
const params = {
  [constants.ZSTD_c_compressionLevel]: Number(process.env.PACK_LEVEL ?? 19),
  // As far back as a decompressor looks without being told to.
  [constants.ZSTD_c_windowLog]: 27,
};
await pipeline(
  packing.stdout,
  createZstdCompress({ params }),
  createWriteStream(join(out, engine)),
);
const [code] = await ended;
if (code !== 0) throw new Error(`tar ended with ${code}`);

const manifest = {
  system,
  build,
  version,
  notesUrl: `https://github.com/tippi-hq/tippi/releases/tag/v${version}`,
  shell,
  engine: await describe(engine),
  app: app ?? (await addApp()),
  // They carry forward, so an app that skipped one still installs on its own.
  urgent: [...urgent, ...(reason ? [{ build, reason }] : [])].slice(-50),
};
await writeFile(join(out, 'payload.json'), JSON.stringify(manifest));
console.log(`Packed build ${build} for ${system}, with ${app ? 'the last app' : 'a new app'}`);

async function addApp() {
  const path = `stable/${system}/apps/tippi-${build}${extname(appFile)}`;
  await cp(appFile, join(out, path));
  return describe(path);
}

async function describe(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(join(out, path)), hash);
  return { path, sha256: hash.digest('hex'), size: (await stat(join(out, path))).size };
}
