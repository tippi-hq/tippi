import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import type { StepUpdate } from '../agents/steps.js';
import { AcpSteps } from './acp-steps.js';

const ROOT = '/Users/sam/tippi/01WORKSPACE';
const CWD = `${ROOT}/sessions/01SESSION`;

function steps() {
  const seen: StepUpdate[] = [];
  const acp = new AcpSteps([CWD, ROOT], (step) => seen.push(structuredClone(step)));
  return { acp, seen, last: () => seen.at(-1) };
}

// Shapes as Codex (codex-acp) and Antigravity (agy acp) send them.
describe('ACP updates as steps', () => {
  it('builds a running command’s output from the pieces Codex sends, keeping its last lines', () => {
    const { acp, last } = steps();
    const id = 'exec-1';
    expect(
      acp.update({
        sessionUpdate: 'tool_call',
        toolCallId: id,
        title: 'Run npm test',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'npm test', cwd: ROOT },
      }),
    ).toBe(true);
    const lines = Array.from({ length: 30 }, (_, line) => `line ${line + 1}`);
    for (const data of [lines.slice(0, 15), lines.slice(15)].map(
      (part) => `${part.join('\n')}\n`,
    )) {
      acp.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: id,
        _meta: { terminal_output_delta: { data, terminal_id: id } },
      } as SessionUpdate);
    }
    expect(
      acp.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: id,
        status: 'completed',
        rawOutput: { exit_code: 0 },
      }),
    ).toBe(false);
    expect(last()).toEqual({
      type: 'tool',
      id,
      tool: 'execute',
      kind: 'execute',
      label: 'Run npm test',
      state: 'done',
      input: 'npm test',
      output: `… 11 earlier lines\n${lines.slice(11).join('\n')}\n`,
    });
  });

  it('shows paths relative to where it works, else its project, and output Antigravity sends as content', () => {
    const { acp, last } = steps();
    const path = `${ROOT}/notes/a.txt`;
    acp.update({
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      title: `Read file '${path}'`,
      kind: 'read',
      status: 'in_progress',
      locations: [{ path }],
      rawInput: { Path: path },
    });
    acp.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: `Read ${path}:\nhello, ${CWD}/b.txt` } },
      ],
    });
    expect(last()).toMatchObject({
      label: "Read file 'notes/a.txt'",
      kind: 'read',
      state: 'done',
      input: 'notes/a.txt',
      output: 'Read notes/a.txt:\nhello, b.txt',
    });
  });

  it('shows an edit as the lines it took out and put in', () => {
    const { acp, last } = steps();
    acp.update({
      sessionUpdate: 'tool_call',
      toolCallId: 'e1',
      title: 'Edit a.txt',
      kind: 'edit',
      status: 'completed',
      content: [{ type: 'diff', path: `${ROOT}/a.txt`, oldText: 'hello', newText: 'hi' }],
    });
    expect(last()).toMatchObject({ kind: 'edit', state: 'done', output: '- hello\n+ hi' });
  });

  it('counts the lines an edit changed, without those it only repeats', () => {
    const { acp, last } = steps();
    const edit = (toolCallId: string, oldText: string | null | undefined, newText: string) => {
      acp.update({
        sessionUpdate: 'tool_call',
        toolCallId,
        title: 'Edit a.txt',
        kind: 'edit',
        content: [{ type: 'diff', path: 'a.txt', oldText, newText }],
      });
      // The end of a call comes without its content.
      acp.update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' });
      const step = last();
      return step?.type === 'tool' ? step.lines : undefined;
    };
    expect(edit('e1', 'a\nb\n}', 'a\nc\n}\nd\n}')).toEqual({ added: 3, removed: 1 });
    expect(edit('e2', null, 'new\nfile\n')).toEqual({ added: 2, removed: 0 });
    // It may have written over a file.
    expect(edit('e3', undefined, 'all of it')).toBeUndefined();
  });

  it('streams a thought as one step, which ends when anything else comes', () => {
    const { acp, seen } = steps();
    for (const text of ['Weighing ', 'it']) {
      acp.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } });
    }
    acp.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } });
    expect(seen.map((step) => step.type === 'thought' && [step.text, step.endedAt])).toEqual([
      ['Weighing ', undefined],
      ['Weighing it', undefined],
      ['Weighing it', expect.any(Number)],
    ]);
  });

  it('keeps one plan, updated in place', () => {
    const { acp, seen } = steps();
    for (const status of ['in_progress', 'completed'] as const) {
      acp.update({
        sessionUpdate: 'plan',
        entries: [{ content: 'Run the tests', priority: 'medium', status }],
      });
    }
    expect(seen).toEqual([
      { type: 'plan', id: 'plan', entries: [{ content: 'Run the tests', status: 'in_progress' }] },
      { type: 'plan', id: 'plan', entries: [{ content: 'Run the tests', status: 'completed' }] },
    ]);
  });
});
