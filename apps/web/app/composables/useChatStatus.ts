import { type ChatActivity, chatActivityOf, FINAL_TASK_STATES, type Task } from '@tippi/protocol';

const ACTIVE_STATES = ['created', 'running', 'waiting'] as const;

/** The parts of a task that say what its chat is doing. */
type TaskStatus = Pick<Task, 'id' | 'sessionId' | 'state' | 'waitingFor'>;

/** What each chat is doing, from its unfinished tasks. */
export function useChatStatus() {
  const tasks = useState<Record<string, { sessionId: string; activity: ChatActivity }>>(
    'chat-tasks',
    () => ({}),
  );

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
        ? { ...others, [task.id]: { sessionId: task.sessionId, activity: chatActivityOf(task) } }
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

  return { activity, track, refresh };
}
