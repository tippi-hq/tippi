// Says which app a release's engine needs, on Windows and Linux: the last released one, unless what
// the app is made of changed since. Then the app itself is updated too.
// Usage: node scripts/release-shell.mjs <system> <out.json> <path>...
//   system  as in the feed, such as linux-x64
//   path    what the app is made of: tracked files and folders, or any other file for its text
//   TIPPI_BUILD, TIPPI_UPDATES_URL  as for stage.mjs
// Prints the app's build, for TIPPI_MIN_SHELL_BUILD. pack-update.mjs reads the file.
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const [system, out, ...paths] = process.argv.slice(2);
const build = Number(process.env.TIPPI_BUILD);
if (!system || !out || !paths.length || !build) {
  throw new Error('usage: TIPPI_BUILD=<n> release-shell.mjs <system> <out.json> <path>...');
}

const hash = createHash('sha256');
for (const path of paths) {
  const tracked = execFileSync('git', ['ls-files', '-s', path], { encoding: 'utf8' });
  hash.update(tracked || readFileSync(path));
}
const previous = await lastRelease(system);
const made = hash.digest('hex');
const changed = previous?.shell.hash !== made || !previous.app;
const shell = { build: changed ? build : previous.shell.build, hash: made };
const app = changed ? undefined : previous.app;
// The Mac's too: a build's label is read once, so one that failed here would lose it.
const marked = [previous, await lastRelease(undefined)].flatMap((each) => each?.urgent ?? []);
const urgent = [...new Map(marked.map((each) => [each.build, each])).values()]
  .filter((each) => each.build < build)
  .sort((one, other) => one.build - other.build);
writeFileSync(out, JSON.stringify({ system, shell, app, urgent }));
console.log(shell.build);

/** The feed's newest release for a system. What it says is signed again, so it has to be ours. */
async function lastRelease(of) {
  const base = process.env.TIPPI_UPDATES_URL;
  if (!base) return undefined;
  const folder = of ? `stable/${of}` : 'stable';
  const answer = await fetch(`${base.replace(/\/$/, '')}/${folder}/latest.json`);
  // Only a feed with nothing in it yet starts afresh. Any other failure stops the release.
  if (answer.status === 404) return undefined;
  if (!answer.ok) throw new Error(`The update feed answered ${answer.status}`);
  const { payload, signature } = await answer.json();
  const source = readFileSync(resolve(import.meta.dirname, '../src/updates/feed.ts'), 'utf8');
  const trusted = /UPDATE_KEY = '(.+)'/.exec(source)?.[1] ?? '';
  const key = createPublicKey({
    key: Buffer.concat([
      Buffer.from('302a300506032b6570032100', 'hex'),
      Buffer.from(trusted, 'base64'),
    ]),
    format: 'der',
    type: 'spki',
  });
  if (!verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))) {
    throw new Error('The update feed is not signed by tippi');
  }
  const manifest = JSON.parse(payload);
  if (manifest.system !== of) throw new Error('The update feed is for another system');
  return manifest;
}
