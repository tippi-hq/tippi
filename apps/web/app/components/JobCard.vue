<script setup lang="ts">
import type { Connector, ScheduledJob } from '@tippi/protocol';
import {
  describeSchedule,
  formatDuration,
  formatNextRuns,
  formatTime,
  formatWhen,
  jobStatus,
  lastRunWord,
  STATUS_LABEL,
  zoneName,
} from '~/composables/schedules';

const platform = platformWords();
/** A scheduled job in its chat: three lines at most, or every fact when asked what it does. */
const props = defineProps<{ job: ScheduledJob; view: 'card' | 'details'; sessionId: string }>();

const tippi = useTippi();
const toast = useToast();
const { agents } = useAgents();
const wake = useWakeHelper();
const editing = ref(false);
const connectors = ref<Connector[]>([]);
const now = ref(Date.now());

const calendar = computed(() => ({ now: now.value }));
const status = computed(() => jobStatus(props.job));
const owner = computed(() => agents.value.find((agent) => agent.id === props.job.agentId));
const creator = computed(() => agents.value.find((agent) => agent.id === props.job.createdBy));
const lastRun = computed(() => props.job.lastRun);
const inProgress = computed(() => ['running', 'waiting', 'retrying'].includes(status.value));
const schedule = computed(() => describeSchedule(props.job.rule, props.job.timeZone, calendar.value));

/** What comes after the agent on the second line. */
const progress = computed(() => {
  const { job } = props;
  const run = lastRun.value;
  if (job.status === 'deleted') return undefined;
  if (job.status === 'paused') return 'No runs while paused';
  if (job.status === 'finished') {
    if (!run) return 'Did not run';
    return run.state === 'finished' ? (run.late ? 'Ran late' : 'Ran on time') : STATUS_LABEL[run.state];
  }
  if (inProgress.value && run?.startedAt) {
    return `Started ${formatTime(run.startedAt, calendar.value)}, ${formatDuration(now.value - run.startedAt)} so far`;
  }
  if (job.rule.kind === 'once') return 'Runs once';
  return `Next ${formatNextRuns(job.nextRuns, calendar.value)}`;
});

/** The one note worth saying, most pressing first. */
const note = computed((): { text: string; danger?: boolean } | undefined => {
  const { job } = props;
  const run = lastRun.value;
  if (job.status !== 'active') return undefined;
  if (run?.state === 'failed') {
    return { text: `Last run failed: ${run.error ?? 'unknown error'}. The job is still active.`, danger: true };
  }
  if (status.value === 'late' && run?.startedAt) {
    const due = formatTime(run.dueAt, calendar.value);
    return { text: `Due ${due}, ran ${formatTime(run.startedAt, calendar.value)} when your ${platform.computer} woke.` };
  }
  const next = job.nextRuns[0];
  if (job.timeZone && next !== undefined) {
    return {
      text: `Pinned to ${zoneName(job.timeZone)}. That is ${formatTime(next, calendar.value)} on ${thisComputer} right now.`,
    };
  }
  if (job.createdBy && creator.value) {
    const forOwner = job.createdBy === job.agentId ? '' : ` for ${owner.value?.name ?? 'another agent'}`;
    return { text: `Set up by ${creator.value.name}${forOwner}.` };
  }
});

const WAKE_NOTE = {
  on: `Runs on ${thisComputer}. tippi wakes it for the run, or runs the job when it next wakes.`,
  off: `Let tippi wake your ${platform.computer} for jobs? Until then, they run when it next wakes.`,
  needsApproval: `Turn on tippi in ${platform.startupApps} so it can wake your ${platform.computer}. Until then, jobs run when it next wakes.`,
  unavailable: `Runs on ${thisComputer} while it is awake, or when it next wakes.`,
} as const;
const showsWake = computed(() => props.view === 'card' && props.job.status === 'active' && !note.value);

const details = computed(() => {
  const { job } = props;
  const run = lastRun.value;
  const uses = job.connectors.map((key) => connectors.value.find((each) => each.key === key)?.name ?? key);
  return [
    ['Task', job.instruction],
    ['Schedule', schedule.value],
    ['Agent', owner.value?.name ?? 'Removed agent'],
    ['Uses', uses.length ? uses.join(', ') : 'No connectors'],
    ['Posts to', job.sessionId === props.sessionId ? 'This chat' : 'The chat it was set up in'],
    ['If missed', job.ifMissed === 'skip' ? 'Skip the run' : 'Run it late'],
    ['Next runs', formatNextRuns(job.nextRuns, calendar.value)],
    ['Last run', run ? `${formatWhen(run.dueAt, calendar.value)} · ${STATUS_LABEL[lastRunWord(run)]}` : 'None yet'],
  ] as const;
});

async function act(action: () => Promise<unknown>) {
  try {
    await action();
  } catch (error) {
    toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
  }
}
const id = computed(() => props.job.id);
const runNow = () => act(() => tippi.scheduledJobs.run(id.value));
const pause = () => act(() => tippi.scheduledJobs.pause(id.value));
const resume = () => act(() => tippi.scheduledJobs.resume(id.value));
const remove = () => act(() => tippi.scheduledJobs.remove(id.value));

let ticker: ReturnType<typeof setInterval> | undefined;
watch(
  inProgress,
  (running) => {
    clearInterval(ticker);
    if (running) ticker = setInterval(() => (now.value = Date.now()), 30_000);
  },
  { immediate: true },
);
onUnmounted(() => clearInterval(ticker));
onMounted(() => {
  if (props.view === 'details') act(async () => (connectors.value = await tippi.connectors.list()));
  if (props.view === 'card') act(wake.read);
});
</script>

<template>
  <JobEditForm v-if="editing" :job="job" @close="editing = false" />
  <section
    v-else
    :aria-label="`${view === 'details' ? 'Scheduled job details' : 'Scheduled job'}: ${job.name}`"
    class="flex flex-col rounded-lg border border-(--border) bg-(--raised) py-1.75 ps-2.5 pe-2 text-[12.5px] leading-4.5"
    :class="view === 'details' ? 'gap-2 pb-2.5' : 'gap-0.5 pb-2'"
  >
    <div class="flex min-h-6 items-center gap-2">
      <span class="flex min-w-0 items-center gap-2" :class="{ 'opacity-60': job.status === 'deleted' }">
        <UIcon :name="job.rule.kind === 'cron' ? 'i-tabler-repeat' : 'i-tabler-clock'" class="size-3.75 shrink-0 text-(--icon)" />
        <span class="truncate text-[13px] font-medium text-(--strong)">{{ job.name }}</span>
        <JobStatus :word="status" />
      </span>
      <span class="flex-auto" />
      <span class="flex shrink-0 items-center gap-px">
        <template v-if="job.status === 'deleted'">
          <JobButton label="Undo" icon="i-tabler-arrow-back-up" @click="resume" />
        </template>
        <template v-else-if="job.status === 'finished'">
          <JobButton label="Run again" icon="i-tabler-bolt" @click="runNow" />
          <JobButton label="Delete" icon="i-tabler-trash" danger @click="remove" />
        </template>
        <template v-else>
          <JobButton label="Edit" icon="i-tabler-pencil" @click="editing = true" />
          <JobButton v-if="job.status === 'paused'" label="Resume" icon="i-tabler-player-play" @click="resume" />
          <JobButton v-else label="Pause" icon="i-tabler-player-pause" @click="pause" />
          <JobButton label="Run now" icon="i-tabler-bolt" :disabled="inProgress" @click="runNow" />
          <JobButton label="Delete" icon="i-tabler-trash" danger @click="remove" />
        </template>
      </span>
    </div>

    <dl v-if="view === 'details'" class="mx-0.5 ms-5.75 flex flex-col gap-1.5 border-t border-(--border) pt-2">
      <div v-for="[term, value] in details" :key="term" class="flex gap-3">
        <dt class="w-18 shrink-0 text-(--text-3)">{{ term }}</dt>
        <dd class="min-w-0" :class="term === 'Task' ? 'text-(--text)' : 'text-(--text-2)'">{{ value }}</dd>
      </div>
    </dl>
    <template v-else>
      <div class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 ps-5.75 text-(--text-2)" :class="{ 'opacity-60': job.status === 'deleted' }">
        <span>{{ schedule }}</span>
        <template v-if="owner">
          <span class="text-(--text-3)">·</span>
          <span class="inline-flex items-center gap-1.5 text-(--text)">
            <AgentAvatar :agent="owner" class="size-4" />
            {{ owner.name }}
          </span>
        </template>
        <template v-if="progress">
          <span class="text-(--text-3)">·</span>
          <span>{{ progress }}</span>
        </template>
      </div>
      <div v-if="note" class="ps-5.75 text-[11.5px] leading-4" :class="note.danger ? 'text-(--danger)' : 'text-(--text-3)'">
        {{ note.text }}
      </div>
      <div v-else-if="showsWake" class="flex items-center gap-2 ps-5.75 text-[11.5px] leading-4 text-(--text-3)">
        <span class="min-w-0">{{ WAKE_NOTE[wake.status.value] }}</span>
        <UButton v-if="wake.status.value === 'off'" label="Allow" color="neutral" variant="soft" size="xs" class="shrink-0" @click="act(wake.allow)" />
        <UButton
          v-else-if="wake.status.value === 'needsApproval'"
          :label="`Open ${platform.startupApps}`"
          color="neutral"
          variant="soft"
          size="xs"
          class="shrink-0"
          @click="act(wake.openSettings)"
        />
      </div>
    </template>
  </section>
</template>
