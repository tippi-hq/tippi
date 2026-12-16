/** What a workspace sandbox needs to start. Its folder is mounted at `/workspace`. */
export interface SandboxSpec {
  id: string;
  image: string;
  workspacePath: string;
  cpus: number;
  memoryMiB: number;
}

export type ProviderState = 'running' | 'paused' | 'stopped' | 'missing';

export interface ExecRequest {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  signal: AbortSignal;
  onStdout(chunk: Buffer): void;
  onStderr(chunk: Buffer): void;
}

/**
 * One sandbox technology (WS-3): Apple Containerization through the Mac shell, or Docker for
 * development and Linux. Policy (when to start, pause, what to install) lives in the manager.
 */
export interface SandboxProvider {
  readonly name: string;
  state(id: string): Promise<ProviderState>;
  /** Start or resume. Idempotent. */
  start(spec: SandboxSpec): Promise<void>;
  pause(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  exec(id: string, request: ExecRequest): Promise<{ exitCode: number }>;
}

export class SandboxError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SandboxError';
  }
}
