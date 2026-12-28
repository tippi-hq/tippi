import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real app in a virtual desktop, with a stand-in engine. Run through `pnpm test:app`, which
// gives it a screen and a session bus of its own.
const here = (path: string) => new URL(path, import.meta.url).pathname;
const CHAT = '01M9X9PCBF0A3H1PKKWCM3GJA9';
const OTHER = '01M9X9PCBF0A3H1PKKWCM3GJB0';
const wait = { timeout: 20_000, interval: 50 };

type Call = { call: string } & Record<string, unknown>;

class Desktop {
  readonly home = realpathSync(mkdtempSync(join(tmpdir(), 'tippi-linux-')));
  readonly app = join(this.home, 'app');
  readonly data = join(this.home, 'data');
  readonly calls: Call[] = [];
  #processes: ChildProcess[] = [];
  #fake: ChildProcess | undefined;

  async start(env: Record<string, string> = {}): Promise<ChildProcess> {
    this.#fake = spawn('gjs', ['-m', here('./fake-desktop.js')], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    this.#processes.push(this.#fake);
    if (this.#fake.stdout) {
      createInterface({ input: this.#fake.stdout }).on('line', (line) =>
        this.calls.push(JSON.parse(line)),
      );
    }
    await vi.waitFor(() => expect(this.calls).toContainEqual({ call: 'started' }), wait);
    this.build(this.app, 5);
    cpSync(here('../dist/tippi.js'), join(this.app, 'tippi.js'));
    mkdirSync(join(this.app, 'icons'), { recursive: true });
    writeFileSync(join(this.app, 'icons/dev.tippi.tippi.png'), '');
    return this.launch(env);
  }

  async launch(env: Record<string, string> = {}): Promise<ChildProcess> {
    const app = spawn('gjs', ['-m', join(this.app, 'tippi.js')], {
      env: { ...process.env, HOME: this.home, TIPPI_HOME: this.data, ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    this.#processes.push(app);
    let said = '';
    app.stderr?.on('data', (chunk: Buffer) => {
      said += chunk;
    });
    await vi
      .waitFor(() => expect(this.engine().port).toBeGreaterThan(0), wait)
      .catch((error: unknown) => {
        throw new Error(`The app didn’t start its engine:\n${said}`, { cause: error });
      });
    return app;
  }

  /** An engine folder as the app, or an update, carries it. */
  build(root: string, build: number): void {
    mkdirSync(join(root, 'engine/app/dist'), { recursive: true });
    mkdirSync(this.data, { recursive: true });
    writeFileSync(join(this.data, 'setup-asked'), '');
    writeFileSync(
      join(root, 'build.json'),
      JSON.stringify({ build, version: '1.0.0', minShellBuild: 1 }),
    );
    writeFileSync(join(root, 'engine/node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
    chmodSync(join(root, 'engine/node'), 0o755);
    cpSync(here('./fake-engine.js'), join(root, 'engine/app/dist/main.js'));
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
  tell = (command: object) => this.#fake?.stdin?.write(`${JSON.stringify(command)}\n`);

  async called(call: string, match: object = {}): Promise<Call> {
    return vi.waitFor(() => {
      const found = this.calls.findLast((each) => each.call === call);
      if (!found) throw new Error(`The app never called ${call}`);
      expect(found).toMatchObject(match);
      return found;
    }, wait);
  }

  /** The tray's menu, once it has a line starting with `label`. */
  async menu(label: string): Promise<{ labels: string[]; iconName: string }> {
    await this.called('tray');
    return vi.waitFor(async () => {
      const before = this.calls.length;
      this.tell({ do: 'menu' });
      const menu = await vi.waitFor(() => {
        const found = this.calls.slice(before).find((each) => each.call === 'menu');
        if (!found) throw new Error('The tray gave no menu');
        return found as Call & { labels: string[]; iconName: string };
      }, wait);
      expect(menu.labels).toContainEqual(expect.stringMatching(`^${label}`));
      return menu;
    }, wait);
  }

  file(path: string, text = 'text'): string {
    const full = join(this.home, 'tippi', path);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, text);
    return full;
  }

  async stop(): Promise<void> {
    for (const each of this.#processes.reverse()) {
      if (each.exitCode !== null || each.signalCode !== null) continue;
      each.kill('SIGKILL');
      await once(each, 'exit');
    }
    rmSync(this.home, { recursive: true, force: true, maxRetries: 5 });
  }
}

let desktop: Desktop;
beforeEach(() => {
  desktop = new Desktop();
});
afterEach(() => desktop.stop());

const chat = (sessionId: string, title: string, status: string) => ({
  sessionId,
  title,
  agentName: 'Ada',
  status,
  step: null,
  updatedAt: Date.now(),
});
const notice = (id: string, sessionId: string) => ({
  event: 'notify',
  id,
  type: 'approval',
  urgency: 'time-sensitive',
  sessionId,
  focusId: null,
  title: 'Ada needs you',
  body: 'Send <b>it</b>?',
  sound: true,
  quiet: false,
});

describe('the page', () => {
  it('can reach the app, and a page an agent wrote can’t', async () => {
    await desktop.start();
    expect(await desktop.page('document.documentElement.dataset.shell')).toBe('linux');
    expect(await desktop.page('typeof window.webkit?.messageHandlers?.shell')).toBe('undefined');
    const frame = `new Promise((resolve) => {
      addEventListener('message', (event) => resolve(event.data), { once: true });
      const frame = document.createElement('iframe');
      frame.sandbox = 'allow-scripts';
      frame.srcdoc = '<script>parent.postMessage([typeof tippiShell, ' +
        'typeof window.webkit?.messageHandlers?.shell], "*")</' + 'script>';
      document.body.append(frame);
    })`;
    expect(await desktop.page(frame)).toEqual(['undefined', 'undefined']);
  });

  it('gets the app’s refusals as errors', async () => {
    await desktop.start();
    await expect(desktop.shell('openFile', 7)).rejects.toThrow();
    await expect(desktop.shell('fileActions', { action: 'erase', path: '/' })).rejects.toThrow();
  });
});

describe('project files', () => {
  it('are shown in their folder when opening them could run something', async () => {
    await desktop.start();
    const script = desktop.file('P1/run.sh', '#!/bin/sh\ntouch ran\n');
    expect(await desktop.shell('openFile', script)).toBe('revealed');
    await desktop.called('reveal', { uri: `file://${script}` });
  });

  it('are the only files the page can reach', async () => {
    await desktop.start();
    const outside = join(desktop.home, 'secret.txt');
    writeFileSync(outside, 'secret');
    desktop.file('P1/note.txt');
    for (const path of [
      outside,
      join(desktop.home, 'tippi/P1/../../secret.txt'),
      `${desktop.home}/tippi/P1/../../secret.txt`,
      join(desktop.home, 'tippi/P1'),
      join(desktop.home, 'tippi/P1/missing.txt'),
    ]) {
      const ask = desktop.shell('fileActions', { action: 'reveal', path });
      await expect(ask).rejects.toThrow('isn’t a project file');
    }
  });
});

describe('the tray', () => {
  it('lists the chats, marks one waiting, and opens the one chosen', async () => {
    await desktop.start();
    await desktop.line({
      event: 'chats',
      chats: [chat(CHAT, 'Pay_the invoice', 'waiting'), chat(OTHER, 'Plan', 'running')],
    });
    const { labels, iconName } = await desktop.menu('Pay__the invoice');
    expect(labels).toContain('Pay__the invoice · Ada · Waiting on you');
    expect(iconName).toBe('tippi-tray-waiting-symbolic');
    // Once the page listens: one still loading asks where to go by itself.
    await desktop.page('1');
    desktop.tell({ do: 'choose', label: 'Pay' });
    await vi.waitFor(async () => expect(await desktop.page('openings')).toBe(1), wait);
    expect(await desktop.shell('notifications', { kind: 'take-open' })).toBe(`/chat/${CHAT}`);
    expect(await desktop.shell('notifications', { kind: 'take-open' })).toBeNull();
  });

  it('stops a chat through the engine, with its token', async () => {
    await desktop.start();
    await desktop.line({ event: 'chats', chats: [chat(OTHER, 'Plan', 'running')] });
    await desktop.menu('Stop “Plan”');
    desktop.tell({ do: 'choose', label: 'Stop “Plan”' });
    await vi.waitFor(async () => {
      expect(await desktop.received()).toContainEqual({
        path: `/v1/sessions/${OTHER}/stop`,
        authorization: 'Bearer secret',
      });
    }, wait);
  });

  it('quits the app and its engine', async () => {
    const app = await desktop.start();
    await desktop.menu('Quit tippi');
    const { pid } = desktop.engine();
    desktop.tell({ do: 'choose', label: 'Quit tippi' });
    expect((await once(app, 'exit'))[0]).toBe(0);
    expect(() => process.kill(pid, 0)).toThrow('ESRCH');
  });
});

describe('notifications', () => {
  it('show on the desktop as plain text, and open their chat when clicked', async () => {
    await desktop.start();
    await desktop.line(notice('approval:1', CHAT));
    const shown = await desktop.called('notify', { title: 'Ada needs you', urgency: 2 });
    expect(shown.body).toBe('Send &lt;b&gt;it&lt;/b&gt;?');
    await vi.waitFor(async () => {
      // Again if it was too quick: the app learns the notification's number after it shows.
      desktop.tell({ do: 'click', id: shown.id });
      expect(await desktop.shell('notifications', { kind: 'take-open' })).toBe(`/chat/${CHAT}`);
    }, wait);
  });

  it('change without a banner when the engine says so quietly', async () => {
    await desktop.start();
    const update = { ...notice(`chat:${CHAT}`, CHAT), urgency: 'normal', sound: false };
    await desktop.line({ ...update, title: 'First', quiet: false });
    const first = await desktop.called('notify', { title: 'First', urgency: 1 });
    await desktop.line({ ...update, title: 'Second', quiet: true });
    await desktop.called('notify', { title: 'Second', urgency: 0, replaces: first.id });
  });

  it('go away when the engine withdraws them', async () => {
    await desktop.start();
    await desktop.line(notice('approval:1', CHAT));
    await desktop.line({ event: 'withdraw', id: 'approval:1' });
    await desktop.called('close', { id: 1 });
  });
});

describe('the engine', () => {
  it('keeps its master key with the app, in a file only the user can read without a keyring', async () => {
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
    expect(statSync(join(desktop.data, 'keys/vault-T1.key')).mode & 0o777).toBe(0o600);
  });

  it('starts again after a crash, and the page follows it', async () => {
    await desktop.start();
    await desktop.page('1');
    const { pid } = desktop.engine();
    process.kill(pid, 'SIGKILL');
    await vi.waitFor(() => expect(desktop.engine().pid).not.toBe(pid), wait);
    expect(await desktop.page('location.port')).toBe(String(desktop.engine().port));
  });

  it('runs a downloaded one that is newer, and goes back when it won’t start', async () => {
    desktop.build(join(desktop.data, 'engines/7'), 7);
    desktop.build(join(desktop.data, 'engines/8'), 8);
    // One that can't even be launched, as after an antivirus took a file from it.
    desktop.build(join(desktop.data, 'engines/9'), 9);
    rmSync(join(desktop.data, 'engines/9/engine/node'));
    await desktop.start({ FAKE_ENGINE_FAILS: '8' });
    expect(desktop.engine().env.build).toBe('7');
    expect(existsSync(join(desktop.data, 'engines/8/failed'))).toBe(true);
    expect(existsSync(join(desktop.data, 'engines/9/failed'))).toBe(true);
  });
});

describe('the window', () => {
  it('has no title bar: the page makes room for its buttons, and can maximise it', async () => {
    await desktop.start();
    const compact = (await desktop.shell('window', { action: 'insets' })) as { end: number };
    expect(compact.end).toBeGreaterThan(30);
    // All of the window's 860, but for the border it draws where nothing gives it a shadow.
    expect(await desktop.page('innerHeight')).toBeGreaterThanOrEqual(850);
    // The buttons keep their size, so larger text leaves them fewer of the page's pixels.
    await desktop.shell('pageZoom', 1.25);
    const large = (await desktop.shell('window', { action: 'insets' })) as { end: number };
    expect(large.end).toBeLessThan(compact.end);
    await expect(desktop.shell('window', { action: 'close' })).rejects.toThrow();
  });
});

describe('the list of apps', () => {
  it('has the AppImage, with an icon that stays when tippi ends', async () => {
    const appImage = join(desktop.home, 'My Apps/tippi.AppImage');
    await desktop.start({ APPIMAGE: appImage });
    const file = join(desktop.home, '.local/share/applications/dev.tippi.tippi.desktop');
    const entry = readFileSync(file, 'utf8');
    expect(entry).toContain(`Exec="${appImage}"\n`);
    expect(entry).toContain(`Icon=${join(desktop.data, 'icon.png')}\n`);
    expect(existsSync(join(desktop.data, 'icon.png'))).toBe(true);
  });

  it('writes its entry at every start, so a desktop that dropped it looks again', async () => {
    const env = { APPIMAGE: join(desktop.home, 'tippi.AppImage') };
    const app = await desktop.start(env);
    const file = join(desktop.home, '.local/share/applications/dev.tippi.tippi.desktop');
    utimesSync(file, 0, 0);
    app.kill('SIGKILL');
    await once(app, 'exit');
    await desktop.launch(env);
    await vi.waitFor(() => expect(statSync(file).mtimeMs).toBeGreaterThan(0), wait);
  });
});

describe('open at login', () => {
  it('starts the AppImage in the background, and stops when switched off', async () => {
    await desktop.start({ APPIMAGE: '/opt/my apps/tippi.AppImage' });
    expect(await desktop.shell('loginItem', 'status')).toBe(false);
    expect(await desktop.shell('loginItem', true)).toBe(true);
    const file = join(desktop.home, '.config/autostart/dev.tippi.tippi.desktop');
    expect(readFileSync(file, 'utf8')).toContain('Exec="/opt/my apps/tippi.AppImage" --background');
    expect(await desktop.shell('loginItem', false)).toBe(false);
    expect(existsSync(file)).toBe(false);
  });
});

describe('a new app', () => {
  /** An AppImage as far as tippi can tell: a program at a path of its own. */
  const appImage = (path: string, name: string, selfTest: 0 | 1) => {
    const started = join(desktop.home, 'started');
    writeFileSync(
      path,
      `#!/bin/sh\n[ "$1" = --self-test ] && exit ${selfTest}\necho "${name} $*" >> "${started}"\n`,
    );
    chmodSync(path, 0o755);
    return { path, started, text: readFileSync(path, 'utf8') };
  };

  it('takes the old one’s place, and starts once the old one has ended', async () => {
    const own = appImage(join(desktop.home, 'My tippi.AppImage'), 'old', 0);
    const next = appImage(join(desktop.home, 'download'), 'new', 0);
    chmodSync(next.path, 0o600);
    const app = await desktop.start({ APPIMAGE: own.path });
    const ended = once(app, 'exit');
    await desktop.line({ event: 'update', action: 'install-app', file: next.path });
    await ended;
    await vi.waitFor(() => expect(readFileSync(own.started, 'utf8')).toBe('new \n'), wait);
    expect(readFileSync(own.path, 'utf8')).toBe(next.text);
  });

  it('that is for later is there at the next start, while this one carries on', async () => {
    const own = appImage(join(desktop.home, 'tippi.AppImage'), 'old', 0);
    const next = appImage(join(desktop.home, 'download'), 'new', 0);
    const app = await desktop.start({ APPIMAGE: own.path });
    await desktop.line({ event: 'update', action: 'install-app-on-quit', file: next.path });
    await vi.waitFor(() => expect(readFileSync(own.path, 'utf8')).toBe(next.text), wait);
    expect(app.exitCode).toBeNull();
    expect(existsSync(own.started)).toBe(false);
  });

  it('that doesn’t work here is refused, and tippi says so', async () => {
    const own = appImage(join(desktop.home, 'tippi.AppImage'), 'old', 0);
    const broken = appImage(join(desktop.home, 'download'), 'new', 1);
    const app = await desktop.start({ APPIMAGE: own.path });
    await desktop.line({ event: 'update', action: 'install-app', file: broken.path });
    await vi.waitFor(
      async () =>
        expect(await desktop.received()).toContainEqual({
          event: 'app-update',
          state: { kind: 'failed' },
        }),
      wait,
    );
    expect(app.exitCode).toBeNull();
    expect(readFileSync(own.path, 'utf8')).toBe(own.text);
    expect(existsSync(`${own.path}.new`)).toBe(false);
  });
});
