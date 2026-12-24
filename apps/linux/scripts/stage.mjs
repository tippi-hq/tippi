// Lays out what the Linux app runs from: this script, Node, the engine, the web UI and the roles.
// Usage: node scripts/stage.mjs <out-dir>, after `pnpm build`. The settings are those of the
// engine's stage.mjs.
import { execFileSync } from 'node:child_process';
import { cp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

if (!process.argv[2]) throw new Error('usage: node scripts/stage.mjs <out-dir>');
const out = resolve(process.argv[2]);
const linux = resolve(import.meta.dirname, '..');

const engine = resolve(linux, '../engine/scripts/stage.mjs');
execFileSync(process.execPath, [engine, out], { stdio: 'inherit' });
execFileSync('strip', ['--strip-unneeded', join(out, 'engine/node')]);

await cp(join(linux, 'dist/tippi.js'), join(out, 'tippi.js'));
await cp(join(linux, 'resources/setup.sh'), join(out, 'setup.sh'));
await cp(join(linux, 'resources/icons'), join(out, 'icons'), { recursive: true });
// The icon is drawn from its SVG master, so no binaries live in the repo.
const icon = join(out, 'icons/dev.tippi.tippi');
execFileSync('rsvg-convert', ['-w', '256', '-o', `${icon}.png`, `${icon}.svg`]);
await rm(`${icon}.svg`);
