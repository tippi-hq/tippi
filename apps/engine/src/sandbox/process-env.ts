import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { log } from '../log.js';
import { killGroup } from './process-groups.js';

export interface ProcessEnvInput {
  home: string;
  user: string;
  path: string;
  temp: string;
  cache: string;
  sshAgentSocket: string | undefined;
  lang: string | undefined;
  /** An empty folder: new repositories get no hooks, which the sandbox can't write anyway. */
  gitTemplate: string;
  /** The folders projects live in, as given and real: git looks for no repository there. */
  projectsRoot: string[];
  /** Proxy and certificate settings the engine was started with. */
  network: Record<string, string>;
}

/** Settings a network behind a proxy or with its own certificates needs, passed through. */
export const NETWORK_ENV = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'GIT_SSL_CAINFO',
];

/** Those that name certificate files, which sandboxed processes must be able to read. */
export const CERTIFICATE_ENV = NETWORK_ENV.filter((name) => /CA|CERT/.test(name));

/**
 * The environment of a sandboxed process: only what tools need, never the engine's own (which
 * holds its token). Package managers keep their caches in the project's own cache folder, so
 * one project can't plant files another runs.
 */
export function processEnv(input: ProcessEnvInput): Record<string, string> {
  const { cache } = input;
  return {
    ...input.network,
    PATH: input.path,
    HOME: input.home,
    USER: input.user,
    LOGNAME: input.user,
    LANG: input.lang ?? 'en_US.UTF-8',
    TERM: 'dumb',
    TMPDIR: input.temp,
    CLAUDE_CODE_TMPDIR: input.temp,
    XDG_CACHE_HOME: cache,
    npm_config_cache: join(cache, 'npm'),
    npm_config_store_dir: join(cache, 'pnpm'),
    YARN_CACHE_FOLDER: join(cache, 'yarn'),
    BUN_INSTALL_CACHE_DIR: join(cache, 'bun'),
    PIP_CACHE_DIR: join(cache, 'pip'),
    UV_CACHE_DIR: join(cache, 'uv'),
    CARGO_HOME: join(cache, 'cargo'),
    GOPATH: join(cache, 'go'),
    GOCACHE: join(cache, 'go-build'),
    DENO_DIR: join(cache, 'deno'),
    GIT_TEMPLATE_DIR: input.gitTemplate,
    // A repository the user keeps around the projects isn't the project's, and is denied.
    GIT_CEILING_DIRECTORIES: input.projectsRoot.join(':'),
    // clang's default is in the user's cache folder, which the sandbox denies (swift, C builds).
    CLANG_MODULE_CACHE_PATH: join(cache, 'clang'),
    ...(input.sshAgentSocket ? { SSH_AUTH_SOCK: input.sshAgentSocket } : {}),
  };
}

const FALLBACK_PATH = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
];
const MARKER = '__TIPPI_PATH__';

/**
 * The PATH the user's own terminal has, so agents find the tools installed there (nvm, Homebrew,
 * ~/.local/bin). Apps started from Finder get a bare PATH, so it is read from a login shell.
 * `complete` is false when that shell failed or was too slow and a bare PATH stands in.
 */
export async function userPath(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ path: string; complete: boolean }> {
  const shell = env.SHELL ?? '/bin/zsh';
  const login = await commandOutput(shell, ['-ilc', `printf '\\n${MARKER}%s\\n' "$PATH"`], 15_000);
  const line = login?.split('\n').find((each) => each.startsWith(MARKER));
  if (!line) log.warn('sandbox.login_path_missing', { shell });
  const paths = line ? line.slice(MARKER.length).split(':') : (env.PATH ?? '').split(':');
  const found = [...new Set([...paths, ...FALLBACK_PATH].filter(Boolean))];
  // /usr/bin's git, make and python3 only forward to the developer tools, through a cache the
  // sandbox doesn't allow: their real folder goes just before it, after the user's own tools.
  const developer =
    process.platform === 'darwin'
      ? await commandOutput('/usr/bin/xcode-select', ['-p'])
      : undefined;
  const at = found.indexOf('/usr/bin');
  if (developer) found.splice(at < 0 ? found.length : at, 0, join(developer, 'usr', 'bin'));
  return { path: [...new Set(found)].join(':'), complete: line !== undefined };
}

/**
 * The file `/usr/bin/git`, `make` and the like find the developer tools with. A coding agent's own
 * shell puts /usr/bin first again, and without this file each call searches for about a second
 * (TP-315). It names programs to run, so it must only ever be readable. Running git here makes it.
 */
export async function developerToolCache(): Promise<string[]> {
  if (process.platform !== 'darwin') return [];
  const [developer, temp] = await Promise.all([
    commandOutput('/usr/bin/xcode-select', ['-p']),
    commandOutput('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR']),
  ]);
  // Without the developer tools, git would open a window asking to install them.
  if (!developer || !temp) return [];
  await commandOutput('/usr/bin/git', ['--version']);
  return [join(temp, 'xcrun_db')];
}

/**
 * A command's trimmed output, or undefined if it fails or takes too long: missing developer
 * tools, or a login shell that failed or hung, so callers fall back to what they have.
 */
export function commandOutput(
  command: string,
  args: string[],
  timeout = 5000,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    // Nothing on stdin, and a group of its own: a login shell's startup files can start
    // programs that wait for input (ssh-add asking for a passphrase), and an interactive shell
    // ignores SIGTERM. On timeout the whole group is killed, and nothing left holds us up.
    const child = spawn(command, args, { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    let done = false;
    const finish = (value: string | undefined, failure?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (failure) log.warn('sandbox.command_failed', { command, failure });
      resolve(value);
    };
    const timer = setTimeout(() => {
      if (child.pid !== undefined) killGroup(child.pid, 'SIGKILL');
      finish(undefined, 'timeout');
    }, timeout);
    child.once('error', (error) =>
      finish(undefined, 'code' in error ? String(error.code) : 'error'),
    );
    child.once('close', (code) => {
      if (code === 0) finish(stdout.trim() || undefined);
      else finish(undefined, `exit ${code}`);
    });
  });
}
