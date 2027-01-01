import { type ChatActivity, chatActivityOf, FINAL_TASK_STATES, type Task } from '@tippi/protocol';

const ACTIVE_STATES = ['created', 'running', 'waiting'] as const;

/** The parts of a task that say what its chat is doing. */
type TaskStatus = Pick<Task, 'id' | 'sessionId' | 'state' | 'waitingFor'>;

/** What changed while the tasks were read, one list per read: newer than what it read. */
const arrivedWhileLoading = new Set<TaskStatus[]>();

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

  function apply(task: TaskStatus) {
    const { [task.id]: _, ...others } = tasks.value;
    tasks.value =
      task.sessionId && !FINAL_TASK_STATES.includes(task.state)
        ? { ...others, [task.id]: { sessionId: task.sessionId, activity: chatActivityOf(task) } }
        : others;
  }

  function track(task: TaskStatus) {
    for (const arrived of arrivedWhileLoading) arrived.push(task);
    apply(task);
  }

  async function refresh() {
    const tippi = useTippi();
    const arrived: TaskStatus[] = [];
    arrivedWhileLoading.add(arrived);
    try {
      const lists = await Promise.all(
        ACTIVE_STATES.map((state) => tippi.tasks.list({ state, limit: 200 })),
      );
      tasks.value = {};
      for (const task of [...lists.flat(), ...arrived]) apply(task);
    } finally {
      arrivedWhileLoading.delete(arrived);
    }
  }

  return { activity, track, refresh };
}
