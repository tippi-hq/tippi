import { spawn } from 'node:child_process';
import { access, constants, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DetectedSource } from '@tippi/protocol';
import { log } from '../log.js';
import { OWN_GROUP, stopGroup } from '../sandbox/process-groups.js';
import type { SignInSandbox } from '../sandbox/sandbox.js';
import { powershell } from '../sandbox/shell-command.js';
import {
  CLI_NAMES,
  type CliAgentKind,
  cliEnv,
  cliModels,
  installFolder,
  offeredSubscriptions,
  openCodePath,
  which,
} from './cli-agents.js';
import { followInstall, installerDownload, type OnInstall } from './install-progress.js';
import { openPage } from './open-page.js';
import { openCodeModels, openCodeSignIns } from './opencode.js';

/**
 * Each CLI's own commands: who the user is signed in as, and signing in through the browser.
 * OpenCode's status is its answer, not its exit code: see `openCodeSignIns`.
 */
const COMMANDS: Record<CliAgentKind, { status?: string[]; login: string[] }> = {
  'claude-code': { status: ['auth', 'status'], login: ['auth', 'login'] },
  codex: { status: ['login', 'status'], login: ['login'] },
  antigravity: { status: ['login', '--status'], login: ['login'] },
  opencode: { login: ['auth', 'login', 'opencode', '--method', 'device', '--standalone'] },
};

const WINDOWS = process.platform === 'win32';

const SCRIPT = WINDOWS ? 'ps1' : 'sh';
/** The command each CLI adds, and its vendor's own installer. */
const INSTALLERS = {
  'claude-code': { binary: 'claude', url: `https://claude.ai/install.${SCRIPT}` },
  codex: { binary: 'codex', url: `https://chatgpt.com/codex/install.${SCRIPT}` },
  antigravity: { binary: 'agy', url: `https://antigravity.google/cli/install.${SCRIPT}` },
  opencode: { binary: 'opencode', url: 'https://opencode.ai/v2/install' },
} as const;
/** The CLIs found and installed here. Codex has its own way: see CodexInstall. */
type InstalledKind = Exclude<CliAgentKind, 'codex'>;

const findCli = (kind: InstalledKind) =>
  kind === 'opencode' ? openCodePath() : which(INSTALLERS[kind].binary);

const STATUS_TIMEOUT_MS = 10_000;

/**
 * Antigravity on Windows keeps a sign-in in the Credential Manager, which is closed to the accounts
 * its runs use. Signed in from inside the sandbox, it uses a file those runs can read instead.
 * OpenCode signs in where its runs look: tippi keeps that apart from the user's own OpenCode.
 */
const signsInSandboxed = (kind: CliAgentKind): kind is 'antigravity' | 'opencode' =>
  kind === 'opencode' || (WINDOWS && kind === 'antigravity');

/** An install or sign-in that didn't work, in words for the user. */
export class SignInError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SignInError';
  }
}

/** The CLI's path, installed first if it isn't on this computer. */
export async function installedCli(
  kind: InstalledKind,
  options: { signal: AbortSignal; fetchUrl: typeof fetch; onInstall: OnInstall },
): Promise<string> {
  if (!offeredSubscriptions().includes(kind)) {
    throw new SignInError('tippi can’t use OpenCode on Windows yet.');
  }
  const find = () => findCli(kind);
  const own = await find();
  if (own) return own;
  return followInstall(installerDownload(kind), options.onInstall, () =>
    installCli(kind, { ...options, find }),
  );
}

/** Installs a CLI with its vendor's installer, and returns where `find` then finds it. */
export async function installCli(
  kind: CliAgentKind,
  options: {
    signal: AbortSignal;
    fetchUrl: typeof fetch;
    find: () => Promise<string | undefined>;
    env?: Record<string, string>;
  },
): Promise<string> {
  const { signal, env } = options;
  try {
    const response = await options.fetchUrl(INSTALLERS[kind].url, { signal });
    // Read whole before it runs, so a dropped connection never runs half a script.
    const script = await response.text();
    const isScript = WINDOWS ? !script.trimStart().startsWith('<') : script.startsWith('#!');
    if (!response.ok || !isScript) {
      throw new Error(`The installer's page answered ${response.status}`);
    }
    const code = await runScript(script, { signal, env });
    if (code !== 0) throw new Error(`The installer exited with ${code}`);
    const installed = await options.find();
    if (!installed) throw new Error(`The installer left no ${INSTALLERS[kind].binary}`);
    return installed;
  } catch (error) {
    signal.throwIfAborted();
    throw installFailed(kind, error);
  }
}

/** Runs an installer to its end, and returns its exit code. */
async function runScript(script: string, options: RunOptions): Promise<number | null> {
  const env = { ...cliEnv(), ...options.env };
  if (!WINDOWS) return runCli('/bin/bash', ['-s'], { ...options, env, input: script });
  // From a file: PowerShell runs its input line by line, and carries on after one that failed.
  const folder = await mkdtemp(join(tmpdir(), 'tippi-install-'));
  try {
    const file = join(folder, 'install.ps1');
    // The mark says it is UTF-8, which the PowerShell in Windows doesn't assume.
    await writeFile(file, `\uFEFF${script}`);
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file];
    // Without the path newer PowerShells set, from whose modules this one can't load its own.
    // Windows takes a variable in any case, so each spelling of it goes.
    const own = Object.entries(env).filter(([name]) => name.toLowerCase() !== 'psmodulepath');
    return await runCli(powershell(), args, { ...options, env: Object.fromEntries(own) });
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 5 });
  }
}

export function installFailed(kind: CliAgentKind, cause: unknown): SignInError {
  return new SignInError(
    `Couldn’t install ${CLI_NAMES[kind]}. Check your internet connection and try again.`,
    { cause },
  );
}

/** Whether the CLI says the user is signed in. */
export async function isSignedIn(
  kind: CliAgentKind,
  path: string,
  sandbox: SignInSandbox,
  stop?: AbortSignal,
): Promise<boolean> {
  try {
    const timeout = AbortSignal.timeout(STATUS_TIMEOUT_MS);
    const signal = stop ? AbortSignal.any([stop, timeout]) : timeout;
    if (kind === 'opencode') {
      return (await openCodeSignIns(path, sandbox, signal)).some(({ expired }) => !expired);
    }
    return (await runSignIn(kind, path, 'status', sandbox, { signal })) === 0;
  } catch {
    stop?.throwIfAborted();
    // It didn't run or answer: signing in again is the way forward either way.
    return false;
  }
}

/**
 * Signs in with the CLI's own command, which opens the browser and keeps the credentials to
 * itself: tippi never sees them (MOD-2). `onUrl` gets the page it opened, for a browser that didn't.
 */
export async function signInCli(
  kind: CliAgentKind,
  path: string,
  sandbox: SignInSandbox,
  options: { signal: AbortSignal; onUrl: (url: string) => void },
): Promise<void> {
  let output = '';
  let found = false;
  const code = await runSignIn(kind, path, 'login', sandbox, {
    signal: options.signal,
    onOutput: (text) => {
      if (found) return;
      output += text;
      // The space after it says the address arrived whole.
      const url = /(https:\/\/\S+)\s/.exec(output)?.[1];
      if (!url || !URL.canParse(url)) return;
      found = true;
      options.onUrl(url);
      // From the sandbox it can't open the browser. tippi's own page has the link, should this fail.
      // The error isn't logged: it quotes the address, which holds this sign-in's secrets.
      if (signsInSandboxed(kind)) {
        openPage(url).catch(() => log.warn('sign_in.no_browser', { kind }));
      }
    },
  });
  if (code !== 0) throw new SignInError('Sign-in didn’t finish. Try again.');
}

/** Runs one of a CLI's sign-in commands, where its runs will find what it saves. */
async function runSignIn(
  kind: CliAgentKind,
  path: string,
  command: 'status' | 'login',
  sandbox: SignInSandbox,
  options: RunOptions,
): Promise<number | null> {
  const args = COMMANDS[kind][command] ?? [];
  if (!signsInSandboxed(kind)) return runCli(path, args, options);
  const readable = [await installFolder(path)];
  const launch = await sandbox.launchSignIn(kind, [path, ...args], readable);
  return runCli(launch.command, launch.args, { ...options, env: launch.env, cwd: launch.cwd });
}

/** Subscriptions whose CLI is on this computer, with the models each offers. */
export async function detectCliAgents(sandbox: SignInSandbox): Promise<DetectedSource[]> {
  const found = await Promise.all([
    detectInstalled('claude-code', sandbox),
    detectCodex(),
    detectInstalled('antigravity', sandbox),
    detectOpenCode(sandbox),
  ]);
  return found.filter((source) => source !== undefined);
}

async function detectInstalled(
  kind: 'claude-code' | 'antigravity',
  sandbox: SignInSandbox,
): Promise<DetectedSource | undefined> {
  const path = await which(INSTALLERS[kind].binary);
  if (!path) return undefined;
  const [models, ready] = await Promise.all([cliModels(kind), isSignedIn(kind, path, sandbox)]);
  return { kind, baseUrl: null, models, ready };
}

/** Codex counts by its sign-in alone: tippi installs the CLI if the user's is missing or old. */
async function detectCodex(): Promise<DetectedSource | undefined> {
  try {
    await access(join(homedir(), '.codex', 'auth.json'), constants.R_OK);
  } catch {
    return undefined;
  }
  return { kind: 'codex', baseUrl: null, models: await cliModels('codex'), ready: true };
}

/** Without a sign-in it offers only what anyone gets for free, which isn't the subscription. */
async function detectOpenCode(sandbox: SignInSandbox): Promise<DetectedSource | undefined> {
  const path = await openCodePath();
  if (!path) return undefined;
  const ready = await isSignedIn('opencode', path, sandbox);
  return {
    kind: 'opencode',
    baseUrl: null,
    models: ready ? await openCodeModels(sandbox) : [],
    ready,
  };
}

interface RunOptions {
  signal: AbortSignal;
  /** All of its environment, if not the user's own. */
  env?: NodeJS.ProcessEnv | undefined;
  cwd?: string;
  input?: string;
  onOutput?: (text: string) => void;
}

/** Runs a command to its end and returns its exit code. Aborting stops it and all it started. */
function runCli(command: string, args: string[], options: RunOptions): Promise<number | null> {
  const { signal, env = cliEnv(), cwd = homedir(), input, onOutput } = options;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // Its own process group, so stopping it also stops what an installer started.
    const child = spawn(command, args, {
      cwd,
      env,
      ...OWN_GROUP,
    });
    const stop = () => {
      if (child.pid) stopGroup(child.pid, child);
      reject(signal.reason);
    };
    signal.addEventListener('abort', stop, { once: true });
    child.once('error', (error) => {
      signal.removeEventListener('abort', stop);
      reject(error);
    });
    // Not `close`: a helper the CLI leaves running keeps its output open.
    child.once('exit', (code) => {
      signal.removeEventListener('abort', stop);
      resolve(code);
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (text: string) => onOutput?.(text));
    }
    // A command that ends before reading its input closes the pipe; its exit code says why.
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}
