import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StepUpdate } from '../src/agents/steps.js';
import { CliAgentError } from '../src/cli-agents/acp-agent.js';
import { runAcpPrompt } from '../src/cli-agents/acp-run.js';
import {
  CODEX_BUILDS,
  CODEX_VERSION,
  CodexInstall,
  type CodexRelease,
  codexRelease,
  type DownloadProgress,
} from '../src/cli-agents/codex-install.js';
import { unsandboxed } from './sandbox-harness.js';

const run = promisify(execFile);

/** A Codex on PATH that reports `version`, as the user's own install would. */
async function userCodex(version: string): Promise<string> {
  const bin = await mkdtemp(join(tmpdir(), 'tippi-bin-'));
  const codex = join(bin, 'codex');
  await writeFile(codex, `#!/bin/sh\necho "codex-cli ${version}"\n`);
  await chmod(codex, 0o755);
  return bin;
}

/** An npm-style tarball holding a codex binary, and a release that pins it. */
async function tarball(): Promise<{ bytes: Buffer; release: CodexRelease }> {
  const root = await mkdtemp(join(tmpdir(), 'tippi-tgz-'));
  const bin = join(root, 'package', 'vendor', 'here', 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'codex'), '#!/bin/sh\necho downloaded\n');
  await chmod(join(bin, 'codex'), 0o755);
  await run('tar', ['-czf', join(root, 'codex.tgz'), '-C', root, 'package']);
  const bytes = await readFile(join(root, 'codex.tgz'));
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  return {
    bytes,
    release: {
      version: '9.9.9',
      url: 'https://registry.test/codex.tgz',
      integrity,
      binary: ['vendor', 'here', 'bin', 'codex'],
    },
  };
}

function serve(bytes: Buffer): { fetch: typeof fetch; calls: () => number } {
  let calls = 0;
  const fake = async () => {
    calls++;
    return new Response(new Uint8Array(bytes), {
      headers: { 'content-length': String(bytes.length) },
    });
  };
  return { fetch: fake as typeof fetch, calls: () => calls };
}

describe('Codex CLI install', () => {
  let originalPath: string | undefined;
  let dir: string;

  beforeEach(async () => {
    originalPath = process.env.PATH;
    dir = await mkdtemp(join(tmpdir(), 'tippi-codex-'));
  });

  afterEach(() => {
    process.env.PATH = originalPath;
  });

  // Codex is stood in for by a script here, which Windows can't start.
  it.skipIf(process.platform === 'win32')(
    "uses the user's own Codex when it is new enough",
    async () => {
      process.env.PATH = [await userCodex('99.0.0'), originalPath].join(delimiter);
      const { bytes, release } = await tarball();
      const server = serve(bytes);
      const install = new CodexInstall(dir, release, server.fetch);

      expect(await install.status()).toEqual({ state: 'ready' });
      expect(await install.path()).toMatch(/tippi-bin-.*\/codex$/);
      expect(server.calls()).toBe(0);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'downloads the pinned Codex once, with progress, when the user’s is too old',
    async () => {
      process.env.PATH = [await userCodex('0.1.0'), originalPath].join(delimiter);
      const { bytes, release } = await tarball();
      const server = serve(bytes);
      await mkdir(join(dir, '1.0.0'));
      const install = new CodexInstall(dir, release, server.fetch);
      expect(await install.status()).toEqual({ state: 'missing' });

      expect(await install.prepare()).toEqual({
        state: 'downloading',
        receivedBytes: 0,
        totalBytes: null,
      });
      const progress: DownloadProgress[] = [];
      const [path, again] = await Promise.all([
        install.path((each) => progress.push(each)),
        install.path(),
      ]);

      expect(path).toBe(join(dir, '9.9.9', 'vendor', 'here', 'bin', 'codex'));
      expect(again).toBe(path);
      const { stdout } = await run(path);
      expect(stdout.trim()).toBe('downloaded');
      expect(progress.at(-1)).toEqual({ receivedBytes: bytes.length, totalBytes: bytes.length });
      expect(await install.status()).toEqual({ state: 'ready' });
      expect(await install.path()).toBe(path);
      expect(server.calls()).toBe(1);
      // The version an older engine pinned is gone, and so is the download's work folder.
      expect(await readdir(dir)).toEqual(['9.9.9']);
    },
  );

  it('refuses a download whose hash does not match the pin', async () => {
    process.env.PATH = [await userCodex('0.1.0'), originalPath].join(delimiter);
    const { bytes, release } = await tarball();
    const install = new CodexInstall(
      dir,
      { ...release, integrity: `sha512-${createHash('sha512').update('other').digest('base64')}` },
      serve(bytes).fetch,
    );

    await expect(install.path()).rejects.toThrow('damaged');
    expect(await install.status()).toMatchObject({ state: 'failed' });
    expect(await readdir(dir)).toEqual([]);
  });

  it('fails clearly when offline, and a retry can still succeed', async () => {
    process.env.PATH = [await userCodex('0.1.0'), originalPath].join(delimiter);
    const { bytes, release } = await tarball();
    let online = false;
    const fetchWhenOnline = (async (...args: Parameters<typeof fetch>) => {
      if (!online) throw new TypeError('fetch failed');
      return serve(bytes).fetch(...args);
    }) as typeof fetch;
    const install = new CodexInstall(dir, release, fetchWhenOnline);

    await expect(install.path()).rejects.toThrow(
      'Couldn’t download Codex: check your internet connection and try again',
    );
    expect(await install.status()).toEqual({
      state: 'failed',
      error: 'Couldn’t download Codex: check your internet connection and try again',
    });

    online = true;
    await install.path();
    expect(await install.status()).toEqual({ state: 'ready' });
  });

  it('shows the download as a step of the task, and stops it clearly when offline', async () => {
    process.env.PATH = [await userCodex('0.1.0'), originalPath].join(delimiter);
    const { release } = await tarball();
    const offline = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const steps: StepUpdate[] = [];

    const reply = runAcpPrompt({
      kind: 'codex',
      modelId: 'default',
      cwd: tmpdir(),
      root: tmpdir(),
      prompt: [{ type: 'text', text: 'Fix the build' }],
      sandbox: unsandboxed,
      ownTools: true,
      mcpServers: [],
      codex: new CodexInstall(dir, release, offline),
      signal: new AbortController().signal,
      onText: () => undefined,
      onStep: (step) => steps.push(step),
    });

    await expect(reply).rejects.toThrow(CliAgentError);
    await expect(reply).rejects.toThrow('check your internet connection');
    expect(steps.map((each) => each.type === 'tool' && [each.label, each.state])).toEqual([
      ['Downloading Codex', 'failed'],
    ]);
  });

  it.each(Object.keys(CODEX_BUILDS))(
    'pins the %s build in pnpm-lock.yaml, which codex-acp depends on',
    async (system) => {
      const lock = await readFile(new URL('../../../pnpm-lock.yaml', import.meta.url), 'utf8');
      const entry = new RegExp(
        `'@openai/codex@${CODEX_VERSION}-${system}':\\n\\s+resolution: \\{integrity: (\\S+)\\}`,
      ).exec(lock);
      expect(entry?.[1]).toBe(codexRelease(system)?.integrity);
    },
  );

  it('says so where OpenAI has no build, and still starts', async () => {
    const install = new CodexInstall(dir, codexRelease('plan9-mips'));
    process.env.PATH = '';
    expect(await install.status()).toEqual({ state: 'missing' });
    await expect(install.path()).rejects.toThrow('no build');
  });
});
