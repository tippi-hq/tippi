import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import type { KeychainAnswerLine, KeychainRequestLine, ShellLine } from '@tippi/protocol';
import {
  type BuildFiles,
  type EngineBuild,
  FAILED_MARKER,
  newestBuild,
  readBuild,
  STARTED_MARKER,
} from './engine-build.js';
import { EngineLine } from './engine-lines.js';
import { launcher, readText, writeText } from './gio.js';
import { logError } from './log.js';
import { APP_FOLDER, DATA_FOLDER, LOG_FILE } from './paths.js';

export type EngineState =
  | { kind: 'starting' }
  | { kind: 'ready'; url: string; origin: string; token: string }
  | { kind: 'failed'; message: string };

const SIGTERM = 15;
const STOP_GRACE_MS = 5000;
const MAX_QUICK_FAILURES = 5;
/** An engine that stops sooner than this failed to start, if it was just downloaded. */
const START_GRACE_MS = 30_000;
/** A downloaded engine that says nothing for this long is stopped, which counts as failing. */
const READY_TIMEOUT_MS = 60_000;

const files: BuildFiles = {
  read: readText,
  list: (folder) => {
    try {
      const found: string[] = [];
      const names = Gio.File.new_for_path(folder).enumerate_children(
        'standard::name',
        Gio.FileQueryInfoFlags.NONE,
        null,
      );
      for (let each = names.next_file(null); each; each = names.next_file(null)) {
        found.push(each.get_name());
      }
      return found;
    } catch {
      // No engine was ever downloaded.
      return [];
    }
  },
};

export interface EngineEvents {
  state(state: EngineState): void;
  /** A line after the ready line. */
  line(line: EngineLine): void;
  /** The engine's output ended: what it reported no longer holds. */
  ended(): void;
  /** The engine asks for its master key, or to keep one. */
  keychain(request: KeychainRequestLine): Promise<KeychainAnswerLine>;
}

/**
 * Runs the newest engine as a child process, finds it through its ready line and restarts it if
 * it exits. A downloaded engine that will not start is marked failed, and the one before it runs
 * instead. Everything else is the engine's business.
 */
export class EngineProcess {
  state: EngineState = { kind: 'starting' };
  #child: Gio.Subprocess | undefined;
  #input: Gio.OutputStream | undefined;
  #running: EngineBuild | undefined;
  /** Downloaded builds that failed, in case their marker could not be written. */
  readonly #failed = new Set<number>();
  #quickFailures = 0;
  #stopping = false;

  constructor(private readonly events: EngineEvents) {}

  /** The version that runs, which may be newer than the app. */
  get version(): string | undefined {
    return this.#running && `${this.#running.version} (build ${this.#running.build})`;
  }

  start(): void {
    if (this.#child || this.#stopping) return;
    // Swapping engines keeps the page up until the new one is ready.
    if (this.state.kind !== 'ready') this.#show({ kind: 'starting' });
    let build: EngineBuild | undefined;
    try {
      const own = readBuild(files, APP_FOLDER, false);
      if (!own) throw new Error('build.json is missing from the app');
      build = newestBuild(files, own, DATA_FOLDER, own.build, this.#failed);
      this.#launch(build, own);
    } catch (error) {
      logError('engine.launch_failed', error);
      if (build?.downloaded) {
        // A download with a file missing: the one before it may run.
        this.#giveUpOn(build);
        this.start();
        return;
      }
      this.#show({ kind: 'failed', message: 'tippi’s engine could not start. Reinstall tippi.' });
    }
  }

  retry(): void {
    this.#quickFailures = 0;
    this.start();
  }

  /** Asks the engine to shut down cleanly, then forces it. */
  async stop(): Promise<void> {
    this.#stopping = true;
    const child = this.#child;
    if (!child) return;
    child.send_signal(SIGTERM);
    const cancel = after(STOP_GRACE_MS, () => child.force_exit());
    await child.wait_async(null);
    cancel();
    this.#child = undefined;
    this.#input = undefined;
  }

  /** The engine staged an update and reached a safe point: run the newest one in its place. */
  async restart(): Promise<void> {
    await this.stop();
    this.#stopping = false;
    this.#quickFailures = 0;
    this.start();
  }

  send(line: ShellLine): void {
    try {
      this.#input?.write_all(new TextEncoder().encode(`${JSON.stringify(line)}\n`), null);
    } catch (error) {
      logError('engine.write_failed', error);
    }
  }

  #launch(build: EngineBuild, own: EngineBuild): void {
    const start = launcher(Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
    GLib.mkdir_with_parents(GLib.path_get_dirname(LOG_FILE), 0o700);
    start.set_stderr_file_path(LOG_FILE);
    const environment = {
      TIPPI_HOME: DATA_FOLDER,
      TIPPI_WEB_DIR: `${build.root}/web`,
      TIPPI_ROLES_DIR: `${build.root}/roles`,
      TIPPI_PARENT_PID: String(new Gio.Credentials().get_unix_pid()),
      TIPPI_VERSION: build.version,
      TIPPI_BUILD: String(build.build),
      TIPPI_SHELL_BUILD: String(own.build),
      TIPPI_KEYCHAIN: 'app',
      ...(own.updatesUrl && { TIPPI_UPDATES_URL: own.updatesUrl }),
    };
    for (const [name, value] of Object.entries(environment)) start.setenv(name, value, true);
    const child = start.spawnv([
      `${build.root}/engine/node`,
      '--disable-warning=ExperimentalWarning',
      `${build.root}/engine/app/dist/main.js`,
    ]);
    this.#child = child;
    this.#input = child.get_stdin_pipe() ?? undefined;
    this.#running = build;
    const started = Date.now();
    this.#follow(child, build, started).catch((error: unknown) => {
      logError('engine.follow_failed', error);
      child.force_exit();
    });
  }

  /** Reads the engine's lines in order until its output ends, then sees why it did. */
  async #follow(child: Gio.Subprocess, build: EngineBuild, started: number): Promise<void> {
    const pipe = child.get_stdout_pipe();
    if (!pipe) throw new Error('The engine has no output to read');
    const lines = new Gio.DataInputStream({ base_stream: pipe });
    let ready = false;
    const unproven = build.downloaded && readText(`${build.root}/${STARTED_MARKER}`) === undefined;
    const cancels: (() => void)[] = [];
    if (unproven) {
      cancels.push(
        after(READY_TIMEOUT_MS, () => {
          if (!ready) child.send_signal(SIGTERM);
        }),
        after(START_GRACE_MS, () => {
          if (ready && this.#child === child) writeText(`${build.root}/${STARTED_MARKER}`, '');
        }),
      );
    }
    for (;;) {
      // A string, by the finish function chosen in gio.ts. The types know only the one with bytes.
      const [text] = await lines.read_line_async(GLib.PRIORITY_DEFAULT, null);
      if (text === null) break;
      const line = parse(String(text));
      if (!line) continue;
      if (line.event === 'keychain') {
        // Asked before the ready line too: opening the engine may need the key.
        this.events.keychain(line).then(
          (answer) => this.send(answer),
          (error: unknown) => logError('engine.key_answer_failed', error),
        );
      } else if (line.event === 'ready') {
        ready = true;
        const token = /[?&]token=([^&]+)/.exec(line.url)?.[1] ?? '';
        if (this.#child === child) {
          this.#show({
            kind: 'ready',
            url: line.url,
            origin: `http://127.0.0.1:${line.port}`,
            token,
          });
        }
      } else {
        this.events.line(line);
      }
    }
    await child.wait_async(null);
    for (const cancel of cancels) cancel();
    if (this.#child !== undefined && this.#child !== child) return;
    this.events.ended();
    if (!this.#stopping) this.#exited(build, Date.now() - started, unproven && !ready);
  }

  #exited(build: EngineBuild, ranFor: number, neverReady: boolean): void {
    this.#child = undefined;
    this.#input = undefined;
    logError('engine.exited', `build ${build.build} after ${Math.round(ranFor / 1000)} s`);
    const unproven = build.downloaded && readText(`${build.root}/${STARTED_MARKER}`) === undefined;
    if (unproven && (neverReady || ranFor < START_GRACE_MS)) {
      this.#giveUpOn(build);
      this.start();
      return;
    }
    this.#quickFailures = ranFor < START_GRACE_MS ? this.#quickFailures + 1 : 0;
    if (this.#quickFailures >= MAX_QUICK_FAILURES) {
      this.#show({
        kind: 'failed',
        message: `tippi’s engine keeps stopping. Its log is in ${LOG_FILE}.`,
      });
      return;
    }
    this.#show({ kind: 'starting' });
    after(1000 * 2 ** this.#quickFailures, () => this.start());
  }

  #giveUpOn(build: EngineBuild): void {
    this.#failed.add(build.build);
    try {
      writeText(`${build.root}/${FAILED_MARKER}`, '');
    } catch (error) {
      logError('engine.mark_failed', error);
    }
  }

  #show(state: EngineState): void {
    this.state = state;
    this.events.state(state);
  }
}

function parse(text: string): EngineLine | undefined {
  try {
    return EngineLine.parse(JSON.parse(text));
  } catch (error) {
    logError('engine.bad_line', error instanceof Error ? error.name : 'unknown');
    return undefined;
  }
}

/** Runs `then` once, unless cancelled first. */
function after(ms: number, then: () => void): () => void {
  let timer: number | undefined = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    timer = undefined;
    then();
    return GLib.SOURCE_REMOVE;
  });
  return () => {
    if (timer !== undefined) GLib.source_remove(timer);
    timer = undefined;
  };
}
