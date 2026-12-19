import { WorkspacePath } from '@tippi/protocol';
import { z } from 'zod';
import type { Sandbox } from '../sandbox/sandbox.js';
import { defineTool, type EngineTool, type ToolContext } from '../tools/tool.js';
import type { Snapshots } from './snapshots.js';

function workspaceOf(context: ToolContext): string {
  if (!context.workspaceId) throw new Error('This task has no workspace');
  return context.workspaceId;
}

/** Undo for workspace files, by asking the agent (group `files`, WS-11). */
export function snapshotTools(snapshots: Snapshots, sandbox: Sandbox): EngineTool[] {
  return [
    defineTool({
      name: 'list_snapshots',
      group: 'files',
      description:
        'List snapshots of the workspace, newest first. One is taken before each command, file write or coding agent job, for 14 days. Use it when the user wants to undo a change.',
      input: z.object({}),
      label: () => 'Looking at snapshots',
      run: async (_input, context) => {
        const workspaceId = workspaceOf(context);
        if (!(await snapshots.available())) {
          return { available: false, reason: 'Snapshots need git, which isn’t installed.' };
        }
        const list = await snapshots.list(workspaceId);
        return {
          available: true,
          snapshots: list.map(({ id, label, createdAt }) => ({
            id,
            before: label,
            at: new Date(createdAt).toISOString(),
          })),
        };
      },
    }),
    defineTool({
      name: 'restore_snapshot',
      group: 'files',
      description:
        'Put workspace files back as they were in a snapshot: all of them, or only `paths` (files or folders, relative to the workspace like every file tool, so this conversation’s are under `sessions/<id>/`). Files made since are removed, and background processes in the workspace (dev servers) are stopped. The current state is snapshotted first, so this can be undone too. Confirm with the user before restoring everything.',
      input: z.object({
        id: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, 'A snapshot id from list_snapshots'),
        paths: z
          .array(WorkspacePath.refine((path) => path !== ''))
          .max(200)
          .default([]),
      }),
      label: ({ paths }) =>
        paths.length > 0 ? `Restoring ${paths.join(', ').slice(0, 80)}` : 'Restoring the workspace',
      run: async ({ id, paths }, context) => {
        const workspaceId = workspaceOf(context);
        // Nothing may change the files while they're put back, nor run on the old ones. A coding
        // agent's run still going is left alone: it may be the one asking.
        await sandbox.stop(workspaceId);
        const result = await snapshots.restore(workspaceId, id, paths);
        return { ...result, undo: result.before && `restore_snapshot ${result.before}` };
      },
    }),
  ];
}
