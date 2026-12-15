import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
  type ExecRequest,
  type ProviderState,
  SandboxError,
  type SandboxProvider,
  type SandboxSpec,
} from './provider.js';

const run = promisify(execFile);
const name = (id: string) => `dotkin-${id.toLowerCase()}`;

/** Docker, for development and Linux hosts. The container keeps its root filesystem. */
export class DockerProvider implements SandboxProvider {
  readonly name = 'docker';

  static async available(): Promise<boolean> {
    try {
      await run('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }

  async state(id: string): Promise<ProviderState> {
    try {
      const { stdout } = await run('docker', ['inspect', '-f', '{{.State.Status}}', name(id)]);
      const status = stdout.trim();
      if (status === 'running') return 'running';
      if (status === 'paused') return 'paused';
      return 'stopped';
    } catch {
      return 'missing';
    }
  }

  async start(spec: SandboxSpec): Promise<void> {
    const state = await this.state(spec.id);
    if (state === 'running') return;
    if (state === 'paused') return this.#docker(['unpause', name(spec.id)]);
    if (state === 'stopped') return this.#docker(['start', name(spec.id)]);
    await this.#docker([
      'run',
      '-d',
      '--init',
      '--name',
      name(spec.id),
      '--cpus',
      String(spec.cpus),
      '--memory',
      `${spec.memoryMiB}m`,
      '-v',
      `${spec.workspacePath}:/workspace`,
      '-w',
      '/workspace',
      spec.image,
      'sleep',
      'infinity',
    ]);
  }

  async pause(id: string): Promise<void> {
    if ((await this.state(id)) === 'running') await this.#docker(['pause', name(id)]);
  }

  async remove(id: string): Promise<void> {
    if ((await this.state(id)) !== 'missing') await this.#docker(['rm', '-f', name(id)]);
  }

  exec(id: string, request: ExecRequest): Promise<{ exitCode: number }> {
    const env = Object.entries(request.env).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
    const child = spawn('docker', ['exec', '-w', request.cwd, ...env, name(id), ...request.argv], {
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: request.signal,
    });
    child.stdout.on('data', request.onStdout);
    child.stderr.on('data', request.onStderr);
    return new Promise((resolve, reject) => {
      child.once('error', (error) =>
        reject(
          request.signal.aborted ? error : new SandboxError('docker exec failed', { cause: error }),
        ),
      );
      child.once('close', (code) => resolve({ exitCode: code ?? 1 }));
    });
  }

  async #docker(args: string[]): Promise<void> {
    try {
      await run('docker', args, { timeout: 300_000 });
    } catch (error) {
      throw new SandboxError(`docker ${args[0]} failed`, { cause: error });
    }
  }
}
