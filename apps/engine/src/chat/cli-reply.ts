import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import type { ToolActivity } from '@tippi/protocol';
import type { ModelMessage } from 'ai';
import { z } from 'zod';
import { ModelFailure } from '../agents/model-failure.js';
import { CliAgentError } from '../cli-agents/acp-run.js';
import type { CliAgentKind } from '../cli-agents/cli-agents.js';
import type { CodexInstall } from '../cli-agents/codex-install.js';
import { GRANT_SERVER_NAME, type ToolGrants } from '../cli-agents/tool-grants.js';
import type { ReleaseFn } from '../tasks/release-gate.js';
import { EscalationError, type StageContext } from '../tasks/stage-context.js';
import { runTool, toolContextOf } from '../tools/run-tool.js';
import type { EngineTool } from '../tools/tool.js';
import { sessionPath, workspaceDir } from '../workspaces/paths.js';

export interface CliReplyOptions {
  context: StageContext;
  grants: ToolGrants;
  codex: CodexInstall;
  home: string;
  kind: CliAgentKind;
  modelId: string;
  instructions: string;
  messages: ModelMessage[];
  tools: readonly EngineTool[];
  onDelta(text: string): void;
  onActivity(activity: ToolActivity): void;
  release: ReleaseFn;
  onUsage(usage: { inputTokens: number; outputTokens: number }): Promise<void>;
}

const Reply = z.object({ text: z.string() });

/**
 * Write a chat reply with a subscription (MOD-2): the user's own CLI agent thinks, and may use
 * only this task's tools, lent over MCP. The whole reply is one journaled step: after a crash
 * the turn runs again, while tools with external effects are still done at most once.
 */
export async function cliReply(options: CliReplyOptions): Promise<string> {
  const { context } = options;
  const { task } = context;
  const reply = await context.step('cli:reply', Reply, async () => {
    const { runAcpPrompt } = await import('../cli-agents/acp-run.js');
    if (!task.workspaceId) throw new Error('Task without a workspace');
    // Tasks outside a chat, such as a teammate's request, work at the workspace root.
    const cwd = join(
      workspaceDir(options.home, task.workspaceId),
      task.sessionId ? sessionPath(task.sessionId) : '',
    );
    await mkdir(cwd, { recursive: true });
    const grant = options.grants.grant({
      tools: options.tools,
      run: async (tool, input, { signal, ...call }) => {
        const activity = { type: 'tool' as const, ...call };
        options.onActivity({ ...activity, state: 'running' });
        const toolContext = toolContextOf(context, options.onActivity, options.release);
        const output = await runTool(tool, tool.name, input, {
          ...toolContext,
          signal: AbortSignal.any([toolContext.signal, signal]),
        });
        options.onActivity({ ...activity, state: output.ok ? 'done' : 'failed' });
        return output;
      },
    });
    try {
      const result = await runAcpPrompt({
        kind: options.kind,
        modelId: options.modelId,
        cwd,
        prompt: transcript(options.instructions, options.messages),
        mcpServers: [grant.server],
        codex: options.codex,
        signal: context.signal,
        onText: options.onDelta,
        // Calls to our own tools are reported by the grant, with readable labels.
        onActivity: (activity) => {
          if (!activity.label.includes(GRANT_SERVER_NAME)) options.onActivity(activity);
        },
      });
      await options.onUsage(result.usage);
      return { text: result.text };
    } catch (error) {
      if (error instanceof CliAgentError) {
        throw new ModelFailure(
          new EscalationError(
            `${error.message}. If it asks you to sign in, open it once in Terminal and sign in.`,
            { failure: true },
          ),
        );
      }
      throw error;
    } finally {
      grant.revoke();
    }
  });
  return reply.text;
}

/**
 * CLI agents take one prompt, so the shared context is written out as a transcript. Images follow
 * it; each is named in the transcript where it was attached.
 */
export function transcript(instructions: string, messages: ModelMessage[]): ContentBlock[] {
  const lines = [instructions, '', 'The conversation so far:'];
  const images: ContentBlock[] = [];
  for (const message of messages) {
    const parts =
      typeof message.content === 'string'
        ? [{ type: 'text' as const, text: message.content }]
        : message.content;
    const texts: string[] = [];
    for (const part of parts) {
      if (part.type === 'text') texts.push(part.text);
      if (part.type === 'image' && part.image instanceof Uint8Array && part.mediaType) {
        const data = Buffer.from(part.image).toString('base64');
        images.push({ type: 'image', data, mimeType: part.mediaType });
      }
    }
    lines.push('', message.role === 'user' ? 'User:' : 'You:', texts.join('\n\n'));
  }
  lines.push('', 'Reply to the user’s last message.');
  return [{ type: 'text', text: lines.join('\n') }, ...images];
}
