import type { AcpAgent } from './acp-agent.js';
import type { Grant } from './tool-grants.js';

/** How long a chat may be quiet before its agent is closed. */
const IDLE_MS = 10 * 60 * 1000;
/** Each idle Claude Code holds about 260 MB with its adapter. */
const MOST = 3;

/** An agent left open, with the grant whose token it calls our tools by. */
export interface KeptAgent {
  agent: AcpAgent;
  grant: Grant;
}

/**
 * CLI agents left open after a chat's reply, so the next message in the chat doesn't wait for
 * the CLI to start again. Only idle ones are here: a reply takes its chat's out, and puts it
 * back when it can go on.
 */
export class KeptAgents {
  /** By chat, the longest idle first. */
  readonly #idle = new Map<string, KeptAgent & { timer: NodeJS.Timeout }>();

  constructor(private readonly idleMs = IDLE_MS) {}

  keep(chatId: string, kept: KeptAgent): void {
    this.close(chatId);
    kept.agent.busy = false;
    const timer = setTimeout(() => this.close(chatId), this.idleMs).unref();
    this.#idle.set(chatId, { ...kept, timer });
    void kept.agent.exited.then(() => {
      if (this.#idle.get(chatId)?.agent === kept.agent) this.close(chatId);
    });
    const [oldest] = this.#idle.keys();
    if (oldest !== undefined && this.#idle.size > MOST) this.close(oldest);
  }

  /** The chat's open agent, now the caller's to use or close. */
  take(chatId: string): KeptAgent | undefined {
    const kept = this.#idle.get(chatId);
    if (!kept) return undefined;
    clearTimeout(kept.timer);
    this.#idle.delete(chatId);
    kept.agent.busy = true;
    return kept;
  }

  close(chatId: string): void {
    this.take(chatId)?.agent.close();
  }
}
