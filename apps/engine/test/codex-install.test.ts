import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StepUpdate } from '../src/agents/steps.js';
import { CliAgentError } from '../src/cli-agents/acp-agent.js';
import { runAcpPrompt } from '../src/cli-agents/acp-run.js';
import { CodexInstall } from '../src/cli-agents/codex-install.js';
import { offlineCodex } from './codex-harness.js';
import { unsandboxed } from './sandbox-harness.js';

const OFFLINE = 'Couldn’t install Codex. Check your internet connection and try again.';

/** Stands in for OpenAI's installer: notes how it was run, then adds the version it was asked for. */
const INSTALLER = `#!/bin/sh
echo "$CODEX_RELEASE $CODEX_NON_INTERACTIVE" >> "$HOME/runs"
echo "$PATH" > "$HOME/path"
mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\\necho "codex-cli %s"\\n' "$CODEX_RELEASE" > "$HOME/.local/bin/codex"
chmod +x "$HOME/.local/bin/codex"
`;

const serve = (script: string) => (async () => new Response(script)) as typeof fetch;

// Codex and its installer are stood in for by scripts, which Windows can't start.
describe.skipIf(process.platform === 'win32')('Codex CLI install', () => {
  const original = { PATH: process.env.PATH, HOME: process.env.HOME };
  let home: string;
  let installed: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'tippi-codex-'));
    installed = join(home, '.local', 'bin', 'codex');
    process.env.HOME = home;
    await userCodex('0.1.0');
  });

  afterEach(() => {
    Object.assign(process.env, original);
  });

  /** A Codex first on PATH that reports `version`, so a real one on this machine never counts. */
  async function userCodex(version: string): Promise<string> {
    const bin = await mkdtemp(join(tmpdir(), 'tippi-bin-'));
    const codex = join(bin, 'codex');
    await writeFile(codex, `#!/bin/sh\necho "codex-cli ${version}"\n`);
    await chmod(codex, 0o755);
    process.env.PATH = [bin, original.PATH].join(delimiter);
    return codex;
  }

  it("uses the user's own Codex when it is new enough", async () => {
    const own = await userCodex('99.0.0');
    const install = offlineCodex();
    expect(await install.status()).toEqual({ state: 'ready' });
    expect(await install.path()).toBe(own);
  });

  it('installs the version codex-acp is made for when the user’s is too old', async () => {
    const install = new CodexInstall({ fetchUrl: serve(INSTALLER) });
    expect(await install.status()).toEqual({ state: 'missing' });
    expect(await install.prepare()).toMatchObject({ state: 'downloading' });
    await vi.waitFor(async () => expect(await install.status()).toEqual({ state: 'ready' }));

    // The old one is still first on PATH.
    const onInstall = vi.fn();
    expect(await install.path(onInstall)).toBe(installed);
    expect(onInstall).not.toHaveBeenCalled();

    const lock = await readFile(new URL('../../../pnpm-lock.yaml', import.meta.url), 'utf8');
    const version = /'@openai\/codex@(\d+\.\d+\.\d+)':/.exec(lock)?.[1];
    expect(await readFile(join(home, 'runs'), 'utf8')).toBe(`${version} 1\n`);
  });

  it('hides an older Codex from the installer, which would edit the shell profile over it', async () => {
    await new CodexInstall({ fetchUrl: serve(INSTALLER) }).path();
    expect((await readFile(join(home, 'path'), 'utf8')).trim().split(delimiter)).toEqual([
      join(home, '.local', 'bin'),
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ]);
  });

  it('fails clearly when offline, and a retry can still succeed', async () => {
    let online = false;
    const fetchUrl = (async () => {
      if (!online) throw new TypeError('fetch failed');
      return new Response(INSTALLER);
    }) as typeof fetch;
    const install = new CodexInstall({ fetchUrl });

    await expect(install.path()).rejects.toThrow(OFFLINE);
    expect(await install.status()).toEqual({ state: 'failed', error: OFFLINE });

    online = true;
    expect(await install.path()).toBe(installed);
    expect(await install.status()).toEqual({ state: 'ready' });
  });

  it('fails when the installer leaves a Codex that is too old', async () => {
    const install = new CodexInstall({ fetchUrl: serve(INSTALLER.replace('%s', '0.2.0')) });
    await expect(install.path()).rejects.toThrow('Couldn’t install Codex');
  });

  it.each([
    ['its caller cancels', (cancel: AbortController) => cancel.abort()],
    ['tippi quits', (_: AbortController, install: CodexInstall) => install.close()],
  ])('stops the installer when %s, which is not a failure to report', async (_, stop) => {
    const install = new CodexInstall({
      fetchUrl: serve('#!/bin/sh\necho $$ > "$HOME/pid"\nsleep 60\n'),
    });
    const cancel = new AbortController();
    const result = expect(install.path(undefined, cancel.signal)).rejects.toThrow('aborted');
    await vi.waitFor(() => expect(existsSync(join(home, 'pid'))).toBe(true), { timeout: 5_000 });
    const pid = await vi.waitFor(async () => {
      const written = Number(await readFile(join(home, 'pid'), 'utf8'));
      expect(written).toBeGreaterThan(0);
      return written;
    });

    stop(cancel, install);

    await result;
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'));
    expect(await install.status()).toEqual({ state: 'missing' });
  });

  it('shows the install as a step of the task, and stops it clearly when offline', async () => {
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
      codex: offlineCodex(),
      signal: new AbortController().signal,
      onText: () => undefined,
      onStep: (step) => steps.push(step),
    });

    await expect(reply).rejects.toThrow(CliAgentError);
    await expect(reply).rejects.toThrow(OFFLINE);
    expect(steps.map((each) => each.type === 'tool' && [each.label, each.state])).toEqual([
      ['Installing Codex', 'running'],
      ['Installing Codex', 'failed'],
    ]);
  });
});
