import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { SubscriptionSourceKind } from '@tippi/protocol';
import { z } from 'zod';
import type { CliAgentKind } from '../cli-agents/cli-agents.js';
import type { CodexInstall } from '../cli-agents/codex-install.js';
import { COMPUTER } from '../platform.js';
import { sessionPath } from '../projects/paths.js';
import type { Sandbox } from '../sandbox/sandbox.js';
import { snapshotBefore } from '../snapshots/before.js';
import type { Snapshots } from '../snapshots/snapshots.js';
import { defineTool, type EngineTool } from './tool.js';

export interface CodingToolDeps {
  codex: CodexInstall;
  sandbox: Sandbox;
  snapshots: Snapshots;
  /** Subscriptions the user has set up, in their order. */
  subscriptions: (tenantId: string) => Promise<CliAgentKind[]>;
}

const NAMES: Record<CliAgentKind, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
};

/**
 * Hand a coding job to the user's own coding agent (WS-7, J4). It runs with the user's sign-in
 * and its own tools, inside the project's sandbox: it can change files only in the project.
 * The project is snapshotted first, so the whole job can be undone.
 */
export function codingTool(deps: CodingToolDeps): EngineTool {
  return defineTool({
    name: 'coding_agent',
    group: 'coding',
    description: `Give a self-contained coding job to a coding agent (Claude Code, Codex, Antigravity or OpenCode, with the user’s own subscription). It works on this ${COMPUTER}, sandboxed to this project’s folder, and reports back. Describe the goal, the folder (relative to the project), and what done means.`,
    input: z.object({
      job: z.string().min(1).max(20_000),
      agent: SubscriptionSourceKind.optional(),
    }),
    label: ({ agent }) => `Handing the job to ${agent ? NAMES[agent] : 'a coding agent'}`,
    askFirst: { covers: () => [{ key: 'coding_agent', label: 'Coding agent jobs' }] },
    run: async ({ job, agent }, context) => {
      const { projectId } = context;
      if (!projectId) throw new Error('This task has no project');
      const available = await deps.subscriptions(context.tenantId);
      const kind = agent && available.includes(agent) ? agent : available[0];
      if (!kind) {
        throw new Error(
          'No coding agent is set up. The user can add Claude Code, Codex, Antigravity or OpenCode in Models.',
        );
      }
      const root = deps.sandbox.root(projectId);
      const cwd = join(root, context.sessionId ? sessionPath(context.sessionId) : '');
      await mkdir(cwd, { recursive: true });
      const snapshot = await snapshotBefore(
        deps.snapshots,
        { projectId, sessionId: context.sessionId },
        `coding_agent: ${NAMES[kind]}`,
      );
      const { runAcpPrompt } = await import('../cli-agents/acp-run.js');
      const show = context.progress ?? (() => {});
      // What it says between its steps is shown under the call, each stretch on its own.
      let said: { id: string; text: string } | undefined;
      let stretches = 0;
      const result = await runAcpPrompt({
        kind,
        modelId: 'default',
        cwd,
        root,
        sandbox: deps.sandbox.forCli(projectId),
        ownTools: true,
        prompt: [
          {
            type: 'text',
            text: [
              `You are working for tippi on the user’s ${COMPUTER}, in the project folder ${root}.`,
              'A sandbox lets you change files only inside it. Install project packages locally (npm install, uv venv), not globally.',
              '',
              job,
            ].join('\n'),
          },
        ],
        mcpServers: [],
        codex: deps.codex,
        signal: context.signal,
        onText: (delta) => {
          said ??= { id: `text-${++stretches}`, text: '' };
          said.text += said.text ? delta : delta.trimStart();
          show({ type: 'text', ...said });
        },
        onStep: (step) => {
          said = undefined;
          show(step);
        },
      });
      return {
        agent: NAMES[kind],
        report: result.text,
        stopReason: result.stopReason,
        ...snapshot,
      };
    },
  });
}
