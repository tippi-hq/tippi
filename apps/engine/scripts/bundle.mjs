// Packs the built engine (dist/) for the app on this machine's system: one esbuild bundle per
// entry, plus the few packages that must stay files on disk, trimmed to that system. See AGENTS.md > Build & packaging.
// Usage: node scripts/bundle.mjs <out-dir>
import { existsSync, realpathSync } from 'node:fs';
import { cp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

if (!process.argv[2]) throw new Error('usage: node scripts/bundle.mjs <out-dir>');
const out = resolve(process.argv[2]);
const engine = resolve(import.meta.dirname, '..');

/** The native files for each system tippi ships on. */
const NATIVE = {
  darwin: {
    // The binding links @rpath/libonnxruntime.1.dylib; the versioned file is a second copy.
    onnxruntime: ['onnxruntime_binding.node', 'libonnxruntime.1.dylib'],
    sqliteVec: 'vec0.dylib',
  },
  linux: { onnxruntime: ['onnxruntime_binding.node', 'libonnxruntime.so.1'], sqliteVec: 'vec0.so' },
  win32: { onnxruntime: ['onnxruntime_binding.node', 'onnxruntime.dll'], sqliteVec: 'vec0.dll' },
}[process.platform];
if (!NATIVE) throw new Error(`tippi has no app for ${process.platform}`);

/**
 * Packages shipped as files, with the only files each needs at runtime: onnxruntime-node and
 * sqlite-vec carry native code, and codex-acp runs as its own process. `via` is the chain of
 * packages that depend on it, since pnpm lets a package see only its own dependencies.
 */
const SHIPPED = [
  {
    name: 'onnxruntime-node',
    via: ['@huggingface/transformers'],
    files: [
      'package.json',
      'dist/index.js',
      'dist/backend.js',
      'dist/binding.js',
      'dist/version.js',
      ...NATIVE.onnxruntime.map(
        (file) => `bin/napi-v6/${process.platform}/${process.arch}/${file}`,
      ),
    ],
  },
  {
    name: 'onnxruntime-common',
    via: ['@huggingface/transformers', 'onnxruntime-node'],
    files: ['package.json', 'dist/cjs', 'dist/esm'],
  },
  {
    name: `sqlite-vec-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`,
    via: ['sqlite-vec'],
    files: ['package.json', NATIVE.sqliteVec],
  },
  { name: '@agentclientprotocol/codex-acp', via: [], files: ['package.json', 'dist/index.js'] },
  // The browser driver, loaded on the first browser task. Its trace viewer, recorder, report and
  // CLI tools aren't used.
  {
    name: 'patchright-core',
    via: [],
    files: [
      'package.json',
      'index.js',
      'index.mjs',
      'browsers.json',
      'lib/bootstrap.js',
      'lib/coreBundle.js',
      'lib/utilsBundle.js',
      'lib/utilsBundle.js.LICENSE',
      'lib/serverRegistry.js',
      'lib/serverRegistry.js.LICENSE',
      'lib/package.js',
      'lib/entry',
      'lib/server',
    ],
  },
];

/** Loaded only when installed, and tippi never installs them. */
const OPTIONAL = [
  '@nestjs/microservices',
  '@nestjs/websockets',
  '@nestjs/platform-express',
  '@fastify/multipart',
  '@fastify/static',
  '@fastify/view',
  'class-transformer',
  'class-validator',
  'pg-native',
  'bufferutil',
  'utf-8-validate',
];

await rm(out, { recursive: true, force: true });
const { metafile } = await build({
  absWorkingDir: engine,
  entryPoints: ['dist/main.js', 'dist/cli-agents/claude-acp.js'],
  outdir: join(out, 'dist'),
  // One flat folder, so `new URL('./claude-acp.js', import.meta.url)` still finds the adapter.
  entryNames: '[name]',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  minify: true,
  keepNames: true,
  legalComments: 'none',
  metafile: true,
  external: [...SHIPPED.map((each) => each.name), ...OPTIONAL],
  // Bundled CommonJS calls require(), which ES modules don't have.
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  logLevel: 'warning',
});

const packages = new Set();
for (const input of Object.keys(metafile.inputs)) {
  const dir = packageDir(resolve(engine, input));
  if (dir) packages.add(dir);
}
for (const each of SHIPPED) {
  const dir = [...each.via, each.name].reduce((from, name) => locate(name, from), engine);
  for (const file of each.files) {
    await cp(join(dir, file), join(out, 'node_modules', each.name, file), {
      recursive: true,
      filter: (path) => !/\.(map|d\.[cm]?ts)$/.test(path),
    });
  }
  packages.add(dir);
}
await writeFile(join(out, 'THIRD_PARTY_LICENSES.txt'), await notices([...packages]));
// Says the bundle is ES modules, so Node looks no further up: inside the sandbox, reading a
// package.json above the engine's files is refused, and Node won't start the CLI adapter.
await writeFile(join(out, 'package.json'), '{ "type": "module" }\n');

/** The folder of package `name` as seen from `fromDir`, following Node's lookup. */
function locate(name, fromDir) {
  const paths = createRequire(join(fromDir, 'noop.js')).resolve.paths(name) ?? [];
  const found = paths
    .map((dir) => join(dir, name))
    .find((dir) => existsSync(join(dir, 'package.json')));
  if (!found) throw new Error(`${name} not found from ${fromDir}`);
  // pnpm links packages; their own dependencies sit beside the real folder.
  return realpathSync(found);
}

/** The package folder a bundled file came from, or undefined for our own code. */
function packageDir(file) {
  const match = /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(file);
  return match?.[1];
}

/** Every bundled or shipped package's licence and notice, which MIT and Apache-2.0 ask us to keep. */
async function notices(dirs) {
  const sections = [];
  for (const dir of dirs.sort()) {
    const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    const files = (await readdir(dir))
      .filter((file) => /^(licen[cs]e|copying|notice)/i.test(file))
      .map((file) => join(dir, file));
    // Notices of code a package vendors, as unpdf keeps PDF.js's and its decoders'.
    const vendored = join(dir, 'dist', 'licenses');
    if (existsSync(vendored)) {
      files.push(...(await readdir(vendored)).sort().map((file) => join(vendored, file)));
    }
    const texts = await Promise.all(files.map((file) => readFile(file, 'utf8')));
    const heading = `${manifest.name}@${manifest.version} (${manifest.license ?? 'see package'})`;
    sections.push([heading, ...texts.map((text) => text.trim())].join('\n\n'));
  }
  // A package installed twice, at the same version, is listed once.
  return `${[...new Set(sections)].join(`\n\n${'-'.repeat(72)}\n\n`)}\n`;
}
