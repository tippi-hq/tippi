import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import type {
  AgentCapabilities,
  ClientContext,
  ContentBlock,
  McpServer,
  RequestPermissionRequest,
  SessionUpdate,
} from '@agentclientprotocol/sdk';
import type { ToolActivity } from '@tippi/protocol';
import { z } from 'zod';
import { type CliAgentKind, launchSpec } from './cli-agents.js';
import type { CodexInstall, DownloadProgress } from './codex-install.js';
import { GRANT_SERVER_NAME } from './tool-grants.js';

export interface AcpRunOptions {
  kind: CliAgentKind;
  modelId: string;
  /** Host folder the agent works in. */
  cwd: string;
  /** Images are sent only to agents that take them. */
  prompt: ContentBlock[];
  /** The CLI's own session to carry on, when the agent can resume one, and what to send it. */
  resume?: { sessionId: string; prompt: ContentBlock[] };
  mcpServers: McpServer[];
  /** Finds or downloads the Codex CLI when `kind` is codex. */
  codex: CodexInstall;
  signal: AbortSignal;
  onText(delta: string): void;
  onActivity(activity: ToolActivity): void;
}

export interface AcpRunResult {
  text: string;
  stopReason: string;
  /** Reported by agents that know it (our Claude Code adapter); zero otherwise. */
  usage: { inputTokens: number; outputTokens: number };
  /** The CLI's session, which a later prompt can resume. */
  sessionId: string;
}

const UsageMeta = z.object({
  usage: z.object({ inputTokens: z.number(), outputTokens: z.number() }),
});

/** The agent process failed or refused; `detail` is the tail of its stderr, for the task log. */
export class CliAgentError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CliAgentError';
  }
}

const STDERR_TAIL = 2000;
const CANCEL_GRACE_MS = 2000;

/**
 * Run one prompt through a CLI agent over ACP and stream its reply. The agent's own tools are
 * refused: anything it does goes through the engine's tools, lent to it over MCP.
 */
export async function runAcpPrompt(options: AcpRunOptions): Promise<AcpRunResult> {
  const { client, ndJsonStream, PROTOCOL_VERSION } = await import('@agentclientprotocol/sdk');
  const launch = await launchSpec(options.kind, options.modelId, options.mcpServers, () =>
    codexPath(options),
  );
  const child = spawn(launch.command, launch.args, {
    cwd: options.cwd,
    env: { ...process.env, ...launch.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL);
  });
  const exited = new Promise<never>((_, reject) => {
    child.once('error', (error) =>
      reject(new CliAgentError('Could not start the agent', { cause: error })),
    );
    child.once('exit', (code) =>
      reject(new CliAgentError(`The agent exited (code ${code ?? 'signal'}): ${lastLine(stderr)}`)),
    );
  });
  exited.catch(() => undefined);

  const stream = ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  );
  let text = '';
  let sessionId: string | undefined;
  const activities = new Map<string, ToolActivity>();
  const app = client({ name: 'tippi' })
    .onRequest('session/request_permission', ({ params }) => ({ outcome: permissionFor(params) }))
    // Handled as it arrives, so every update is in before the prompt's response.
    .onNotification('session/update', ({ params }) => {
      if (params.sessionId !== sessionId) return;
      const delta = textOf(params.update);
      if (delta) {
        text += delta;
        options.onText(delta);
      }
      const activity = activityOf(params.update, activities);
      if (activity) {
        activities.set(activity.callId, activity);
        options.onActivity(activity);
      }
    });
  try {
    return await Promise.race([
      exited,
      app.connectWith(stream, async (agent) => {
        const { agentCapabilities } = await agent.request('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: 'tippi', version: '1' },
        });
        const session = await openSession(agent, agentCapabilities, options, launch.mcpServers);
        sessionId = session.id;
        const cancel = () => {
          void agent.notify('session/cancel', { sessionId: session.id });
          setTimeout(() => child.kill('SIGTERM'), CANCEL_GRACE_MS).unref();
        };
        options.signal.addEventListener('abort', cancel, { once: true });
        try {
          const takesImages = agentCapabilities?.promptCapabilities?.image === true;
          const prompt = (
            session.resumed && options.resume ? options.resume.prompt : options.prompt
          ).filter((block) => takesImages || block.type !== 'image');
          const response = await agent.request('session/prompt', { sessionId: session.id, prompt });
          const meta = UsageMeta.safeParse(response._meta);
          const usage = meta.success ? meta.data.usage : { inputTokens: 0, outputTokens: 0 };
          return { text, stopReason: response.stopReason, usage, sessionId: session.id };
        } finally {
          options.signal.removeEventListener('abort', cancel);
        }
      }),
    ]);
  } catch (error) {
    options.signal.throwIfAborted();
    if (error instanceof CliAgentError) throw error;
    throw new CliAgentError(`${messageOf(error)}${stderr ? ` (${lastLine(stderr)})` : ''}`, {
      cause: error,
    });
  } finally {
    child.kill('SIGTERM');
  }
}

/** Resume the session asked for when the agent can, otherwise start a new one. */
async function openSession(
  agent: ClientContext,
  capabilities: AgentCapabilities | undefined,
  options: AcpRunOptions,
  mcpServers: McpServer[],
): Promise<{ id: string; resumed: boolean }> {
  const { cwd } = options;
  const sessionId = options.resume?.sessionId;
  if (sessionId && capabilities?.sessionCapabilities?.resume) {
    try {
      await agent.request('session/resume', { sessionId, cwd, mcpServers });
      return { id: sessionId, resumed: true };
    } catch {
      // The CLI no longer has it: a new session gets the whole conversation instead.
      options.signal.throwIfAborted();
    }
  }
  const created = await agent.request('session/new', { cwd, mcpServers });
  return { id: created.sessionId, resumed: false };
}

/** The Codex binary, with a download shown as a step of the task while it runs. */
async function codexPath(options: AcpRunOptions): Promise<string> {
  let shown = -1;
  const show = (state: ToolActivity['state'], percent?: number) =>
    options.onActivity({
      type: 'tool',
      callId: 'codex-download',
      tool: 'download',
      label: percent === undefined ? 'Downloading Codex' : `Downloading Codex… ${percent}%`,
      state,
    });
  const onProgress = ({ receivedBytes, totalBytes }: DownloadProgress) => {
    const percent = totalBytes ? Math.floor((receivedBytes / totalBytes) * 100) : 0;
    if (percent === shown) return;
    shown = percent;
    show('running', percent);
  };
  try {
    const path = await options.codex.path(onProgress);
    if (shown >= 0) show('done');
    return path;
  } catch (error) {
    show('failed');
    throw new CliAgentError(error instanceof Error ? error.message : 'Codex is not available', {
      cause: error,
    });
  }
}

/** Only the engine's own tools may run: they carry the engine's checks and approvals. */
function permissionFor(request: RequestPermissionRequest) {
  const ours = (request.toolCall.title ?? '').includes(GRANT_SERVER_NAME);
  const option = request.options.find((candidate) =>
    ours ? candidate.kind === 'allow_once' : candidate.kind === 'reject_once',
  );
  return option
    ? { outcome: 'selected' as const, optionId: option.optionId }
    : { outcome: 'cancelled' as const };
}

function textOf(update: SessionUpdate): string {
  if (update.sessionUpdate !== 'agent_message_chunk') return '';
  return update.content.type === 'text' ? update.content.text : '';
}

/** Tool updates arrive in pieces: later ones may carry only the status. */
function activityOf(
  update: SessionUpdate,
  known: ReadonlyMap<string, ToolActivity>,
): ToolActivity | undefined {
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
    return undefined;
  }
  const previous = known.get(update.toolCallId);
  const status = update.status ?? 'in_progress';
  return {
    type: 'tool',
    callId: update.toolCallId,
    tool: update.kind ?? previous?.tool ?? 'tool',
    label: update.title ?? previous?.label ?? 'Working',
    state: status === 'completed' ? 'done' : status === 'failed' ? 'failed' : 'running',
  };
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String(error.message);
  }
  return 'The agent failed';
}

function lastLine(text: string): string {
  return text.trim().split('\n').at(-1)?.slice(0, 300) ?? '';
}
