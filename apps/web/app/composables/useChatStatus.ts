import { FINAL_TASK_STATES, type Session, type Task } from '@tippi/protocol';

/** Working on it, or waiting for the user (an approval or a question). */
export type ChatActivity = 'running' | 'waiting';

const SEEN_KEY = 'tippi.seen';
const ACTIVE_STATES = ['created', 'running', 'waiting'] as const;

/** The parts of a task that say what its chat is doing. */
type TaskStatus = Pick<Task, 'id' | 'sessionId' | 'state' | 'waitingFor'>;

function activityOf(task: TaskStatus): ChatActivity {
  const kind = task.waitingFor?.kind;
  return task.state === 'waiting' && (kind === 'approval' || kind === 'user')
    ? 'waiting'
    : 'running';
}

function readSeen(): Record<string, number> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}');
    if (typeof stored !== 'object' || stored === null) return {};
    return Object.fromEntries(
      Object.entries(stored).filter(
        (entry): entry is [string, number] => typeof entry[1] === 'number',
      ),
    );
  } catch {
    // A damaged value only means every chat starts as read.
    return {};
  }
}

/**
 * What each chat is doing, from its unfinished tasks, and which chats changed since the user last
 * looked. "Seen" lives in this browser only: the engine has no read state.
 */
export function useChatStatus() {
  const tasks = useState<Record<string, { sessionId: string; activity: ChatActivity }>>(
    'chat-tasks',
    () => ({}),
  );
  const seen = useState<Record<string, number>>('chat-seen', readSeen);

  const activity = computed(() => {
    const bySession: Record<string, ChatActivity> = {};
    for (const task of Object.values(tasks.value)) {
      if (bySession[task.sessionId] !== 'waiting') bySession[task.sessionId] = task.activity;
    }
    return bySession;
  });

  function track(task: TaskStatus) {
    const { [task.id]: _, ...others } = tasks.value;
    tasks.value =
      task.sessionId && !FINAL_TASK_STATES.includes(task.state)
        ? { ...others, [task.id]: { sessionId: task.sessionId, activity: activityOf(task) } }
        : others;
  }

  async function refresh() {
    const tippi = useTippi();
    const lists = await Promise.all(
      ACTIVE_STATES.map((state) => tippi.tasks.list({ state, limit: 200 })),
    );
    tasks.value = {};
    for (const task of lists.flat()) track(task);
  }

  const unread = (session: Session) =>
    session.updatedAt > (seen.value[session.id] ?? Number.POSITIVE_INFINITY);

  function markSeen(sessions: Session[]) {
    if (sessions.length === 0) return;
    seen.value = {
      ...seen.value,
      ...Object.fromEntries(sessions.map((session) => [session.id, session.updatedAt])),
    };
    localStorage.setItem(SEEN_KEY, JSON.stringify(seen.value));
  }

  /** Chats listed here for the first time start as read, so a fresh install isn't all bold. */
  const remember = (sessions: Session[]) =>
    markSeen(sessions.filter((session) => !(session.id in seen.value)));

  return { activity, track, refresh, unread, markSeen, remember };
}
