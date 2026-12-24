<script setup lang="ts">
import type { Memory, Project } from '@tippi/protocol';

/** What agents learned in this project: facts and people, per agent, and clearing it all. */
const props = defineProps<{ project: Project }>();
const tippi = useTippi();
const toast = useToast();
const { agents } = useAgents();
const { attempt } = useProjectActions();

type Filter = 'all' | 'project' | 'people';
const FILTERS: { label: string; value: Filter }[] = [
  { label: 'All', value: 'all' },
  { label: 'Project', value: 'project' },
  { label: 'People', value: 'people' },
];
const memories = ref<Memory[]>([]);
const filter = ref<Filter>('all');
const query = ref('');
const adding = ref(false);
const draft = reactive({ content: '', kind: 'fact' as 'fact' | 'person', subject: '' });
const clearing = ref(false);

const shown = computed(() =>
  memories.value.filter((memory) => {
    if (filter.value === 'people' && memory.kind !== 'person') return false;
    if (filter.value === 'project' && memory.kind === 'person') return false;
    return true;
  }),
);
const perAgent = computed(() =>
  agents.value
    .map((agent) => ({ agent, things: memories.value.filter((memory) => memory.agentId === agent.id).length }))
    .filter((row) => row.things > 0),
);
const agentName = (id: string | null) => (id ? (agents.value.find((agent) => agent.id === id)?.name ?? 'Removed agent') : 'Every agent');
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

async function load() {
  memories.value = await tippi.memories.list({ projectId: props.project.id, q: query.value.trim() || undefined, limit: 200 });
}

async function add() {
  const saved = await attempt('Could not add the fact', () =>
    tippi.memories.add({
      agentId: null,
      projectId: props.project.id,
      kind: draft.kind,
      subject: draft.subject.trim() || null,
      content: draft.content,
    }),
  );
  if (!saved) return;
  Object.assign(draft, { content: '', subject: '' });
  adding.value = false;
  await attempt('Could not load memory', load);
}

async function forget(memory: Memory) {
  if (await attempt('Could not delete it', () => tippi.memories.delete(memory.id).then(() => true))) {
    memories.value = memories.value.filter((each) => each.id !== memory.id);
  }
}

async function clear() {
  if (await attempt('Could not clear memory', () => tippi.projects.clearMemory(props.project.id).then(() => true))) {
    memories.value = [];
    clearing.value = false;
    toast.add({ title: `${props.project.name}'s memory is cleared`, color: 'success' });
  }
}

let searchTimer: ReturnType<typeof setTimeout> | undefined;
watch(query, () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => attempt('Could not search memory', load), 250);
});
onMounted(() => attempt('Could not load memory', load));
</script>

<template>
  <div class="flex flex-col gap-7">
    <SettingsSection title="About you" description="Shared across all projects, so it is not listed here.">
      <SettingsRow label="What agents know about you" description="Your preferences, the same in every project.">
        <UButton label="Open in Settings" color="neutral" variant="soft" size="xs" to="/settings/memory" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Project and people facts" description="Learned in this project and kept in this project. Edit or delete any of them.">
      <template #toolbar>
        <SegmentedControl v-model="filter" :options="FILTERS" label="Show" />
        <UInput v-model="query" icon="i-tabler-search" placeholder="Search this project's memory" class="min-w-0 flex-1 max-md:order-last max-md:basis-full" />
        <UButton label="Add fact" icon="i-tabler-plus" color="neutral" variant="soft" :disabled="project.archivedAt !== null" @click="adding = true" />
      </template>
      <form v-if="adding" class="flex flex-col gap-2 px-3.5 py-3" @submit.prevent="add">
        <div class="flex gap-2">
          <USelect v-model="draft.kind" :items="[{ label: 'Project', value: 'fact' }, { label: 'Person', value: 'person' }]" class="w-28" />
          <UInput v-if="draft.kind === 'person'" v-model="draft.subject" placeholder="Who, e.g. Raghav" class="w-40" />
          <UInput v-model="draft.content" placeholder="Releases go out on Thursdays" maxlength="2000" class="min-w-0 flex-1" />
        </div>
        <div class="flex justify-end gap-2">
          <UButton label="Cancel" color="neutral" variant="ghost" size="xs" @click="adding = false" />
          <UButton label="Add" type="submit" size="xs" :disabled="!draft.content.trim()" />
        </div>
      </form>
      <p v-if="shown.length === 0" class="px-3.5 py-3 text-[12.5px] text-(--text-3)">Nothing remembered here yet.</p>
      <div v-for="memory in shown" :key="memory.id" class="group flex min-h-10 items-center gap-3 px-3.5 py-2 text-[12.5px]">
        <span class="min-w-0 flex-1 text-(--text)">
          <span v-if="memory.subject" class="text-(--text-2)">{{ memory.subject }}: </span>{{ memory.content }}
        </span>
        <UBadge :label="memory.kind === 'person' ? 'People' : 'Project'" variant="outline" />
        <span class="w-20 truncate text-(--text-3)">{{ agentName(memory.agentId) }}</span>
        <span class="w-12 text-end text-(--text-3)">{{ day(memory.updatedAt) }}</span>
        <UButton
          icon="i-tabler-trash"
          color="neutral"
          variant="ghost"
          square
          size="xs"
          :aria-label="`Delete: ${memory.content}`"
          class="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          @click="forget(memory)"
        />
      </div>
    </SettingsSection>

    <SettingsSection v-if="perAgent.length" title="What each agent remembers here" description="An agent keeps separate memory in each project.">
      <SettingsRow
        v-for="row in perAgent"
        :key="row.agent.id"
        :label="row.agent.name"
        :description="`${count(row.things, 'thing')} ${row.agent.name} has learned in this project. None of it carries to other projects.`"
      >
        <template #leading>
          <AgentAvatar :agent="row.agent" class="size-7" />
        </template>
        <span class="text-[12.5px] text-(--text-2)">{{ row.things }}</span>
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Reset">
      <SettingsRow label="Clear this project's memory" description="Agents forget everything they learned here. About you is not touched.">
        <UButton label="Clear memory" color="error" variant="soft" size="xs" @click="clearing = true" />
      </SettingsRow>
    </SettingsSection>

    <UModal
      v-model:open="clearing"
      :title="`Clear ${project.name}'s memory?`"
      description="Agents forget everything they learned in this project. This cannot be undone."
    >
      <template #footer>
        <UButton label="Cancel" color="neutral" variant="ghost" @click="clearing = false" />
        <UButton label="Clear memory" color="error" @click="clear" />
      </template>
    </UModal>
  </div>
</template>
