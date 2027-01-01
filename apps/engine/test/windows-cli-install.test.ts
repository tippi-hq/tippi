import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installedCli, isSignedIn, signInCli } from '../src/cli-agents/cli-sign-in.js';
import { openPage } from '../src/cli-agents/open-page.js';
import { EngineEvents } from '../src/events.js';
import { userPath } from '../src/sandbox/process-env.js';
import { Sandbox } from '../src/sandbox/sandbox.js';
import { detectBackend } from '../src/sandbox/setup.js';

const run = promisify(execFile);
const signal = new AbortController().signal;

describe.runIf(process.platform === 'win32')('installing CLIs on Windows', () => {
  const { PATH, USERPROFILE, LOCALAPPDATA } = process.env;
  let home: string;

  beforeEach(async () => {
    // A new user's PC, with none of the CLIs.
    home = await mkdtemp(join(tmpdir(), 'tippi-home-'));
    Object.assign(process.env, {
      PATH: 'C:\\Windows\\System32',
      USERPROFILE: home,
      LOCALAPPDATA: join(home, 'AppData', 'Local'),
    });
  });
  afterEach(() => {
    Object.assign(process.env, { PATH, USERPROFILE, LOCALAPPDATA });
  });

  const install = (kind: 'claude-code' | 'antigravity', script: string, stop = signal) => {
    const fetchUrl = vi.fn(async () => new Response(script));
    const path = installedCli(kind, {
      signal: stop,
      fetchUrl: fetchUrl as unknown as typeof fetch,
      onInstall: () => undefined,
    });
    return { path, fetchUrl };
  };
  /** Stands in for a vendor's installer, which starts with its parameters. */
  const adds = (program: string) => `param([string]$Target = "latest")
$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force (Split-Path "${program}") | Out-Null
Copy-Item "$env:SystemRoot\\System32\\hostname.exe" "${program}"
[IO.File]::WriteAllText("$env:USERPROFILE\\said.txt", "é $Target")
`;

  it.each([
    ['claude-code', 'https://claude.ai/install.ps1', '.local\\bin\\claude.exe'],
    [
      'antigravity',
      'https://antigravity.google/cli/install.ps1',
      'AppData\\Local\\agy\\bin\\agy.exe',
    ],
  ] as const)('installs %s with its vendor’s script, and finds it', async (kind, url, program) => {
    const { path, fetchUrl } = install(kind, adds(`$env:USERPROFILE\\${program}`));
    expect(await path).toBe(join(home, program));
    expect(fetchUrl).toHaveBeenCalledExactlyOnceWith(url, { signal });
    expect(readFileSync(join(home, 'said.txt'), 'utf8')).toBe('é latest');
  });

  it.each([
    ['fails', 'New-Item "$env:USERPROFILE\\ran" | Out-Null; exit 1', true],
    ['is a web page', '<html>Sign in to Wi-Fi</html>', false],
    ['was cut short', 'New-Item "$env:USERPROFILE\\ran"\nif ($true) {', false],
  ])('says so when the script %s', async (_, script, runs) => {
    await expect(install('claude-code', script).path).rejects.toThrow('Couldn’t install Claude');
    expect(existsSync(join(home, 'ran'))).toBe(runs);
  });

  it('hides the module path of a newer PowerShell, however it is spelled', async () => {
    const original = process.env.PSModulePath;
    // Windows keeps the spelling a variable was first set with.
    delete process.env.PSModulePath;
    process.env.PSMODULEPATH = 'C:\\newer';
    try {
      const program = '$env:USERPROFILE\\.local\\bin\\claude.exe';
      const script = `${adds(program)}
[IO.File]::WriteAllText("$env:USERPROFILE\\modules", $env:PSModulePath)`;
      await install('claude-code', script).path;
      expect(readFileSync(join(home, 'modules'), 'utf8')).not.toContain('C:\\newer');
    } finally {
      delete process.env.PSMODULEPATH;
      if (original !== undefined) process.env.PSModulePath = original;
    }
  });

  it('stops the script when the user cancels', async () => {
    const cancel = new AbortController();
    const script = '[IO.File]::WriteAllText("$env:USERPROFILE\\pid", $PID); Start-Sleep 60';
    const { path } = install('claude-code', script, cancel.signal);
    const stopped = expect(path).rejects.toThrow('aborted');
    const pid = await vi.waitFor(
      () => {
        const written = Number(readFileSync(join(home, 'pid'), 'utf8'));
        expect(written).toBeGreaterThan(0);
        return written;
      },
      { timeout: 10_000 },
    );
    cancel.abort();
    await stopped;
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'), 5_000);
  });
});

// Installs programs for whoever runs it, so only where CI asks for it: see windows-app.yml.
describe.runIf(process.env.TIPPI_TEST_INSTALLERS)('the vendors’ real Windows installers', () => {
  let home: string;
  let sandbox: Sandbox;
  beforeEach(() => {
    // A new user's home folder for what runs in the sandbox, so nobody's sign-ins are in reach.
    home = realpathSync.native(mkdtempSync(join(homedir(), 'tippi-home-')));
    sandbox = new Sandbox({
      folders: {
        home,
        user: 'ana',
        tippiHome: join(home, 'AppData', 'Local', 'tippi'),
        projects: join(home, 'tippi'),
        engineFiles: [],
        userFiles: async () => [],
        sshFiles: async () => [],
      },
      events: new EngineEvents(),
      backend: () => detectBackend(home),
      path: () => userPath(),
      sshAgentSocket: undefined,
      lang: undefined,
      network: async () => ({}),
      tenantOf: async () => undefined,
      addedFolders: async () => [],
    });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

  it.each(['claude-code', 'antigravity'] as const)(
    'install %s, which starts in the sandbox',
    async (kind) => {
      const onInstall = vi.fn();
      const path = await installedCli(kind, { signal, fetchUrl: fetch, onInstall });
      expect(onInstall).toHaveBeenNthCalledWith(1, null);
      expect(onInstall.mock.lastCall?.[0]).toBeGreaterThan(0);
      expect((await run(path, ['--version'])).stdout).toMatch(/\d+\.\d+\.\d+/);
      expect(await isSignedIn(kind, path, sandbox)).toBe(false);

      const project = join(home, 'tippi', 'W1');
      mkdirSync(project, { recursive: true });
      const { command, args, env } = await sandbox.launch(
        'W1',
        { kind: 'cli', cli: kind },
        [path, '--version'],
        {},
        [dirname(realpathSync.native(path))],
        project,
      );
      expect((await run(command, args, { env, cwd: project })).stdout).toMatch(/\d+\.\d+\.\d+/);
    },
    300_000,
  );

  it('signs in to Antigravity where its runs in the sandbox find it', async () => {
    const agy = await installedCli('antigravity', { signal, fetchUrl: fetch, onInstall: vi.fn() });
    const cancel = new AbortController();
    const page = Promise.withResolvers<URL>();
    const login = expect(
      signInCli('antigravity', agy, sandbox, {
        signal: cancel.signal,
        onUrl: (url) => page.resolve(new URL(url)),
      }),
    ).rejects.toThrow();
    // Google sends the browser back to an address the sandboxed CLI answers.
    const callback = (await page.promise).searchParams.get('redirect_uri') ?? '';
    expect(callback).toMatch(/^http:\/\/localhost:\d+\//);
    expect((await fetch(`${callback}?state=made-up&code=made-up`)).status).toBeGreaterThan(0);
    cancel.abort();
    await login;

    // Without an account, a made-up sign-in saved from inside, as the CLI itself does.
    const inSandbox = async (argv: string[]) => {
      const readable = [dirname(realpathSync.native(agy))];
      const { command, args, env, cwd } = await sandbox.launchSignIn('antigravity', argv, readable);
      return run(command, args, { env, cwd });
    };
    const token = {
      token: { access_token: 'x', refresh_token: 'x', expiry: '2099-01-01T00:00:00Z' },
      auth_method: 'consumer',
    };
    const folder = join(home, '.gemini', 'antigravity-cli');
    const save = `const fs = require('fs'); fs.mkdirSync(process.argv[1], { recursive: true });
      fs.writeFileSync(process.argv[1] + '/antigravity-oauth-token', process.argv[2]);`;
    await inSandbox([process.execPath, '-e', save, folder, JSON.stringify(token)]);
    // It found the sign-in, and asked Google, who doesn't know it.
    await expect(inSandbox([agy, 'login', '--status'])).rejects.toMatchObject({
      stderr: expect.stringContaining('expired or revoked'),
    });
  }, 120_000);

  it('opens the sign-in page in the browser', async () => {
    const asked = Promise.withResolvers<string | undefined>();
    const server = createServer((request, response) => {
      asked.resolve(request.url);
      response.end();
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    try {
      await openPage(`http://127.0.0.1:${port}/authorize?a=1&b=2`);
      expect(await asked.promise).toBe('/authorize?a=1&b=2');
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }, 60_000);
});
