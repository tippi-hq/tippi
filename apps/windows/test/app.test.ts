import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real app on this PC's desktop, with a stand-in engine: `pnpm test:app` after building it.
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const CHAT = '01M9X9PCBF0A3H1PKKWCM3GJA9';
const wait = { timeout: 30_000, interval: 100 };

const powershell = (script: string) =>
  execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim();

class Desktop {
  readonly home = realpathSync.native(mkdtempSync(join(tmpdir(), 'tippi-windows-')));
  readonly app = join(this.home, 'app');
  readonly data = join(this.home, 'data');
  #running: ChildProcess[] = [];

  async start(env: Record<string, string> = {}): Promise<ChildProcess> {
    cpSync(here('../src/bin/Release/net472'), this.app, { recursive: true });
    // The question about the sandbox was answered before.
    mkdirSync(this.data, { recursive: true });
    writeFileSync(join(this.data, 'setup-asked'), '');
    this.build(this.app, 5);
    const app = this.run([], env);
    this.#running.push(app);
    await vi.waitFor(() => expect(this.engine().port).toBeGreaterThan(0), wait);
    return app;
  }

  /** The program, as Windows starts it: again while it runs, to hand it a link. */
  run(args: string[], env: Record<string, string> = {}): ChildProcess {
    return spawn(join(this.app, 'tippi.exe'), args, {
      env: { ...process.env, USERPROFILE: this.home, TIPPI_HOME: this.data, ...env },
      stdio: 'ignore',
    });
  }

  /** An engine folder as the app, or an update, carries it. */
  build(root: string, build: number): void {
    mkdirSync(join(root, 'engine/app/dist'), { recursive: true });
    const about = { build, version: '1.0.0', minShellBuild: 1 };
    writeFileSync(join(root, 'build.json'), JSON.stringify(about));
    try {
      linkSync(process.execPath, join(root, 'engine/node.exe'));
    } catch {
      // Node is on another drive.
      cpSync(process.execPath, join(root, 'engine/node.exe'));
    }
    cpSync(here('../../linux/test/fake-engine.js'), join(root, 'engine/app/dist/main.js'));
    writeFileSync(join(root, 'engine/app/package.json'), '{"type":"module"}');
  }

  engine(): { port: number; pid: number; env: { build: string } } {
    return JSON.parse(readFileSync(join(this.data, 'fake-engine.json'), 'utf8'));
  }

  async #ask(path: string, body?: string): Promise<string> {
    const url = `http://127.0.0.1:${this.engine().port}${path}`;
    return (await fetch(url, { method: 'POST', body })).text();
  }

  /** Runs code in tippi's page. */
  async page(code: string): Promise<unknown> {
    const { value, error } = JSON.parse(await this.#ask('/eval', code));
    if (error !== undefined) throw new Error(error);
    return value;
  }

  shell(name: string, body: unknown): Promise<unknown> {
    return this.page(`tippiShell[${JSON.stringify(name)}].postMessage(${JSON.stringify(body)})`);
  }

  line = (line: object) => this.#ask('/line', JSON.stringify(line));
  received = async (): Promise<Record<string, unknown>[]> =>
    JSON.parse(await this.#ask('/received'));

  file(path: string, text = 'text'): string {
    const full = join(this.home, 'tippi', path);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, text);
    return full;
  }

  async stop(): Promise<void> {
    for (const each of this.#running) {
      if (each.exitCode !== null) continue;
      // With the engine and the browser it started.
      execFileSync('taskkill', ['/PID', String(each.pid), '/T', '/F'], { stdio: 'ignore' });
      await once(each, 'exit');
    }
    rmSync(this.home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}

let desktop: Desktop;
beforeEach(() => {
  desktop = new Desktop();
});
afterEach(() => desktop.stop());

describe('the page', () => {
  it('can reach the app, and a page an agent wrote can’t', async () => {
    await desktop.start();
    expect(await desktop.page('document.documentElement.dataset.shell')).toBe('windows');
    await once(desktop.run([`tippi:/chat/${CHAT}`]), 'exit');
    await vi.waitFor(async () => expect(await desktop.page('openings')).toBe(1), wait);
    // The frame asks WebView2 directly for what the page hasn't taken yet.
    const request = JSON.stringify({ id: 1, name: 'notifications', body: { kind: 'take-open' } });
    const frame = `new Promise((resolve) => {
      addEventListener('message', (event) => resolve(event.data), { once: true });
      const frame = document.createElement('iframe');
      frame.sandbox = 'allow-scripts';
      frame.srcdoc = '<script>window.chrome?.webview?.postMessage(${request});' +
        'setTimeout(() => parent.postMessage(typeof tippiShell, "*"), 500)</' + 'script>';
      document.body.append(frame);
    })`;
    expect(await desktop.page(frame)).toBe('undefined');
    expect(await desktop.shell('notifications', { kind: 'take-open' })).toBe(`/chat/${CHAT}`);
    expect(await desktop.shell('notifications', { kind: 'take-open' })).toBeNull();
  });

  it('gets the app’s refusals as errors', async () => {
    await desktop.start();
    await expect(desktop.shell('openFile', 7)).rejects.toThrow('didn’t understand');
    await expect(desktop.shell('fileActions', { action: 'erase', path: 'C:\\' })).rejects.toThrow();
  });
});

describe('the window', () => {
  type Place = { x: number; y: number; width: number; height: number };
  /** Moves the real mouse: each step is where, from the window's top left, and what the button does. */
  const mouse = (
    pid: number | undefined,
    steps: [x: number, y: number, button?: 'down' | 'up'][],
  ) =>
    JSON.parse(
      powershell(`
        Add-Type -Namespace Test -Name User -MemberDefinition '
          [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
          [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
          [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
          public struct Rect { public int Left, Top, Right, Bottom; }
          [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);'
        [void][Test.User]::SetProcessDPIAware()
        $window = (Get-Process -Id ${pid}).MainWindowHandle
        $from = New-Object Test.User+Rect
        [void][Test.User]::GetWindowRect($window, [ref]$from)
        foreach ($step in ${steps.map(([x, y, button]) => `@(${x}, ${y}, ${button === 'down' ? 2 : button === 'up' ? 4 : 0})`).join(', ')}, $null) {
          if ($null -eq $step) { continue }
          [void][Test.User]::SetCursorPos($from.Left + $step[0], $from.Top + $step[1])
          Start-Sleep -Milliseconds 150
          if ($step[2]) { [Test.User]::mouse_event($step[2], 0, 0, 0, [UIntPtr]::Zero) }
          Start-Sleep -Milliseconds 150
        }
        $to = New-Object Test.User+Rect
        [void][Test.User]::GetWindowRect($window, [ref]$to)
        @{ x = $to.Left; y = $to.Top; width = $to.Right - $to.Left; height = $to.Bottom - $to.Top } | ConvertTo-Json -Compress`),
    ) as Place;

  it('has no title bar: the page fills it, and its buttons work', async () => {
    const app = await desktop.start();
    const { end } = (await desktop.shell('window', { action: 'insets' })) as { end: number };
    expect(end).toBeGreaterThan(100);
    const before = mouse(app.pid, []);
    const height = (await desktop.page('innerHeight')) as number;
    // All but the strip it is resized by at the top, and the border at the bottom.
    const scale = (await desktop.page('devicePixelRatio')) as number;
    expect(height).toBeGreaterThan(before.height / scale - 20);

    // The button in the middle of the three: maximise, then restore, to the very same size.
    const middle = before.width - 8 - (end * scale) / 2;
    mouse(app.pid, [
      [middle, 20],
      [middle, 20, 'down'],
      [middle, 20, 'up'],
    ]);
    await vi.waitFor(async () => expect(await desktop.page('innerHeight')).not.toBe(height), wait);
    await desktop.shell('window', { action: 'maximize' });
    await vi.waitFor(() => expect(mouse(app.pid, [])).toEqual(before), wait);
  });

  it('names its buttons for a screen reader, which can press them', async () => {
    const app = await desktop.start();
    const height = await desktop.page('innerHeight');
    // Through Windows' accessibility interface: names each button, then presses one.
    const names = powershell(`
      Add-Type -ReferencedAssemblies Accessibility -TypeDefinition '
        using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
        using Accessibility;
        public static class Reader {
          delegate bool Each(IntPtr window, IntPtr extra);
          [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr window, Each each, IntPtr extra);
          [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
          [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
          [DllImport("oleacc.dll", PreserveSig = false)] static extern void AccessibleObjectFromWindow(
            IntPtr window, uint part, ref Guid type, [MarshalAs(UnmanagedType.Interface)] out IAccessible found);
          public static List<string> Buttons(IntPtr window, string press) {
            var names = new List<string>();
            IAccessible wanted = null;
            EnumChildWindows(window, (child, extra) => {
              var name = new StringBuilder(200);
              GetClassName(child, name, 200);
              if (!name.ToString().Contains("BUTTON") || !IsWindowVisible(child)) return true;
              Guid type = typeof(IAccessible).GUID;
              IAccessible button;
              AccessibleObjectFromWindow(child, 0xFFFFFFFC, ref type, out button);
              names.Add(button.get_accName(0));
              if (button.get_accName(0) == press) wanted = button;
              return true;
            }, IntPtr.Zero);
            if (wanted != null) wanted.accDoDefaultAction(0);
            return names;
          }
        }'
      [Reader]::Buttons((Get-Process -Id ${app.pid}).MainWindowHandle, 'Maximize')`);
    expect(names.split(/\r?\n/)).toEqual(['Minimize', 'Maximize', 'Close']);
    await vi.waitFor(async () => expect(await desktop.page('innerHeight')).not.toBe(height), wait);
  });

  it('moves when its page is dragged, and still answers clicks after that', async () => {
    const app = await desktop.start();
    await desktop.page(`(() => {
      globalThis.clicks = 0;
      addEventListener('click', () => clicks++);
      addEventListener('mousedown', () => addEventListener('mousemove', () =>
        tippiShell.window.postMessage({ action: 'move' }), { once: true }), { once: true });
    })()`);
    const before = mouse(app.pid, []);
    const after = mouse(app.pid, [
      [500, 20],
      [500, 20, 'down'],
      [510, 25],
      [560, 60],
      [600, 80],
      [600, 80, 'up'],
    ]);
    expect(after.x).toBeGreaterThan(before.x + 50);
    expect(after.y).toBeGreaterThan(before.y + 20);
    mouse(app.pid, [
      [500, 300],
      [500, 300, 'down'],
      [500, 300, 'up'],
    ]);
    await vi.waitFor(async () => expect(await desktop.page('clicks')).toBe(1), wait);
  });
});

describe('project files', () => {
  it('are shown in their folder when opening them could run something', async () => {
    await desktop.start();
    const script = desktop.file('P1/run.bat', 'echo ran > ran.txt');
    expect(await desktop.shell('openFile', script)).toBe('revealed');
    expect(existsSync(join(script, '..', 'ran.txt'))).toBe(false);
  });

  it('are the only files the page can reach', async () => {
    await desktop.start();
    const outside = join(desktop.home, 'secret.txt');
    writeFileSync(outside, 'secret');
    const project = join(desktop.file('P1/note.txt'), '..');
    symlinkSync(desktop.home, join(project, 'link'), 'junction');
    for (const path of [
      outside,
      `${project}\\..\\..\\secret.txt`,
      join(project, 'link', 'secret.txt'),
      `${project}\\note.txt:hidden`,
      project,
      join(project, 'missing.txt'),
    ]) {
      const ask = desktop.shell('fileActions', { action: 'copy', path });
      await expect(ask, path).rejects.toThrow('isn’t a project file');
    }
    const copied = desktop.shell('fileActions', {
      action: 'copy',
      path: join(project, 'note.txt'),
    });
    expect(await copied).toBe(true);
    expect(powershell('(Get-Clipboard -Format FileDropList).FullName')).toBe(
      join(project, 'note.txt'),
    );
  });
});

describe('notifications', () => {
  const history = (call: string) =>
    powershell(`
      [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
      [Windows.UI.Notifications.ToastNotificationManager]::History.${call}`);
  // What Windows still shows from tippi, by its notification's name.
  const shown = (what = '.Tag') => history(`GetHistory('dev.tippi.tippi')${what}`);
  // Windows keeps them after the app is gone, for the next test to find.
  afterEach(() => history("Clear('dev.tippi.tippi')"));

  const notice = {
    event: 'notify',
    id: 'approval:1',
    type: 'approval',
    urgency: 'time-sensitive',
    sessionId: CHAT,
    focusId: null,
    title: 'Ada needs you',
    body: 'Send <b>it</b>?',
    sound: false,
    quiet: false,
  };

  it('stay one, with the new text, when a quiet one replaces it', async () => {
    await desktop.start();
    const update = { ...notice, id: `chat:${CHAT}`, urgency: 'normal' };
    await desktop.line(update);
    await vi.waitFor(() => expect(shown()).toBe(`chat:${CHAT}`), wait);
    await desktop.line({ ...update, body: '2 new updates', quiet: true });
    const text = () => shown(' | ForEach-Object { $_.Content.GetXml() }');
    await vi.waitFor(() => expect(text()).toContain('2 new updates'), wait);
    expect(shown()).toBe(`chat:${CHAT}`);
  });

  it('show on the desktop, and go when the engine withdraws them', async () => {
    await desktop.start();
    await desktop.line(notice);
    await vi.waitFor(() => expect(shown()).toBe('approval:1'), wait);
    await desktop.line({ event: 'withdraw', id: 'approval:1' });
    await vi.waitFor(() => expect(shown()).toBe(''), wait);
  });
});

describe('the engine', () => {
  it('keeps its master key with the app, encrypted for this account', async () => {
    await desktop.start();
    const key = { event: 'keychain', account: 'vault-T1' };
    await desktop.line({ ...key, id: 'a', op: 'get' });
    await desktop.line({ ...key, id: 'b', op: 'set', value: 'c2VjcmV0' });
    await desktop.line({ ...key, id: 'c', op: 'get' });
    const answer = { event: 'keychain', error: null };
    await vi.waitFor(async () => {
      expect(await desktop.received()).toEqual([
        { ...answer, id: 'a', value: null },
        { ...answer, id: 'b', value: null },
        { ...answer, id: 'c', value: 'c2VjcmV0' },
      ]);
    }, wait);
    expect(readFileSync(join(desktop.data, 'keys/vault-T1.key')).includes('c2VjcmV0')).toBe(false);
  });

  it('starts again after a crash, and the page follows it', async () => {
    await desktop.start();
    await desktop.page('1');
    const { pid } = desktop.engine();
    process.kill(pid);
    await vi.waitFor(() => expect(desktop.engine().pid).not.toBe(pid), wait);
    expect(await desktop.page('location.port')).toBe(String(desktop.engine().port));
  });

  it('runs a downloaded one that is newer, and goes back when it won’t start', async () => {
    desktop.build(join(desktop.data, 'engines/7'), 7);
    desktop.build(join(desktop.data, 'engines/8'), 8);
    // One that can't even be launched, as after an antivirus took a file from it.
    desktop.build(join(desktop.data, 'engines/9'), 9);
    rmSync(join(desktop.data, 'engines/9/engine/node.exe'));
    await desktop.start({ FAKE_ENGINE_FAILS: '8' });
    expect(desktop.engine().env.build).toBe('7');
    expect(existsSync(join(desktop.data, 'engines/8/failed'))).toBe(true);
    expect(existsSync(join(desktop.data, 'engines/9/failed'))).toBe(true);
  });

  it('is swapped for the update it staged, stopping cleanly', async () => {
    await desktop.start();
    await desktop.page('1');
    desktop.build(join(desktop.data, 'engines/7'), 7);
    await desktop.line({ event: 'update', action: 'restart-engine' });
    await vi.waitFor(() => expect(desktop.engine().env.build).toBe('7'), wait);
    expect(readFileSync(join(desktop.data, 'stopped'), 'utf8')).toBe('5');
  });
});

describe('open at login', () => {
  it('starts tippi in the tray, and stops when switched off', async () => {
    await desktop.start();
    const run = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
    expect(await desktop.shell('loginItem', 'status')).toBe(false);
    expect(await desktop.shell('loginItem', true)).toBe(true);
    expect(powershell(`(Get-ItemProperty '${run}').tippi`)).toBe(
      `"${join(desktop.app, 'tippi.exe')}" --background`,
    );
    expect(await desktop.shell('loginItem', false)).toBe(false);
    expect(powershell(`(Get-ItemProperty '${run}').tippi`)).toBe('');
  });
});

describe('a new app', () => {
  // Stands in for Velopack's updater: says how it was started, and waits for nothing.
  const updater = (): string => {
    const said = join(desktop.home, 'updater.txt');
    const source = `class P { static void Main(string[] a) { System.IO.File.WriteAllLines(@"${said}", a); } }`;
    powershell(
      `Add-Type -TypeDefinition '${source}' -OutputType ConsoleApplication ` +
        `-OutputAssembly '${join(desktop.home, 'Update.exe')}'`,
    );
    return said;
  };
  const update = async (action: string): Promise<string> => {
    const file = join(desktop.home, 'tippi new.nupkg');
    writeFileSync(file, 'package');
    await desktop.line({ event: 'update', action, file });
    return file;
  };
  const told = (said: string) => readFileSync(said, 'utf8').trim().split(/\r?\n/);

  it('is put in place and started once tippi has ended', async () => {
    const app = await desktop.start();
    const said = updater();
    const ended = once(app, 'exit');
    const file = await update('install-app');
    await ended;
    // The updater may still be writing: nothing waits for it.
    const expected = ['--silent', 'apply', '--waitPid', String(app.pid), '--package', file];
    await vi.waitFor(() => expect(told(said)).toEqual(expected), wait);
  });

  it('that is for later waits until the user quits', async () => {
    const app = await desktop.start();
    const said = updater();
    await update('install-app-on-quit');
    // A line after it was handled, so that one was too.
    await desktop.page('1');
    expect(existsSync(said)).toBe(false);
    expect(app.exitCode).toBeNull();
  });

  it('that can’t be put in place is reported, and tippi carries on', async () => {
    const app = await desktop.start();
    // Not installed, so there is no updater.
    await update('install-app');
    await vi.waitFor(
      async () =>
        expect(await desktop.received()).toContainEqual({
          event: 'app-update',
          state: { kind: 'failed' },
        }),
      wait,
    );
    expect(app.exitCode).toBeNull();
  });
});
