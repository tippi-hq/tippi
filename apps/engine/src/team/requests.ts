import type { Agent } from '@dotkin/protocol';
import { z } from 'zod';
import type { AgentStore } from '../agents/agent-store.js';
import { type RunAgentDeps, runAgent } from '../agents/run-agent.js';
import { instructionsFor } from '../chat/prompt.js';
import { releaseApproved } from '../tasks/release-gate.js';
import type { StageHandlers } from '../tasks/runner.js';
import { recordedStep, type StageContext } from '../tasks/stage-context.js';
import { isFinal, type StoredTask, type TaskStore } from '../tasks/task-store.js';
import { toolContextOf } from '../tools/run-tool.js';

export const REQUEST_TASK = 'agent.request';

export const RequestInput = z.object({
  mode: z.enum(['ask', 'assign']),
  text: z.string(),
  fromAgentId: z.string(),
});
export type RequestInput = z.infer<typeof RequestInput>;

const Decision = z.object({
  decision: z.enum(['accept', 'decline', 'negotiate', 'escalate']),
  reason: z.string(),
});
type Decision = z.infer<typeof Decision>;

const RequestResult = z.object({
  decision: z.enum(['accepted', 'declined', 'negotiate', 'escalated']),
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
      const decision = parseDecision(
        await runAgent(deps, context, receiver, {
          instructions: instructionsFor(receiver, deps.clock.now()),
          messages: [{ role: 'user', content: decisionBrief(requester, input) }],
          withTools: false,
        }),
      );
      await context.step('decision', Decision, async () => decision);
      return { kind: 'advance', note: `${decision.decision}: ${decision.reason.slice(0, 200)}` };
    },
    work: async (context) => {
      const decision = recordedStep(context.journal, 'frame', 'decision', Decision);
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
      });
      await context.step('answer', z.string(), async () => answer);
      return { kind: 'advance', note: 'Done' };
    },
    check: async () => ({ kind: 'advance', note: 'Delivered as is' }),
    release: async (context) => {
      const decision = recordedStep(context.journal, 'frame', 'decision', Decision);
      if (decision?.decision !== 'accept') {
        const outcome = !decision
          ? 'declined'
          : { decline: 'declined', negotiate: 'negotiate', escalate: 'escalated' }[
              decision.decision
            ];
        return {
          kind: 'done',
          result: { decision: outcome, text: decision?.reason ?? '' },
          note: 'Did not take it on',
        };
      }
      // Actions the receiver wanted to take wait for the user in the asker's chat.
      const tools = await deps.tools(context.task);
      const approvals = await releaseApproved(deps, context, tools, toolContextOf(context));
      if ('waitFor' in approvals) {
        return {
          kind: 'wait',
          reason: { kind: 'approval', approvalId: approvals.waitFor },
          note: 'Waiting for your approval',
        };
      }
      const answer = recordedStep(context.journal, 'work', 'answer', z.string()) ?? '';
      const text = [answer, ...approvals.outcomes].join('\n\n');
      return { kind: 'done', result: { decision: 'accepted', text }, note: 'Answered' };
    },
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
      const verb = {
        declined: 'declined',
        negotiate: 'suggests instead',
        escalated: 'needs you to decide',
      };
      outcomes.push(`${name} ${verb[result.data.decision]}: ${result.data.text}`);
    }
  }
  return { outcomes };
}
