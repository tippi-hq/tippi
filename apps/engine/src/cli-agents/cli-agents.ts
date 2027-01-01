import { execFile } from 'node:child_process';
import { access, constants, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { McpServer } from '@agentclientprotocol/sdk';
import { type AvailableModel, SubscriptionSourceKind } from '@tippi/protocol';
import { COMPUTER } from '../platform.js';
import { GRANT_SERVER_NAME } from './tool-grants.js';

const run = promisify(execFile);

export type CliAgentKind = 'claude-code' | 'codex' | 'antigravity' | 'opencode';

export interface CliLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** The MCP servers to hand over in the ACP session; a CLI may take them in `env` instead. */
  mcpServers: McpServer[];
  /** Where the CLI is installed, readable in its sandboxed runs. */
  readable: string[];
  /** For a CLI told its model in the session: which of those it offers there. */
  model?: (offered: readonly string[]) => string;
}

/**
 * How long a CLI agent may wait on one of our tools: a call that needs the user's approval is
 * held open until they decide (SAFE-2). After that the agent gives up and the approval expires.
 */
const TOOL_WAIT_SECONDS = 24 * 60 * 60;

/** Thrown when the user's own CLI isn't installed: subscriptions run through it (MOD-2). */
export class CliMissingError extends Error {
  constructor(readonly kind: CliAgentKind) {
    super(`${CLI_NAMES[kind]} isn't installed on this ${COMPUTER}`);
    this.name = 'CliMissingError';
  }
}

export const CLI_NAMES: Record<CliAgentKind, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
};

/**
 * Apps started from Finder get a minimal PATH, so the places installers put these CLIs are
 * searched too.
 */
function searchPath(): string[] {
  const home = homedir();
  const fromEnv = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const common = [
    join(home, '.local', 'bin'),
    join(home, '.claude', 'local'),
    ...(process.platform === 'win32'
      ? [join(process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'agy', 'bin')]
      : [openCodeBin(), '/opt/homebrew/bin', '/usr/local/bin']),
  ];
  return [...new Set([...fromEnv, ...common])];
}

/** Where OpenCode's installer puts the command. */
const openCodeBin = () => join(homedir(), '.opencode', 'bin');

/** The environment for running a CLI outside a sandbox: the user's own, without tippi's settings. */
export function cliEnv(): NodeJS.ProcessEnv {
  const own = Object.entries(process.env).filter(([name]) => !name.startsWith('TIPPI_'));
  return { ...Object.fromEntries(own), PATH: searchPath().join(delimiter) };
}

/** The first executable named `binary` on the search path. */
export async function which(binary: string): Promise<string | undefined> {
  for (const dir of searchPath()) {
    if (process.platform === 'win32') {
      const found = await windowsProgram(dir, binary);
      if (found) return found;
      continue;
    }
    const candidate = join(dir, binary);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not in this directory; keep looking.
    }
  }
  return undefined;
}

/**
 * `binary` in `dir` on Windows: `binary.exe`, or the one that npm's `binary.cmd` starts. Only a
 * program is returned, never a script: Windows runs those through a shell, which would read what
 * an agent passes them as commands.
 */
async function windowsProgram(dir: string, binary: string): Promise<string | undefined> {
  const shim = await readFile(join(dir, `${binary}.cmd`), 'utf8').catch(() => undefined);
  const installed = shim?.match(/"%~?dp0%?\\([^"]+\.exe)"\s+%\*/i)?.[1];
  for (const name of [`${binary}.exe`, ...(installed ? [installed] : [])]) {
    const program = join(dir, name);
    if (
      await access(program).then(
        () => true,
        () => false,
      )
    )
      return program;
  }
  return undefined;
}

/**
 * How to start each CLI as an ACP agent speaking over stdio, lending it `mcpServers`. The engine
 * runs it in the project's sandbox, which bounds everything it does (WS-7). With `ownTools`
 * its own tools are on, without its own sandbox or permission prompts; without, its own tools
 * ask, and are refused. `codexPath` finds or installs the Codex CLI, which the app doesn't ship.
 */
export async function launchSpec(
  kind: CliAgentKind,
  modelId: string,
  mcpServers: McpServer[],
  codexPath: () => Promise<string>,
  ownTools: boolean,
): Promise<CliLaunch> {
  const model = modelId === 'default' ? '' : modelId;
  switch (kind) {
    case 'claude-code': {
      const claude = await which('claude');
      if (!claude) throw new CliMissingError(kind);
      // Same extension as this module: .js when built, .ts when tests run the sources.
      const adapter = fileURLToPath(
        new URL(`./claude-acp${extname(fileURLToPath(import.meta.url))}`, import.meta.url),
      );
      return {
        command: process.execPath,
        args: ['--disable-warning=ExperimentalWarning', adapter],
        env: {
          TIPPI_CLAUDE_PATH: claude,
          TIPPI_CLAUDE_MODEL: model,
          MCP_TOOL_TIMEOUT: String(TOOL_WAIT_SECONDS * 1000),
          TIPPI_CLAUDE_OWN_TOOLS: ownTools ? '1' : '',
          CLAUDE_CODE_USE_POWERSHELL_TOOL: process.platform === 'win32' ? '1' : '',
        },
        mcpServers,
        readable: [await installFolder(claude)],
      };
    }
    case 'codex': {
      // The adapter is bundled (Apache-2.0); it uses the user's own Codex sign-in.
      const entry = fileURLToPath(import.meta.resolve('@agentclientprotocol/codex-acp'));
      // Servers handed over in the session get Codex's 60 s tool timeout, which the adapter won't
      // let us change; declared in its config, they can wait for an approval.
      const codex = await codexPath();
      return {
        command: process.execPath,
        args: [entry],
        env: {
          CODEX_PATH: codex,
          // It asks Windows for the home folder, which is that of the account commands run as.
          ...(process.platform === 'win32' ? { CODEX_HOME: join(homedir(), '.codex') } : {}),
          CODEX_CONFIG: JSON.stringify({ mcp_servers: codexServers(mcpServers) }),
          // Full access asks nothing. Read-only asks before anything that changes something,
          // and is refused; its default mode would run commands without asking.
          INITIAL_AGENT_MODE: ownTools ? 'agent-full-access' : 'read-only',
        },
        mcpServers: [],
        readable: [await installFolder(codex)],
      };
    }
    case 'antigravity': {
      const agy = await which('agy');
      if (!agy) throw new CliMissingError(kind);
      return {
        command: agy,
        args: [
          'acp',
          '--disable-telemetry',
          ...(ownTools ? ['--dangerously-skip-permissions'] : []),
        ],
        env: {},
        mcpServers,
        readable: [await installFolder(agy)],
      };
    }
    case 'opencode': {
      const opencode = await openCodePath();
      if (!opencode) throw new CliMissingError(kind);
      const settings = ownTools ? await openCodeSettings() : undefined;
      return {
        command: opencode,
        args: ['acp'],
        env: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify(openCodeConfig(mcpServers, ownTools)),
          ...(settings ? { OPENCODE_CONFIG_DIR: settings } : {}),
          // Settings can name commands to run, so an agent that may not run any gets none of them.
          ...(ownTools ? {} : { OPENCODE_CONFIG_PROJECT_DISABLE: '1' }),
        },
        mcpServers: [],
        readable: [await installFolder(opencode)],
        model: (offered) => model || startingOpenCodeModel(offered),
      };
    }
  }
}

/** The oldest OpenCode whose `acp` and settings work the way tippi uses them. */
const OPENCODE_VERSION = '2.7.0';

/**
 * The subscriptions tippi can use on this computer. OpenCode isn't on Windows yet: the sandbox
 * there can't give it a home of its own.
 */
export const offeredSubscriptions = (platform = process.platform) =>
  SubscriptionSourceKind.options.filter((kind) => kind !== 'opencode' || platform !== 'win32');

/** The first new enough: an old one on PATH mustn't hide the one we installed. */
export async function openCodePath(): Promise<string | undefined> {
  if (!offeredSubscriptions().includes('opencode')) return undefined;
  for (const path of [await which('opencode'), join(openCodeBin(), 'opencode')]) {
    if (path && (await isAtLeast(path, OPENCODE_VERSION))) return path;
  }
  return undefined;
}

/** The user's own OpenCode settings, if they have any. By real path: dotfiles are often links. */
function openCodeSettings(): Promise<string | undefined> {
  return realpath(join(homedir(), '.config', 'opencode')).catch(() => undefined);
}

/** One of Zen's free models, for who has no Go subscription: the others may use credits. */
export const FREE_OPENCODE_MODEL = 'opencode/big-pickle';

/** The model for a job that names none: the subscription's first, or else a free one. */
const startingOpenCodeModel = (offered: readonly string[]) =>
  offered.find((id) => id.startsWith('opencode-go/')) ?? FREE_OPENCODE_MODEL;

/** Our say over OpenCode's settings: it ranks above the user's and the project's. */
function openCodeConfig(servers: McpServer[], ownTools: boolean): Record<string, unknown> {
  const rule = (action: string, effect: 'allow' | 'deny') => ({ action, resource: '*', effect });
  return {
    permissions: ownTools
      ? [rule('*', 'allow')]
      : [rule('*', 'deny'), rule(`${GRANT_SERVER_NAME}_*`, 'allow')],
    mcp: {
      servers: Object.fromEntries(
        httpServers(servers).map(({ name, url, headers }) => [
          name,
          {
            type: 'remote',
            url,
            headers,
            oauth: false,
            // Each tool by itself, not as something to write code against.
            codemode: false,
            timeout: { execution: TOOL_WAIT_SECONDS * 1000 },
          },
        ]),
      ),
    },
    // Set by the sandbox: a shell without what only OpenCode itself should be told.
    shell: '{env:TIPPI_OPENCODE_SHELL}',
    // One project's runs share their history with another's, and would start its timers.
    automations: false,
    update: 'disable',
  };
}

/** Whether `<path> --version` is at least `minimum`. */
export async function isAtLeast(path: string, minimum: string): Promise<boolean> {
  try {
    const { stdout } = await run(path, ['--version'], { timeout: 5_000 });
    const found = /(\d+)\.(\d+)\.(\d+)/.exec(stdout);
    if (!found) return false;
    const have = found.slice(1).map(Number);
    const want = minimum.split('.').map(Number);
    for (let index = 0; index < 3; index++) {
      const difference = (have[index] ?? 0) - (want[index] ?? 0);
      if (difference !== 0) return difference > 0;
    }
    return true;
  } catch {
    // It didn't run: a broken install is the same as none.
    return false;
  }
}

/**
 * The folder a CLI's real binary is in, past the symlinks installers put on PATH. One that
 * isn't there fails when it starts, with the CLI's own error.
 */
export async function installFolder(binary: string): Promise<string> {
  const real = await realpath(binary).catch(() => binary);
  // An npm install runs `bin/codex.js`, which loads its binary from the package's `vendor`.
  const folder = dirname(real);
  return basename(folder) === 'bin' && real.endsWith('.js') ? dirname(folder) : folder;
}

/** The servers we lend, for a CLI that takes them in its config: all of ours are HTTP. */
function httpServers(servers: McpServer[]) {
  return servers.flatMap((server) =>
    'type' in server && server.type === 'http'
      ? [
          {
            name: server.name,
            url: server.url,
            headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
          },
        ]
      : [],
  );
}

/** Codex's config entry for each server we lend. */
function codexServers(servers: McpServer[]): Record<string, unknown> {
  return Object.fromEntries(
    httpServers(servers).map(({ name, url, headers }) => [
      name,
      { url, http_headers: headers, tool_timeout_sec: TOOL_WAIT_SECONDS },
    ]),
  );
}

/** Models a subscription offers, for the model picker. OpenCode's are in `openCodeModels`. */
export async function cliModels(
  kind: Exclude<CliAgentKind, 'opencode'>,
): Promise<AvailableModel[]> {
  switch (kind) {
    case 'claude-code':
      if (!(await which('claude'))) throw new CliMissingError(kind);
      return CLAUDE_MODELS;
    case 'codex':
      return [DEFAULT_MODEL];
    case 'antigravity': {
      const agy = await which('agy');
      if (!agy) throw new CliMissingError(kind);
      return agyModels(agy);
    }
  }
}

export const DEFAULT_MODEL: AvailableModel = { id: 'default', name: 'Default model' };

/** Claude Code's own model aliases, which follow its latest models. */
const CLAUDE_MODELS: AvailableModel[] = [
  DEFAULT_MODEL,
  { id: 'opus', name: 'Opus' },
  { id: 'sonnet', name: 'Sonnet' },
  { id: 'haiku', name: 'Haiku' },
];

async function agyModels(agy: string): Promise<AvailableModel[]> {
  try {
    const { stdout } = await run(agy, ['models'], { timeout: 10_000 });
    const models = stdout
      .split('\n')
      .map((line) => line.split('\t'))
      .filter((cells): cells is [string, string] => cells.length >= 2 && Boolean(cells[0]))
      .map(([id, name]) => ({ id: id.trim(), name: name.trim() }));
    return [DEFAULT_MODEL, ...models];
  } catch {
    // Signed out or offline: the default model still works once signed in.
    return [DEFAULT_MODEL];
  }
}
