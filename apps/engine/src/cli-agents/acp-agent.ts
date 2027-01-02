import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import type {
  AgentCapabilities,
  ClientConnection,
  ContentBlock,
  McpServer,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionUpdate,
} from '@agentclientprotocol/sdk';
import { killGroup, OWN_GROUP } from '../sandbox/process-groups.js';
import type { Launch } from '../sandbox/sandbox.js';

/** The agent process failed or refused; the message ends with the last line of its stderr. */
export class CliAgentError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CliAgentError';
  }
}

const STDERR_TAIL = 2000;
const CANCEL_GRACE_MS = 2000;

export interface AcpAgentOptions {
  launch: Launch;
  cwd: string;
  mcpServers: McpServer[];
  /** The CLI's own session to carry on, when the agent can. */
  resume: string | undefined;
  /** Picks the session's model from those the CLI offers, if it is told one there. */
  model: ((offered: readonly string[]) => Promise<string>) | undefined;
  signal: AbortSignal;
  permission(request: RequestPermissionRequest): RequestPermissionResponse;
}

/** A CLI agent's process, spoken to over ACP, with one session open in it. */
export class AcpAgent {
  /** Whether a prompt runs in it, or is about to. One left idle may be stopped at any time. */
  busy = true;
  /** Once its process has exited. */
  readonly exited: Promise<void>;
  readonly #child: ChildProcessByStdio<Writable, Readable, Readable>;
  readonly #failed: Promise<never>;
  #connection: ClientConnection | undefined;
  #session: { id: string; takesImages: boolean } | undefined;
  #onUpdate: (update: SessionUpdate) => void = () => {};
  #stderr = '';

  private constructor(
    launch: Launch,
    cwd: string,
    /** What it was started as: only a run that would start the same may go on in it. */
    readonly startedAs: string,
  ) {
    // In its own process group: a cancel stops whatever it started.
    const child = spawn(launch.command, launch.args, {
      cwd,
      env: launch.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...OWN_GROUP,
    });
    this.#child = child;
    launch.started?.(child, () => this.busy);
    child.stderr.on('data', (chunk: Buffer) => {
      this.#stderr = (this.#stderr + chunk.toString('utf8')).slice(-STDERR_TAIL);
    });
    this.#failed = new Promise<never>((_, reject) => {
      child.once('error', (error) =>
        reject(new CliAgentError('Could not start the agent', { cause: error })),
      );
      child.once('exit', (code) =>
        reject(
          new CliAgentError(
            `The agent exited (code ${code ?? 'signal'}): ${lastLine(this.#stderr)}`,
          ),
        ),
      );
    });
    this.exited = this.#failed.catch(() => undefined);
  }

  /** Start one and open its session: the one to resume when it can, otherwise a new one. */
  static async start(options: AcpAgentOptions, startedAs: string): Promise<AcpAgent> {
    const sdk = await import('@agentclientprotocol/sdk');
    const { signal } = options;
    signal.throwIfAborted();
    const agent = new AcpAgent(options.launch, options.cwd, startedAs);
    // Before it has a session there is nothing to cancel gracefully, and it may never start.
    const stop = () => agent.#killGroup();
    signal.addEventListener('abort', stop, { once: true });
    try {
      await agent.#orFail(agent.#open(sdk, options), signal);
      return agent;
    } catch (error) {
      agent.close();
      throw error;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  get session(): { id: string } {
    if (!this.#session) throw new Error('No session is open');
    return this.#session;
  }

  /** Send it one prompt. With `keep`, it is asked to stay open for another. */
  async prompt(
    prompt: ContentBlock[],
    options: {
      keep: boolean;
      signal: AbortSignal;
      onUpdate(update: SessionUpdate): void;
    },
  ): Promise<PromptResponse> {
    const { signal } = options;
    signal.throwIfAborted();
    const connection = this.#connection;
    if (!connection || !this.#session) throw new Error('No session is open');
    const { id: sessionId, takesImages } = this.#session;
    this.#onUpdate = options.onUpdate;
    this.#stderr = '';
    const cancel = () => {
      void connection.agent.notify('session/cancel', { sessionId });
      setTimeout(() => this.#killGroup(), CANCEL_GRACE_MS).unref();
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return await this.#orFail(
        connection.agent.request('session/prompt', {
          sessionId,
          prompt: prompt.filter((block) => takesImages || block.type !== 'image'),
          ...(options.keep && { _meta: { keep: true } }),
        }),
        signal,
      );
    } finally {
      signal.removeEventListener('abort', cancel);
      this.#onUpdate = () => {};
    }
  }

  /** End it. What it started in the background keeps running, as after any run. */
  close(): void {
    this.#connection?.close();
    this.#child.kill('SIGTERM');
  }

  async #open(
    { client, ndJsonStream, PROTOCOL_VERSION }: typeof import('@agentclientprotocol/sdk'),
    options: AcpAgentOptions,
  ): Promise<void> {
    const connection = client({ name: 'tippi' })
      .onRequest('session/request_permission', ({ params }) => options.permission(params))
      // Handled as it arrives, so every update is in before the prompt's response.
      .onNotification('session/update', ({ params }) => {
        if (params.sessionId === this.#session?.id) this.#onUpdate(params.update);
      })
      .connect(
        ndJsonStream(
          Writable.toWeb(this.#child.stdin),
          Readable.toWeb(this.#child.stdout) as ReadableStream<Uint8Array>,
        ),
      );
    this.#connection = connection;
    const { agentCapabilities } = await connection.agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'tippi', version: '1' },
    });
    const takesImages = agentCapabilities?.promptCapabilities?.image === true;
    const { sessionId, configOptions } =
      (await this.#resume(connection, agentCapabilities, options)) ??
      (await this.#create(connection, options));
    if (options.model) {
      // A model it doesn't have is an error, so the agent's backup answers, and not another model.
      const value = await options.model(modelsIn(configOptions ?? []));
      const choice = { sessionId, configId: 'model', value };
      await connection.agent.request('session/set_config_option', choice);
    }
    this.#session = { id: sessionId, takesImages };
  }

  async #resume(
    { agent }: ClientConnection,
    capabilities: AgentCapabilities | undefined,
    { resume: sessionId, cwd, mcpServers, signal }: AcpAgentOptions,
  ): Promise<OpenSession | undefined> {
    if (!sessionId || !capabilities?.sessionCapabilities?.resume) return undefined;
    try {
      const resumed = await agent.request('session/resume', { sessionId, cwd, mcpServers });
      return { ...resumed, sessionId };
    } catch {
      // The CLI no longer has it: a new session gets the whole conversation instead.
      signal.throwIfAborted();
      return undefined;
    }
  }

  async #create({ agent }: ClientConnection, options: AcpAgentOptions): Promise<OpenSession> {
    const { cwd, mcpServers } = options;
    return agent.request('session/new', { cwd, mcpServers });
  }

  /** `work`, or why the agent couldn't do it. */
  async #orFail<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    try {
      return await Promise.race([this.#failed, work]);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CliAgentError) throw error;
      const detail = this.#stderr ? ` (${lastLine(this.#stderr)})` : '';
      throw new CliAgentError(`${messageOf(error)}${detail}`, { cause: error });
    }
  }

  #killGroup(): void {
    if (this.#child.pid !== undefined) killGroup(this.#child.pid, 'SIGTERM');
  }
}

interface OpenSession {
  sessionId: string;
  configOptions?: SessionConfigOption[] | null;
}

function modelsIn(options: readonly SessionConfigOption[]): string[] {
  const models = options.find(({ id }) => id === 'model');
  if (models?.type !== 'select') return [];
  return models.options
    .flatMap((each) => ('options' in each ? each.options : each))
    .map(({ value }) => value);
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
