import { WorkspacePath } from '@tippi/protocol';
import { z } from 'zod';
import type { Sandbox } from '../sandbox/sandbox.js';
import { snapshotBefore } from '../snapshots/before.js';
import type { Snapshots } from '../snapshots/snapshots.js';
import type { WorkspaceFiles } from '../workspaces/files.js';
import { sessionPath } from '../workspaces/paths.js';
import { defineTool, type EngineTool } from './tool.js';

/** The tool group that may run commands: also what gives a CLI agent its own tools. */
export const SHELL_GROUP = 'shell';

/** A shell in the workspace's sandbox, and a way to stop what it left running (group `shell`). */
export function shellTools(deps: {
  sandbox: Sandbox;
  snapshots: Snapshots;
  files: WorkspaceFiles;
}): EngineTool[] {
  const run = defineTool({
    name: 'run_command',
    group: SHELL_GROUP,
    description:
      'Run a bash command on the user’s Mac, sandboxed to this workspace’s folder: it can change files only there, and holds no credentials. The network is open. You start in this conversation’s folder; `cwd` is relative to the workspace. Install project packages locally (npm install, uv venv), not globally. Background processes keep running until the app quits, the workspace is restored from a snapshot, or you call stop_background_processes; a later command can’t see or stop them itself. Tools that sandbox themselves need that turned off, since a sandbox can’t start inside this one (swift build --disable-sandbox).',
    input: z.object({
      command: z.string().min(1).max(20_000),
      cwd: WorkspacePath.optional(),
    }),
    label: ({ command }) => `Running ${command.split('\n')[0]?.slice(0, 80) ?? 'a command'}`,
    run: async ({ command, cwd }, context) => {
      const { workspaceId } = context;
      if (!workspaceId) throw new Error('This task has no workspace');
      // Commands start in the session's own folder (WS-2).
      const folder = cwd ?? (context.sessionId ? sessionPath(context.sessionId) : '');
      const directory = await deps.files.folder(workspaceId, folder);
      const snapshot = await snapshotBefore(
        deps.snapshots,
        workspaceId,
        `run_command: ${command.split('\n')[0] ?? ''}`,
      );
      const result = await deps.sandbox.run(workspaceId, {
        argv: ['/bin/bash', '-c', command],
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
      'Stop everything this workspace’s commands left running in the background (dev servers, watchers), for example before starting one again. Returns once they have stopped.',
    input: z.object({}),
    label: () => 'Stopping background processes',
    run: async (_input, context) => {
      if (!context.workspaceId) throw new Error('This task has no workspace');
      await deps.sandbox.stop(context.workspaceId);
      return { stopped: true };
    },
  });
  return [run, stop];
}
