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
import { killGroup } from '../sandbox/process-groups.js';
import type { Launch } from '../sandbox/sandbox.js';
import { type CliAgentKind, launchSpec } from './cli-agents.js';
import type { CodexInstall, DownloadProgress } from './codex-install.js';
import { GRANT_SERVER_NAME } from './tool-grants.js';

/**
 * Wraps a CLI's command in its workspace's sandbox, with that CLI's own files readable. `cwd`
 * is where it runs: a CLI's state about that project is writable.
 */
export type CliSandbox = (
  kind: CliAgentKind,
  argv: string[],
  env: Record<string, string>,
  readable: string[],
  cwd: string,
) => Promise<Launch>;

export interface AcpRunOptions {
  kind: CliAgentKind;
  modelId: string;
  /** Host folder the agent works in, inside its workspace. */
  cwd: string;
  /** Every CLI runs in its workspace's sandbox (WS-7). */
  sandbox: CliSandbox;
  /**
   * Whether the CLI may use its own tools (shell, file edits), for agents allowed to run
   * commands. Otherwise it can use only the engine tools in `mcpServers`.
   */
  ownTools: boolean;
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
 * Run one prompt through a CLI agent over ACP and stream its reply. The agent runs in its
 * workspace's sandbox with its own tools, plus the engine's tools lent to it over MCP.
 */
export async function runAcpPrompt(options: AcpRunOptions): Promise<AcpRunResult> {
  const { client, ndJsonStream, PROTOCOL_VERSION } = await import('@agentclientprotocol/sdk');
  const launch = await launchSpec(
    options.kind,
    options.modelId,
    options.mcpServers,
    () => codexPath(options),
    options.ownTools,
  );
  const sandboxed = await options.sandbox(
    options.kind,
    [launch.command, ...launch.args],
    launch.env,
    launch.readable,
    options.cwd,
  );
  // In its own process group: a cancel stops whatever it started.
  const child = spawn(sandboxed.command, sandboxed.args, {
    cwd: options.cwd,
    env: sandboxed.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  });
  sandboxed.started?.(child);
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
  // Text after a tool call starts a new paragraph, as in the engine's own loop, so it doesn't run on.
  let toolSinceText = false;
  let sessionId: string | undefined;
  const activities = new Map<string, ToolActivity>();
  const app = client({ name: 'tippi' })
    .onRequest('session/request_permission', ({ params }) => ({
      outcome: permissionFor(params, options.ownTools),
    }))
    // Handled as it arrives, so every update is in before the prompt's response.
    .onNotification('session/update', ({ params }) => {
      if (params.sessionId !== sessionId) return;
      const delta = textOf(params.update);
      if (delta) {
        const piece = toolSinceText && text ? `\n\n${delta}` : delta;
        toolSinceText = false;
        text += piece;
        options.onText(piece);
      }
      const activity = activityOf(params.update, activities);
      if (activity) {
        // Only a new call: a late update or repeat for an earlier one may land mid-sentence.
        if (!activities.has(activity.callId)) toolSinceText = true;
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
          setTimeout(() => {
            if (child.pid !== undefined) killGroup(child.pid, 'SIGTERM');
          }, CANCEL_GRACE_MS).unref();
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

/** A title naming one of the engine's tools: its server's name, then a separator. */
const GRANT_TITLE = new RegExp(`^(mcp__)?${GRANT_SERVER_NAME}(__|[/.:_ ])`);

/**
 * With its own tools on, anything: the sandbox bounds what they reach. Otherwise only the engine's
 * tools, which carry their own checks and approvals. A tool's input and title are partly the
 * model's own text, so only what the CLI itself says counts: Codex marks its MCP approvals and
 * names the server; other CLIs title an MCP call with its server's name first. A call that runs
 * or changes something never passes on its title.
 */
export function permissionFor(request: RequestPermissionRequest, ownTools: boolean) {
  const { kind, title, rawInput } = request.toolCall;
  const meta = request._meta;
  const codexApproval =
    typeof meta === 'object' && meta !== null && meta.is_mcp_tool_approval === true;
  const server =
    typeof rawInput === 'object' && rawInput !== null && 'serverName' in rawInput
      ? rawInput.serverName
      : undefined;
  const acts = kind === 'execute' || kind === 'edit' || kind === 'delete' || kind === 'move';
  const allowed =
    ownTools ||
    (codexApproval && server === GRANT_SERVER_NAME) ||
    (!acts && !codexApproval && GRANT_TITLE.test(title ?? ''));
  const option = request.options.find((candidate) =>
    allowed ? candidate.kind === 'allow_once' : candidate.kind === 'reject_once',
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

/** Stop a run and everything it started. */
