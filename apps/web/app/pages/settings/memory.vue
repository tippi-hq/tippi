<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import type { Memory, MemoryKind } from '@tippi/protocol';

const SHARED = 'shared';
/** The most the engine returns at once. */
const PAGE = 200;
const ALL = 'all';
const KIND_LABELS: Record<MemoryKind, string> = {
  fact: 'Facts',
  preference: 'Preferences',
  person: 'People',
  business: 'Business',
};
const KIND_OPTIONS = (Object.keys(KIND_LABELS) as MemoryKind[]).map((kind) => ({ label: KIND_LABELS[kind], value: kind }));
/** Preferences are about the user in every project; the rest belong to the project they came from. */
type Group = 'about' | 'projects' | 'people';
const GROUP_LABELS: Record<Group, string> = { about: 'About you', projects: 'Projects', people: 'People' };
const GROUP_OPTIONS = (Object.keys(GROUP_LABELS) as Group[]).map((group) => ({ label: GROUP_LABELS[group], value: group }));
const groupOf = (kind: MemoryKind): Group => (kind === 'preference' ? 'about' : kind === 'person' ? 'people' : 'projects');

const tippi = useTippi();
const toast = useToast();
const { agents, refresh: refreshAgents } = useAgents();
const { projects, find: findProject, refresh: refreshProjects } = useProjects();
const lastProject = useLastProject();

const memories = ref<Memory[]>([]);
const query = ref('');
const group = ref<Group | typeof ALL>(ALL);
const loading = ref(false);

const shown = computed(() =>
  memories.value
    .filter((memory) => group.value === ALL || groupOf(memory.kind) === group.value)
    .map((memory) => ({
      memory,
      agent: agents.value.find((agent) => agent.id === memory.agentId),
      project: findProject(memory.projectId ?? undefined),
    })),
);
const count = computed(() => {
  const total = memories.value.length;
  if (total === PAGE) return `The latest ${PAGE} memories`;
  return `${total} ${total === 1 ? 'memory' : 'memories'}`;
});
const ownerItems = computed(() => [
  { label: 'Shared with every agent', value: SHARED },
  ...agents.value.map((agent) => ({ label: `Only ${agent.name}`, value: agent.id })),
]);
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

async function load() {
  loading.value = true;
  try {
    memories.value = await tippi.memories.list({ q: query.value.trim() || undefined, limit: PAGE });
  } catch (error) {
    toast.add({ title: 'Could not load memories', description: errorMessage(error), color: 'error' });
  } finally {
    loading.value = false;
  }
}

let searchTimer: ReturnType<typeof setTimeout> | undefined;
watch(query, () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(load, 250);
});
onMounted(() => Promise.all([refreshAgents(), refreshProjects(), load()]));
const projectItems = computed(() =>
  projects.value.filter((project) => project.archivedAt === null).map((project) => ({ label: project.name, value: project.id })),
);

const editorOpen = ref(false);
const editing = ref<Memory>();
const form = reactive({ owner: SHARED, kind: 'fact' as MemoryKind, subject: '', content: '', projectId: '' });

function openEditor(memory?: Memory) {
  editing.value = memory;
  form.owner = memory?.agentId ?? SHARED;
  form.kind = memory?.kind ?? 'fact';
  form.subject = memory?.subject ?? '';
  form.content = memory?.content ?? '';
  form.projectId = memory?.projectId ?? startingProject(projects.value, lastProject.value)?.id ?? '';
  editorOpen.value = true;
}

async function save() {
  const change = {
    agentId: form.owner === SHARED ? null : form.owner,
    kind: form.kind,
    subject: form.subject.trim() || null,
    content: form.content.trim(),
    projectId: form.kind === 'preference' ? null : form.projectId || undefined,
  };
  try {
    if (editing.value) await tippi.memories.update(editing.value.id, change);
    else await tippi.memories.add(change);
    editorOpen.value = false;
    await load();
  } catch (error) {
    toast.add({ title: 'Could not save', description: errorMessage(error), color: 'error' });
  }
}

const deleting = ref<Memory>();
const clearing = ref(false);

const rowActions = (memory: Memory): DropdownMenuItem[] => [
  { label: 'Edit', icon: 'i-tabler-pencil', onSelect: () => openEditor(memory) },
  { label: 'Delete', icon: 'i-tabler-trash', color: 'error', onSelect: () => (deleting.value = memory) },
];

async function remove(memory: Memory) {
  try {
    await tippi.memories.delete(memory.id);
    deleting.value = undefined;
    await load();
  } catch (error) {
    toast.add({ title: 'Could not delete', description: errorMessage(error), color: 'error' });
  }
}

/** Deletes every memory, searched or not. There is no bulk call, so a page at a time. */
async function clearAll() {
  try {
    for (let page = await tippi.memories.list({ limit: PAGE }); page.length; page = await tippi.memories.list({ limit: PAGE })) {
      for (const memory of page) await tippi.memories.delete(memory.id);
    }
    clearing.value = false;
  } catch (error) {
    toast.add({ title: 'Could not clear all memory', description: errorMessage(error), color: 'error' });
  } finally {
    await load();
  }
}
</script>

<template>
  <SettingsPage title="Memory" description="See, edit and delete what your agents know.">
    <SettingsSection title="How memory works" soon>
      <SettingsRow label="Let agents remember" description="Facts about you, your projects and your people, kept across chats.">
        <USwitch :model-value="true" aria-label="Let agents remember" />
      </SettingsRow>
      <SettingsRow label="Share memory between agents" description="Off means each agent only knows what it learned itself.">
        <USwitch :model-value="true" aria-label="Share memory between agents" />
      </SettingsRow>
      <SettingsRow label="Ask before saving something new">
        <USwitch :model-value="false" aria-label="Ask before saving something new" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection
      title="What agents remember"
      :description="`${count}. Stored on ${thisComputer}.`"
    >
      <template #action>
        <UButton label="Add memory" icon="i-tabler-plus" color="neutral" variant="soft" @click="openEditor()" />
      </template>
      <template #toolbar>
        <SegmentedControl v-model="group" :options="[{ label: 'All', value: ALL }, ...GROUP_OPTIONS]" label="Show" />
        <span class="flex-1" />
        <UInput
          v-model="query"
          type="search"
          icon="i-tabler-search"
          placeholder="Search memories"
          aria-label="Search memories"
          :loading="loading"
          class="w-55 max-md:w-full"
        />
      </template>
      <p class="sr-only" aria-live="polite">{{ loading ? 'Searching' : `${shown.length} memories` }}</p>
      <SettingsRow
        v-if="!loading && shown.length === 0"
        :label="query ? 'Nothing matches that search.' : 'Nothing remembered yet.'"
        :description="query ? undefined : 'Agents save facts as you chat, or add one yourself.'"
      />
      <SettingsRow v-for="{ memory, agent, project } in shown" :key="memory.id" :label="memory.content">
        <template #label>
          <span class="block truncate select-text" :title="memory.content">{{ memory.content }}</span>
        </template>
        <UBadge :label="project ? `${GROUP_LABELS[groupOf(memory.kind)]} · ${project.name}` : GROUP_LABELS[groupOf(memory.kind)]" variant="outline" class="max-w-40 truncate" />
        <span class="flex w-26 items-center gap-1.5 text-[12px] text-(--text-3)">
          <AgentAvatar v-if="agent" :agent="agent" class="size-4.5" />
          <span class="truncate">{{ agent?.name ?? 'Shared' }} · {{ day(memory.updatedAt) }}</span>
        </span>
        <UDropdownMenu :items="rowActions(memory)" :content="{ align: 'end' }">
          <UButton icon="i-tabler-dots" color="neutral" variant="ghost" square class="size-6.5" aria-label="Edit or delete" />
        </UDropdownMenu>
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Reset">
      <SettingsRow label="Clear all memory" description="Agents forget everything. This cannot be undone.">
        <UButton label="Clear memory" color="error" variant="ghost" @click="clearing = true" />
      </SettingsRow>
    </SettingsSection>

    <UModal v-model:open="editorOpen" :title="editing ? 'Edit memory' : 'Add memory'">
      <template #body>
        <form id="memory-form" class="flex flex-col gap-4" @submit.prevent="save">
          <UFormField label="What to remember" required>
            <UTextarea v-model="form.content" :rows="3" :maxlength="2000" autoresize class="w-full" />
          </UFormField>
          <UFormField label="About" hint="Optional: a person, company or topic">
            <UInput v-model="form.subject" :maxlength="120" class="w-full" />
          </UFormField>
          <div class="grid gap-4 sm:grid-cols-2">
            <UFormField label="Kind">
              <USelect v-model="form.kind" :items="KIND_OPTIONS" class="w-full" />
            </UFormField>
            <UFormField label="Who can see it">
              <USelect v-model="form.owner" :items="ownerItems" class="w-full" />
            </UFormField>
          </div>
          <UFormField v-if="form.kind !== 'preference'" label="Project" hint="Preferences are about you, in every project">
            <USelect v-model="form.projectId" :items="projectItems" class="w-full" />
          </UFormField>
        </form>
      </template>
      <template #footer>
        <UButton label="Cancel" color="neutral" variant="ghost" @click="editorOpen = false" />
        <UButton label="Save" type="submit" form="memory-form" :disabled="!form.content.trim()" />
      </template>
    </UModal>

    <UModal
      :open="deleting !== undefined"
      title="Delete this memory?"
      description="Agents will no longer know it. This can't be undone."
      @update:open="(open: boolean) => { if (!open) deleting = undefined; }"
    >
      <template #footer>
        <UButton label="Cancel" color="neutral" variant="ghost" @click="deleting = undefined" />
        <UButton label="Delete" color="error" @click="deleting && remove(deleting)" />
      </template>
    </UModal>

    <UModal
      v-model:open="clearing"
      title="Clear all memory?"
      description="Every agent forgets everything it remembers. This can't be undone."
    >
      <template #footer>
        <UButton label="Cancel" color="neutral" variant="ghost" @click="clearing = false" />
        <UButton label="Clear memory" color="error" @click="clearAll" />
      </template>
    </UModal>
  </SettingsPage>
</template>
