<script setup lang="ts">
import type { Agent, Authority, LadderLevel } from '@dotkin/protocol';

const props = defineProps<{ agent: Agent }>();
const emit = defineEmits<{ change: [authority: Authority, shadow?: boolean] }>();
const dotkin = useDotkin();

const levels: { value: LadderLevel; label: string }[] = [
  { value: 'notice', label: 'Only notice it' },
  { value: 'suggest', label: 'Suggest it' },
  { value: 'draft', label: 'Draft it and ask me' },
  { value: 'do-then-tell', label: 'Do it, then tell me' },
  { value: 'do-quietly', label: 'Just do it' },
];

const rows = ref<{ actionType: string; level: LadderLevel }[]>([]);
const newType = ref('');
/** Action types this agent has already proposed, offered as suggestions. */
const seen = ref<string[]>([]);

watch(
  () => props.agent.authority,
  (authority) => {
    rows.value = Object.entries(authority).map(([actionType, level]) => ({ actionType, level }));
  },
  { immediate: true },
);

onMounted(async () => {
  const items = await dotkin.inbox.list({ agentId: props.agent.id });
  seen.value = [...new Set(items.flatMap((item) => (item.action ? [item.action.actionType] : [])))];
});

const suggestions = computed(() =>
  seen.value.filter((type) => !rows.value.some((row) => row.actionType === type)),
);
const inShadow = computed(
  () => props.agent.shadowUntil !== null && props.agent.shadowUntil > Date.now(),
);

function add(actionType: string) {
  const type = actionType.trim();
  if (!type || rows.value.some((row) => row.actionType === type)) return;
  rows.value.push({ actionType: type, level: 'draft' });
  newType.value = '';
}

function remove(actionType: string) {
  rows.value = rows.value.filter((row) => row.actionType !== actionType);
}

const save = () =>
  emit('change', Object.fromEntries(rows.value.map((row) => [row.actionType, row.level])));
const endShadow = () => emit('change', props.agent.authority, false);
</script>

<template>
  <section class="flex flex-col gap-3">
    <div>
      <h2 class="font-medium">What it may do on its own</h2>
      <p class="text-sm text-muted">
        Anything that leaves Dotkin (sending, paying, changing records) waits for your approval
        unless you trust the agent with it here.
      </p>
    </div>

    <UAlert
      v-if="inShadow"
      color="info"
      variant="subtle"
      icon="i-lucide-eye"
      title="Shadow week"
      description="For its first week the agent only reports what it would have done. Nothing runs."
      :actions="[{ label: 'End it now', color: 'neutral', variant: 'outline', onClick: endShadow }]"
    />

    <ul class="flex flex-col gap-2">
      <li v-for="row in rows" :key="row.actionType" class="flex items-center gap-2">
        <code class="min-w-0 flex-1 truncate text-sm">{{ row.actionType }}</code>
        <USelect
          v-model="row.level"
          :items="levels"
          :aria-label="`Ladder level for ${row.actionType}`"
          class="w-56"
        />
        <UButton
          icon="i-lucide-x"
          color="neutral"
          variant="ghost"
          :aria-label="`Remove ${row.actionType}`"
          @click="remove(row.actionType)"
        />
      </li>
    </ul>
    <p v-if="rows.length === 0" class="text-sm text-muted">
      Nothing yet: every external action needs your approval.
    </p>

    <form class="flex gap-2" @submit.prevent="add(newType)">
      <UInput
        v-model="newType"
        placeholder="Action type, e.g. gmail.send"
        aria-label="New action type"
        class="flex-1"
      />
      <UButton type="submit" label="Add" color="neutral" variant="outline" />
    </form>
    <div v-if="suggestions.length" class="flex flex-wrap items-center gap-2 text-sm">
      <span class="text-muted">It has asked about:</span>
      <UButton
        v-for="type in suggestions"
        :key="type"
        :label="type"
        size="xs"
        color="neutral"
        variant="soft"
        @click="add(type)"
      />
    </div>
    <div>
      <UButton label="Save ladder" @click="save" />
    </div>
  </section>
</template>
