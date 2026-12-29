import type { ModelSource, SignInKind, SignInStatus } from '@tippi/protocol';
import type { CliAgentKind } from '../cli-agents/cli-agents.js';
import {
  installedCli,
  isSignedIn,
  SignInError,
  type SignInSandbox,
  signInCli,
} from '../cli-agents/cli-sign-in.js';
import type { CodexInstall } from '../cli-agents/codex-install.js';
import { log } from '../log.js';
import { SandboxError } from '../sandbox/sandbox.js';
import type { ModelStore } from './model-store.js';
import { openRouterKey } from './openrouter-sign-in.js';

/** How long the user has to finish in the browser. */
const SIGN_IN_MS = 10 * 60_000;

interface Attempt {
  status: SignInStatus;
  readonly stop: AbortController;
  /** Settles once the page to sign in on is known. */
  readonly page: PromiseWithResolvers<void>;
}

export interface SignInDeps {
  tenantId: string;
  models: Pick<ModelStore, 'listSources' | 'addSource'>;
  codex: Pick<CodexInstall, 'path'>;
  sandbox: SignInSandbox;
  fetchUrl?: typeof fetch;
}

/**
 * Signs the user in to a subscription or OpenRouter and adds it as a model source. A
 * subscription signs in through its own CLI, so a missing CLI is installed first.
 */
export class SignIns {
  readonly #attempts = new Map<SignInKind, Attempt>();

  constructor(private readonly deps: SignInDeps) {}

  /**
   * Starts in the background, or joins the sign-in already running. `status` follows it.
   * OpenRouter's page comes with the answer: the web view on Linux lets tippi open it only right
   * after the user's click.
   */
  async start(kind: SignInKind): Promise<SignInStatus> {
    const running = this.#attempts.get(kind);
    if (running && !['ready', 'failed'].includes(running.status.state)) return running.status;
    const attempt: Attempt = {
      status: { state: 'starting' },
      stop: new AbortController(),
      page: Promise.withResolvers(),
    };
    this.#attempts.set(kind, attempt);
    const run = this.#run(kind, attempt).catch((error: unknown) => {
      if (attempt.stop.signal.aborted) return;
      const cause = error instanceof Error ? (error.cause ?? error) : error;
      log.error('sign_in.failed', cause, { kind });
      attempt.status = { state: 'failed', error: messageFor(error) };
    });
    if (kind === 'openrouter') await Promise.race([attempt.page.promise, run]);
    return attempt.status;
  }

  status(kind: SignInKind): SignInStatus {
    return this.#attempts.get(kind)?.status ?? { state: 'idle' };
  }

  cancel(kind: SignInKind): void {
    this.#attempts.get(kind)?.stop.abort();
    this.#attempts.delete(kind);
  }

  close(): void {
    for (const kind of [...this.#attempts.keys()]) this.cancel(kind);
  }

  async #run(kind: SignInKind, attempt: Attempt): Promise<void> {
    const source =
      kind === 'openrouter'
        ? await this.#openRouter(attempt)
        : await this.#subscription(kind, attempt);
    attempt.status = { state: 'ready', sourceId: source.id };
  }

  async #subscription(kind: CliAgentKind, attempt: Attempt): Promise<ModelSource> {
    const { signal } = attempt.stop;
    const path = await this.#cli(kind, attempt);
    signal.throwIfAborted();
    if (!(await isSignedIn(kind, path, this.deps.sandbox, signal))) {
      attempt.status = { state: 'signing-in', url: null };
      await signInCli(kind, path, this.deps.sandbox, {
        signal: browserTime(attempt),
        onUrl: (url) => {
          attempt.status = { state: 'signing-in', url };
        },
      });
    }
    signal.throwIfAborted();
    // One source however often the user signs in.
    const { models, tenantId } = this.deps;
    const existing = (await models.listSources(tenantId)).find((source) => source.kind === kind);
    return existing ?? models.addSource(tenantId, { kind }, signal);
  }

  #cli(kind: CliAgentKind, attempt: Attempt): Promise<string> {
    const { signal } = attempt.stop;
    const onInstall = (progress: number | null) => {
      attempt.status = { state: 'installing', progress };
    };
    if (kind === 'codex') return this.deps.codex.path(onInstall, signal);
    return installedCli(kind, { signal, fetchUrl: this.deps.fetchUrl ?? fetch, onInstall });
  }

  async #openRouter(attempt: Attempt): Promise<ModelSource> {
    const apiKey = await openRouterKey({
      signal: browserTime(attempt),
      fetchUrl: this.deps.fetchUrl ?? fetch,
      onUrl: (url) => {
        attempt.status = { state: 'signing-in', url };
        attempt.page.resolve();
      },
    });
    const { signal } = attempt.stop;
    signal.throwIfAborted();
    return this.deps.models.addSource(this.deps.tenantId, { kind: 'openrouter', apiKey }, signal);
  }
}

function browserTime(attempt: Attempt): AbortSignal {
  return AbortSignal.any([attempt.stop.signal, AbortSignal.timeout(SIGN_IN_MS)]);
}

function messageFor(error: unknown): string {
  // Without its sandbox set up, it says what to do.
  if (error instanceof SignInError || error instanceof SandboxError) return error.message;
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    return 'Sign-in took too long. Try again.';
  }
  return 'Sign-in didn’t finish. Try again.';
}
