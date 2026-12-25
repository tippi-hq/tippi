<script setup lang="ts">
import type { Message, RunPart } from '@tippi/protocol';
import { formatTime, formatWhen, runStatus } from '~/composables/schedules';

const platform = platformWords();
/** The line over a run's post: which run it is and how it went, with a note when it was not plain. */
const props = defineProps<{ part: RunPart; message: Message }>();

const tippi = useTippi();
const toast = useToast();
const { jobs } = useScheduledJobs();
const calendar = useCalendar();

const job = computed(() => jobs.value[props.part.jobId]);
const lastRun = computed(() => (job.value?.lastRun?.messageId === props.message.id ? job.value.lastRun : undefined));
const status = computed(() => runStatus(props.part, props.message, lastRun.value, calendar));
const due = computed(() => {
  const when = formatWhen(props.part.dueAt, calendar);
  return props.part.late ? `due ${when}` : when;
});
const nextRun = computed(() =>
  props.part.nextRunAt === null ? '' : ` Next run ${formatWhen(props.part.nextRunAt, calendar)}.`,
);
const retryIn = computed(() => {
  const minutes = props.part.retryAt === null ? 1 : Math.max(1, Math.round((props.part.retryAt - Date.now()) / 60_000));
  return `Trying again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
});
const canRun = computed(() => job.value !== undefined && job.value.status !== 'deleted');
const error = computed(() => props.part.error?.replace(/\.$/, '') ?? 'The run stopped');

async function runNow() {
  try {
    await tippi.scheduledJobs.run(props.part.jobId);
  } catch (caught) {
    toast.add({ title: 'That didn’t work', description: errorMessage(caught), color: 'error' });
  }
}
</script>

<template>
  <!-- One row doesn't fit a phone: there, the time and status go under the job's name. -->
  <div class="flex items-center gap-2 text-[12px] text-(--text-3) max-md:flex-col max-md:items-stretch max-md:gap-0.5">
    <div class="flex items-center gap-2 md:contents">
      <UIcon :name="part.manual ? 'i-tabler-bolt' : 'i-tabler-repeat'" class="size-3.5 shrink-0 text-(--icon)" />
      <span class="font-medium text-(--text-2) max-md:shrink-0">{{ part.manual ? 'Run now' : 'Scheduled run' }}</span>
      <span class="min-w-0 truncate">{{ part.name }}</span>
    </div>
    <div class="flex flex-wrap items-center gap-x-2 ps-5.5 md:contents">
      <span class="shrink-0">{{ due }}</span>
      <span class="h-px flex-auto bg-(--border)" />
      <JobStatus :word="status.word" :label="status.label" />
    </div>
  </div>

  <p v-if="part.skipped" class="text-[12.5px] text-(--text-3)">
    <template v-if="part.skipped === 'missed'">Your {{ platform.computer }} was asleep, and this job is set to skip missed runs.</template>
    <template v-else>The previous run is still going, so this one was skipped.</template>
    {{ nextRun }}
  </p>
  <p v-else-if="part.late" class="flex items-start gap-2 text-[12.5px] text-(--text-3)">
    <UIcon name="i-tabler-zzz" class="mt-0.75 size-3.5 shrink-0" />
    <span>
      Your {{ platform.computer }} was asleep at {{ formatTime(part.dueAt, calendar) }} and could not be woken, so this ran when it woke. Only the
      latest missed run is made up.
    </span>
  </p>
  <p v-if="part.retryAt" class="flex items-start gap-2 text-[12.5px] text-(--text-3)">
    <UIcon name="i-tabler-refresh" class="mt-0.75 size-3.5 shrink-0" />
    <span class="min-w-0">{{ error }}. {{ retryIn }}</span>
  </p>
  <section
    v-else-if="status.word === 'failed'"
    aria-label="Run failed"
    class="flex flex-col gap-2 rounded-lg border border-(--border) bg-(--raised) px-3 py-2.5"
  >
    <div class="flex items-center gap-2 text-[13px] font-medium text-(--strong)">
      <UIcon name="i-tabler-alert-circle" class="size-3.75 shrink-0 text-(--danger)" />
      <span class="min-w-0">{{ error }}</span>
    </div>
    <div v-if="job?.status === 'active'" class="text-[12.5px] leading-4.5 text-(--text-2)">The job is still active.{{ nextRun }}</div>
    <div v-if="canRun" class="flex justify-end">
      <UButton label="Run now" icon="i-tabler-bolt" color="neutral" variant="soft" size="xs" @click="runNow" />
    </div>
  </section>
</template>
