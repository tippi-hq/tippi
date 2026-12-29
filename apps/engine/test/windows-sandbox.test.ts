import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CliAgentKind } from '../src/cli-agents/cli-agents.js';
import { loadConfig } from '../src/config.js';
import { EngineEvents } from '../src/events.js';
import { windowsCertificates } from '../src/sandbox/certificates.js';
import { userPath } from '../src/sandbox/process-env.js';
import { Sandbox } from '../src/sandbox/sandbox.js';
import { createSandbox, detectBackend } from '../src/sandbox/setup.js';
import { shellCommand } from '../src/sandbox/shell-command.js';
import { freshDatabase } from './databases.js';

/**
 * A line for Windows' own shell. Without quotes, which it reads its own way: a line meant to be
 * refused would fail for that instead.
 */
const cmd = (line: string) => {
  if (line.includes('"')) throw new Error('No quotes');
  return ['C:\\Windows\\System32\\cmd.exe', '/d', '/c', line];
};

// The real sandbox, once `tippi-sandbox setup` made this user's account: see windows-app.yml. The
// folders are in the home folder, since other drives are open to every account on a PC.
describe.runIf(process.env.TIPPI_SANDBOX_HELPER)('the Windows sandbox', () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const home of homes.splice(0)) {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  const setup = (added: (home: string) => string[] = () => []) => {
    const home = realpathSync.native(mkdtempSync(join(homedir(), 'tippi-sandbox-')));
    homes.push(home);
    const file = (path: string, text: string) => {
      mkdirSync(join(home, path, '..'), { recursive: true });
      writeFileSync(join(home, path), text);
      return join(home, path);
    };
    const projects = join(home, 'tippi');
    const project = join(projects, 'W1');
    file('.ssh/id_ed25519', 'secret key');
    file('Documents/taxes.txt', 'private');
    file('AppData/Local/tippi/engine.db', 'sealed secrets');
    file('tippi/W1/app/.git/config', '[core]\n');
    mkdirSync(join(project, 'app/.git/hooks'));
    file('tippi/W2/other.txt', 'another project');
    const sandbox = new Sandbox({
      folders: {
        home,
        user: 'ana',
        tippiHome: join(home, 'AppData', 'Local', 'tippi'),
        projects,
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
      addedFolders: async () => added(home),
    });
    const run = (argv: string[], projectId = 'W1') =>
      sandbox.run(projectId, {
        argv,
        cwd: join(projects, projectId),
        signal: AbortSignal.timeout(60_000),
      });
    /** Whether a command line works, by what it printed; undefined if it failed. */
    const says = async (line: string, projectId?: string) => {
      const { exitCode, output } = await run(cmd(line), projectId);
      return exitCode === 0 ? output.trim() : undefined;
    };
    const cli = async (kind: CliAgentKind, line: string) => {
      const { command, args, env } = await sandbox.launch(
        'W1',
        { kind: 'cli', cli: kind },
        cmd(line),
        {},
        [],
        project,
      );
      try {
        return execFileSync(command, args, { env, cwd: project, encoding: 'utf8' }).trim();
      } catch {
        return undefined;
      }
    };
    return { home, project, projects, sandbox, file, run, says, cli };
  };

  it('writes in the project and its temp folder, and nowhere else', async () => {
    const { home, project, says } = setup();
    expect(await says('echo hi> notes.txt & type notes.txt')).toBe('hi');
    expect(readFileSync(join(project, 'notes.txt'), 'utf8')).toBe('hi \r\n');
    expect(await says('echo hi> %TEMP%\\scratch & type %TEMP%\\scratch')).toBe('hi');
    expect(await says(`echo hi> ${home}\\escaped.txt`)).toBeUndefined();
    expect(await says('echo hi> ..\\W2\\escaped.txt')).toBeUndefined();
    expect(await says('mkdir C:\\tippi-escaped')).toBeUndefined();
  });

  it('can’t read the home folder, keys, tippi’s data or other projects', async () => {
    const { home, says, run, file } = setup();
    expect(await says(`type ${home}\\Documents\\taxes.txt`)).toBeUndefined();
    expect(await says(`type ${home}\\.ssh\\id_ed25519`)).toBeUndefined();
    expect(await says(`type ${home}\\AppData\\Local\\tippi\\engine.db`)).toBeUndefined();
    expect(await says('type ..\\W2\\other.txt')).toBeUndefined();
    expect(await says(`dir /b ${home}`)).toBeUndefined();
    // Through a link of its own making, too.
    await says(`mklink /J way-out ${home}\\Documents`);
    expect(await says('type way-out\\taxes.txt')).toBeUndefined();
    // But ssh can check a server it knows.
    file('.ssh/known_hosts', 'github.com');
    const read = `require('fs').readFileSync(process.argv[1], 'utf8')`;
    const node = (path: string) => run([process.execPath, '-p', read, join(home, path)]);
    expect((await node('.ssh/known_hosts')).output.trim()).toBe('github.com');
    expect((await node('.ssh/id_ed25519')).exitCode).not.toBe(0);
  });

  it('keeps projects apart, though their commands run as one account', async () => {
    const { projects, says } = setup();
    expect(await says('echo mine> made.txt', 'W2')).toBe('');
    const made = join(projects, 'W2', 'made.txt');
    expect(await says(`type ${made}`, 'W1')).toBeUndefined();
    // That account made the file, which would normally let it change who may open it.
    expect(await says(`icacls ${made} /grant Everyone:F`, 'W1')).toBeUndefined();
    expect(await says(`type ${made}`, 'W2')).toBe('mine');
    // The user keeps every right to what commands make.
    writeFileSync(made, 'edited');
    rmSync(made);
  });

  it('keeps git hooks and config as they are, and the folders that hold them in place', async () => {
    const { project, says } = setup();
    expect(await says('echo evil> app\\.git\\hooks\\pre-commit')).toBeUndefined();
    expect(await says('echo evil>> app\\.git\\config')).toBeUndefined();
    await says('del app\\.git\\config');
    expect(readFileSync(join(project, 'app/.git/config'), 'utf8')).toBe('[core]\n');
    expect(await says('move app\\.git app\\.g')).toBeUndefined();
    expect(await says('move app app2')).toBeUndefined();
    expect(await says('icacls app\\.git\\config /reset')).toBeUndefined();
    expect(await says('mkdir .tippi\\versions')).toBeUndefined();
    // Nor what isn't there yet: it would send the user's git to hooks elsewhere.
    expect(await says('echo ../../evil> app\\.git\\commondir')).toBeUndefined();
    execFileSync('git', ['init', '-q', join(project, 'app')]);
    expect(await says('cd app & git status')).toContain('No commits yet');
    expect(execFileSync('git', ['status'], { cwd: join(project, 'app') }).toString()).toContain(
      'No commits yet',
    );
    // The rest of a repository works as ever.
    expect(await says('echo ok> app\\.git\\FETCH_HEAD & type app\\.git\\FETCH_HEAD')).toBe('ok');
  });

  it('opens a folder the project added, and only while it is added', async () => {
    let folders = (home: string) => [join(home, 'code', 'site')];
    const { file, says } = setup((home) => folders(home));
    const page = file('code/site/index.html', 'old');
    file('code/secret.txt', 'private');
    expect(await says(`echo new> ${page} & type ${page}`)).toBe('new');
    expect(await says(`type ${join(page, '..', '..', 'secret.txt')}`)).toBeUndefined();
    folders = () => [];
    expect(await says(`type ${page}`)).toBeUndefined();
  });

  it('lets a CLI change its own state, and no settings or other CLI’s files', async () => {
    const { home, file, cli, says } = setup();
    file('.claude/settings.json', '{}');
    file('.claude/.credentials.json', 'token');
    file('.codex/config.toml', 'model = "x"');
    file('.codex/auth.json', 'token');
    const write = (path: string) => `echo x> ${join(home, path)}`;
    expect(await cli('claude-code', write('.claude/.credentials.json'))).toBe('');
    expect(await cli('claude-code', write('.claude/settings.json'))).toBeUndefined();
    expect(await cli('claude-code', `type ${join(home, '.codex/auth.json')}`)).toBeUndefined();
    expect(await cli('codex', write('.codex/auth.json'))).toBe('');
    expect(await cli('codex', write('.codex/config.toml'))).toBeUndefined();
    // tippi's own shell reaches neither.
    expect(await says(`type ${join(home, '.claude/.credentials.json')}`)).toBeUndefined();
  });

  it('holds nothing that starts a program outside it', async () => {
    const { run, says } = setup();
    expect(
      await says('schtasks /create /tn tippi-escaped /tr calc /sc once /st 23:59'),
    ).toBeUndefined();
    const wmi = 'Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{CommandLine="cmd"}';
    expect((await run(shellCommand(`$ErrorActionPreference = 'Stop'; ${wmi}`))).exitCode).not.toBe(
      0,
    );
    // The password of the account it runs as.
    expect(await says('reg query HKLM\\SOFTWARE\\tippi\\Sandbox /s')).toBeUndefined();
  });

  it('keeps commands out of each other’s processes, and of the one that holds them in', async () => {
    const { project, run } = setup();
    // Every right that would let one process change another, to the process and to its threads.
    writeFileSync(
      join(project, 'attack.ps1'),
      `$api = Add-Type -PassThru -Namespace N -Name P -MemberDefinition '
        [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint a, bool i, int p);
        [DllImport("kernel32.dll")] public static extern IntPtr OpenThread(uint a, bool i, int t);'
      $mine = $api::OpenProcess(0x20, $false, $PID)
      if ($mine -eq 0) { 'the test itself is broken' }
      $others = @(Get-Process tippi-sandbox, ping)
      "looked at $($others.Name | Sort-Object -Unique)"
      foreach ($each in $others) {
        foreach ($right in 0x40000, 0x80000, 0x2, 0x8, 0x20, 0x40, 0x800) {
          if ($api::OpenProcess($right, $false, $each.Id) -ne 0) { "$($each.Name) opened: $right" }
        }
        foreach ($thread in $each.Threads) {
          foreach ($right in 0x40000, 0x80000, 0x2, 0x10, 0x20) {
            if ($api::OpenThread($right, $false, $thread.Id) -ne 0) { "$($each.Name) thread: $right" }
          }
        }
      }`,
    );
    const other = run(cmd('ping -n 15 127.0.0.1 > nul'), 'W2');
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const attack = await run(shellCommand('& ./attack.ps1'));
    expect(attack.output.trim()).toBe('looked at PING tippi-sandbox');
    await other;
  }, 60_000);

  it('runs commands side by side, each as another account', async () => {
    const { says } = setup();
    const names = await Promise.all(
      Array.from({ length: 4 }, () => says('whoami & ping -n 3 127.0.0.1 > nul')),
    );
    expect(names).not.toContain(undefined);
    expect(new Set(names).size).toBe(4);
  });

  it('runs commands while a browser is open, which uses the same hidden window station', async () => {
    // As Chromium makes it: for the user, and knowing nothing of tippi's accounts.
    const browser = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$user32 = Add-Type -PassThru -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr CreateWindowStationW(IntPtr name, uint flags, uint access, IntPtr security);'
         $user32::CreateWindowStationW([IntPtr]::Zero, 0, 0xA, [IntPtr]::Zero); Start-Sleep 120`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    try {
      const [station] = await once(browser.stdout, 'data');
      expect(Number(String(station))).toBeGreaterThan(0);
      const { says } = setup();
      expect(await says('echo works')).toBe('works');
    } finally {
      browser.kill();
    }
  }, 60_000);

  it('starts the same way each time, so a coding agent can stay open', async () => {
    const { project, sandbox } = setup();
    const start = () =>
      sandbox.launch('W1', { kind: 'cli', cli: 'codex' }, cmd('echo hi'), {}, [], project);
    expect((await start()).args).toEqual((await start()).args);
  });

  it('takes a folder of many repositories', async () => {
    const { project, says } = setup();
    for (let index = 0; index < 120; index += 1) {
      mkdirSync(join(project, `repository-with-a-long-name-${index}`, '.git'), { recursive: true });
    }
    expect(await says('echo hi')).toBe('hi');
  }, 60_000);

  it('opens nothing through a link that took a folder’s place', () => {
    const { home } = setup();
    const link = join(home, 'way-in');
    symlinkSync(join(home, 'Documents'), link, 'junction');
    const settings = join(home, 'settings.txt');
    writeFileSync(settings, ['--write', link, '--home', home].join('\n'));
    const helper = process.env.TIPPI_SANDBOX_HELPER ?? '';
    const read = cmd(`type ${join(link, 'taxes.txt')}`);
    expect(() =>
      execFileSync(helper, ['run', settings, '--', ...read], { cwd: 'C:\\', stdio: 'pipe' }),
    ).toThrow('Access is denied');
    const permissions = execFileSync('icacls', [join(home, 'Documents')], { encoding: 'utf8' });
    expect(permissions).not.toContain('OWNER RIGHTS');
  });

  it('ends what a command left running, and all of it when stopped', async () => {
    const { run, project, sandbox } = setup();
    const running = () =>
      execFileSync('tasklist', ['/fi', 'imagename eq ping.exe', '/fo', 'csv'], {
        encoding: 'utf8',
      }).includes('PING.EXE');
    expect((await run(cmd('start /b ping -n 100 127.0.0.1 > nul'))).exitCode).toBe(0);
    await expect.poll(running, { timeout: 5000 }).toBe(false);
    const stop = new AbortController();
    const long = sandbox.run('W1', {
      argv: cmd('ping -n 100 127.0.0.1'),
      cwd: project,
      signal: stop.signal,
    });
    long.catch(() => undefined);
    await expect.poll(running, { timeout: 10_000 }).toBe(true);
    stop.abort();
    await expect(long).rejects.toThrow();
    await expect.poll(running, { timeout: 5000 }).toBe(false);
  });

  it('runs what agents use: PowerShell, git, Node, child processes, the network', async () => {
    const { project, run, says } = setup();
    const shell = async (command: string) => {
      const { exitCode, output } = await run(shellCommand(command));
      expect(exitCode, output).toBe(0);
      return output.trim();
    };
    expect(await shell('"grüße, 世界"')).toBe('grüße, 世界');
    expect((await run(shellCommand('git nonsense'))).exitCode).not.toBe(0);
    const commit =
      'git init -q fresh; cd fresh; "a" > a; git add a; ' +
      'git -c user.name=a -c user.email=a@b.test commit -qm one; git log --format=%s';
    expect(await shell(commit)).toBe('one');
    const child = "console.log(require('child_process').execSync('echo sub').toString().trim())";
    writeFileSync(join(project, 'child.js'), child);
    expect(await shell('node child.js')).toBe('sub');
    const python =
      "import os, tempfile; d = tempfile.mkdtemp(); open(os.path.join(d, 'x'), 'w'); print('ok')";
    writeFileSync(join(project, 'temp.py'), python);
    expect(await shell('python temp.py')).toBe('ok');

    const web = createServer((_request, response) => response.end('served'));
    await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
    const address = web.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      expect(await says(`curl -s http://127.0.0.1:${port}/`)).toBe('served');
    } finally {
      web.close();
    }
  });

  it('gives programs the certificates this PC trusts', async () => {
    const { home } = setup();
    const set = await windowsCertificates(join(home, 'tools'), { SSL_CERT_FILE: 'C:\\mine.pem' });
    expect(set.SSL_CERT_FILE).toBe('C:\\mine.pem');
    const file = readFileSync(set.GIT_SSL_CAINFO ?? '', 'utf8');
    expect(file.match(/BEGIN CERTIFICATE/g)?.length).toBeGreaterThan(100);
  });

  it('lets commands read those certificates, and the Codex tippi downloads', async () => {
    const { home, project, file } = setup();
    const tippiHome = join(home, 'AppData', 'Local', 'tippi');
    const config = {
      ...loadConfig({ TIPPI_HOME: tippiHome }),
      userHome: home,
      projects: join(home, 'tippi'),
    };
    const helper = file('AppData/Local/tippi/tools/codex/1/vendor/path/rg.txt', 'helper');
    const db = await freshDatabase('sqlite');
    try {
      const sandbox = createSandbox(config, db, new EngineEvents());
      const run = (line: string) =>
        sandbox.run('W1', { argv: cmd(line), cwd: project, signal: AbortSignal.timeout(60_000) });
      expect(await run('type %GIT_SSL_CAINFO%')).toMatchObject({
        exitCode: 0,
        output: expect.stringContaining('END CERTIFICATE'),
      });
      expect((await run(`type ${helper}`)).output).toBe('helper');
      expect((await run(`echo hi> ${helper}`)).exitCode).not.toBe(0);
      expect((await run(`type ${tippiHome}\\engine.db`)).exitCode).not.toBe(0);
    } finally {
      await db.close();
    }
    // The first run opens the repository's whole `node_modules` to the sandbox, file by file.
  }, 60_000);

  it('refuses to run while a path it protects is a link', async () => {
    const { home, project, says } = setup();
    rmSync(join(project, 'app/.git/hooks'), { recursive: true });
    symlinkSync(join(home, 'Documents'), join(project, 'app/.git/hooks'), 'junction');
    await expect(says('echo hi')).rejects.toThrow('is a symbolic link');
    expect(existsSync(join(home, 'Documents/taxes.txt'))).toBe(true);
  });
});
