<script setup lang="ts">
import { describeSchedule, formatDay, jobStatus } from '~/composables/schedules';

/** The jobs an agent lists when asked what is scheduled: everyone's, or one agent's. */
const props = defineProps<{ agentId: string | null; finished: boolean }>();

const tippi = useTippi();
const toast = useToast();
const scheduled = useScheduledJobs();
const { agents } = useAgents();
const calendar = useCalendar();

const COLUMNS = 'grid-cols-[minmax(0,1.6fr)_56px_minmax(0,1.1fr)_76px_96px_44px]';

const mine = computed(() =>
  Object.values(scheduled.jobs.value)
    .filter((job) => job.status !== 'deleted' && (props.agentId === null || job.agentId === props.agentId))
    .sort((a, b) => (a.nextRuns[0] ?? Number.MAX_SAFE_INTEGER) - (b.nextRuns[0] ?? Number.MAX_SAFE_INTEGER)),
);
const shown = computed(() => mine.value.filter((job) => props.finished || job.status !== 'finished'));
const hidden = computed(() => mine.value.length - shown.value.length);
const rows = computed(() =>
  shown.value.map((job) => ({ job, agent: agents.value.find((agent) => agent.id === job.agentId) })),
);

async function act(action: () => Promise<unknown>) {
  try {
    await action();
  } catch (error) {
    toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
  }
}

// Finished jobs are read too, so the table can say how many it hides.
onMounted(() => act(() => scheduled.load({ ...(props.agentId && { agentId: props.agentId }), finished: true })));
</script>

<template>
  <table v-if="rows.length" aria-label="Scheduled jobs" class="block overflow-hidden rounded-lg border border-(--border) bg-(--raised)">
    <thead class="block border-b border-(--border)">
      <tr class="grid h-6.5 items-center gap-2.5 ps-2.5 pe-1.5 text-[11.5px] text-(--text-3)" :class="COLUMNS">
        <th class="text-start font-normal">Job</th>
        <th class="text-start font-normal">Agent</th>
        <th class="text-start font-normal">When</th>
        <th class="text-start font-normal">Next run</th>
        <th class="text-start font-normal">Status</th>
        <th><span class="sr-only">Actions</span></th>
      </tr>
    </thead>
    <tbody class="block">
      <tr
        v-for="({ job, agent }, index) in rows"
        :key="job.id"
        class="tp-r grid h-8 items-center gap-2.5 ps-2.5 pe-1.5 text-[12.5px]"
        :class="[COLUMNS, { 'border-t border-(--border)': index > 0 }]"
      >
        <td class="flex min-w-0 items-center gap-2 font-medium text-(--strong)">
          <UIcon :name="job.rule.kind === 'cron' ? 'i-tabler-repeat' : 'i-tabler-clock'" class="size-3.5 shrink-0 text-(--icon)" />
          <span class="truncate">{{ job.name }}</span>
        </td>
        <td class="text-[12px]">
          <span v-if="agent" class="inline-flex items-center gap-1.5 text-(--text)">
            <AgentAvatar :agent="agent" class="size-3.5" />
            {{ agent.name }}
          </span>
        </td>
        <td class="truncate text-(--text-2)">{{ describeSchedule(job.rule, job.timeZone, calendar, 'short') }}</td>
        <td class="text-[12px] whitespace-nowrap text-(--text)">
          {{ job.nextRuns[0] === undefined ? 'None' : formatDay(job.nextRuns[0], calendar) }}
        </td>
        <td><JobStatus :word="jobStatus(job)" /></td>
        <td class="flex justify-end">
          <template v-if="job.status === 'active' || job.status === 'paused'">
            <JobButton
              v-if="job.status === 'paused'"
              label="Resume"
              icon="i-tabler-player-play"
              @click="act(() => tippi.scheduledJobs.resume(job.id))"
            />
            <JobButton v-else label="Pause" icon="i-tabler-player-pause" @click="act(() => tippi.scheduledJobs.pause(job.id))" />
          </template>
          <JobButton label="Run now" icon="i-tabler-bolt" @click="act(() => tippi.scheduledJobs.run(job.id))" />
        </td>
      </tr>
    </tbody>
  </table>
  <p v-if="hidden > 0" class="text-[12.5px] text-(--text-3)">
    {{ hidden }} finished {{ hidden === 1 ? 'job is' : 'jobs are' }} hidden. Ask for “finished jobs” to see
    {{ hidden === 1 ? 'it' : 'them' }}.
  </p>
</template>
