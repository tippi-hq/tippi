import type { Agent } from '@tippi/protocol';
import { z } from 'zod';
import type { AgentStore } from '../agents/agent-store.js';
import type { Role } from '../agents/roles.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { transaction } from '../db/transaction.js';
import { modeFor } from '../permissions/modes.js';
import type { ProjectStore } from '../projects/project-store.js';
import { actionKey } from '../tasks/release-gate.js';
import { defineTool, type EngineTool, SELF_GROUP, type ToolContext } from '../tools/tool.js';
import { announce } from './announcements.js';
import { REQUEST_TASK, type RequestInput } from './requests.js';
import { teamSettings } from './settings.js';

interface TeamDeps {
  db: Db;
  clock: Clock;
  agents: AgentStore;
  projects: Pick<ProjectStore, 'agentOn'>;
  roles: () => Promise<readonly Role[]>;
}

function agentOf(context: ToolContext): string {
  if (!context.agentId) throw new Error('Only an agent can do this');
  return context.agentId;
}

function projectOf(context: ToolContext): string {
  if (!context.projectId)
    throw new Error('The team works inside a project, and this task has none');
  return context.projectId;
}

/**
 * Working with the other agents (MA-1, MA-2): see who does what, ask a question, hand over a
 * job, or announce something. Requests become tasks for the other agent with no more scope
 * than the asker has (MA-4); the answer comes back when it is ready. The team is the agents
 * switched on in the asker's project, and requests stay in that project.
 */
export function teamTools(deps: TeamDeps): EngineTool[] {
  const request = async (
    mode: RequestInput['mode'],
    agentId: string,
    text: string,
    context: ToolContext,
  ) => {
    const from = agentOf(context);
    const projectId = projectOf(context);
    if (!(await teamSettings(deps.db, context.tenantId)).askEachOther) {
      return { sent: false, note: 'The user has turned off agents asking each other for help.' };
    }
    const receiver = await deps.agents.get(context.tenantId, agentId);
    if (
      receiver?.status !== 'active' ||
      receiver.id === from ||
      !(await deps.projects.agentOn(context.tenantId, projectId, receiver.id))
    ) {
      return { sent: false, note: 'No such teammate. Use list_team to see who is available.' };
    }
    if (!context.spawn) throw new Error('Requests to teammates need a task');
    const input: RequestInput = { mode, text, fromAgentId: from };
    await context.spawn(actionKey(`${mode}:${agentId}`, text), {
      kind: REQUEST_TASK,
      input,
      goal: `${mode === 'ask' ? 'Answer' : 'Do'}: ${text.slice(0, 200)}`,
      doneWhen: 'Answered or done, declined, or a counter-proposal made',
      // Their own mode, narrowed to the asker's: the stricter of the two holds.
      scope: {
        tools: receiver.access.tools,
        connectors: receiver.access.connectors,
        mode: await modeFor(deps.db.kysely, context.tenantId, {
          sessionId: null,
          agentMode: receiver.permissionMode,
        }),
      },
      budget: {},
      agentId: receiver.id,
      projectId,
      delegated: true,
    });
    return {
      sent: true,
      note: `Sent to ${receiver.name}. Their reply is posted to the user when it arrives; don't wait for it.`,
    };
  };

  return [
    defineTool({
      name: 'list_team',
      group: SELF_GROUP,
      description:
        'The other agents on the team: what each does and which requests it accepts. Use it before asking or assigning.',
      input: z.object({}),
      label: () => 'Looking up the team',
      run: async (_input, context) => {
        const roles = await deps.roles();
        const projectId = projectOf(context);
        const team: Agent[] = [];
        for (const agent of await deps.agents.list(context.tenantId)) {
          if (agent.status !== 'active' || agent.id === context.agentId) continue;
          if (await deps.projects.agentOn(context.tenantId, projectId, agent.id)) team.push(agent);
        }
        return team.map((agent) => {
          const role = roles.find((each) => each.id === agent.roleId);
          return {
            id: agent.id,
            name: agent.name,
            does: role?.summary ?? agent.jobDescription.slice(0, 200),
            accepts: role?.accepts ?? [],
          };
        });
      },
    }),
    defineTool({
      name: 'ask_agent',
      group: SELF_GROUP,
      description: 'Ask a teammate a question within their job, e.g. keywords from an SEO agent.',
      input: z.object({
        agentId: z.string().describe('From list_team'),
        question: z.string().trim().min(3).max(4000),
      }),
      label: ({ question }) => `Asking a teammate: ${question.slice(0, 60)}`,
      run: ({ agentId, question }, context) => request('ask', agentId, question, context),
    }),
    defineTool({
      name: 'assign_to_agent',
      group: SELF_GROUP,
      description:
        'Hand a job to a teammate whose role covers it, e.g. a header image to a design agent. Describe the result you need: it comes back here, and the chat stays yours. When the user wants the teammate to take over, use assign_chat.',
      input: z.object({
        agentId: z.string().describe('From list_team'),
        job: z.string().trim().min(3).max(4000),
      }),
      label: ({ job }) => `Assigning to a teammate: ${job.slice(0, 60)}`,
      run: ({ agentId, job }, context) => request('assign', agentId, job, context),
    }),
    defineTool({
      name: 'announce',
      group: SELF_GROUP,
      description:
        'Tell the whole team something they should know, e.g. "The spring post is published". No reply expected.',
      input: z.object({ text: z.string().trim().min(3).max(500) }),
      label: ({ text }) => `Announcing: ${text.slice(0, 60)}`,
      run: async ({ text }, context) => {
        await transaction(deps.db, (tx) =>
          announce(tx, {
            tenantId: context.tenantId,
            projectId: projectOf(context),
            agentId: agentOf(context),
            text,
            at: deps.clock.now(),
          }),
        );
        return { announced: true };
      },
    }),
  ];
}
