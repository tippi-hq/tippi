import type { EnvironmentSpec, SandboxStatus } from '@dotkin/protocol';
import type { Clock } from '../clock.js';
import type { EngineEvents } from '../events.js';
import { log } from '../log.js';
import { SANDBOX_ROOT } from '../workspaces/paths.js';
import { Environment } from './environment.js';
import { SandboxError, type SandboxProvider } from './provider.js';

export interface SandboxConfig {
  image: string;
  cpus: number;
  memoryMiB: number;
  /** Pause after this long without a command (WS-3). */
  idleMs: number;
}

export interface RunOptions {
  argv: string[];
  /** Path inside the sandbox; defaults to `/workspace`. */
  cwd?: string;
  signal: AbortSignal;
  /** Shown in the terminal pane before the output. */
  display?: string;
  /** Keep the output out of the terminal pane (e.g. the browser helper's screenshots). */
  quiet?: boolean;
}

export interface RunResult {
  exitCode: number;
  /** The end of stdout and stderr, interleaved, for the model. */
  output: string;
}

const OUTPUT_TAIL = 16_000;
/** Quiet runs return machine output (screenshots), so they keep far more. */
const QUIET_OUTPUT_LIMIT = 8_000_000;
const ENV_ROOT = `${SANDBOX_ROOT}/.dotkin/env`;
/** Install folders live in the workspace, so they move with it (WS-5). */
const SANDBOX_PATH = [
  `${ENV_ROOT}/npm/bin`,
  `${ENV_ROOT}/venv/bin`,
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
].join(':');

/**
 * Starts each workspace's sandbox when something needs it, pauses it when idle, and rebuilds
 * its environment (recorded installs, registered services) on a fresh start.
 */
export class SandboxManager {
  readonly #starting = new Map<string, Promise<void>>();
  readonly #idle = new Map<string, NodeJS.Timeout>();
  #provider: Promise<SandboxProvider | undefined> | undefined;

  constructor(
    private readonly deps: {
      provider: () => Promise<SandboxProvider | undefined>;
      config: SandboxConfig;
      events: EngineEvents;
      clock: Clock;
      root: (workspaceId: string) => string;
      tenantOf: (workspaceId: string) => Promise<string | undefined>;
    },
  ) {}

  environment(workspaceId: string): Environment {
    return new Environment(this.deps.root(workspaceId));
  }

  async status(workspaceId: string): Promise<SandboxStatus> {
    const provider = await this.#getProvider();
    if (!provider) return { state: 'unavailable', provider: null };
    return { state: await provider.state(workspaceId), provider: provider.name };
  }

  /** Run a command, starting the sandbox first if needed. Output streams to the pane. */
  async run(workspaceId: string, options: RunOptions): Promise<RunResult> {
    return this.#exec(await this.#ensure(workspaceId), workspaceId, options);
  }

  /** Run in a sandbox already started. Used while starting, when `run` would wait on itself. */
  async #exec(
    provider: SandboxProvider,
    workspaceId: string,
    options: RunOptions,
  ): Promise<RunResult> {
    this.#clearIdle(workspaceId);
    const tenantId = await this.deps.tenantOf(workspaceId);
    const publish = (stream: 'command' | 'stdout' | 'stderr' | 'exit', data: string) => {
      if (tenantId) {
        this.deps.events.emit({
          tenantId,
          event: { type: 'sandbox.output', workspaceId, stream, data },
        });
      }
    };
    publish('command', options.display ?? options.argv.join(' '));
    let output = '';
    const limit = options.quiet ? QUIET_OUTPUT_LIMIT : OUTPUT_TAIL;
    const collect = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      output = (output + text).slice(-limit);
      if (!options.quiet) publish(stream, text);
    };
    try {
      const { exitCode } = await provider.exec(workspaceId, {
        argv: options.argv,
        cwd: options.cwd ?? SANDBOX_ROOT,
        env: { PATH: SANDBOX_PATH, VIRTUAL_ENV: `${ENV_ROOT}/venv`, HOME: '/home/agent' },
        signal: options.signal,
        onStdout: collect('stdout'),
        onStderr: collect('stderr'),
      });
      publish('exit', String(exitCode));
      return { exitCode, output };
    } finally {
      this.#scheduleIdle(workspaceId);
    }
  }

  async pause(workspaceId: string): Promise<void> {
    const provider = await this.#getProvider();
    if (!provider) return;
    this.#clearIdle(workspaceId);
    await provider.pause(workspaceId);
    await this.#publishState(workspaceId);
  }

  /** Start registered services that aren't running. Safe to call repeatedly (WS-6). */
  async startServices(workspaceId: string, signal: AbortSignal): Promise<void> {
    await this.#startServices(await this.#ensure(workspaceId), workspaceId, signal);
  }

  async #startServices(
    provider: SandboxProvider,
    workspaceId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const spec = await this.environment(workspaceId).read();
    for (const service of spec.services) {
      await this.#exec(provider, workspaceId, {
        argv: ['sh', '-c', START_SERVICE, 'start-service', service.name, service.command],
        cwd: service.cwd,
        signal,
        display: `start service ${service.name}`,
      });
    }
  }

  stopAll(): void {
    for (const timer of this.#idle.values()) clearTimeout(timer);
    this.#idle.clear();
  }

  #getProvider(): Promise<SandboxProvider | undefined> {
    this.#provider ??= this.deps.provider();
    return this.#provider;
  }

  /** Start or resume once per workspace at a time; a fresh sandbox replays its environment. */
  async #ensure(workspaceId: string): Promise<SandboxProvider> {
    const provider = await this.#getProvider();
    if (!provider) {
      throw new SandboxError(
        'No sandbox is available on this machine. On a Mac, use the Dotkin app; elsewhere, install Docker.',
      );
    }
    let starting = this.#starting.get(workspaceId);
    if (!starting) {
      starting = this.#start(provider, workspaceId).finally(() =>
        this.#starting.delete(workspaceId),
      );
      this.#starting.set(workspaceId, starting);
    }
    await starting;
    return provider;
  }

  async #start(provider: SandboxProvider, workspaceId: string): Promise<void> {
    const before = await provider.state(workspaceId);
    if (before === 'running') return;
    const { image, cpus, memoryMiB } = this.deps.config;
    await provider.start({
      id: workspaceId,
      image,
      workspacePath: this.deps.root(workspaceId),
      cpus,
      memoryMiB,
    });
    log.info('sandbox.started', { workspaceId, from: before, provider: provider.name });
    await this.#publishState(workspaceId);
    // Starting happens outside any one task, so it isn't cancelled by one being stopped.
    const signal = new AbortController().signal;
    if (before === 'missing') await this.#replayInstalls(provider, workspaceId, signal);
    if (before !== 'paused') await this.#startServices(provider, workspaceId, signal);
  }

  async #replayInstalls(
    provider: SandboxProvider,
    workspaceId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const spec: EnvironmentSpec = await this.environment(workspaceId).read();
    for (const install of spec.installs) {
      if (install.manager !== 'apt') continue;
      // npm and pip installs live in the workspace folder already; apt goes to the root disk.
      const result = await this.#exec(provider, workspaceId, {
        argv: installCommand('apt', install.packages),
        signal,
      });
      if (result.exitCode !== 0) log.warn('sandbox.replay_failed', { workspaceId });
    }
  }

  #scheduleIdle(workspaceId: string): void {
    this.#clearIdle(workspaceId);
    const timer = setTimeout(() => {
      this.#idle.delete(workspaceId);
      this.pause(workspaceId).catch((error: unknown) =>
        log.warn('sandbox.pause_failed', { workspaceId, error: String(error) }),
      );
    }, this.deps.config.idleMs);
    timer.unref();
    this.#idle.set(workspaceId, timer);
  }

  #clearIdle(workspaceId: string): void {
    const timer = this.#idle.get(workspaceId);
    if (timer) clearTimeout(timer);
    this.#idle.delete(workspaceId);
  }

  async #publishState(workspaceId: string): Promise<void> {
    const tenantId = await this.deps.tenantOf(workspaceId);
    if (!tenantId) return;
    const { state } = await this.status(workspaceId);
    this.deps.events.emit({ tenantId, event: { type: 'sandbox.state', workspaceId, state } });
  }
}

/**
 * Starts a service once: a live pid file means it is already running. The name and command
 * arrive as arguments, never spliced into the script.
 */
const START_SERVICE = [
  'set -e',
  'dir=/workspace/.dotkin/services',
  'mkdir -p "$dir"',
  'pid="$dir/$1.pid"',
  'if [ -f "$pid" ] && kill -0 "$(cat "$pid")" 2>/dev/null; then exit 0; fi',
  'nohup sh -c "$2" > "$dir/$1.log" 2>&1 &',
  'echo $! > "$pid"',
].join('\n');

/** The command that installs packages with one manager, into the workspace where possible. */
export function installCommand(manager: 'apt' | 'npm' | 'pip', packages: string[]): string[] {
  switch (manager) {
    case 'apt':
      return [
        'sh',
        '-c',
        'sudo apt-get update -qq && sudo apt-get install -y -qq "$@"',
        'apt',
        ...packages,
      ];
    case 'npm':
      return ['npm', 'install', '--global', '--prefix', `${ENV_ROOT}/npm`, ...packages];
    case 'pip':
      return [
        'sh',
        '-c',
        `[ -d ${ENV_ROOT}/venv ] || uv venv -q ${ENV_ROOT}/venv; uv pip install -q --python ${ENV_ROOT}/venv "$@"`,
        'pip',
        ...packages,
      ];
  }
}
