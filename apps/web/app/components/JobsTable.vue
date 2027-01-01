<script setup lang="ts">
import { describeSchedule, formatWhen, jobStatus, jobsListed } from '~/composables/schedules';

/** The jobs an agent lists when asked what is scheduled in its chat's project: everyone's, or one agent's. */
const props = defineProps<{ projectId: string; agentId: string | null; finished: boolean }>();

const tippi = useTippi();
const toast = useToast();
const scheduled = useScheduledJobs();
const { agents } = useAgents();
const now = useNow();
const calendar = computed(() => ({ now: now.value }));

const COLUMNS = 'grid-cols-[minmax(0,1.6fr)_56px_minmax(0,1.1fr)_minmax(76px,1.15fr)_96px_44px]';
/** Too narrow for columns, as on a phone: the name, status and buttons, then the rest on lines below. */
const STACKED = '@max-xl:grid-cols-[minmax(0,1fr)_auto_auto] @max-xl:gap-y-0.5 @max-xl:py-1.5';

const mine = computed(() => jobsListed(Object.values(scheduled.jobs.value), props));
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
onMounted(() =>
  act(() =>
    scheduled.load({ projectId: props.projectId, ...(props.agentId && { agentId: props.agentId }), finished: true }),
  ),
);
</script>

<template>
  <table v-if="rows.length" aria-label="Scheduled jobs" class="@container block overflow-hidden rounded-lg border border-(--border) bg-(--raised)">
    <thead class="block border-b border-(--border) @max-xl:sr-only">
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
        class="tp-r grid min-h-8 items-center gap-2.5 py-0.5 ps-2.5 pe-1.5 text-[12.5px]"
        :class="[COLUMNS, STACKED, { 'border-t border-(--border)': index > 0 }]"
      >
        <td class="flex min-w-0 items-center gap-2 font-medium text-(--strong)">
          <UIcon :name="job.rule.kind === 'cron' ? 'i-tabler-repeat' : 'i-tabler-clock'" class="size-3.5 shrink-0 text-(--icon)" />
          <span class="truncate">{{ job.name }}</span>
        </td>
        <!-- Stacked, it takes no width of its own: a long name is cut, never squeezing the job’s above it. -->
        <td class="text-[12px] @max-xl:col-span-2 @max-xl:col-start-2 @max-xl:row-start-3 @max-xl:w-0 @max-xl:min-w-full @max-xl:pe-1 @max-xl:text-end">
          <span v-if="agent" class="inline-flex items-center gap-1.5 max-w-full text-(--text)">
            <AgentAvatar :agent="agent" class="size-3.5 shrink-0" />
            <span class="truncate">{{ agent.name }}</span>
          </span>
        </td>
        <td class="truncate text-(--text-2) @max-xl:col-span-full @max-xl:row-start-2 @max-xl:ps-5.5 @max-xl:whitespace-normal">{{ describeSchedule(job.rule, job.timeZone, calendar, 'short') }}</td>
        <td class="text-[12px] leading-4 text-(--text) @max-xl:row-start-3 @max-xl:ps-5.5">
          <span class="@xl:hidden" aria-hidden="true">{{ job.nextRuns[0] === undefined ? 'Next run: ' : 'Next ' }}</span>
          {{ job.nextRuns[0] === undefined ? 'None' : formatWhen(job.nextRuns[0], calendar) }}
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
