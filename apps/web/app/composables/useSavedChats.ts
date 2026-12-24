import type { Session } from '@tippi/protocol';

/** Enough to go on with, without keeping a phone busy after it connects. */
const KEPT_CHATS = 30;
const SETTLE_MS = 3_000;
const RETRY_MS = 30_000;
const LONGEST_RETRY_MS = 60 * 60_000;
/** Beside the chat's answers, and so forgotten with them. */
const readAt = (id: string) => `/v1/sessions/${id}/read-at`;

/** Reads the latest chats ahead, so that a phone can show them when the computer is off. */
export function useSavedChats() {
  const tippi = useTippi();
  const connected = useEngineConnected();
  const { sessions, listed } = useSessions();
  const { projects, loaded: projectsLoaded } = useProjects();
  const { loadFor } = useScheduledJobs();
  const { load: loadMode } = usePermissionMode();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let isReading = false;
  /** Doubles while something keeps failing, so that it can't keep the phone busy. */
  let retry = RETRY_MS;

  async function read({ id, agentId, updatedAt }: Session) {
    if ((await savedAnswers.get(readAt(id))) === String(updatedAt)) return;
    const [messages] = await Promise.all([
      tippi.sessions.messages(id),
      tippi.approvals.list(id),
      tippi.sessions.artifacts(id),
      tippi.agents.get(agentId),
    ]);
    await loadFor(messages, true);
    await savedAnswers.put(readAt(id), String(updatedAt));
  }

  async function readAhead() {
    if (isReading) return soon();
    isReading = true;
    let isComplete = true;
    // One that can't be read is no reason to leave the others out.
    const attempt = async (what: () => Promise<unknown>) => {
      try {
        await what();
      } catch (error) {
        console.warn('chats.read_ahead_failed', errorMessage(error));
        isComplete = false;
      }
    };
    await attempt(() =>
      savedAnswers.keepOnly({
        chats: new Set(sessions.value.map((session) => session.id)),
        projects: projectsLoaded.value && new Set(projects.value.map((project) => project.id)),
      }),
    );
    // Every chat asks for it as it opens.
    await attempt(loadMode);
    for (const chat of listed.value.slice(0, KEPT_CHATS)) {
      if (!connected.value) break;
      await attempt(() => read(chat));
    }
    isReading = false;
    if (isComplete) {
      retry = RETRY_MS;
      return;
    }
    soon(retry);
    retry = Math.min(retry * 2, LONGEST_RETRY_MS);
  }

  function soon(wait = SETTLE_MS) {
    clearTimeout(timer);
    if (connected.value) timer = setTimeout(readAhead, wait);
  }

  watch([connected, listed], () => soon());
  onScopeDispose(() => clearTimeout(timer));
}
