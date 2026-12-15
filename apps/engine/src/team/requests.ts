import type { Agent, InboxItem, JournalEntry, Stage } from '@dotkin/protocol';
import { z } from 'zod';
import type { AgentStore } from '../agents/agent-store.js';
import { type RunAgentDeps, runAgent } from '../agents/run-agent.js';
import { instructionsFor } from '../chat/prompt.js';
import { type Tx, transaction } from '../db/transaction.js';
import { narrowScope } from '../tasks/limits.js';
import type { StageHandlers } from '../tasks/runner.js';
import { EscalationError, type StageContext } from '../tasks/stage-context.js';
import { isFinal, type StoredTask, type TaskStore } from '../tasks/task-store.js';

export const REQUEST_TASK = 'agent.request';

export const RequestInput = z.object({
  mode: z.enum(['ask', 'assign']),
  text: z.string(),
  fromAgentId: z.string(),
  /** The user sided with the asker in a conflict: no second refusal. */
  forced: z.boolean(),
});
export type RequestInput = z.infer<typeof RequestInput>;

const Decision = z.object({
  decision: z.enum(['accept', 'decline', 'negotiate', 'escalate']),
  reason: z.string(),
});
type Decision = z.infer<typeof Decision>;

const RequestResult = z.object({
  decision: z.enum(['accepted', 'declined', 'negotiate']),
  text: z.string(),
});

export interface RequestDeps extends RunAgentDeps {
  agents: AgentStore;
  tasks: TaskStore;
}

/**
 * The receiver's answer to a request: its first line starts with ACCEPT, DECLINE, NEGOTIATE or
 * ESCALATE. Anything else counts as accepted, since declining is a deliberate act.
 */
export function parseDecision(reply: string): Decision {
  const match = /^\s*(ACCEPT|DECLINE|NEGOTIATE|ESCALATE)\b[\s:.-]*([\s\S]*)$/i.exec(reply);
  if (!match?.[1]) return { decision: 'accept', reason: reply.trim() };
  const decision = Decision.shape.decision.parse(match[1].toLowerCase());
  return { decision, reason: (match[2] ?? '').trim() };
}

function decisionBrief(requester: Agent, input: RequestInput): string {
  return [
    `${requester.name}, a teammate, ${input.mode === 'ask' ? 'asks you' : 'assigns you'}:`,
    `<request>\n${input.text}\n</request>`,
    'Decide according to your role and what you may do. Start your reply with one word:',
    'ACCEPT (it fits your job), DECLINE and why (it does not), NEGOTIATE and what you would do instead, or ESCALATE and the question only the user can answer.',
    'Do not do the work yet.',
  ].join('\n');
}

/** The result a step recorded in an earlier stage of this task. */
function recorded<T>(
  journal: readonly JournalEntry[],
  stage: Stage,
  key: string,
  schema: z.ZodType<T>,
): T | undefined {
  const pattern = new RegExp(`^${stage}#\\d+:${key}$`);
  const entry = [...journal]
    .reverse()
    .find(
      (each) =>
        each.kind === 'step' && pattern.test(z.object({ key: z.string() }).parse(each.data).key),
    );
  return entry
    ? schema.parse(z.object({ result: z.unknown() }).parse(entry.data).result)
    : undefined;
}

async function parties(deps: RequestDeps, context: StageContext) {
  const { task } = context;
  const input = RequestInput.parse(task.input);
  const receiver = task.agentId ? await deps.agents.get(task.tenantId, task.agentId) : undefined;
  const requester = await deps.agents.get(task.tenantId, input.fromAgentId);
  return { input, receiver, requester };
}

/** A request from one agent to another (MA-1, MA-3): decide, do the work, deliver. */
export function requestHandlers(deps: RequestDeps): StageHandlers {
  return {
    frame: async (context) => {
      const { input, receiver, requester } = await parties(deps, context);
      if (receiver?.status !== 'active' || !requester) {
        return { kind: 'fail', reason: 'One of the agents is no longer working' };
      }
      const decision: Decision = input.forced
        ? { decision: 'accept', reason: 'The user asked for it' }
        : parseDecision(
            await runAgent(deps, context, receiver, {
              instructions: instructionsFor(receiver, deps.clock.now()),
              messages: [{ role: 'user', content: decisionBrief(requester, input) }],
              withTools: false,
            }),
          );
      await context.step('decision', Decision, async () => decision);
      if (decision.decision === 'escalate') throw new EscalationError(decision.reason);
      return { kind: 'advance', note: `${decision.decision}: ${decision.reason.slice(0, 200)}` };
    },
    work: async (context) => {
      const decision = recorded(context.journal, 'frame', 'decision', Decision);
      if (decision?.decision !== 'accept') return { kind: 'advance', note: 'Nothing to do' };
      const { input, receiver, requester } = await parties(deps, context);
      if (!receiver || !requester)
        return { kind: 'fail', reason: 'One of the agents is no longer working' };
      const answer = await runAgent(deps, context, receiver, {
        instructions: instructionsFor(receiver, deps.clock.now()),
        messages: [
          {
            role: 'user',
            content: `${requester.name}, a teammate, ${input.mode === 'ask' ? 'asks' : 'needs this done'}:\n<request>\n${input.text}\n</request>\n${input.mode === 'ask' ? 'Answer it.' : 'Do it, then say what you did.'}`,
          },
        ],
        requester,
      });
      await context.step('answer', z.string(), async () => answer);
      return { kind: 'advance', note: 'Done' };
    },
    check: async () => ({ kind: 'advance', note: 'Delivered as is' }),
    release: async (context) => {
      const decision = recorded(context.journal, 'frame', 'decision', Decision);
      if (decision?.decision === 'accept') {
        const answer = recorded(context.journal, 'work', 'answer', z.string()) ?? '';
        return { kind: 'done', result: { decision: 'accepted', text: answer }, note: 'Answered' };
      }
      const declined = decision?.decision === 'decline';
      await raiseConflict(deps, context, declined, decision?.reason ?? '');
      return {
        kind: 'done',
        result: { decision: declined ? 'declined' : 'negotiate', text: decision?.reason ?? '' },
        note: declined ? 'Declined' : 'Made a counter-proposal',
      };
    },
  };
}

/** Disagreements go to the user with both positions side by side (MA-5). */
async function raiseConflict(
  deps: RequestDeps,
  context: StageContext,
  declined: boolean,
  reason: string,
) {
  const { task } = context;
  const { input, receiver, requester } = await parties(deps, context);
  if (!receiver || !requester) return;
  await context.effect({
    key: 'conflict',
    kind: 'inbox.add',
    intent: { request: task.id },
    schema: z.object({ id: z.string() }),
    perform: () =>
      transaction(deps.db, (tx) =>
        deps.inbox.add(tx, {
          tenantId: task.tenantId,
          agentId: requester.id,
          taskId: task.id,
          kind: 'conflict',
          title: `${receiver.name} ${declined ? 'declined' : 'pushed back on'} ${requester.name}'s request`,
          body: `**${requester.name} ${input.mode === 'ask' ? 'asked' : 'assigned'}:**\n${input.text}\n\n**${receiver.name} ${declined ? 'declined' : 'suggests instead'}:**\n${reason}`,
          why: `Your agents disagree. Approve to have ${receiver.name} do it as asked, or reject to leave it.`,
          ref: task.id,
        }),
      ),
  });
}

/** Siding with the asker re-runs the request with no second refusal, within both agents' scope. */
export function onConflictDecided(deps: RequestDeps) {
  return async (tx: Tx, tenantId: string, item: InboxItem): Promise<void> => {
    if (item.status !== 'approved' || !item.ref) return;
    const original = await deps.tasks.get(tenantId, item.ref, tx);
    if (!original?.agentId) return;
    const input = RequestInput.parse(original.input);
    const [receiver, requester] = await Promise.all([
      deps.agents.get(tenantId, original.agentId, tx),
      deps.agents.get(tenantId, input.fromAgentId, tx),
    ]);
    if (!receiver || !requester) return;
    await deps.tasks.create(tx, {
      tenantId,
      kind: REQUEST_TASK,
      input: { ...input, forced: true },
      goal: original.goal,
      doneWhen: original.doneWhen,
      trigger: { kind: 'user', ref: original.id },
      owner: 'user',
      scope: narrowScope(original.scope, {
        tools: requester.access.tools,
        connectors: requester.access.connectors,
      }),
      budget: original.budget,
      agentId: receiver.id,
      workspaceId: receiver.workspaceId,
    });
  };
}

/**
 * The asking task's side: wait for its requests to finish, then one line per answer. Returns
 * the child to wait for while any is still running.
 */
export async function requestOutcomes(
  deps: Pick<RequestDeps, 'tasks' | 'agents'>,
  task: StoredTask,
): Promise<{ waitFor: string } | { outcomes: string[] }> {
  const requests = (await deps.tasks.children(task.tenantId, task.id)).filter(
    (child) => child.kind === REQUEST_TASK,
  );
  const running = requests.find((child) => !isFinal(child));
  if (running) return { waitFor: running.id };
  const outcomes: string[] = [];
  for (const child of requests) {
    const name =
      (child.agentId && (await deps.agents.get(task.tenantId, child.agentId))?.name) ??
      'A teammate';
    const result = RequestResult.safeParse(child.result);
    if (child.state !== 'done' || !result.success) {
      outcomes.push(`${name} couldn't finish the request.`);
    } else if (result.data.decision === 'accepted') {
      outcomes.push(`${name}: ${result.data.text}`);
    } else {
      outcomes.push(
        `${name} ${result.data.decision === 'declined' ? 'declined' : 'suggests instead'}: ${result.data.text}`,
      );
    }
  }
  return { outcomes };
}
