import { z } from 'zod';
import type { Db } from '../db/database.js';
import { defineTool, type EngineTool, SELF_GROUP, type ToolContext } from '../tools/tool.js';
import { type Answer, forgetAnswer, listAnswers } from './chat-permissions.js';
import { forgetProjectAllow, listProjectAllows } from './project-permissions.js';

function sessionOf(context: ToolContext): string {
  if (!context.sessionId) throw new Error('This only works in a chat');
  return context.sessionId;
}

/** How a key reads on the card that confirms lifting it: never text the model chose. */
function keyLabel(key: string): string {
  if (key.startsWith('run_command:')) return `${key.slice('run_command:'.length)} commands`;
  if (key.startsWith('run_command#')) return 'a command line';
  return key;
}

/**
 * The user reviews what they allowed or refused in a chat, and takes answers back, by asking the
 * agent there. Taking back an Allow only makes the agent ask again. Lifting a refusal loosens what
 * the user decided, so they confirm it with a tap the agent can't make, whatever it read.
 */
export function permissionTools(db: Db): EngineTool[] {
  const forget = (key: string, answer: Answer, context: ToolContext) =>
    forgetAnswer(db.kysely, {
      tenantId: context.tenantId,
      sessionId: sessionOf(context),
      key,
      answer,
    });
  return [
    defineTool({
      name: 'list_chat_permissions',
      group: SELF_GROUP,
      description:
        'What the user allowed ("Always in this chat", or "Always in this project" for every chat here) or refused in this chat. Use it when they ask what you may do here.',
      input: z.object({}),
      label: () => 'Checking what this chat allows',
      run: async (_input, context) => {
        const chat = (await listAnswers(db.kysely, context.tenantId, sessionOf(context))).map(
          (each) => ({
            key: each.key,
            what: each.label,
            answer: each.answer === 'allow' ? 'allowed' : 'refused',
            in: 'this chat',
          }),
        );
        const project = context.projectId
          ? await listProjectAllows(db.kysely, context.tenantId, context.projectId)
          : [];
        return [
          ...chat,
          ...project.map((each) => ({
            key: each.key,
            what: each.label,
            answer: 'allowed',
            in: 'every chat in this project',
          })),
        ];
      },
    }),
    defineTool({
      name: 'revoke_chat_permission',
      group: SELF_GROUP,
      description:
        'Take back something the user allowed in this chat or this project, so you ask again next time. Only when the user asks for it. `key` comes from list_chat_permissions. For something they refused, use lift_chat_refusal.',
      input: z.object({ key: z.string().min(1).max(200) }),
      label: () => 'Taking back a permission',
      run: async ({ key }, context) => {
        const inChat = await forget(key, 'allow', context);
        const inProject = context.projectId
          ? await forgetProjectAllow(db.kysely, {
              tenantId: context.tenantId,
              projectId: context.projectId,
              key,
            })
          : false;
        return { revoked: inChat || inProject };
      },
    }),
    defineTool({
      name: 'lift_chat_refusal',
      group: SELF_GROUP,
      description:
        'Allow again something the user refused in this chat, only when they tell you in the chat that it’s fine now. They confirm with a tap before it’s lifted; then you may try it again. `key` comes from list_chat_permissions.',
      input: z.object({ key: z.string().min(1).max(200) }),
      label: ({ key }) => `Allow ${keyLabel(key)} again?`,
      askFirst: {
        covers: () => [],
        once: true,
        // The card names the refusal as the user saw it when they refused, e.g. the exact command.
        describe: async ({ key }, context) => {
          const answers = await listAnswers(db.kysely, context.tenantId, sessionOf(context));
          const refused = answers.find((each) => each.key === key && each.answer === 'deny');
          return `Allow ${refused?.label ?? keyLabel(key)} again?`;
        },
      },
      run: async ({ key }, context) => ({ lifted: await forget(key, 'deny', context) }),
    }),
  ];
}
