import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { z } from 'zod';
import {
  type ExecRequest,
  type ProviderState,
  SandboxError,
  type SandboxProvider,
  type SandboxSpec,
} from './provider.js';

const StateBody = z.object({ state: z.enum(['running', 'paused', 'stopped']) });
const ExecLine = z.union([
  z.object({ stdout: z.string() }),
  z.object({ stderr: z.string() }),
  z.object({ exitCode: z.number().int() }),
]);
const ErrorBody = z.object({ error: z.string() });

/**
 * The Mac shell's sandbox host (Apple Containerization), over its loopback API. See
 * "Sandbox host API" in docs/platform-tech-decisions.md.
 */
export class HostApiProvider implements SandboxProvider {
  readonly name = 'containerization';

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  async state(id: string): Promise<ProviderState> {
    const response = await this.#call('GET', `/v1/sandboxes/${id}`);
    if (response.status === 404) return 'missing';
    return StateBody.parse(await this.#json(response)).state;
  }

  async start(spec: SandboxSpec): Promise<void> {
    const { id, ...body } = spec;
    await this.#json(await this.#call('PUT', `/v1/sandboxes/${id}`, body));
  }

  async pause(id: string): Promise<void> {
    await this.#json(await this.#call('POST', `/v1/sandboxes/${id}/pause`));
  }

  async remove(id: string): Promise<void> {
    const response = await this.#call('DELETE', `/v1/sandboxes/${id}`);
    if (response.status !== 404) await this.#json(response);
  }

  async exec(id: string, request: ExecRequest): Promise<{ exitCode: number }> {
    const { argv, cwd, env } = request;
    const response = await this.#call(
      'POST',
      `/v1/sandboxes/${id}/exec`,
      { argv, cwd, env },
      request.signal,
    );
    if (!response.ok || !response.body) await this.#json(response);
    const body = response.body;
    if (!body) throw new SandboxError('The sandbox host sent no output');
    const lines = createInterface({ input: Readable.fromWeb(body) });
    for await (const raw of lines) {
      if (!raw.trim()) continue;
      const line = ExecLine.parse(JSON.parse(raw));
      if ('stdout' in line) request.onStdout(Buffer.from(line.stdout, 'base64'));
      else if ('stderr' in line) request.onStderr(Buffer.from(line.stderr, 'base64'));
      else return { exitCode: line.exitCode };
    }
    request.signal.throwIfAborted();
    throw new SandboxError('The command ended without an exit code');
  }

  #call(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    return fetch(new URL(path, this.baseUrl), {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  }

  async #json(response: Response): Promise<unknown> {
    const text = await response.text();
    const json: unknown = text ? JSON.parse(text) : undefined;
    if (!response.ok) {
      const error = ErrorBody.safeParse(json);
      throw new SandboxError(error.success ? error.data.error : `Sandbox host: ${response.status}`);
    }
    return json;
  }
}
