import { log } from '../log.js';
import { PhoneError } from './phone-error.js';
import { codeOf, type RelayLink } from './relay-client.js';

const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;

export interface RelayConnectionOptions {
  /** Connects and signs in. `onClosed` runs once, when that connection ends. */
  open(onClosed: () => void): Promise<RelayLink>;
  onSignedIn(link: RelayLink): void;
  /** The connection dropped, or never came about. `retry` follows after a pause. */
  onLost(): void;
  /** Time to try again, if a connection is still wanted. */
  retry(): void;
}

interface Attempt {
  readonly link: Promise<RelayLink>;
  /** Stops whoever waits for `link`. */
  giveUp(reason: Error): void;
  signedInAt?: number;
}

/** The engine's one connection to the relay. When it drops, it asks for another after a pause. */
export class RelayConnection {
  #current: Attempt | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #retryMs = FIRST_RETRY_MS;
  #stopped = false;

  constructor(private readonly options: RelayConnectionOptions) {}

  get isSignedIn(): boolean {
    return this.#current?.signedInAt !== undefined;
  }

  /** The link, if there is one to use right now. */
  async signedIn(): Promise<RelayLink | undefined> {
    return this.isSignedIn ? this.#current?.link : undefined;
  }

  /** The link, after connecting if need be. */
  connect(): Promise<RelayLink> {
    if (this.#stopped) return Promise.reject(givenUp());
    if (this.#current) return this.#current.link;
    clearTimeout(this.#retry);
    const opened = this.options.open(() => this.#ended(attempt));
    const abandoned = Promise.withResolvers<never>();
    const attempt: Attempt = {
      link: Promise.race([opened, abandoned.promise]),
      giveUp: abandoned.reject,
    };
    this.#current = attempt;
    opened.then(
      (link) => {
        // Given up while it was signing in.
        if (this.#current !== attempt) return link.close();
        attempt.signedInAt = Date.now();
        this.options.onSignedIn(link);
      },
      (error: unknown) => {
        if (this.#current !== attempt) return;
        const reason = codeOf(error);
        if (reason) log.warn('phones.connect_failed', { reason });
        else log.error('phones.connect_failed', error);
        this.#ended(attempt);
      },
    );
    return attempt.link;
  }

  /** Asks for a connection after a pause, which grows each time. */
  connectLater(): void {
    clearTimeout(this.#retry);
    if (this.#stopped) return;
    const wait = this.#retryMs * (0.5 + Math.random() / 2);
    this.#retryMs = Math.min(this.#retryMs * 2, MAX_RETRY_MS);
    this.#retry = setTimeout(() => this.options.retry(), wait);
    this.#retry.unref();
  }

  close(): void {
    clearTimeout(this.#retry);
    const attempt = this.#current;
    this.#current = undefined;
    if (attempt?.signedInAt === undefined) attempt?.giveUp(givenUp());
    else void attempt.link.then((link) => link.close());
  }

  /** Closes it for good. */
  stop(): void {
    this.#stopped = true;
    this.close();
  }

  #ended(attempt: Attempt): void {
    if (this.#current !== attempt) return;
    this.#current = undefined;
    // A relay that hangs up after every sign-in must not be asked again every second.
    const lasted = attempt.signedInAt === undefined ? 0 : Date.now() - attempt.signedInAt;
    if (lasted > MAX_RETRY_MS) this.#retryMs = FIRST_RETRY_MS;
    this.options.onLost();
    this.connectLater();
  }
}

function givenUp(): PhoneError {
  return new PhoneError('relay-unreachable', 'tippi stopped connecting to the relay');
}
