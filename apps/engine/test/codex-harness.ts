import { CodexInstall } from '../src/cli-agents/codex-install.js';

/** Codex as on a computer that is offline: a test never installs it on the machine it runs on. */
export function offlineCodex(): CodexInstall {
  const fetchUrl = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  return new CodexInstall({ fetchUrl });
}
