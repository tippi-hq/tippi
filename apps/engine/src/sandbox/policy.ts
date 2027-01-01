import { dirname, join } from 'node:path';
import type { CliAgentKind } from '../cli-agents/cli-agents.js';
import { openCodeData, openCodeHome } from './opencode-home.js';

const WINDOWS = process.platform === 'win32';

/**
 * What one sandboxed process may touch (WS-3, WS-9). Paths are real (symlinks resolved), since
 * both Seatbelt and bubblewrap check the path a file really has.
 */
export interface SandboxPolicy {
  home: string;
  /** Read and write: the project folder and the run's own temp and cache folders. */
  writable: string[];
  /** The run's own temp folder, which is in `writable` too. */
  temporary: string[];
  /** Inside a writable folder but kept read-only: tippi's own files, git hooks and config. */
  readOnly: string[];
  /**
   * Writable folders where only `state` (and SQLite files and locks) can change; macOS only, as
   * bubblewrap can't say it. Each is in `writable` too.
   */
  stateOnly: { folders: string[]; state: string[] }[];
  /**
   * Folders of projects whose `memory` folder a CLI's own sessions take as instructions: that
   * stays read-only (macOS).
   */
  memoryFolders: string[];
  /**
   * Folders that can't be moved or deleted. Moving away one that holds a read-only path, and back,
   * would get round its rules, which follow the path. OpenCode's own folder holds its sign-in.
   */
  fixed: string[];
  /** Not readable, except the folders above and below: the home folder and tippi's data. */
  denied: string[];
  /** Readable in addition to the system's folders: toolchains in the home folder, configs. */
  readable: string[];
  /** Never readable or writable, whatever else allows it: secrets in the home folder. */
  hidden: string[];
  /** Readable inside a hidden folder: what isn't secret there, but tools need. */
  revealed: string[];
  /** Unix sockets outside readable folders it may connect to (the SSH agent). */
  sockets: string[];
}

/** Who runs: tippi's own shell tool, or one of the user's coding CLIs with its own sign-in. */
export type SandboxProfile = { kind: 'shell' } | { kind: 'cli'; cli: CliAgentKind };

export interface PolicyInput {
  profile: SandboxProfile;
  home: string;
  /** tippi's data folder: denied except the parts named below. */
  tippiHome: string;
  projectsRoot: string;
  projectRoot: string;
  /** Folders outside ~/tippi the project added, real paths that exist. */
  addedFolders: string[];
  /** This project's private temp and cache folders. */
  temp: string;
  cache: string;
  /** Where this engine's code and Node runtime live, which CLI adapters run from. */
  engineFiles: string[];
  /**
   * Files in the project's git folders that make the user's own git run something (hooks,
   * config, commondir), its submodules' and worktrees' too: they stay read-only.
   */
  gitFiles: string[];
  /** A CLI run's working folder, as given and as its real path. */
  cliFolders: string[];
  sshAgentSocket: string | undefined;
  /** Files the user's ssh config includes, which ssh must read even in a secret folder. */
  sshFiles: string[];
}

/**
 * In a git folder (a repository's `.git`, or a submodule's in `.git/modules`), what makes the
 * user's own git run something: kept read-only.
 */
export const GIT_PROTECTED = ['hooks', 'config', 'config.worktree', 'commondir'];

/**
 * Toolchains and configs in the home folder that agents can read and run without the user
 * adding them. The rest of the home folder is denied.
 */
const HOME_TOOLS = [
  '.local/bin',
  '.local/share/claude',
  '.local/share/mise',
  '.local/share/pnpm',
  '.local/share/fnm',
  '.local/share/uv',
  '.local/pipx',
  '.opencode/bin',
  '.nvm',
  '.volta',
  '.fnm',
  '.bun',
  '.deno',
  '.cargo',
  '.rustup',
  '.pyenv',
  '.rbenv',
  '.asdf',
  '.sdkman',
  '.dotnet',
  'go/bin',
  'Library/pnpm',
  '.gitconfig',
  '.gitignore_global',
  '.config/git',
  '.config/gh',
  // The versions a version manager picks when a project names none.
  '.tool-versions',
  '.config/mise',
  '.asdfrc',
  ...(WINDOWS
    ? [
        'scoop',
        'AppData/Roaming/npm',
        'AppData/Local/pnpm',
        'AppData/Local/Volta',
        'AppData/Local/fnm',
        'AppData/Local/mise',
        'AppData/Local/Programs/Git',
        'AppData/Local/Programs/Python',
        'AppData/Local/Microsoft/WinGet/Links',
        'AppData/Local/Microsoft/WinGet/Packages',
      ]
    : []),
];

/**
 * The user's own logins, so their command-line tools work in any command (gh, gcloud, az, aws,
 * kubectl, npm, cargo): readable, never writable, since some of these files name a program the
 * user's own tools later run (`credential_process`, a kubeconfig's exec plugin). The Keychain is
 * one: an item that trusts a tool the sandbox can run opens without asking, while tippi's own
 * key trusts only the Mac app. tippi's secrets are never here; they stay in the engine.
 */
const HOME_LOGINS = [
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.local/share/uv/credentials',
  '.config/git/credentials',
  '.aws',
  '.kube',
  '.docker',
  '.azure',
  '.config/gcloud',
  '.netrc',
  '.npmrc',
  '.pypirc',
  'Library/Keychains',
  ...(WINDOWS ? ['AppData/Roaming/GitHub CLI', 'AppData/Roaming/gcloud'] : []),
];

/**
 * Login folders whose tools keep tokens, caches and logs beside their settings, and can't run
 * without writing them: only that state is writable (on Linux, all but `readOnly`). Settings stay
 * read-only: gcloud's configurations and its Python, az's config and clouds.config (where a
 * rewritten endpoint would send the user's next login elsewhere). Databases match by name.
 */
const LOGIN_STATE: { folder: string; state: string[]; readOnly: string[] }[] = [
  {
    folder: WINDOWS ? 'AppData/Roaming/gcloud' : '.config/gcloud',
    state: [
      'logs',
      'cache',
      'gce',
      'legacy_credentials',
      'config_sentinel',
      '.last_update_check.json',
      '.last_survey_prompt.yaml',
      '.last_opt_in_prompt.yaml',
    ],
    readOnly: ['configurations', 'active_config', 'virtenv'],
  },
  {
    folder: '.azure',
    state: [
      'commands',
      'logs',
      'telemetry',
      'telemetry.txt',
      'az.sess',
      'az.json',
      'az_survey.json',
      'azureProfile.json',
      'commandIndex.json',
      'versionCheck.json',
      'msal_token_cache.json',
      'msal_http_cache.bin',
    ],
    readOnly: ['config', 'clouds.config', 'cliextensions'],
  },
];

/**
 * What Windows can only keep from being made by making it first: a folder of extensions the user's
 * own `az` would run.
 */
export const LOGIN_PLACEHOLDERS = [{ folder: '.azure', make: '.azure/cliextensions' }];

/** Private keys: never readable, even if a folder above would allow it. ssh's agent signs. */
const HOME_SECRETS = ['.ssh', '.gnupg'];

/**
 * Inside the secrets: the servers ssh already trusts, and its config. Without them git over SSH
 * can't check a server, and can't ask: there is no terminal. Keys stay hidden; the agent signs.
 */
const HOME_REVEALED = ['.ssh/known_hosts', '.ssh/known_hosts2', '.ssh/config'];

/**
 * Each coding CLI's own sign-in and state, reachable only in that CLI's runs. What it can write
 * is only state: never its settings, hooks, plugins, memories or anything else that names a
 * command or instructs it, since the user's own runs of that CLI aren't sandboxed. On macOS only
 * `state` is writable in a `writable` folder; bubblewrap can't say that, so on Linux the folder
 * is writable except `readOnly`; Windows is the same. On a Mac, Claude Code and Antigravity
 * keep their sign-in in the login Keychain, which every command can read (`HOME_LOGINS`).
 */
const CLI_HOME: Record<
  CliAgentKind,
  {
    readable: string[];
    writable: string[];
    readOnly: string[];
    state?: string[];
    memoryFolders?: string[];
    /** Where it keeps each project's sessions, named after the project's folder: only its own. */
    projects?: string;
  }
> = {
  'claude-code': {
    readable: ['.claude', '.claude.json'],
    // Not session-env, whose scripts a resumed session runs, nor other projects' sessions, which
    // the user's own `claude --continue` would pick up, nor any project's memory.
    memoryFolders: ['.claude/projects'],
    projects: '.claude/projects',
    writable: [
      'sessions',
      'todos',
      'statsig',
      'file-history',
      'debug',
      'telemetry',
      'paste-cache',
      'plans',
      'state',
      'cache',
      'backups',
      'uploads',
      'downloads',
      'history.jsonl',
      'stats-cache.json',
      'mcp-needs-auth-cache.json',
      // Its sign-in, renewed as it runs. A Mac has the Keychain for that.
      ...(process.platform === 'darwin' ? [] : ['.credentials.json']),
    ].map((path) => `.claude/${path}`),
    readOnly: [],
  },
  codex: {
    readable: ['.codex'],
    writable: ['.codex'],
    readOnly: [
      '.env',
      'config.toml',
      'hooks.json',
      'AGENTS.md',
      'rules',
      'skills',
      'prompts',
      'plugins',
      'packages',
      'node_repl',
      'computer-use',
      'shell_snapshots',
      'memories',
      'vendor_imports',
      'worktrees',
    ].map((path) => `.codex/${path}`),
    state: [
      'sessions',
      'archived_sessions',
      'log',
      'sqlite',
      'cache',
      'tmp',
      '.tmp',
      'state',
      'attachments',
      'ipc',
      'process_manager',
      'thread-writer-locks',
      'project-metadata-locks',
      'rollout-migrations',
      'ambient-suggestions',
      'visualizations',
      'auth.json',
      'history.jsonl',
      'session_index.jsonl',
      'models_cache.json',
      'version.json',
      'installation_id',
      'internal_storage.json',
      '.codex-global-state.json',
      '.codex-global-state.json.bak',
      '.personality_migration',
      '.sandbox_migration',
    ].map((path) => `.codex/${path}`),
  },
  antigravity: {
    readable: ['.gemini', '.antigravity'],
    writable: ['.gemini', '.antigravity'],
    readOnly: [
      '.gemini/.env',
      '.gemini/settings.json',
      '.gemini/GEMINI.md',
      '.gemini/bin',
      '.gemini/config',
      '.gemini/skills',
      '.gemini/commands',
      '.gemini/extensions',
      '.gemini/antigravity/mcp_config.json',
      '.gemini/antigravity/builtin',
      '.gemini/antigravity/knowledge',
      '.gemini/antigravity/user_settings.pb',
      '.gemini/antigravity/browserAllowlist.txt',
      '.gemini/antigravity-cli/bin',
      '.gemini/antigravity-cli/builtin',
      '.gemini/antigravity-cli/mcp',
      '.gemini/antigravity-cli/updater',
      '.gemini/antigravity-cli/settings.json',
      '.gemini/antigravity-cli/plugins',
      '.gemini/antigravity-cli/skills',
      '.gemini/antigravity-cli/rules',
      '.gemini/antigravity-cli/shell_snapshots',
      '.antigravity/extensions',
      '.antigravity/argv.json',
    ],
    state: [
      ...[
        'annotations',
        'brain',
        'cache',
        'conversations',
        'crashes',
        'implicit',
        'log',
        'media_cas',
        'presence',
        'cli.log',
        'antigravity-oauth-token',
        'installation_id',
        'jetbox_summaries_proto.pb',
        'jetski_state.pbtxt',
        'last_check.timestamp',
        'telemetry_force_disabled',
      ].map((path) => `.gemini/antigravity-cli/${path}`),
      ...[
        'annotations',
        'brain',
        'cache',
        'code_tracker',
        'context_state',
        'conversations',
        'crashes',
        'html_artifacts',
        'implicit',
        'log',
        'playground',
        'cli.log',
        'installation_id',
        'antigravity_state.pbtxt',
        'agyhub_summaries_proto.pb',
      ].map((path) => `.gemini/antigravity/${path}`),
      '.gemini/history',
      '.gemini/logs',
      '.gemini/tmp',
      '.gemini/installation_id',
      '.gemini/oauth_creds.json',
      '.gemini/google_accounts.json',
    ],
  },
  // The user's settings only, by name: beside them, `service.json` has the password to the user's
  // own OpenCode server, which runs commands outside any sandbox. Its sign-in and history are in
  // tippi's folder: see `openCodeHome`.
  opencode: {
    readable: [
      'opencode.json',
      'opencode.jsonc',
      'AGENTS.md',
      'agent',
      'agents',
      'command',
      'commands',
      'mode',
      'modes',
      'skill',
      'skills',
      'plugin',
      'plugins',
      'node_modules',
      'package.json',
    ].map((path) => `.config/opencode/${path}`),
    writable: [],
    readOnly: [],
  },
};

/** Folders whose contents start programs outside the sandbox: at login, or in every shell. */
const HOME_AUTOSTART = ['Library/LaunchAgents', 'Library/Services', '.config', '.oh-my-zsh'];

/**
 * Folders in the home folder a project can never add: secrets, the user's logins, the tools and
 * settings the user's own shells run, and each coding CLI's own files. Adding one, or a folder
 * holding one, would make it writable to sandboxed commands.
 */
export const PROTECTED_HOME = [
  ...HOME_SECRETS,
  ...HOME_TOOLS,
  ...HOME_AUTOSTART,
  ...HOME_LOGINS,
  ...LOGIN_STATE.map(({ folder }) => folder),
  ...Object.values(CLI_HOME).flatMap((cli) => cli.readable),
];

export function sandboxPolicy(input: PolicyInput): SandboxPolicy {
  const { home, profile } = input;
  const inHome = (path: string) => join(home, path);
  const cli = profile.kind === 'cli' ? CLI_HOME[profile.cli] : undefined;
  const openCode = profile.kind === 'cli' && profile.cli === 'opencode';
  return {
    home,
    writable: [
      input.projectRoot,
      ...input.addedFolders,
      input.temp,
      input.cache,
      ...(cli?.writable.map(inHome) ?? []),
      ...cliProjectFolders(input),
      ...(openCode ? [openCodeData(input.tippiHome)] : []),
      ...LOGIN_STATE.map(({ folder }) => inHome(folder)),
    ],
    temporary: [input.temp],
    stateOnly: [
      ...(cli?.state
        ? cli.writable.map((folder) => ({
            folders: [inHome(folder)],
            state: (cli.state ?? []).filter((path) => path.startsWith(`${folder}/`)).map(inHome),
          }))
        : []),
      ...LOGIN_STATE.map(({ folder, state }) => ({
        folders: [inHome(folder)],
        state: state.map((path) => inHome(join(folder, path))),
      })),
    ],
    memoryFolders: cli?.memoryFolders?.map(inHome) ?? [],
    readOnly: [
      join(input.projectRoot, '.tippi'),
      ...input.gitFiles,
      ...(cli?.readOnly.map(inHome) ?? []),
      ...LOGIN_STATE.flatMap(({ folder, readOnly }) =>
        readOnly.map((path) => inHome(join(folder, path))),
      ),
    ],
    fixed: [
      ...new Set([
        join(input.projectRoot, '.tippi'),
        ...input.gitFiles.flatMap((file) =>
          [input.projectRoot, ...input.addedFolders].flatMap((root) =>
            foldersBetween(root, dirname(file)),
          ),
        ),
        input.projectRoot,
        ...input.addedFolders,
        ...(openCode ? [openCodeData(input.tippiHome)] : []),
      ]),
    ],
    denied: [home, input.tippiHome, input.projectsRoot],
    readable: [...HOME_TOOLS, ...HOME_LOGINS, ...(cli?.readable ?? [])]
      .map(inHome)
      .concat(input.engineFiles, openCode ? [openCodeHome(input.tippiHome)] : []),
    hidden: HOME_SECRETS.map(inHome),
    revealed: [...HOME_REVEALED.map(inHome), ...input.sshFiles],
    sockets: input.sshAgentSocket ? [input.sshAgentSocket] : [],
  };
}

/** The folders a CLI keeps this run's project sessions in: see `projects`. */
export function cliProjectFolders(input: PolicyInput): string[] {
  const projects = input.profile.kind === 'cli' ? CLI_HOME[input.profile.cli].projects : undefined;
  if (!projects) return [];
  // Claude Code names a project's folder after its path, each other character a dash.
  const names = input.cliFolders.map((folder) => folder.replace(/[^a-zA-Z0-9]/g, '-'));
  return [...new Set(names)].map((name) => join(input.home, projects, name));
}

/** `path` and each folder above it, up to and including `root`. */
function foldersBetween(root: string, path: string): string[] {
  const folders: string[] = [];
  for (let at = path; at.startsWith(root); at = dirname(at)) {
    folders.push(at);
    if (at === root) break;
  }
  return folders;
}
