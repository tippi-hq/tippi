import { type Agent, FINAL_TASK_STATES, type Goal, type InboxItem } from '@dotkin/protocol';
import { z } from 'zod';
import type { AgentStore } from '../agents/agent-store.js';
import { type RunAgentDeps, runAgent } from '../agents/run-agent.js';
import { instructionsFor } from '../chat/prompt.js';
import { type Tx, transaction } from '../db/transaction.js';
import type { StageHandlers } from '../tasks/runner.js';
import { recordedStep, type StageContext } from '../tasks/stage-context.js';
import type { StageOutcome } from '../tasks/stage-machine.js';
import type { TaskStore } from '../tasks/task-store.js';
import type { Attention } from './attention.js';
import { checkedAt, FRESH_MS } from './attention.js';
import type { GoalStore } from './goals.js';

export const WATCH_TASK = 'agent.watch';
export const DISCOVER_TASK = 'agent.discover';
/** How often an agent with standing goals looks for what's changed. */
export const WATCH_EVERY_MS = 60 * 60 * 1000;
/** A discovery report has this many findings, each backed by more than one source (PRO-6). */
const DISCOVERY_FINDINGS = 3;

export interface WatchDeps extends RunAgentDeps {
  agents: AgentStore;
  tasks: TaskStore;
  goals: GoalStore;
  attention: Attention;
}

const sources = (item: InboxItem) => new Set(item.evidence.map((evidence) => evidence.source)).size;

function watchBrief(goals: Goal[], toRecheck: InboxItem[]): string {
  const lines = [
    'This is your regular check, not a chat: nobody is waiting for a reply.',
    'Your standing goals:',
    ...goals.map((goal) => `- ${goal.text}`),
    '',
    'Look at what changed in the data you can reach. For anything that passes the worth-raising test (relevant, actionable, timely, new), do the work first, then call raise_finding. If nothing passes, raise nothing.',
  ];
  if (toRecheck.length) {
    lines.push(
      '',
      'Re-check these findings against the data now, and call recheck_finding for each:',
      ...toRecheck.map((item) => `- ${item.id}: ${item.title}`),
    );
  }
  return lines.join('\n');
}

const DISCOVERY_BRIEF = [
  'You have just been connected to new data. Explore it and write a discovery report:',
  `raise ${DISCOVERY_FINDINGS} to 5 findings with raise_finding. Each must be useful to the user now, come with work already done (a draft, a summary, a fix), and cite evidence from more than one source.`,
  'If you have no standing goals yet, also propose 1 to 3 with propose_goal.',
].join('\n');

async function agentOf(deps: WatchDeps, context: StageContext): Promise<Agent | undefined> {
  const { task } = context;
  const agent = task.agentId ? await deps.agents.get(task.tenantId, task.agentId) : undefined;
  return agent?.status === 'active' ? agent : undefined;
}

const advance = (note: string) => async (): Promise<StageOutcome> => ({ kind: 'advance', note });
const done = (note: string) => async (): Promise<StageOutcome> => ({
  kind: 'done',
  result: {},
  note,
});

/** The regular check of an agent with standing goals (J6): raise findings, re-check old ones. */
export function watchHandlers(deps: WatchDeps): StageHandlers {
  return {
    frame: advance('Looked up goals'),
    work: async (context) => {
      const agent = await agentOf(deps, context);
      if (!agent) return { kind: 'fail', reason: 'The agent is paused or gone' };
      const { tenantId } = context.task;
      const goals = (await deps.goals.list(tenantId, agent.id)).filter(
        (goal) => goal.status === 'active',
      );
      const now = deps.clock.now();
      const toRecheck = (
        await deps.inbox.list(tenantId, { agentId: agent.id, status: 'pending' })
      ).filter((item) => item.kind === 'finding' && now - checkedAt(item) > FRESH_MS / 2);
      await runAgent(deps, context, agent, {
        instructions: instructionsFor(agent, now),
        messages: [{ role: 'user', content: watchBrief(goals, toRecheck) }],
      });
      return { kind: 'advance', note: 'Checked' };
    },
    check: advance('Nothing to check'),
    release: done('Done'),
  };
}

/** The discovery report within an hour of connecting data (PRO-6). */
/** One pass of discovery work: the strong findings it started with, and what the agent said. */
const DiscoveryPass = z.object({ before: z.number(), reply: z.string() });

export function discoverHandlers(deps: WatchDeps): StageHandlers {
  const strongFindings = async (context: StageContext) =>
    (await deps.inbox.list(context.task.tenantId, { taskId: context.task.id })).filter(
      (item) => item.kind === 'finding' && sources(item) > 1,
    );
  return {
    frame: advance('Ready to explore'),
    work: async (context) => {
      const agent = await agentOf(deps, context);
      if (!agent) return { kind: 'fail', reason: 'The agent is paused or gone' };
      const found = await strongFindings(context);
      const goals = await deps.goals.list(context.task.tenantId, agent.id);
      const lines = [DISCOVERY_BRIEF];
      if (goals.length) {
        lines.push(
          '',
          'Your goals so far (active or waiting for the user):',
          ...goals.map((goal) => `- ${goal.text}`),
        );
      }
      if (found.length) {
        lines.push(
          '',
          `So far you raised ${found.length} (${found.map((item) => item.title).join('; ')}). Raise more, each with evidence from more than one source.`,
        );
      }
      const brief = lines.join('\n');
      const reply = await runAgent(deps, context, agent, {
        instructions: instructionsFor(agent, deps.clock.now()),
        messages: [{ role: 'user', content: brief }],
      });
      await context.step('pass', DiscoveryPass, async () => ({ before: found.length, reply }));
      return { kind: 'advance', note: 'Explored' };
    },
    check: async (context) => {
      const strong = (await strongFindings(context)).length;
      if (strong >= DISCOVERY_FINDINGS) {
        return { kind: 'advance', note: `${strong} findings with more than one source` };
      }
      // Another pass helps only if this one found something; otherwise report what there is.
      const pass = recordedStep(context.journal, 'work', 'pass', DiscoveryPass);
      return pass && strong > pass.before
        ? { kind: 'back', to: 'work', reason: `Only ${strong} findings backed by two sources` }
        : { kind: 'advance', note: `Found ${strong}; nothing more to find for now` };
    },
    release: async (context) => {
      const { task } = context;
      const findings = await strongFindings(context);
      const reply = recordedStep(context.journal, 'work', 'pass', DiscoveryPass)?.reply ?? '';
      await context.effect({
        key: 'report',
        kind: 'inbox.add',
        intent: { findings: findings.length },
        schema: z.object({ id: z.string() }),
        perform: () =>
          transaction(deps.db, (tx) =>
            deps.inbox.add(tx, {
              tenantId: task.tenantId,
              agentId: task.agentId,
              taskId: task.id,
              kind: 'digest',
              title: findings.length ? 'Discovery report' : 'Discovery report: nothing yet',
              body: findings.length ? findings.map((item) => `- ${item.title}`).join('\n') : reply,
              why: findings.length
                ? 'What the agent found in your newly connected data, with the work already done.'
                : 'The agent found nothing worth raising. Connecting data it can look at usually changes that.',
            }),
          ),
      });
      return { kind: 'done', result: { findings: findings.length }, note: 'Report posted' };
    },
  };
}

function newAgentTask(
  tenantId: string,
  agent: Agent,
  kind: string,
  goal: string,
  doneWhen: string,
) {
  return {
    tenantId,
    kind,
    goal,
    doneWhen,
    trigger: { kind: 'self' as const },
    owner: 'user',
    scope: { tools: agent.access.tools, connectors: agent.access.connectors },
    budget: agent.budget,
    agentId: agent.id,
    workspaceId: agent.workspaceId,
  };
}

/** Start the discovery report for an agent (PRO-6). */
export async function startDiscovery(tasks: TaskStore, tx: Tx, tenantId: string, agent: Agent) {
  return tasks.create(
    tx,
    newAgentTask(
      tenantId,
      agent,
      DISCOVER_TASK,
      `Discovery report for ${agent.name}`,
      'Three to five findings are in the inbox',
    ),
  );
}

/**
 * An agent just got data: connectors in `keys` were granted to it or finished connecting. Start
 * its discovery report if any of them is connected, unless one is already under way.
 */
export async function discoverNewData(
  tasks: TaskStore,
  tx: Tx,
  tenantId: string,
  agent: Agent,
  keys: readonly string[],
): Promise<void> {
  if (agent.status !== 'active' || keys.length === 0) return;
  const connected = await tx.db
    .selectFrom('connectors')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('key', 'in', keys)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (!connected) return;
  const underway = await tx.db
    .selectFrom('tasks')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('agent_id', '=', agent.id)
    .where('kind', '=', DISCOVER_TASK)
    .where('state', 'not in', [...FINAL_TASK_STATES])
    .executeTakeFirst();
  if (!underway) await startDiscovery(tasks, tx, tenantId, agent);
}

/**
 * The proactivity tick: post a digest when one is due, and start a watch for each active agent
 * with confirmed goals whose last watch is older than WATCH_EVERY_MS and finished.
 */
export async function proactivityTick(deps: WatchDeps, tenantId: string): Promise<void> {
  await deps.attention.digestIfDue(tenantId);
  const now = deps.clock.now();
  for (const agent of await deps.agents.list(tenantId)) {
    if (agent.status !== 'active') continue;
    const goals = await deps.goals.list(tenantId, agent.id);
    if (!goals.some((goal) => goal.status === 'active')) continue;
    const last = await deps.db.kysely
      .selectFrom('tasks')
      .select(['state', 'created_at'])
      .where('tenant_id', '=', tenantId)
      .where('agent_id', '=', agent.id)
      .where('kind', '=', WATCH_TASK)
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
    const running = last !== undefined && !FINAL_TASK_STATES.some((state) => state === last.state);
    if (running || (last && now - Number(last.created_at) < WATCH_EVERY_MS)) continue;
    await transaction(deps.db, (tx) =>
      deps.tasks.create(
        tx,
        newAgentTask(
          tenantId,
          agent,
          WATCH_TASK,
          `${agent.name}: regular check`,
          'New findings raised, old ones re-checked',
        ),
      ),
    );
  }
}
