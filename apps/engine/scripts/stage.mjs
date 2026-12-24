// Lays out what every Windows and Linux app carries: Node, the engine, the web UI, the roles and
// build.json, as a downloaded engine build has them.
// Usage: node scripts/stage.mjs <out-dir>, after `pnpm build`. Replaces the folder.
//   TIPPI_NODE             Node binary to ship (default: the one running this)
//   TIPPI_BUILD            the release's build number (default 0: not a release)
//   TIPPI_MIN_SHELL_BUILD  the oldest app this build's engine runs in (default TIPPI_BUILD)
//   TIPPI_UPDATES_URL      the update feed's base URL (default none: the app doesn't update)
import { execFileSync } from 'node:child_process';
import { access, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

if (!process.argv[2]) throw new Error('usage: node scripts/stage.mjs <out-dir>');
const out = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, '../../..');

await rm(out, { recursive: true, force: true });
await mkdir(join(out, 'engine'), { recursive: true });
execFileSync(process.execPath, [join(import.meta.dirname, 'bundle.mjs'), join(out, 'engine/app')], {
  stdio: 'inherit',
});
const node = process.env.TIPPI_NODE ?? process.execPath;
await cp(node, join(out, 'engine', basename(node)));

await cp(join(root, 'apps/web/.output/public'), join(out, 'web'), { recursive: true });
for (const role of await readdir(join(root, 'roles'), { withFileTypes: true })) {
  if (!role.isDirectory()) continue;
  await cp(join(root, 'roles', role.name), join(out, 'roles', role.name), { recursive: true });
  await access(join(out, 'roles', role.name, 'role.md'));
}

const { version } = JSON.parse(await readFile(join(root, 'apps/engine/package.json'), 'utf8'));
const build = Number(process.env.TIPPI_BUILD ?? 0);
const minShellBuild = Number(process.env.TIPPI_MIN_SHELL_BUILD ?? build);
const updatesUrl = process.env.TIPPI_UPDATES_URL || undefined;
await writeFile(
  join(out, 'build.json'),
  `${JSON.stringify({ build, version, minShellBuild, updatesUrl })}\n`,
);
