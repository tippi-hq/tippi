import { type MessagePart, ProjectIcon, ProjectInstructions, ProjectName } from '@tippi/protocol';
import { z } from 'zod';
import type { ChatStore } from '../chat/chat-store.js';
import type { Db } from '../db/database.js';
import { type Tx, transaction } from '../db/transaction.js';
import { defineTool, type EngineTool, SELF_GROUP, type ToolContext } from '../tools/tool.js';
import type { ProjectStore } from './project-store.js';

interface ProjectToolDeps {
  db: Db;
  projects: ProjectStore;
  chat: Pick<ChatStore, 'insertMessage' | 'listMessages'>;
  agentNames: (tenantId: string) => Promise<Map<string, string>>;
}

function projectOf(context: ToolContext): string {
  if (!context.projectId) throw new Error('This task has no project');
  return context.projectId;
}

/**
 * Projects from chat (TP-280): make one when the user asks, change this project's instructions,
 * and list the user's projects. Each shows a card in the chat. An agent never reads or acts in
 * another project: it only learns their names and sizes.
 */
export function projectTools(deps: ProjectToolDeps): EngineTool[] {
  const postIn = async (tx: Tx, context: ToolContext, part: MessagePart) => {
    if (!context.sessionId) return;
    await deps.chat.insertMessage(tx, {
      tenantId: context.tenantId,
      sessionId: context.sessionId,
      author: 'agent',
      agentId: context.agentId,
      taskId: null,
      replyTo: null,
      content: '',
      attachments: [],
      status: 'complete',
      parts: [part],
    });
  };

  /** The project of that name this chat's card says was made: a replayed call made it already. */
  const madeHere = async (context: ToolContext, name: string) => {
    if (!context.sessionId) return undefined;
    const messages = await deps.chat.listMessages(context.tenantId, context.sessionId);
    const cards = new Set(
      messages.flatMap((message) =>
        message.parts.flatMap((part) => (part.type === 'project-created' ? [part.projectId] : [])),
      ),
    );
    return (await deps.projects.list(context.tenantId)).find(
      (project) => cards.has(project.id) && project.name.toLowerCase() === name.toLowerCase(),
    );
  };

  return [
    defineTool({
      name: 'create_project',
      group: SELF_GROUP,
      description:
        'Make a new project, only when the user asks for one. Every agent and connected account starts switched on; the user can change that from the card. You keep working in this project.',
      input: z.object({
        name: ProjectName,
        icon: ProjectIcon.optional().describe(
          'A Tabler icon name that fits the work, such as rocket or code',
        ),
        instructions: ProjectInstructions.optional().describe(
          'What every agent in it should follow, if the user said',
        ),
      }),
      label: ({ name }) => `Making the project ${name.slice(0, 60)}`,
      run: async (input, context) => {
        // The card goes in with the project, so a replayed call finds both and adds neither.
        const project = await deps.projects
          .create(context.tenantId, input, (tx, id) =>
            postIn(tx, context, { type: 'project-created', projectId: id }),
          )
          .catch(async (error: unknown) => {
            const made = await madeHere(context, input.name);
            if (!made) throw error;
            return made;
          });
        return {
          created: project.name,
          note: 'Its card is shown in the chat with Change picks and Open project; do not repeat it.',
        };
      },
    }),
    defineTool({
      name: 'update_project_instructions',
      group: SELF_GROUP,
      description:
        "Change this project's instructions, which every agent in it follows, when the user asks. Give the full new text, keeping what should stay. A card shows the change with Undo.",
      input: z.object({ instructions: ProjectInstructions }),
      label: () => 'Changing the project’s instructions',
      // Every agent in the project follows them: an effect outside this chat, gated like one.
      external: { actionType: 'project.instructions' },
      run: async ({ instructions }, context) => {
        const projectId = projectOf(context);
        await deps.projects.update(context.tenantId, projectId, { instructions }, (tx, before) =>
          // Replayed after it was applied, there is nothing new to show.
          before.instructions === instructions
            ? Promise.resolve()
            : postIn(tx, context, {
                type: 'instructions',
                projectId,
                before: before.instructions,
                after: instructions,
              }),
        );
        return { updated: true, note: 'The card shows what changed, with Undo.' };
      },
    }),
    defineTool({
      name: 'list_projects',
      group: SELF_GROUP,
      description:
        "Show the user's projects as a table in the chat, when they ask. You only see names and sizes: you can't look inside other projects.",
      input: z.object({}),
      label: () => 'Listing projects',
      run: async (_input, context) => {
        const projects = await deps.projects.list(context.tenantId);
        const names = await deps.agentNames(context.tenantId);
        await transaction(deps.db, (tx) => postIn(tx, context, { type: 'projects' }));
        return {
          projects: projects
            .filter((project) => project.archivedAt === null)
            .map((project) => ({
              name: project.name,
              chats: project.chats,
              jobs: project.jobs,
              agents: project.agentIds.map((id) => names.get(id) ?? id),
              lastActive: new Date(project.activeAt).toISOString(),
              thisProject: project.id === context.projectId,
            })),
          archivedHidden: projects.filter((project) => project.archivedAt !== null).length,
          note: 'A table of them is shown in the chat; do not repeat it.',
        };
      },
    }),
  ];
}
