import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { transaction } from '../db/transaction.js';
import type { InboxStore } from '../inbox/inbox-store.js';
import { defineTool, type EngineTool, SELF_GROUP, type ToolContext } from '../tools/tool.js';
import type { GoalStore } from './goals.js';

/** A finding raised again within this window is not new (PRO-3). */
const REPEAT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

function agentOf(context: ToolContext): string {
  if (!context.agentId) throw new Error('Only an agent can do this');
  return context.agentId;
}

const Reason = z.string().trim().min(3).max(300);

/**
 * `propose_goal`, `raise_finding` and `recheck_finding` (PRO-1, PRO-3, PRO-7). The worth-raising
 * test is part of the input: a finding must say why it is relevant, actionable, timely and new,
 * carry evidence, and come with work already done. The engine refuses repeats.
 */
export function proactivityTools(deps: {
  db: Db;
  clock: Clock;
  inbox: InboxStore;
  goals: GoalStore;
}): EngineTool[] {
  const { db, clock, inbox, goals } = deps;
  return [
    defineTool({
      name: 'propose_goal',
      group: SELF_GROUP,
      description:
        'Propose a standing goal for your job, e.g. "No invoice is overdue for more than 7 days without a reminder". The user confirms it before it steers your work.',
      input: z.object({
        goal: z.string().trim().min(3).max(500),
        why: Reason.describe('Why this goal fits the job, in one sentence'),
      }),
      label: ({ goal }) => `Proposing a goal: ${goal}`,
      run: async ({ goal, why }, context) => {
        const proposed = await transaction(db, (tx) =>
          goals.propose(tx, {
            tenantId: context.tenantId,
            agentId: agentOf(context),
            text: goal,
            why,
          }),
        );
        if (proposed === 'duplicate')
          return { proposed: false, note: 'You already have this goal.' };
        if (proposed === 'too-many-waiting') {
          return {
            proposed: false,
            note: 'The user has not decided on your earlier proposals yet. Propose more once they have.',
          };
        }
        return { proposed: true, note: 'Sent to the user to confirm.' };
      },
    }),
    defineTool({
      name: 'raise_finding',
      group: SELF_GROUP,
      description:
        'Bring something to the user. Raise it only if it is relevant to your goals, actionable, timely and new; otherwise stay quiet. Include the work already done (a draft, a summary, a recommendation) and evidence with sources. It reaches the user in their next digest, or at once if urgent.',
      input: z.object({
        key: z
          .string()
          .trim()
          .regex(/^[a-z0-9][a-z0-9.-]{2,80}$/)
          .describe('A short stable key for this matter, e.g. "invoice-1043-overdue"'),
        title: z.string().trim().min(3).max(200),
        work: z
          .string()
          .trim()
          .min(1)
          .max(8000)
          .describe('The draft or recommendation, ready to use'),
        relevant: Reason.describe('Which goal or part of the job it serves'),
        actionable: Reason.describe('What the user can do about it'),
        timely: Reason.describe('Why now'),
        new: Reason.describe('What changed since anything raised before'),
        evidence: z
          .array(
            z.object({
              label: z.string().trim().min(1).max(200),
              source: z
                .string()
                .trim()
                .min(1)
                .max(100)
                .describe('Where it came from, e.g. "Gmail"'),
              url: z.string().url().optional(),
            }),
          )
          .min(1)
          .max(10),
        urgent: z
          .boolean()
          .default(false)
          .describe('Only if waiting for the digest would cost the user'),
      }),
      label: ({ title }) => `Raising: ${title}`,
      run: async (input, context) => {
        const agentId = agentOf(context);
        const ref = `finding:${input.key}`;
        const now = clock.now();
        const [previous] = await inbox.byRef(context.tenantId, agentId, ref);
        if (previous && now - previous.createdAt < REPEAT_WINDOW_MS) {
          return {
            raised: false,
            note: `Already raised on ${new Date(previous.createdAt).toISOString().slice(0, 10)}. Raise it again only if something new happened, under a new key.`,
          };
        }
        await transaction(db, (tx) =>
          inbox.add(tx, {
            tenantId: context.tenantId,
            agentId,
            taskId: context.taskId,
            kind: 'finding',
            title: input.title,
            body: input.work,
            why: `${input.relevant} ${input.actionable} ${input.timely} ${input.new}`,
            evidence: input.evidence.map((evidence) => ({ ...evidence, readAt: now })),
            urgent: input.urgent,
            ref,
          }),
        );
        return { raised: true };
      },
    }),
    defineTool({
      name: 'recheck_finding',
      group: SELF_GROUP,
      description:
        'After looking at the data again, confirm a finding you raised is still true, or withdraw it. Findings not re-checked recently are held back from the user.',
      input: z.object({
        id: z.string().describe('The finding ID'),
        stillTrue: z.boolean(),
        note: z.string().trim().max(300).optional().describe('What changed, when withdrawing'),
      }),
      label: ({ stillTrue }) => (stillTrue ? 'Confirming a finding' : 'Withdrawing a finding'),
      run: async ({ id, stillTrue, note }, context) => {
        const item = await inbox.get(context.tenantId, id);
        if (item?.kind !== 'finding' || item.agentId !== agentOf(context)) {
          return { done: false, note: 'No such finding of yours.' };
        }
        if (item.status !== 'pending')
          return { done: false, note: 'The user already dealt with it.' };
        const now = clock.now();
        await transaction(db, (tx) =>
          stillTrue
            ? inbox.update(tx, context.tenantId, id, {
                evidence: item.evidence.map((evidence) => ({ ...evidence, readAt: now })),
              })
            : inbox.update(tx, context.tenantId, id, {
                status: 'dismissed',
                note: `Withdrawn after a re-check${note ? `: ${note}` : ''}`,
              }),
        );
        return { done: true };
      },
    }),
  ];
}
