<script setup lang="ts">
import type { IfMissed, InterpretedSchedule, ScheduledJob, UpdateScheduledJob } from '@tippi/protocol';
import { describeSchedule, formatWhen } from '~/composables/schedules';

/** A job's card while it is being edited. "When" is in plain words, read by the job's agent. */
const props = defineProps<{ job: ScheduledJob }>();
const emit = defineEmits<{ close: [] }>();

const tippi = useTippi();
const { agents } = useAgents();
const now = useNow();
const calendar = computed(() => ({ now: now.value }));

const IF_MISSED: { label: string; value: IfMissed }[] = [
  { label: 'Run late', value: 'run' },
  { label: 'Skip', value: 'skip' },
];
const original = describeSchedule(props.job.rule, props.job.timeZone, calendar.value);
const form = reactive({
  name: props.job.name,
  instruction: props.job.instruction,
  when: original,
  agentId: props.job.agentId,
  ifMissed: props.job.ifMissed,
});
/** The schedule "When" was last read as; the job's own until the words change. */
const read = ref<InterpretedSchedule | undefined>({
  rule: props.job.rule,
  timeZone: props.job.timeZone,
  nextRuns: props.job.nextRuns,
});
const readFor = ref(original);
const reading = ref(false);
const error = ref('');
const saving = ref(false);

const agentItems = computed(() => agents.value.map((agent) => ({ label: agent.name, value: agent.id })));
const preview = computed(() => {
  if (reading.value) return 'Reading…';
  if (!read.value) return '';
  const { rule, timeZone, nextRuns } = read.value;
  const words = describeSchedule(rule, timeZone, calendar.value);
  const whose = `${thisComputer}’s time`;
  // The first may pass while the form is open.
  const next = nextRuns.find((at) => at > now.value);
  if (next === undefined) return `${timeZone ? words : `${words}, ${whose}`}.`;
  const when = formatWhen(next, calendar.value);
  return timeZone ? `${words}. Next: ${when} (${whose}).` : `${words}, ${whose}. Next: ${when}.`;
});

async function interpret(): Promise<InterpretedSchedule | undefined> {
  const when = form.when.trim();
  if (when === readFor.value) return read.value;
  reading.value = true;
  error.value = '';
  try {
    read.value = await tippi.scheduledJobs.interpret(props.job.id, when);
    readFor.value = when;
    return read.value;
  } catch (caught) {
    read.value = undefined;
    error.value = errorMessage(caught);
  } finally {
    reading.value = false;
  }
}

async function save() {
  saving.value = true;
  const schedule = await interpret();
  if (!schedule) {
    saving.value = false;
    return;
  }
  const change: UpdateScheduledJob = {};
  if (form.name.trim() !== props.job.name) change.name = form.name.trim();
  if (form.instruction.trim() !== props.job.instruction) change.instruction = form.instruction.trim();
  if (form.agentId !== props.job.agentId) change.agentId = form.agentId;
  if (form.ifMissed !== props.job.ifMissed) change.ifMissed = form.ifMissed;
  if (readFor.value !== original) Object.assign(change, { rule: schedule.rule, timeZone: schedule.timeZone });
  try {
    if (Object.keys(change).length) await tippi.scheduledJobs.update(props.job.id, change);
    emit('close');
  } catch (caught) {
    error.value = errorMessage(caught);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <form
    aria-label="Edit scheduled job"
    class="flex flex-col gap-2.25 rounded-lg border border-(--border-strong) bg-(--raised) px-3 py-2.5 text-[12.5px]"
    @submit.prevent="save"
  >
    <div class="flex items-center gap-2">
      <UIcon name="i-tabler-pencil" class="size-3.75 shrink-0 text-(--icon)" />
      <span class="text-[13px] font-medium text-(--strong)">Edit job</span>
    </div>
    <div class="grid grid-cols-[76px_minmax(0,1fr)] items-center gap-x-2.5 gap-y-1.5">
      <label for="job-name" class="text-[12px] text-(--text-3)">Name</label>
      <UInput id="job-name" v-model="form.name" size="sm" required maxlength="120" />
      <label for="job-instruction" class="self-start pt-1.5 text-[12px] text-(--text-3)">Do this</label>
      <UTextarea id="job-instruction" v-model="form.instruction" size="sm" :rows="2" autoresize required maxlength="4000" />
      <label for="job-when" class="text-[12px] text-(--text-3)">When</label>
      <span class="flex flex-col gap-0.75">
        <UInput id="job-when" v-model="form.when" size="sm" required maxlength="200" @blur="interpret" @keydown.enter.prevent="interpret" />
        <span v-if="error" class="text-[11.5px] text-(--danger)">{{ error }}</span>
        <span v-else class="text-[11.5px] text-(--text-3)">{{ preview }}</span>
      </span>
      <span class="text-[12px] text-(--text-3)">Agent</span>
      <span>
        <USelect v-model="form.agentId" :items="agentItems" size="sm" aria-label="Agent" class="w-37.5" />
      </span>
      <span class="text-[12px] text-(--text-3)">If missed</span>
      <span class="flex">
        <SegmentedControl v-model="form.ifMissed" :options="IF_MISSED" label="If a run is missed" />
      </span>
    </div>
    <div class="flex justify-end gap-1.5">
      <UButton label="Cancel" color="neutral" variant="ghost" size="xs" @click="emit('close')" />
      <UButton type="submit" label="Save" size="xs" :loading="saving" :disabled="reading" />
    </div>
  </form>
</template>
