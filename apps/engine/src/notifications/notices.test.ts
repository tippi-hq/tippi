import type { Approval, Task } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import { excerpt, stepsFor } from './notices.js';

const SESSION = '01JZ0000000000000000000001';
const AGENT = '01JZ0000000000000000000002';
const REPLY = '01JZ0000000000000000000003';
const TASK = '01JZ0000000000000000000004';

function task(change: Partial<Task>): Task {
  return {
    id: TASK,
    kind: 'chat',
    input: { messageId: '01JZ0000000000000000000005', replyId: REPLY },
    agentId: AGENT,
    projectId: null,
    sessionId: SESSION,
    parentId: null,
    rootId: TASK,
    goal: 'Reply',
    doneWhen: 'A reply is posted',
    trigger: { kind: 'user' },
    owner: 'user',
    scope: { tools: [], connectors: [] },
    budget: {},
    usage: { inputTokens: 0, outputTokens: 0, costMicros: 0, timeMs: 0 },
    expiresAt: null,
    state: 'running',
    stage: 'work',
    waitingFor: null,
    result: null,
    pausedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...change,
  };
}

function approval(status: Approval['status']): Approval {
  return {
    id: '01JZ0000000000000000000006',
    sessionId: SESSION,
    taskId: TASK,
    agentId: AGENT,
    action: {
      tool: 'send_note',
      actionType: 'note.send',
      label: 'Send a note to sam',
      input: {},
      covers: [],
      refusedBy: [],
      once: false,
      always: 'chat',
    },
    status,
    alwaysIn: null,
    createdAt: 1,
    decidedAt: null,
  };
}

const notified = (steps: ReturnType<typeof stepsFor>) =>
  steps.flatMap((step) => (step.kind === 'notify' ? [step.draft] : []));

describe('stepsFor', () => {
  it('asks for a pending approval and withdraws it once decided', () => {
    expect(stepsFor({ type: 'approval', approval: approval('pending') })).toEqual([
      {
        kind: 'notify',
        draft: {
          id: 'approval:01JZ0000000000000000000006',
          type: 'approval',
          sessionId: SESSION,
          agentId: AGENT,
          focusId: '01JZ0000000000000000000006',
          body: 'Send a note to sam',
        },
      },
    ]);
    for (const status of ['approved', 'declined', 'done'] as const) {
      expect(stepsFor({ type: 'approval', approval: approval(status) })).toEqual([
        { kind: 'withdraw', id: 'approval:01JZ0000000000000000000006' },
      ]);
    }
  });

  it('says a scheduled run finished, and reports its failure once no try follows', () => {
    const run = (change: Partial<Task>, attempt: number) =>
      task({
        kind: 'scheduled-run',
        trigger: { kind: 'schedule', ref: '01JZ0000000000000000000007' },
        input: {
          replyId: REPLY,
          scheduledJobId: '01JZ0000000000000000000007',
          attempt,
          attempts: 3,
        },
        ...change,
      });
    expect(notified(stepsFor({ type: 'task', task: run({ state: 'done' }, 1) }))).toEqual([
      expect.objectContaining({ type: 'scheduled', focusId: REPLY }),
    ]);
    const retrying = {
      state: 'failed' as const,
      result: { error: 'GitHub sign-in expired', retrying: true },
    };
    expect(notified(stepsFor({ type: 'task', task: run(retrying, 2) }))).toEqual([]);
    // Not tried again, though tries were left: the job was paused, or the try acted outside.
    const failed = { state: 'failed' as const, result: { error: 'GitHub sign-in expired' } };
    expect(notified(stepsFor({ type: 'task', task: run(failed, 1) }))).toEqual([
      expect.objectContaining({ type: 'error', body: 'GitHub sign-in expired' }),
    ]);
  });

  it('says a top-level task finished, with its reply as the body', () => {
    expect(notified(stepsFor({ type: 'task', task: task({ state: 'done' }) }))).toEqual([
      {
        id: `chat:${SESSION}`,
        updateOf: TASK,
        type: 'finished',
        sessionId: SESSION,
        agentId: AGENT,
        focusId: REPLY,
        body: undefined,
      },
    ]);
  });

  it('reports a failed or expired task as an error', () => {
    const failed = task({ state: 'failed', result: { error: 'The model is down' } });
    expect(notified(stepsFor({ type: 'task', task: failed }))).toMatchObject([
      { type: 'error', body: 'The model is down' },
    ]);
    expect(notified(stepsFor({ type: 'task', task: task({ state: 'expired' }) }))).toMatchObject([
      { type: 'error', body: 'Ran out of time.' },
    ]);
  });

  it('treats a question for the user as needing approval, withdrawn when work resumes', () => {
    const waiting = task({
      state: 'waiting',
      waitingFor: { kind: 'user', question: 'Which repo?' },
    });
    expect(notified(stepsFor({ type: 'task', task: waiting }))).toMatchObject([
      { id: `question:${TASK}`, type: 'approval', body: 'Which repo?' },
    ]);
    expect(stepsFor({ type: 'task', task: task({ state: 'running' }) })).toEqual([
      { kind: 'withdraw', id: `question:${TASK}` },
    ]);
  });

  it('reports a chat reply that asks the user something as needing them', () => {
    const asked = task({ state: 'done', result: { replyId: REPLY, question: true } });
    expect(notified(stepsFor({ type: 'task', task: asked }))).toMatchObject([
      { id: `task:${TASK}`, type: 'approval', focusId: REPLY },
    ]);
  });

  it('says nothing of a run that found nothing new, unless it asks the user something', () => {
    const run = (result: unknown) =>
      stepsFor({
        type: 'task',
        task: task({
          state: 'done',
          trigger: { kind: 'schedule', ref: '01JZ0000000000000000000007' },
          result,
        }),
      });
    expect(notified(run({ replyId: REPLY, nothingNew: true }))).toEqual([]);
    expect(notified(run({ replyId: REPLY, nothingNew: true, question: true }))).toMatchObject([
      { id: `task:${TASK}`, type: 'approval' },
    ]);
  });

  it('points a finished reply at the message it ended in, after an approval', () => {
    const continued = '01JZ0000000000000000000009';
    const done = task({ state: 'done', result: { replyId: continued } });
    expect(notified(stepsFor({ type: 'task', task: done }))).toMatchObject([
      { id: `chat:${SESSION}`, type: 'finished', focusId: continued },
    ]);
  });

  it('reports a task that stopped after an error as an error, not a question', () => {
    const stopped = task({
      state: 'waiting',
      waitingFor: { kind: 'user', question: 'Stopped after an error. Retry or stop?', error: true },
    });
    expect(notified(stepsFor({ type: 'task', task: stopped }))).toMatchObject([
      { id: `question:${TASK}`, type: 'error' },
    ]);
  });

  it("asks a child task's question, since its parent waits on it unseen", () => {
    const child = task({
      parentId: '01JZ0000000000000000000007',
      state: 'waiting',
      waitingFor: { kind: 'user', question: 'Stopped after an error. Retry or stop?', error: true },
    });
    expect(notified(stepsFor({ type: 'task', task: child }))).toMatchObject([
      { id: `question:${TASK}`, type: 'error' },
    ]);
  });

  it('stays silent for finished child tasks, tasks the user stopped, and unrelated events', () => {
    const parentId = '01JZ0000000000000000000007';
    for (const state of ['done', 'failed'] as const) {
      expect(notified(stepsFor({ type: 'task', task: task({ state, parentId }) }))).toEqual([]);
    }
    expect(notified(stepsFor({ type: 'task', task: task({ state: 'discarded' }) }))).toEqual([]);
    expect(
      stepsFor({
        type: 'message.delta',
        messageId: REPLY,
        sessionId: SESSION,
        seq: 1,
        delta: 'hi',
      }),
    ).toEqual([]);
  });
});

describe('excerpt', () => {
  it('keeps short text on one line', () => {
    expect(excerpt('  Done.\n\nAll   tests pass. ')).toBe('Done. All tests pass.');
  });

  it('cuts long text to 100 characters with an ellipsis', () => {
    const cut = excerpt('word '.repeat(50));
    expect(cut).toHaveLength(100);
    expect(cut.endsWith('…')).toBe(true);
  });

  it('never cuts an emoji in half', () => {
    const cut = excerpt(`${'a'.repeat(98)}😀 and more`);
    expect(Array.from(cut)).toHaveLength(100);
    expect(cut).toBe(`${'a'.repeat(98)}😀…`);
    expect(cut.isWellFormed()).toBe(true);
  });

  it('mends text that arrives with an emoji already cut in half', () => {
    const label = 'Asking Bea: 😀'.slice(0, -1);
    expect(label.isWellFormed()).toBe(false);
    expect(excerpt(label).isWellFormed()).toBe(true);
  });
});
