import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { uptime } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { CliSandbox } from '../cli-agents/acp-run.js';
import type { EngineEvents } from '../events.js';
import { log } from '../log.js';
import { workspaceDir } from '../workspaces/paths.js';
import {
  cliProjectFolders,
  GIT_PROTECTED,
  type SandboxPolicy,
  type SandboxProfile,
  sandboxPolicy,
} from './policy.js';
import { processEnv } from './process-env.js';
import { killGroup } from './process-groups.js';

/** No sandbox can run here, so nothing runs: commands never run unsandboxed (WS-3). */
export class SandboxError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SandboxError';
  }
}

/** One way to sandbox a process: Seatbelt on a Mac, bubblewrap on Linux. */
export interface SandboxBackend {
  readonly name: string;
  command(policy: ReturnType<typeof sandboxPolicy>, argv: readonly string[]): string[];
}

/** The backend for this machine, or why there is none. */
export type BackendCheck = { backend: SandboxBackend } | { problem: string };

export interface SandboxFolders {
  /** The user's home folder. */
  home: string;
  user: string;
  /** tippi's data folder: denied inside every sandbox, except each workspace's scratch. */
  tippiHome: string;
  /** Where workspace folders live (`~/tippi`). */
  workspaces: string;
  /** Code sandboxed CLI adapters run from: the engine and its Node runtime. */
  engineFiles: string[];
  /** Other files of the user's that tools read: what their git config includes. */
  userFiles: () => Promise<string[]>;
  /** Files the user's ssh config includes: ssh stops at one it can't read. */
  sshFiles: () => Promise<string[]>;
}

export interface RunOptions {
  argv: string[];
  /** Host folder inside the workspace. */
  cwd: string;
  signal: AbortSignal;
  /** Shown in the terminal pane before the output. */
  display?: string;
}

export interface RunResult {
  exitCode: number;
  /** The end of stdout and stderr, interleaved, for the model. */
  output: string;
}

/** A process to start, already wrapped in its sandbox. */
export interface Launch {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Called once it starts in its own process group, so it can be stopped. */
  started?(child: ChildProcess): void;
}

const OUTPUT_TAIL = 16_000;
/** How long after a command exits its last output may still arrive. */
const OUTPUT_GRACE_MS = 1000;
/** How long a cancelled command has to stop before it is killed. */
const KILL_GRACE_MS = 2000;
/** How deep to look for git repositories whose hooks and config stay read-only. */
const REPOSITORY_DEPTH = 4;
/** How deep submodules (and slashes in their names) go inside a git folder. */
const GIT_FOLDER_DEPTH = 6;
const NOT_REPOSITORIES = new Set(['node_modules', '.git', '.tippi', '.venv']);

/**
 * Runs every process an agent starts inside its workspace's sandbox (WS-3, WS-7): tippi's shell
 * tool, and each coding CLI's run. A sandbox is applied when a process starts and every process
 * it starts inherits it, so nothing it does reaches outside the workspace. There is nothing to
 * start or pause; without a working sandbox, nothing runs.
 */
export class Sandbox {
  /** Each workspace's process groups, by ID: the command or CLI run that leads each one. */
  readonly #groups = new Map<string, Map<number, Group>>();
  #backend: Promise<BackendCheck> | undefined;
  #path: Promise<string> | undefined;
  /** What the last engine left on record, read before anything new is recorded over it. */
  #leftovers: Leftovers | undefined;

  constructor(
    private readonly deps: {
      folders: SandboxFolders;
      events: EngineEvents;
      backend: () => Promise<BackendCheck>;
      path: () => Promise<{ path: string; complete: boolean }>;
      sshAgentSocket: string | undefined;
      lang: string | undefined;
      network: Record<string, string>;
      tenantOf: (workspaceId: string) => Promise<string | undefined>;
    },
  ) {
    this.#leftovers = readLeftovers(this.#groupsFile());
  }

  /** A workspace's folder on this machine (WS-2). */
  root(workspaceId: string): string {
    return workspaceDir(this.deps.folders.workspaces, workspaceId);
  }

  /** Whether commands can run here, and what sandboxes them. */
  async status(): Promise<{ available: boolean; name: string | null; problem: string | null }> {
    const check = await this.#check();
    return 'backend' in check
      ? { available: true, name: check.backend.name, problem: null }
      : { available: false, name: null, problem: check.problem };
  }

  /** Run a command under tippi's shell profile. Output streams to the terminal pane. */
  async run(workspaceId: string, options: RunOptions): Promise<RunResult> {
    const launch = await this.launch(workspaceId, { kind: 'shell' }, options.argv);
    const tenantId = await this.deps.tenantOf(workspaceId);
    const publish = (stream: 'command' | 'stdout' | 'stderr' | 'exit', data: string) => {
      if (!tenantId) return;
      this.deps.events.emit({
        tenantId,
        event: { type: 'sandbox.output', workspaceId, stream, data },
      });
    };
    publish('command', options.display ?? options.argv.join(' '));
    const result = await this.#spawn(workspaceId, launch, options, publish);
    publish('exit', String(result.exitCode));
    return result;
  }

  /**
   * `argv` wrapped in the workspace's sandbox under `profile`, with only the environment it
   * needs plus `env`. A CLI's own files (`readable`) are readable in its runs.
   */
  async launch(
    workspaceId: string,
    profile: SandboxProfile,
    argv: readonly string[],
    env: Record<string, string> = {},
    readable: readonly string[] = [],
    cwd?: string,
  ): Promise<Launch> {
    const check = await this.#check();
    if (!('backend' in check)) throw new SandboxError(check.problem);
    const { folders } = this.deps;
    const root = this.root(workspaceId);
    const scratch = join(folders.tippiHome, 'scratch', workspaceId);
    const temp = join(scratch, 'tmp');
    const cache = join(scratch, 'cache');
    const gitTemplate = join(cache, 'git-template');
    await Promise.all(
      [root, temp, cache, gitTemplate].map((dir) => mkdir(dir, { recursive: true })),
    );
    const found = await repositories(root);
    const gitFolders = (
      await Promise.all(found.map((repo) => gitFoldersOf(join(repo, '.git'))))
    ).flat();
    const gitFiles = gitFolders.flatMap((folder) =>
      GIT_PROTECTED.map((name) => join(folder, name)),
    );
    const tippiFolder = join(root, '.tippi');
    await refuseLinks(root, [tippiFolder, ...gitFiles]);
    // bubblewrap can only protect paths that exist, and a command must not make them.
    await Promise.all(
      [tippiFolder, ...gitFolders.map((folder) => join(folder, 'hooks'))].map((dir) =>
        mkdir(dir, { recursive: true }),
      ),
    );
    const cliFolders = cwd ? [...new Set([cwd, await realpath(cwd)])] : [];
    const input = {
      profile,
      home: folders.home,
      tippiHome: folders.tippiHome,
      workspacesRoot: folders.workspaces,
      workspaceRoot: root,
      temp,
      cache,
      engineFiles: [...folders.engineFiles, ...(await folders.userFiles()), ...readable],
      gitFiles,
      cliFolders,
      sshAgentSocket: this.deps.sshAgentSocket,
      sshFiles: await folders.sshFiles(),
    };
    // bubblewrap can only allow folders that exist.
    await Promise.all(cliProjectFolders(input).map((dir) => mkdir(dir, { recursive: true })));
    const policy = await withRealPaths(sandboxPolicy(input));
    const [command, ...args] = check.backend.command(policy, argv);
    if (!command) throw new SandboxError('Empty command');
    return {
      command,
      args,
      env: {
        ...processEnv({
          home: folders.home,
          user: folders.user,
          path: await this.path(),
          temp,
          cache,
          sshAgentSocket: this.deps.sshAgentSocket,
          lang: this.deps.lang,
          gitTemplate,
          workspacesRoot: [...new Set([folders.workspaces, await realpath(folders.workspaces)])],
          network: this.deps.network,
        }),
        ...env,
      },
    };
  }

  /** Starts a coding CLI's runs in this workspace's sandbox, with its own sign-in reachable. */
  forCli(workspaceId: string): CliSandbox {
    return async (cli, argv, env, readable, cwd) => ({
      ...(await this.launch(workspaceId, { kind: 'cli', cli }, argv, env, readable, cwd)),
      started: (child) => this.#track(workspaceId, child, 'cli'),
    });
  }

  /** The PATH commands run with: the user's own, read once. */
  path(): Promise<string> {
    this.#path ??= this.deps.path().then((found) => {
      // A bare stand-in is tried again next time, not kept until the app restarts.
      if (!found.complete) this.#path = undefined;
      return found.path;
    });
    return this.#path;
  }

  /**
   * Stop what a workspace's commands left running in the background, such as dev servers, and
   * any command still running. A coding agent's run still going is left to finish: it may be the
   * one asking.
   */
  async stop(workspaceId: string): Promise<void> {
    const stopping = this.#stop(workspaceId, false);
    this.#save();
    const gone = () => !stopping.some(({ id, leader }) => ours(id, leader));
    // Until they have stopped, so nothing they write lands after the caller goes on.
    const deadline = Date.now() + KILL_GRACE_MS;
    while (!gone() && Date.now() < deadline) await delay(50);
    for (const { id, leader } of stopping) if (ours(id, leader)) killGroup(id, 'SIGKILL');
    while (!gone() && Date.now() < deadline + KILL_GRACE_MS) await delay(50);
  }

  /**
   * Stop everything every workspace's commands and coding agents started, as the engine quits.
   * They stay on record: the next start kills any that ignored this.
   */
  stopAll(): void {
    for (const workspaceId of [...this.#groups.keys()]) {
      for (const { id, leader } of this.#stop(workspaceId, true)) {
        setTimeout(() => {
          if (ours(id, leader)) killGroup(id, 'SIGKILL');
        }, KILL_GRACE_MS).unref();
      }
    }
  }

  /** Kill what commands left running when the engine last stopped without cleaning up (a crash). */
  async stopLeftovers(): Promise<void> {
    const leftovers = this.#leftovers;
    if (!leftovers) return;
    // After a restart of the machine, every ID may belong to someone else.
    if (sameBoot(leftovers.recorded.boot)) {
      const running = await processStarts();
      for (const [id, startedAt] of Object.entries(leftovers.recorded.groups)) {
        const group = Number(id);
        if (ourLeftover(running.get(group) ?? [], startedAt, leftovers.savedAt)) {
          killGroup(group, 'SIGKILL');
        }
      }
    }
    this.#leftovers = undefined;
    this.#save();
  }

  /** Signal a workspace's groups to stop and forget them; returns those signalled. */
  #stop(workspaceId: string, cliRuns: boolean): { id: number; leader: ChildProcess }[] {
    const groups = this.#groups.get(workspaceId);
    if (!groups) return [];
    const stopping: { id: number; leader: ChildProcess }[] = [];
    for (const [id, group] of groups) {
      if (group.kind === 'cli' && running(group.leader) && !cliRuns) continue;
      if (ours(id, group.leader)) {
        killGroup(id, 'SIGTERM');
        stopping.push({ id, leader: group.leader });
      }
      groups.delete(id);
    }
    if (groups.size === 0) this.#groups.delete(workspaceId);
    return stopping;
  }

  /** Remember a process group a workspace's command or CLI run started, on disk too. */
  #track(workspaceId: string, leader: ChildProcess, kind: Group['kind']): void {
    if (leader.pid === undefined) return;
    this.#prune();
    const groups = this.#groups.get(workspaceId) ?? new Map<number, Group>();
    this.#groups.set(workspaceId, groups.set(leader.pid, { leader, kind, startedAt: Date.now() }));
    this.#save();
  }

  #groupsFile(): string {
    return join(this.deps.folders.tippiHome, 'scratch', 'process-groups.json');
  }

  /** Each group's ID and start, for `stopLeftovers` after a crash. Small, so written at once. */
  #save(): void {
    // Leftovers stay on record until they're dealt with, should this engine crash first.
    const leftovers = this.#leftovers;
    const groups =
      leftovers && sameBoot(leftovers.recorded.boot) ? { ...leftovers.recorded.groups } : {};
    for (const each of this.#groups.values()) {
      for (const [id, group] of each) groups[id] = group.startedAt;
    }
    const recorded: z.infer<typeof Recorded> = { boot: bootTime(), groups };
    mkdirSync(dirname(this.#groupsFile()), { recursive: true });
    writeFileSync(this.#groupsFile(), JSON.stringify(recorded));
  }

  /** Forget groups that are gone. */
  #prune(): void {
    for (const [workspaceId, groups] of this.#groups) {
      for (const [id, group] of groups) if (!ours(id, group.leader)) groups.delete(id);
      if (groups.size === 0) this.#groups.delete(workspaceId);
    }
  }

  #check(): Promise<BackendCheck> {
    this.#backend ??= this.deps.backend();
    return this.#backend;
  }

  /**
   * Run until the command exits. Background processes it started keep running, in its own
   * process group, until the engine stops, the workspace is restored, or the run is cancelled.
   */
  #spawn(
    workspaceId: string,
    launch: Launch,
    options: RunOptions,
    onOutput: (stream: 'stdout' | 'stderr', text: string) => void,
  ): Promise<RunResult> {
    options.signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const child = spawn(launch.command, launch.args, {
        cwd: options.cwd,
        env: launch.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
      const group = child.pid;
      this.#track(workspaceId, child, 'command');
      let output = '';
      const collect = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        output = (output + text).slice(-OUTPUT_TAIL);
        onOutput(stream, text);
      };
      child.stdout.on('data', collect('stdout'));
      child.stderr.on('data', collect('stderr'));
      const cancel = () => {
        if (group === undefined) return;
        killGroup(group, 'SIGTERM');
        // A command that ignores SIGTERM must not hold up the run.
        setTimeout(() => {
          if (ours(group, child)) killGroup(group, 'SIGKILL');
        }, KILL_GRACE_MS).unref();
      };
      options.signal.addEventListener('abort', cancel, { once: true });
      child.once('error', (error) => {
        options.signal.removeEventListener('abort', cancel);
        reject(new SandboxError('Could not start the command', { cause: error }));
      });
      let exitCode: number | undefined;
      const finish = () => {
        if (exitCode === undefined) return;
        options.signal.removeEventListener('abort', cancel);
        if (options.signal.aborted) reject(options.signal.reason);
        else resolve({ exitCode, output });
      };
      child.once('exit', (code, signal) => {
        exitCode = code ?? (signal ? 128 : 1);
        // Output still in the pipes comes before 'close'; a background process that holds them
        // open must not hold up the result.
        setTimeout(finish, OUTPUT_GRACE_MS).unref();
      });
      child.once('close', finish);
    });
  }
}

/**
 * The policy, also naming each path's real path: both sandboxes check the path a file really
 * has, and the user's dotfiles (or a CLI's whole folder) may be symlinks. Only symlinks a
 * sandboxed process can't have made are followed: inside a writable folder, one could point
 * anywhere, and the next run would allow whatever it points to.
 */
async function withRealPaths(policy: SandboxPolicy): Promise<SandboxPolicy> {
  const writable = policy.writable;
  const madeOutside = (path: string) => !writable.some((folder) => path.startsWith(folder + sep));
  const real = async (path: string): Promise<string> => {
    let trusted = path;
    while (!madeOutside(trusted) && dirname(trusted) !== trusted) trusted = dirname(trusted);
    for (let at = trusted; ; at = dirname(at)) {
      try {
        return join(await realpath(at), relative(at, path));
      } catch (error) {
        if (!isMissing(error) || dirname(at) === at) throw error;
      }
    }
  };
  const expand = async (paths: readonly string[]) => [
    ...new Set([...paths, ...(await Promise.all(paths.map(real)))]),
  ];
  return {
    home: await real(policy.home),
    writable: await expand(policy.writable),
    readOnly: await expand(policy.readOnly),
    memoryFolders: await expand(policy.memoryFolders),
    stateOnly: await Promise.all(
      policy.stateOnly.map(async ({ folders, state }) => ({
        folders: await expand(folders),
        state: await expand(state),
      })),
    ),
    fixed: await expand(policy.fixed),
    denied: await expand(policy.denied),
    readable: await expand(policy.readable),
    hidden: await expand(policy.hidden),
    revealed: await expand(policy.revealed),
    sockets: await expand(policy.sockets),
  };
}

function isMissing(error: unknown): boolean {
  return errorCode(error) === 'ENOENT';
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined;
}

/**
 * A repository's git folder and those inside it that git also reads: its submodules' (in
 * `modules`, under names that may hold slashes) and its linked worktrees'.
 */
async function gitFoldersOf(gitDir: string): Promise<string[]> {
  const found = [gitDir];
  const visit = async (dir: string, depth: number): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    for (const entry of entries.filter((each) => each.isDirectory())) {
      const folder = join(dir, entry.name);
      const isGitFolder = await lstat(join(folder, 'HEAD')).then(
        () => true,
        () => false,
      );
      if (isGitFolder) {
        found.push(folder);
        await visit(join(folder, 'modules'), depth + 1);
      } else if (depth < GIT_FOLDER_DEPTH) {
        await visit(folder, depth + 1);
      }
    }
  };
  await visit(join(gitDir, 'modules'), 0);
  await visit(join(gitDir, 'worktrees'), GIT_FOLDER_DEPTH);
  return found;
}

/** Git repositories in the workspace, a few levels deep. */
async function repositories(root: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (dir: string, depth: number): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      log.warn('sandbox.scan_failed', { error: String(error) });
      return;
    }
    if (entries.some((entry) => entry.name === '.git' && entry.isDirectory())) found.push(dir);
    if (depth >= REPOSITORY_DEPTH) return;
    for (const entry of entries) {
      if (entry.isDirectory() && !NOT_REPOSITORIES.has(entry.name)) {
        await visit(join(dir, entry.name), depth + 1);
      }
    }
  };
  await visit(root, 0);
  return found;
}

interface Group {
  leader: ChildProcess;
  kind: 'command' | 'cli';
  startedAt: number;
}

const Recorded = z.object({
  boot: z.number(),
  groups: z.record(z.string().regex(/^\d+$/), z.number()),
});

/** How far apart two readings of the machine's start time can be and still be the same start. */
const BOOT_TOLERANCE_MS = 60_000;
/** How far a process's start, read in whole seconds, can be from the time recorded for it. */
const START_TOLERANCE_MS = 5000;

function bootTime(): number {
  return Date.now() - uptime() * 1000;
}

function sameBoot(boot: number): boolean {
  return Math.abs(boot - bootTime()) < BOOT_TOLERANCE_MS;
}

interface Leftovers {
  recorded: z.infer<typeof Recorded>;
  /** When the last engine wrote the record. */
  savedAt: number;
}

/** The record of process groups the last engine left, if there is one tippi can read. */
function readLeftovers(file: string): Leftovers | undefined {
  try {
    const recorded = Recorded.parse(JSON.parse(readFileSync(file, 'utf8')));
    return { recorded, savedAt: statSync(file).mtimeMs };
  } catch (error) {
    if (!isMissing(error)) log.warn('sandbox.leftovers_unreadable', { code: errorCode(error) });
    return undefined;
  }
}

/**
 * A recorded group is still ours if its processes all started after ours did, and at least one
 * started before the engine last wrote its record: a group made since under a reused ID has
 * only processes started after that.
 */
function ourLeftover(starts: readonly number[], startedAt: number, savedAt: number): boolean {
  if (starts.length === 0) return false;
  if (starts.some((start) => start < startedAt - START_TOLERANCE_MS)) return false;
  return starts.some((start) => start <= savedAt + START_TOLERANCE_MS);
}

/** When each process group's processes started, read from `ps`. */
async function processStarts(): Promise<Map<number, number[]>> {
  const { stdout } = await promisify(execFile)('ps', ['-A', '-o', 'pgid=,etime='], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const now = Date.now();
  const groups = new Map<number, number[]>();
  for (const line of stdout.split('\n')) {
    const [group, elapsed] = line.trim().split(/\s+/);
    if (!group || !elapsed) continue;
    groups.set(Number(group), [
      ...(groups.get(Number(group)) ?? []),
      now - seconds(elapsed) * 1000,
    ]);
  }
  return groups;
}

/** `ps` elapsed time, `[[days-]hours:]minutes:seconds`, in seconds. */
function seconds(elapsed: string): number {
  const [days, clock = ''] = elapsed.includes('-') ? elapsed.split('-') : ['0', elapsed];
  const parts = clock.split(':').map(Number);
  const [hours = 0, minutes = 0, rest = 0] = parts.length === 3 ? parts : [0, ...parts];
  return ((Number(days) * 24 + hours) * 60 + minutes) * 60 + rest;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function running(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/**
 * Whether a process group is still the one our command started. Once its leader has exited, a
 * process with the group's ID is someone else's: only a leader's ID becomes a group's ID.
 */
function ours(group: number, leader: ChildProcess): boolean {
  if (running(leader)) return true;
  return !signalable(group) && signalable(-group);
}

/** Whether a process (or, negative, a process group) exists. */
function signalable(id: number): boolean {
  try {
    process.kill(id, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, but belongs to someone else.
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

/**
 * Refuse to run when a path tippi protects inside the workspace is a symbolic link: an earlier
 * command could have made it, and the sandbox would then protect, or open up, what it points to.
 */
async function refuseLinks(root: string, paths: readonly string[]): Promise<void> {
  for (const path of paths) {
    const info = await lstat(path).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (info?.isSymbolicLink()) {
      throw new SandboxError(
        `${relative(root, path)} is a symbolic link, so commands can’t run safely here. Remove the link to run them again.`,
      );
    }
  }
}
