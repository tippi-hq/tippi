import { execFile } from 'node:child_process';
import { access, constants, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { McpServer } from '@agentclientprotocol/sdk';
import type { AvailableModel, DetectedSource } from '@tippi/protocol';
import { COMPUTER } from '../platform.js';

export type CliAgentKind = 'claude-code' | 'codex' | 'antigravity';

export interface CliLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** The MCP servers to hand over in the ACP session; a CLI may take them in `env` instead. */
  mcpServers: McpServer[];
  /** Where the CLI is installed, readable in its sandboxed runs. */
  readable: string[];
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

const CLI_NAMES: Record<CliAgentKind, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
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
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  return [...new Set([...fromEnv, ...common])];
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
 * ask, and are refused. `codexPath` finds or downloads the Codex CLI, which the app doesn't ship.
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
  }
}

/**
 * The folder a CLI's real binary is in, past the symlinks installers put on PATH. One that
 * isn't there fails when it starts, with the CLI's own error.
 */
async function installFolder(binary: string): Promise<string> {
  const real = await realpath(binary).catch(() => binary);
  // An npm install runs `bin/codex.js`, which loads its binary from the package's `vendor`.
  const folder = dirname(real);
  return basename(folder) === 'bin' && real.endsWith('.js') ? dirname(folder) : folder;
}

/** Codex's config entry for each server we lend: all of ours are HTTP. */
function codexServers(servers: McpServer[]): Record<string, unknown> {
  return Object.fromEntries(
    servers.flatMap((server) =>
      'type' in server && server.type === 'http'
        ? [
            [
              server.name,
              {
                url: server.url,
                http_headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
                tool_timeout_sec: TOOL_WAIT_SECONDS,
              },
            ],
          ]
        : [],
    ),
  );
}

const run = promisify(execFile);

/** Subscriptions usable on this Mac right now, with the models each offers. */
export async function detectCliAgents(): Promise<DetectedSource[]> {
  const found: DetectedSource[] = [];
  if (await which('claude')) {
    found.push({ kind: 'claude-code', baseUrl: null, models: CLAUDE_MODELS });
  }
  if (await signedInToCodex()) {
    found.push({ kind: 'codex', baseUrl: null, models: [DEFAULT_MODEL] });
  }
  const agy = await which('agy');
  if (agy) found.push({ kind: 'antigravity', baseUrl: null, models: await agyModels(agy) });
  return found;
}

/** Models a subscription offers, for the model picker. */
export async function cliModels(kind: CliAgentKind): Promise<AvailableModel[]> {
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

const DEFAULT_MODEL: AvailableModel = { id: 'default', name: 'Default model' };

/** Claude Code's own model aliases, which follow its latest models. */
const CLAUDE_MODELS: AvailableModel[] = [
  DEFAULT_MODEL,
  { id: 'opus', name: 'Opus' },
  { id: 'sonnet', name: 'Sonnet' },
  { id: 'haiku', name: 'Haiku' },
];

async function signedInToCodex(): Promise<boolean> {
  try {
    await access(join(homedir(), '.codex', 'auth.json'), constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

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
