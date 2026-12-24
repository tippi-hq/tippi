// Lays out what the Windows app runs from: the program, Node, the engine, the web UI and the roles.
// Usage: node scripts/stage.mjs <out-dir>, after `pnpm build` and building the program (see
// .github/workflows/windows-app.yml).
import { execFileSync } from 'node:child_process';
import { cp, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

if (!process.argv[2]) throw new Error('usage: node scripts/stage.mjs <out-dir>');
const out = resolve(process.argv[2]);
const windows = resolve(import.meta.dirname, '..');

const engine = resolve(windows, '../engine/scripts/stage.mjs');
execFileSync(process.execPath, [engine, out], { stdio: 'inherit' });
const program = join(windows, 'src/bin/Release/net472');
for (const file of await readdir(program)) {
  // WebView2 also comes with descriptions for editors, and a control for another kind of window.
  if (/\.(xml|pdb)$/.test(file) || file === 'Microsoft.Web.WebView2.Wpf.dll') continue;
  if (file === 'runtimes') continue;
  await cp(join(program, file), join(out, file), { recursive: true });
}
// Beside Node, so an engine that updates itself brings the sandbox it needs.
for (const file of ['tippi-sandbox.exe', 'tippi-sandbox.exe.config']) {
  await cp(join(windows, 'sandbox/bin/Release/net472', file), join(out, 'engine', file));
}
const loader = 'runtimes/win-x64/native/WebView2Loader.dll';
await cp(join(program, loader), join(out, loader));
await cp(join(windows, 'build/icon/tippi.png'), join(out, 'tippi.png'));
