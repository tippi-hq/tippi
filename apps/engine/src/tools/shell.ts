import { createHash } from 'node:crypto';
import { type PermissionScope, ProjectPath } from '@tippi/protocol';
import { z } from 'zod';
import { COMPUTER } from '../platform.js';
import type { ProjectFiles } from '../projects/files.js';
import { sessionPath } from '../projects/paths.js';
import type { Sandbox } from '../sandbox/sandbox.js';
import { SHELL_LANGUAGE, shellCommand } from '../sandbox/shell-command.js';
import { snapshotBefore } from '../snapshots/before.js';
import type { Snapshots } from '../snapshots/snapshots.js';
import { defineTool, type EngineTool } from './tool.js';

/** The tool group that may run commands: also what gives a CLI agent its own tools. */
export const SHELL_GROUP = 'shell';

/** Commands that run other commands: their name says nothing about what runs. */
const RUNNERS = new Set([
  'bash',
  'sh',
  'zsh',
  'dash',
  'fish',
  'eval',
  'exec',
  'source',
  '.',
  'xargs',
  'sudo',
  'doas',
  'su',
  'env',
  'nice',
  'nohup',
  'time',
  'timeout',
  'watch',
  'command',
  'builtin',
  'parallel',
  'ssh',
  'caffeinate',
  'arch',
  'stdbuf',
  'setsid',
  'script',
  'flock',
  'chroot',
  'unbuffer',
  'ionice',
  'taskset',
  'chrt',
  'nsenter',
  'unshare',
  'sandbox-exec',
]);
/** Interpreters: given code inline (`python3 -c`, `node -e`), their name says nothing either. */
const INTERPRETERS = new Set([
  'python',
  'python3',
  'node',
  'deno',
  'bun',
  'ruby',
  'perl',
  'php',
  'lua',
  'osascript',
  'Rscript',
]);
const INLINE_CODE = /^(-[a-zA-Z]*[ceE]|--eval|--exec|--command|-p|--print)$/;
/** Shell syntax that hides which command runs: `if x; then rm y; fi` reads as if, then, fi. */
const KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  'select',
  'function',
  'in',
  'coproc',
]);
/** Commands that only move around or print: allowing them would allow nothing. */
const QUIET = new Set(['cd', 'pushd', 'popd', 'echo', 'printf', 'export', 'pwd', 'true', 'false']);
const MAX_NAME = 64;

/**
 * What a command line runs, by name: `cd app && rm -rf build | tee log` → rm, tee. Undefined when
 * it can't be read that simply (substitutions, heredocs, commands that run other commands), so an
 * answer to it covers only that exact command line. A rough reading, not a shell parser.
 */
export function commandNames(command: string): string[] | undefined {
  if (/\$\(|`|<<|[<>]\(|(^|\s)-(exec|execdir|ok|okdir)(\s|$)/.test(command)) return undefined;
  // Quoted words are arguments: a `;` inside them separates nothing.
  const unquoted = command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
  if (/["'\\]/.test(unquoted.replaceAll("''", ''))) return undefined;
  const all: string[] = [];
  // `2>&1` and `&>` redirect output: their `&` separates nothing.
  const redirected = unquoted.replace(/[0-9]*[<>]&[0-9-]*|&>>?/g, ' > ');
  for (const segment of redirected.split(/&&|\|\||[;|&\n]/)) {
    const words = segment
      .replace(/^[\s({!]+/, '')
      .split(/\s+/)
      .filter((word) => word !== '' && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
    const first = words[0]?.replace(/[)}]+$/, '');
    if (!first) continue;
    // A word holding `>`, `<`, quotes, `$` or braces is a redirection or an expansion, not a name.
    if (!/^[A-Za-z0-9._+/~-]+$/.test(first)) return undefined;
    const name = first.split('/').at(-1);
    if (!name) return undefined;
    if (name.length > MAX_NAME || RUNNERS.has(name) || KEYWORDS.has(name)) return undefined;
    if (INTERPRETERS.has(name) && words.slice(1).some((word) => INLINE_CODE.test(word))) {
      return undefined;
    }
    if (!all.includes(name)) all.push(name);
  }
  const named = all.filter((name) => !QUIET.has(name));
  if (named.length > 0) return named;
  return all.length > 0 ? all : undefined;
}

/** PowerShell's and Windows' own commands that run others, or give a command another name. */
const POWERSHELL_RUNNERS = new Set([
  'cmd',
  'powershell',
  'pwsh',
  'wsl',
  'start',
  'start-process',
  'saps',
  'start-job',
  'sajb',
  'start-threadjob',
  'invoke-command',
  'icm',
  'invoke-expression',
  'iex',
  'invoke-item',
  'ii',
  'foreach-object',
  'where-object',
  'set-alias',
  'sal',
  'new-alias',
  'nal',
  'set-item',
  'si',
  'new-item',
  'ni',
  'import-module',
  'ipmo',
  'add-type',
  'rundll32',
  'mshta',
  'wscript',
  'cscript',
  'conhost',
  'forfiles',
]);

/**
 * `commandNames` for PowerShell, whose names ignore case. Undefined for any of the syntax bash
 * doesn't have, since a command can hide in all of it: script blocks, expressions, types, splats.
 */
export function powershellNames(command: string): string[] | undefined {
  if (/[{}()[\]@#`]|--%/.test(command)) return undefined;
  // `node.exe` is node, and Windows doesn't mind its case.
  const plain = command.toLowerCase().replace(/\.(exe|cmd|bat)(?=\s|$)/g, '');
  const names = commandNames(plain);
  return names?.some((name) => POWERSHELL_RUNNERS.has(name)) ? undefined : names;
}

/** What an answer to a command covers: each command name, or else that exact command line. */
function commandScopes(command: string): PermissionScope[] {
  const names = SHELL_LANGUAGE === 'bash' ? commandNames(command) : powershellNames(command);
  if (names)
    return names.map((name) => ({ key: `run_command:${name}`, label: `${name} commands` }));
  const exact = createHash('sha256').update(command).digest('hex').slice(0, 32);
  // Named in full (or nearly) so a later card about this answer says which command it was.
  const shown = command.length > 80 ? `${command.slice(0, 79)}…` : command;
  return [{ key: `run_command#${exact}`, label: `the command “${shown}”` }];
}

/**
 * Every word a command line holds, so a refused command name can't run under another one or be
 * quoted apart (`r''m`). A name built from variables can still slip by: the sandbox is the limit.
 */
function commandWords(command: string): string[] {
  const words = command
    .replace(/["'\\`]/g, '')
    .split(/[^A-Za-z0-9._+-]+/)
    .filter((word) => word && word.length <= MAX_NAME)
    .flatMap((word) => [word, word.toLowerCase().replace(/\.exe$/, '')]);
  return [...new Set(words)].map((word) => `run_command:${word}`);
}

/** What an answer to a command covers in a chat, and which refusals stop it. */
export const commandAnswers = {
  covers: ({ command }: { command: string }) => commandScopes(command),
  refusedBy: ({ command }: { command: string }) => commandWords(command),
};

/** Only the Mac's sandbox lets a process outlive the command that started it. */
const BACKGROUND =
  process.platform === 'darwin'
    ? 'Background processes keep running until the app quits, the project is restored from a snapshot, or you call stop_background_processes; a later command can’t see or stop them itself.'
    : 'Whatever a command starts ends with it, background processes too: start a server and use it in the same command.';
const NOTES =
  process.platform === 'win32'
    ? ' bash and sh don’t work here. Download with curl.exe, git, node or python: Invoke-WebRequest can’t make secure connections in the sandbox.'
    : '';

/** A shell in the project's sandbox, and a way to stop what it left running (group `shell`). */
export function shellTools(deps: {
  sandbox: Sandbox;
  snapshots: Snapshots;
  files: ProjectFiles;
}): EngineTool[] {
  const run = defineTool({
    name: 'run_command',
    group: SHELL_GROUP,
    description: `Run a ${SHELL_LANGUAGE} command on the user’s ${COMPUTER}, sandboxed to this project’s folder: it can change files only there, and holds no credentials. The network is open. You start in this conversation’s folder; \`cwd\` is relative to the project. Install project packages locally (npm install, uv venv), not globally. ${BACKGROUND} Tools that sandbox themselves need that turned off, since a sandbox can’t start inside this one (swift build --disable-sandbox).${NOTES}`,
    input: z.object({
      command: z.string().min(1).max(20_000),
      cwd: ProjectPath.optional(),
    }),
    label: ({ command }) => `Running ${command.split('\n')[0]?.slice(0, 80) ?? 'a command'}`,
    askFirst: {
      covers: (input) => commandAnswers.covers(input),
      refusedBy: (input) => commandAnswers.refusedBy(input),
    },
    run: async ({ command, cwd }, context) => {
      const { projectId } = context;
      if (!projectId) throw new Error('This task has no project');
      // Commands start in the session's own folder (WS-2).
      const folder = cwd ?? (context.sessionId ? sessionPath(context.sessionId) : '');
      const directory = await deps.files.folder(projectId, folder);
      const snapshot = await snapshotBefore(
        deps.snapshots,
        { projectId, sessionId: context.sessionId },
        `run_command: ${command.split('\n')[0] ?? ''}`,
      );
      const result = await deps.sandbox.run(projectId, {
        argv: shellCommand(command),
        cwd: directory,
        signal: context.signal,
        display: command,
      });
      return { ...result, ...snapshot };
    },
  });
  const stop = defineTool({
    name: 'stop_background_processes',
    group: SHELL_GROUP,
    description:
      'Stop everything this project’s commands left running in the background (dev servers, watchers), for example before starting one again. Returns once they have stopped.',
    input: z.object({}),
    label: () => 'Stopping background processes',
    run: async (_input, context) => {
      if (!context.projectId) throw new Error('This task has no project');
      await deps.sandbox.stop(context.projectId);
      return { stopped: true };
    },
  });
  return [run, stop];
}
