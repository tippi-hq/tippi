// Writes the licences of the system libraries the AppImage carries, and where their source is.
// Fails on a library that resources/licences.txt doesn't list.
// Usage: node scripts/notices.mjs <bundled> <out-dir>. `bundled` lists the files copied from this
// system, one path a line.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const [bundled, out] = process.argv.slice(2);
if (!bundled || !out) throw new Error('usage: node scripts/notices.mjs <bundled> <out-dir>');
const linux = resolve(import.meta.dirname, '..');

const allowed = new Map(
  lines(readFileSync(join(linux, 'resources/licences.txt'), 'utf8'))
    .filter((line) => !line.startsWith('#'))
    .map((line) => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)]),
);

/** Each source package, with its version and one of its packages here. */
const sources = new Map();
for (const file of new Set(
  lines(readFileSync(bundled, 'utf8')).map((path) => realpathSync(path)),
)) {
  const [name, version, owner] = packageOf(file);
  sources.set(name, { version, owner });
}
const unknown = [...sources.keys()].filter((name) => !allowed.has(name));
if (unknown.length > 0) {
  throw new Error(`Not in resources/licences.txt: ${unknown.sort().join(', ')}`);
}

mkdirSync(out, { recursive: true });
const table = [...sources].sort().map(([name, { version, owner }]) => {
  copyFileSync(`/usr/share/doc/${owner}/copyright`, join(out, `${name}.txt`));
  return `${name} ${version}\n  ${allowed.get(name)}\n  https://launchpad.net/ubuntu/+source/${name}/${version}`;
});
// The full texts the notices above refer to.
for (const licence of [
  'Apache-2.0',
  'GPL-2',
  'GPL-3',
  'LGPL-2',
  'LGPL-2.1',
  'LGPL-3',
  'MPL-1.1',
  'MPL-2.0',
]) {
  copyFileSync(`/usr/share/common-licenses/${licence}`, join(out, licence));
}
// How the libraries were changed and put together, which their licences ask for.
for (const file of ['scripts/appimage.sh', 'resources/no-gpl.c', 'resources/webkit-bwrap']) {
  copyFileSync(join(linux, file), join(out, basename(file)));
}
writeFileSync(
  join(out, 'README.txt'),
  `tippi is under the Apache License 2.0. This AppImage also carries the system libraries below,
built by Ubuntu. Each one's notices are in <name>.txt beside this file, and its source is at the
link under its name.

They are unchanged, except that debugging symbols were taken out, each finds the others by a
relative path, and WebKit starts its helper programs from inside the AppImage. appimage.sh here
does all of it. no-gpl.c replaces the GPL libraries that some of them link.

You may replace any of them with your own build:
  ./tippi.AppImage --appimage-extract
  replace the library in squashfs-root/usr/lib
  squashfs-root/AppRun

The AppImage starts with the runtime from https://github.com/AppImage/type2-runtime (MIT), which
contains libfuse (LGPL-2.1), squashfuse (BSD-2-Clause), zstd (BSD-3-Clause), zlib, mimalloc
(MIT) and musl (MIT). Its source and build scripts are there, at the release appimage.sh names.

${table.join('\n\n')}
`,
);
console.log(`Notices for ${sources.size} system packages`);

function lines(text) {
  return text.split('\n').filter(Boolean);
}

/** The source package a file came from, its version, and its package here. */
function packageOf(file) {
  // Some packages still name files by /lib, which is now /usr/lib.
  for (const path of [file, file.replace(/^\/usr/, '')]) {
    let found;
    try {
      found = execFileSync('dpkg', ['-S', path], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      continue;
    }
    const owner = lines(found)
      .find((line) => !/^(local )?diversion /.test(line))
      ?.split(/[:,]/)[0];
    if (!owner) continue;
    const about = execFileSync(
      'dpkg-query',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: dpkg-query's own placeholders.
      ['-W', '-f', '${source:Package} ${source:Version}\n', owner],
      { encoding: 'utf8' },
    );
    return [...lines(about)[0].split(' '), owner];
  }
  throw new Error(`No package has ${file}`);
}
