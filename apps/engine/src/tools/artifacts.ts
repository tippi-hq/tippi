import { basename } from 'node:path';
import { z } from 'zod';
import type { Db } from '../db/database.js';
import type { Artifacts } from '../projects/artifacts.js';
import type { ProjectFiles } from '../projects/files.js';
import { placeOf, projectOf, readAt, ToolPath } from './files.js';
import { defineTool, type EngineTool, SELF_GROUP } from './tool.js';

/** Marking a file as a result for the user (WS-8, TP-310). Every agent has it, CLI agents too. */
export function artifactTools(db: Db, files: ProjectFiles, artifacts: Artifacts): EngineTool[] {
  return [
    defineTool({
      name: 'save_artifact',
      group: SELF_GROUP,
      description:
        'Show the user a finished file they asked for, such as a PDF, a summary or a spreadsheet: it is copied into this chat’s artifacts, beside the conversation. Saving a file of the same name again makes the next version. Not for working files made along the way.',
      input: z.object({ path: ToolPath }),
      label: ({ path }) => `Saving ${basename(path)} for you`,
      run: async ({ path }, context) => {
        const { sessionId, tenantId, taskId } = context;
        if (!sessionId) {
          throw new Error(
            'This work has no chat of its own. Give the file’s path in your answer, and the agent who asked can save it.',
          );
        }
        const projectId = projectOf(context);
        const content = await readAt(files, await placeOf(db, projectId, path));
        const saved = await artifacts.save(
          { tenantId, projectId, sessionId, taskId },
          path,
          content,
        );
        return { artifact: saved.path, version: saved.version, savedAs: saved.file };
      },
    }),
  ];
}
