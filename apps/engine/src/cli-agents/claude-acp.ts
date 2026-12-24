/**
 * An ACP agent that runs the user's own Claude Code (MOD-2), started by the engine over stdio
 * inside the project's sandbox. Each prompt runs `claude -p`, or goes to the one the prompt before
 * it left open, when the engine asked to keep it. With its own tools on, it has no
 * permission prompts or sandbox of its own: tippi's sandbox bounds what it can reach (WS-7).
 * Otherwise it has only the engine's tools, lent over MCP. It never reads or touches the user's Claude
 * credentials; `claude` uses its own sign-in. Sessions are Claude Code's own, so a chat can
 * resume where its last reply left off.
 */
import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';
import {
  type AgentContext,
  agent,
  type ContentBlock,
  type McpServer,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type SessionUpdate,
} from '@agentclientprotocol/sdk';
import { z } from 'zod';

const claudePath = z.string().min(1).parse(process.env.TIPPI_CLAUDE_PATH);
const model = process.env.TIPPI_CLAUDE_MODEL ?? '';
/** Whether Claude Code may use its own tools, or only the engine's lent over MCP. */
const ownTools = process.env.TIPPI_CLAUDE_OWN_TOOLS === '1';

interface Session {
  cwd: string;
  mcpServers: McpServer[];
  /** Whether Claude Code has saved this session yet: later prompts resume it. */
  saved: boolean;
  running: AbortController | undefined;
  /** Left open by the prompt before, for the next one. */
  claude: Claude | undefined;
}
const sessions = new Map<string, Session>();

/** Whether a prompt asks for Claude Code to stay open after it. */
const KeepMeta = z.object({ keep: z.literal(true) });

/** What Claude Code runs in the background, such as a dev server it waits on. */
const BackgroundTasks = z.object({
  type: z.literal('system'),
  subtype: z.literal('background_tasks_changed'),
  tasks: z.array(z.unknown()),
});

/** The few stream-json lines of a turn we act on; everything else is ignored. */
const Line = z.union([
  z.object({
    type: z.literal('stream_event'),
    event: z.object({
      type: z.string(),
      delta: z
        .object({ type: z.string(), text: z.string().optional(), thinking: z.string().optional() })
        .optional(),
    }),
  }),
  z.object({
    type: z.literal('assistant'),
    message: z.object({ content: z.array(z.looseObject({ type: z.string() })) }),
  }),
  z.object({
    type: z.literal('user'),
    message: z.object({
      content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))]),
    }),
  }),
  z.object({
    type: z.literal('result'),
    is_error: z.boolean(),
    result: z.string().optional(),
    usage: z
      .object({ input_tokens: z.number().optional(), output_tokens: z.number().optional() })
      .optional(),
  }),
]);
type Line = z.infer<typeof Line>;
const ToolUse = z.object({
  type: z.literal('tool_use'),
  id: z.string(),
  name: z.string(),
  input: z.record(z.string(), z.unknown()).catch({}),
});
const ToolResult = z.object({
  type: z.literal('tool_result'),
  tool_use_id: z.string(),
  is_error: z.boolean().optional(),
  content: z
    .union([z.string(), z.array(z.looseObject({ type: z.string(), text: z.string().optional() }))])
    .optional(),
});
const Todos = z.object({
  todos: z.array(
    z.object({
      content: z.string(),
      status: z.enum(['pending', 'in_progress', 'completed']),
    }),
  ),
});

function mcpConfig(servers: McpServer[]): string {
  const entries = servers.flatMap((server) =>
    'type' in server && server.type === 'http'
      ? [
          [
            server.name,
            {
              type: 'http',
              url: server.url,
              headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
            },
          ],
        ]
      : [],
  );
  return JSON.stringify({ mcpServers: Object.fromEntries(entries) });
}

function claudeArgs(sessionId: string, session: Session): string[] {
  const args = [
    ...(session.saved ? ['--resume', sessionId] : ['--session-id', sessionId]),
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    ...(ownTools
      ? [
          '--permission-mode',
          'bypassPermissions',
          '--settings',
          JSON.stringify({ sandbox: { enabled: false } }),
          // Git Bash can't start in tippi's sandbox. It has a PowerShell tool as well.
          ...(process.platform === 'win32' ? ['--disallowedTools', 'Bash'] : []),
        ]
      : ['--tools', '']),
    '--strict-mcp-config',
    '--mcp-config',
    mcpConfig(session.mcpServers),
  ];
  const allowed = session.mcpServers.map((server) => `mcp__${server.name}`);
  if (!ownTools && allowed.length > 0) args.push('--allowedTools', ...allowed);
  if (model) args.push('--model', model);
  return args;
}

const app = agent({ name: 'tippi-claude-code' })
  .onRequest('initialize', () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: false,
      sessionCapabilities: { resume: {} },
      promptCapabilities: { image: true, audio: false, embeddedContext: false },
      mcpCapabilities: { http: true, sse: false },
    },
    authMethods: [],
  }))
  .onRequest('session/new', ({ params }) => {
    const sessionId = randomUUID();
    sessions.set(sessionId, {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      saved: false,
      running: undefined,
      claude: undefined,
    });
    return { sessionId };
  })
  // Claude Code finds the session itself: an unknown one fails the prompt, not the resume.
  .onRequest('session/resume', ({ params }) => {
    sessions.set(params.sessionId, {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      saved: true,
      running: undefined,
      claude: undefined,
    });
    return {};
  })
  .onNotification('session/cancel', ({ params }) => {
    sessions.get(params.sessionId)?.running?.abort();
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw RequestError.invalidParams({ sessionId: params.sessionId });
    const running = new AbortController();
    session.running = running;
    const claude = session.claude ?? new Claude(params.sessionId, session);
    session.claude = undefined;
    const turn = new Turn(client, params.sessionId);
    const open = await claude.run(turn, params.prompt, {
      keep: KeepMeta.safeParse(params._meta).success,
      signal: running.signal,
    });
    session.running = undefined;
    session.saved = true;
    if (running.signal.aborted) return { stopReason: 'cancelled' };
    if (turn.failure) throw RequestError.internalError(undefined, turn.failure);
    if (open) session.claude = claude;
    return { stopReason: 'end_turn', _meta: { usage: turn.usage, kept: open } };
  });

/** One `claude -p`, which answers one prompt after another until its input ends. */
class Claude {
  readonly #child: ChildProcessByStdio<Writable, Readable, null>;
  #turn: { shown: Turn; keep: boolean; ended: (open: boolean) => void } | undefined;
  /** Whether it ever ran something in the background: when that ends, it speaks up by itself. */
  #background = false;

  constructor(sessionId: string, session: Session) {
    this.#child = spawn(claudePath, claudeArgs(sessionId, session), {
      cwd: session.cwd,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    this.#child.on('error', () => undefined);
    // It may exit before it reads its prompt: how it ended says why.
    this.#child.stdin.on('error', () => undefined);
    void this.#read();
  }

  /** Whether it is still open once `turn` is over. */
  async run(
    turn: Turn,
    prompt: ContentBlock[],
    { keep, signal }: { keep: boolean; signal: AbortSignal },
  ): Promise<boolean> {
    const stop = () => this.#child.kill();
    signal.addEventListener('abort', stop, { once: true });
    const open = new Promise<boolean>((ended) => {
      this.#turn = { shown: turn, keep, ended };
    });
    this.#child.stdin.write(userMessage(prompt));
    if (!keep) this.#child.stdin.end();
    try {
      return await open;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  async #read(): Promise<void> {
    for await (const raw of createInterface({ input: this.#child.stdout })) {
      const json = safeJson(raw);
      const background = BackgroundTasks.safeParse(json);
      if (background.success && background.data.tasks.length > 0) this.#background = true;
      const line = Line.safeParse(json);
      if (!line.success) continue;
      // A turn nobody asked for, which no reply would show.
      if (!this.#turn) break;
      const { shown, keep, ended } = this.#turn;
      await shown.show(line.data);
      if (line.data.type !== 'result' || !keep) continue;
      if (shown.failure || this.#background) {
        // What it still has to say belongs to this prompt.
        this.#child.stdin.end();
        continue;
      }
      this.#turn = undefined;
      ended(true);
    }
    // Ended while it waited for a prompt: the engine starts another for the next one.
    if (!this.#turn) {
      this.#child.kill();
      process.exit();
    }
    this.#turn.ended(false);
  }
}

/** Shows what Claude Code does for one prompt as ACP updates. */
class Turn {
  usage = { inputTokens: 0, outputTokens: 0 };
  failure: string | undefined;
  // A to-do list is the plan, not a call. An edit shows its change, not its result.
  readonly #plans = new Set<string>();
  readonly #edits = new Set<string>();

  readonly #client: AgentContext;
  readonly #sessionId: string;

  constructor(client: AgentContext, sessionId: string) {
    this.#client = client;
    this.#sessionId = sessionId;
  }

  #update(update: SessionUpdate): Promise<void> {
    return this.#client.notify('session/update', { sessionId: this.#sessionId, update });
  }

  async show(line: Line): Promise<void> {
    if (line.type === 'stream_event') {
      const { delta } = line.event;
      if (delta?.type === 'text_delta' && delta.text) {
        await this.#update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: delta.text },
        });
      }
      if (delta?.type === 'thinking_delta' && delta.thinking) {
        await this.#update({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: delta.thinking },
        });
      }
    } else if (line.type === 'assistant') {
      for (const block of line.message.content) {
        const use = ToolUse.safeParse(block);
        if (!use.success) continue;
        const todos = use.data.name === 'TodoWrite' ? Todos.safeParse(use.data.input) : undefined;
        if (todos?.success) {
          this.#plans.add(use.data.id);
          const entries = todos.data.todos.map((todo) => ({
            ...todo,
            priority: 'medium' as const,
          }));
          await this.#update({ sessionUpdate: 'plan', entries });
          continue;
        }
        const call = toolCall(use.data.name, use.data.input);
        if (call.content) this.#edits.add(use.data.id);
        await this.#update({
          sessionUpdate: 'tool_call',
          toolCallId: use.data.id,
          name: use.data.name,
          status: 'in_progress',
          rawInput: use.data.input,
          ...call,
        });
      }
    } else if (line.type === 'user' && Array.isArray(line.message.content)) {
      for (const block of line.message.content) {
        const result = ToolResult.safeParse(block);
        if (!result.success || this.#plans.has(result.data.tool_use_id)) continue;
        const shown = !this.#edits.has(result.data.tool_use_id) || result.data.is_error;
        const text = shown ? resultText(result.data.content) : '';
        await this.#update({
          sessionUpdate: 'tool_call_update',
          toolCallId: result.data.tool_use_id,
          status: result.data.is_error ? 'failed' : 'completed',
          ...(text && { content: [{ type: 'content', content: { type: 'text', text } }] }),
        });
      }
    } else if (line.type === 'result') {
      this.usage = {
        inputTokens: line.usage?.input_tokens ?? 0,
        outputTokens: line.usage?.output_tokens ?? 0,
      };
      if (line.is_error) this.failure = line.result ?? 'Claude Code reported an error';
    }
  }
}

type ToolCallFields = Pick<
  Extract<SessionUpdate, { sessionUpdate: 'tool_call' }>,
  'title' | 'kind' | 'locations' | 'content'
>;

/** A Claude Code tool call as a person reads it: what it does to which file, command or page. */
function toolCall(name: string, input: Record<string, unknown>): ToolCallFields {
  const text = (key: string) => (typeof input[key] === 'string' ? input[key] : '');
  const path = text('file_path') || text('notebook_path') || text('path');
  const locations = path ? [{ path }] : undefined;
  switch (name) {
    case 'Bash':
      return { title: text('command') || 'Run a command', kind: 'execute' };
    case 'Read':
      return { title: `Read ${path}`, kind: 'read', locations };
    case 'Write':
      return {
        title: `Write ${path}`,
        kind: 'edit',
        locations,
        content: [{ type: 'diff', path, newText: text('content') }],
      };
    case 'Edit':
      return {
        title: `Edit ${path}`,
        kind: 'edit',
        locations,
        content: [{ type: 'diff', path, oldText: text('old_string'), newText: text('new_string') }],
      };
    case 'MultiEdit':
    case 'NotebookEdit':
      return { title: `Edit ${path}`, kind: 'edit', locations };
    case 'Grep':
      return {
        title: `Search for ${text('pattern')}${path ? ` in ${path}` : ''}`,
        kind: 'search',
      };
    case 'Glob':
      return { title: `Find ${text('pattern')}`, kind: 'search' };
    case 'WebFetch':
      return { title: `Fetch ${text('url')}`, kind: 'fetch' };
    case 'WebSearch':
      return { title: `Search the web for ${text('query')}`, kind: 'fetch' };
    case 'Task':
    case 'Agent':
      return { title: text('description') || 'Run a subagent', kind: 'other' };
    default:
      return { title: name, kind: 'other' };
  }
}

/** A tool result's text; images and other blocks are left out. */
function resultText(content: z.infer<typeof ToolResult>['content']): string {
  if (typeof content === 'string') return content;
  return (content ?? [])
    .flatMap((block) => (block.type === 'text' && block.text ? [block.text] : []))
    .join('\n');
}

/** The prompt as one stream-json user message: text, and images as base64. */
function userMessage(blocks: ContentBlock[]): string {
  const content = blocks.flatMap((block): object[] => {
    if (block.type === 'text') return [{ type: 'text', text: block.text }];
    if (block.type === 'image') {
      const source = { type: 'base64', media_type: block.mimeType, data: block.data };
      return [{ type: 'image', source }];
    }
    return [];
  });
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const engine = app.connect(
  ndJsonStream(
    Writable.toWeb(process.stdout),
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  ),
);
// The engine is gone, and an open Claude Code would keep this running: it ends with its input.
engine.closed.then(() => process.exit());
