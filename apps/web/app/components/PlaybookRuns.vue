<script setup lang="ts">
import type { PlaybookRun, Task } from '@dotkin/protocol';

/** A playbook's run history with each run's output (PB-4), kept live from engine events. */
const props = defineProps<{ playbookId: string }>();
const dotkin = useDotkin();
const toast = useToast();

const runs = ref<PlaybookRun[]>([]);

async function load() {
  try {
    runs.value = await dotkin.playbooks.runs(props.playbookId);
  } catch (error) {
    toast.add({ title: 'Could not load runs', description: errorMessage(error), color: 'error' });
  }
}

let timer: ReturnType<typeof setTimeout> | undefined;
useEngineEvents((event) => {
  if (event.type !== 'task' || !event.task.kind.startsWith('playbook.')) return;
  clearTimeout(timer);
  timer = setTimeout(load, 300);
});
watch(() => props.playbookId, load, { immediate: true });
defineExpose({ load });

const triggeredBy: Record<Task['trigger']['kind'], string> = {
  user: 'Run by you',
  schedule: 'On schedule',
  event: 'On an event',
  agent: 'By an agent',
  self: 'By itself',
};

function status(task: Task): string | undefined {
  const reason = task.waitingFor;
  if (task.state === 'failed') {
    const result = task.result;
    return result && typeof result === 'object' && 'error' in result ? String(result.error) : 'Failed';
  }
  if (!reason) return undefined;
  if (reason.kind === 'approval') return 'Waiting for your approval in the Inbox';
  if (reason.kind === 'child') return 'Working on a step';
  if (reason.kind === 'user') return reason.question;
  return undefined;
}
</script>

<template>
  <div class="flex flex-col gap-3">
    <p v-if="runs.length === 0" class="text-sm text-muted">No runs yet.</p>
    <UCard v-for="run in runs" :key="run.task.id">
      <div class="flex flex-col gap-2">
        <div class="flex flex-wrap items-center gap-2 text-sm text-muted">
          <TaskStateBadge :task="run.task" />
          <span>
            {{ new Date(run.task.createdAt).toLocaleString() }} ·
            {{ triggeredBy[run.task.trigger.kind] }}
          </span>
          <ULink :to="`/tasks/${run.task.id}`" class="ms-auto text-primary">Details</ULink>
        </div>
        <p v-if="status(run.task)" class="text-sm">{{ status(run.task) }}</p>
        <p v-if="run.output" class="whitespace-pre-wrap break-words text-sm">{{ run.output }}</p>
      </div>
    </UCard>
  </div>
</template>
