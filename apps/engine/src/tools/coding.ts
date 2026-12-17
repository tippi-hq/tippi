import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { SubscriptionSourceKind } from '@tippi/protocol';
import { z } from 'zod';
import type { CliAgentKind } from '../cli-agents/cli-agents.js';
import type { CodexInstall } from '../cli-agents/codex-install.js';
import { GRANT_SERVER_NAME, type ToolGrants } from '../cli-agents/tool-grants.js';
import { sessionPath, workspaceDir } from '../workspaces/paths.js';
import { runTool } from './run-tool.js';
import { defineTool, type EngineTool } from './tool.js';

export interface CodingToolDeps {
  grants: ToolGrants;
  codex: CodexInstall;
  home: string;
  /** Sandbox and file tools the coding agent works through. */
  lend: () => readonly EngineTool[];
  /** Subscriptions the user has set up, in their order. */
  subscriptions: (tenantId: string) => Promise<CliAgentKind[]>;
}

const NAMES: Record<CliAgentKind, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

/**
 * Hand a coding job to the user's own coding agent (WS-7, J4). Its process runs on the host with
 * the user's sign-in; its commands and edits go through the engine's sandbox and file tools,
 * lent over MCP, so no credentials enter the sandbox.
 */
export function codingTool(deps: CodingToolDeps): EngineTool {
  return defineTool({
    name: 'coding_agent',
    group: 'coding',
    description:
      'Give a self-contained coding job to a coding agent (Claude Code, Codex or Antigravity, with the user’s own subscription). It works in this workspace’s sandbox and reports back. Describe the goal, the repo folder under /workspace, and what done means.',
    input: z.object({
      job: z.string().min(1).max(20_000),
      agent: SubscriptionSourceKind.optional(),
    }),
    label: ({ agent }) => `Handing the job to ${agent ? NAMES[agent] : 'a coding agent'}`,
    run: async ({ job, agent }, context) => {
      if (!context.workspaceId) throw new Error('This task has no workspace');
      const available = await deps.subscriptions(context.tenantId);
      const kind = agent && available.includes(agent) ? agent : available[0];
      if (!kind) {
        throw new Error(
          'No coding agent is set up. The user can add Claude Code, Codex or Antigravity in Models.',
        );
      }
      const cwd = join(
        workspaceDir(deps.home, context.workspaceId),
        context.sessionId ? sessionPath(context.sessionId) : '',
      );
      await mkdir(cwd, { recursive: true });
      const lent = deps.lend();
      const grant = deps.grants.grant({
        tools: lent,
        run: async (tool, input, call) => {
          context.progress?.({
            type: 'tool',
            ...call,
            label: `${NAMES[kind]}: ${call.label}`,
            state: 'running',
          });
          const output = await runTool(tool, tool.name, input, context);
          context.progress?.({
            type: 'tool',
            ...call,
            label: `${NAMES[kind]}: ${call.label}`,
            state: output.ok ? 'done' : 'failed',
          });
          return output;
        },
      });
      try {
        const { runAcpPrompt } = await import('../cli-agents/acp-run.js');
        const result = await runAcpPrompt({
          kind,
          modelId: 'default',
          cwd,
          prompt: [
            {
              type: 'text',
              text: [
                'You are working for tippi, inside a sandboxed workspace mounted at /workspace.',
                `Use only the ${GRANT_SERVER_NAME} tools: run_command runs shell commands in the sandbox, and the file tools read and write workspace files (paths relative to /workspace).`,
                '',
                job,
              ].join('\n'),
            },
          ],
          mcpServers: [grant.server],
          codex: deps.codex,
          signal: context.signal,
          onText: () => undefined,
          onActivity: (activity) => {
            if (!activity.label.includes(GRANT_SERVER_NAME)) {
              context.progress?.({ ...activity, label: `${NAMES[kind]}: ${activity.label}` });
            }
          },
        });
        return { agent: NAMES[kind], report: result.text, stopReason: result.stopReason };
      } finally {
        grant.revoke();
      }
    },
  });
}
