<script setup lang="ts">
import type { JournalEntry, ServerEvent, Task } from '@dotkin/protocol';

const route = useRoute();
const taskId = computed(() => String(route.params.id));
const dotkin = useDotkin();
const toast = useToast();

const task = ref<Task>();
const journal = ref<JournalEntry[]>([]);

async function load() {
  [task.value, journal.value] = await Promise.all([
    dotkin.tasks.get(taskId.value),
    dotkin.tasks.journal(taskId.value),
  ]);
}

async function act(action: () => Promise<unknown>) {
  try {
    await action();
    await load();
  } catch (error) {
    toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
  }
}

const field = (data: unknown, key: string): string | undefined => {
  if (typeof data !== 'object' || data === null || !(key in data)) return undefined;
  const value: unknown = Reflect.get(data, key);
  return typeof value === 'string' ? value : undefined;
};

/** One line per journal entry: what the stage did and why (TASK-8). */
function describe(entry: JournalEntry): string {
  const key = field(entry.data, 'key') ?? '';
  switch (entry.kind) {
    case 'stage.enter':
      return `Started ${entry.stage}`;
    case 'stage.exit':
    case 'stage.wait':
      return field(entry.data, 'note') ?? entry.kind;
    case 'step':
      if (key.includes(':turn:')) return 'Model turn';
      if (key.includes(':tool:')) return 'Tool call';
      return `Step ${key}`;
    case 'note':
      return field(entry.data, 'text') ?? 'Note';
    case 'effect.intent':
      return `About to: ${field(entry.data, 'kind') ?? 'act'}`;
    case 'effect.result':
      return 'Done';
    default:
      return entry.kind.replace('task.', 'Task ');
  }
}

function control(action: 'pause' | 'resume' | 'kill') {
  const id = task.value?.id;
  if (id) return act(() => dotkin.tasks[action](id));
}

const isFinal = computed(() =>
  ['done', 'failed', 'expired', 'discarded'].includes(task.value?.state ?? ''),
);
const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(4)}`;

useEngineEvents((event: ServerEvent) => {
  if (event.type === 'task' && event.task.id === taskId.value) task.value = event.task;
  if (event.type === 'journal' && event.taskId === taskId.value) load();
});
watch(taskId, load);
onMounted(load);
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="Task" />
    </template>

    <template #body>
      <div v-if="task" class="mx-auto flex w-full max-w-3xl flex-col gap-6">
        <div class="flex flex-col gap-2">
          <div class="flex items-center gap-2">
            <TaskStateBadge :task="task" />
            <span class="text-sm text-muted">Stage: {{ task.stage }}</span>
          </div>
          <h1 class="text-lg font-medium">{{ task.goal }}</h1>
          <p class="text-sm text-muted">Done when: {{ task.doneWhen }}</p>
        </div>

        <UAlert
          v-if="task.waitingFor?.kind === 'user'"
          color="warning"
          variant="subtle"
          title="Needs you"
          :description="task.waitingFor.question"
          :actions="[{ label: 'Continue', onClick: () => control('resume') }]"
        />

        <div class="flex flex-wrap gap-4 text-sm text-muted">
          <span>{{ (task.usage.inputTokens + task.usage.outputTokens).toLocaleString() }} tokens</span>
          <span>{{ dollars(task.usage.costMicros) }}</span>
          <span>{{ Math.round(task.usage.timeMs / 1000) }} s</span>
        </div>

        <div v-if="!isFinal" class="flex gap-2">
          <UButton
            v-if="task.pausedAt"
            label="Resume"
            color="neutral"
            variant="outline"
            @click="control('resume')"
          />
          <UButton
            v-else
            label="Pause"
            color="neutral"
            variant="outline"
            @click="control('pause')"
          />
          <UButton label="Stop" color="error" variant="ghost" @click="control('kill')" />
        </div>

        <ol class="flex flex-col border-s border-default">
          <li v-for="entry in journal" :key="entry.id" class="flex gap-3 py-1.5 ps-4 text-sm">
            <span class="w-20 shrink-0 text-muted">{{ new Date(entry.createdAt).toLocaleTimeString() }}</span>
            <span class="w-16 shrink-0 text-muted">{{ entry.stage }}</span>
            <span>{{ describe(entry) }}</span>
          </li>
        </ol>
      </div>
    </template>
  </UDashboardPanel>
</template>
