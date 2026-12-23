import type {
  ContentBlock,
  McpServer,
  RequestPermissionRequest,
  SessionUpdate,
} from '@agentclientprotocol/sdk';
import { z } from 'zod';
import type { OnStep } from '../agents/steps.js';
import type { Launch } from '../sandbox/sandbox.js';
import { AcpAgent, CliAgentError } from './acp-agent.js';
import { AcpSteps } from './acp-steps.js';
import { type CliAgentKind, launchSpec } from './cli-agents.js';
import type { CodexInstall, DownloadProgress } from './codex-install.js';
import { GRANT_SERVER_NAME } from './tool-grants.js';

/**
 * Wraps a CLI's command in its project's sandbox, with that CLI's own files readable. `cwd`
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
  /** Host folder the agent works in, inside its project. */
  cwd: string;
  /** The project folder: steps show paths relative to `cwd`, or else to it. */
  root: string;
  /** Every CLI runs in its project's sandbox (WS-7). */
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
  /**
   * To leave the agent open after the prompt, when it can be: `open` is the one the chat's last
   * reply left, carried on in if it is what this run would start, and closed if not. `lends`
   * names the tools behind `mcpServers`, which an agent reads only as it starts. `onReuse` is
   * called before an open one gets the prompt: it still calls the servers it was started with.
   */
  keep?: { open: AcpAgent | undefined; lends: string; onReuse(): void };
  /** Finds or downloads the Codex CLI when `kind` is codex. */
  codex: CodexInstall;
  signal: AbortSignal;
  onText(delta: string): void;
  /** Its thoughts, plan and tool calls, and the Codex download it waits for. */
  onStep: OnStep;
}

export interface AcpRunResult {
  text: string;
  stopReason: string;
  /** Reported by agents that know it (our Claude Code adapter); zero otherwise. */
  usage: { inputTokens: number; outputTokens: number };
  /** The CLI's session, which a later prompt can resume. */
  sessionId: string;
  /** Still open for the session's next prompt; the caller closes it. */
  open: AcpAgent | undefined;
}

/** What our Claude Code adapter says of a prompt; other agents say nothing. */
const RunMeta = z.object({
  usage: z.object({ inputTokens: z.number(), outputTokens: z.number() }),
  kept: z.boolean(),
});

/**
 * Run one prompt through a CLI agent over ACP and stream its reply. The agent runs in its
 * project's sandbox with its own tools, plus the engine's tools lent to it over MCP.
 */
export async function runAcpPrompt(options: AcpRunOptions): Promise<AcpRunResult> {
  const { keep, resume, signal } = options;
  const steps = new AcpSteps([options.cwd, options.root], options.onStep);
  let agent = keep?.open;
  let open = false;
  try {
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
    // The sandbox is among them: one opened under other rules than today's isn't used again.
    const { command, args, env } = sandboxed;
    const startedAs = JSON.stringify([command, args, env, options.cwd, keep?.lends]);
    if (agent?.startedAs !== startedAs || agent.session.id !== resume?.sessionId) {
      agent?.close();
      agent = await AcpAgent.start(
        {
          launch: sandboxed,
          cwd: options.cwd,
          mcpServers: launch.mcpServers,
          resume: resume?.sessionId,
          signal,
          permission: (request) => ({ outcome: permissionFor(request, options.ownTools) }),
        },
        startedAs,
      );
    } else {
      keep?.onReuse();
    }
    const { id: sessionId } = agent.session;
    let text = '';
    // Text after a tool call starts a new paragraph, as in the engine's own loop, so it doesn't run on.
    let toolSinceText = false;
    const response = await agent.prompt(
      resume?.sessionId === sessionId ? resume.prompt : options.prompt,
      {
        keep: keep !== undefined,
        signal,
        onUpdate: (update) => {
          // Only a new call: a late update or repeat for an earlier one may land mid-sentence.
          if (steps.update(update)) toolSinceText = true;
          const delta = textOf(update);
          if (delta) {
            const piece = toolSinceText && text ? `\n\n${delta}` : delta;
            toolSinceText = false;
            text += piece;
            options.onText(piece);
          }
        },
      },
    );
    const meta = RunMeta.safeParse(response._meta).data;
    // Told to stop just as it finished, it is still going to be stopped.
    open = meta?.kept === true && !signal.aborted;
    return {
      text,
      stopReason: response.stopReason,
      usage: meta?.usage ?? { inputTokens: 0, outputTokens: 0 },
      sessionId,
      open: open ? agent : undefined,
    };
  } finally {
    steps.endThought();
    if (!open) agent?.close();
  }
}

/** The Codex binary, with a download shown as a step of the task while it runs. */
async function codexPath(options: AcpRunOptions): Promise<string> {
  let shown = -1;
  const show = (state: 'running' | 'done' | 'failed', percent?: number) =>
    options.onStep({
      type: 'tool',
      id: 'codex-download',
      tool: 'download',
      kind: 'fetch',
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
export const GRANT_TITLE = new RegExp(`^(mcp__)?${GRANT_SERVER_NAME}(__|[/.:_ ])`);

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
