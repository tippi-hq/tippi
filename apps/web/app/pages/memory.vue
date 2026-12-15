<script setup lang="ts">
import type { Memory, MemoryKind } from '@dotkin/protocol';

const ALL = 'all';
const SHARED = 'shared';
const kinds: MemoryKind[] = ['fact', 'preference', 'person', 'business'];

const route = useRoute();
const dotkin = useDotkin();
const toast = useToast();
const { agents, refresh: refreshAgents } = useAgents();

const filterAgent = ref(typeof route.query.agent === 'string' ? route.query.agent : ALL);
const query = ref('');
const memories = ref<Memory[]>([]);
const loading = ref(false);

const filterItems = computed(() => [
  { label: 'All agents', value: ALL },
  ...agents.value.map((agent) => ({ label: agent.name, value: agent.id })),
]);
const ownerItems = computed(() => [
  { label: 'Shared with every agent', value: SHARED },
  ...agents.value.map((agent) => ({ label: `Only ${agent.name}`, value: agent.id })),
]);
const ownerLabel = (agentId: string | null) =>
  agentId === null
    ? 'Shared'
    : (agents.value.find((agent) => agent.id === agentId)?.name ?? 'Former agent');
const summary = (memory: Memory) => memory.subject ?? memory.content.slice(0, 40);

async function load() {
  loading.value = true;
  try {
    memories.value = await dotkin.memories.list({
      agentId: filterAgent.value === ALL ? undefined : filterAgent.value,
      q: query.value.trim() || undefined,
    });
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
watch(filterAgent, load);
onMounted(async () => {
  await refreshAgents();
  await load();
});

const editorOpen = ref(false);
const editing = ref<Memory>();
const form = reactive({ owner: SHARED, kind: 'fact' as MemoryKind, subject: '', content: '' });

function openEditor(memory?: Memory) {
  editing.value = memory;
  form.owner = memory ? (memory.agentId ?? SHARED) : filterAgent.value === ALL ? SHARED : filterAgent.value;
  form.kind = memory?.kind ?? 'fact';
  form.subject = memory?.subject ?? '';
  form.content = memory?.content ?? '';
  editorOpen.value = true;
}

async function save() {
  const change = {
    agentId: form.owner === SHARED ? null : form.owner,
    kind: form.kind,
    subject: form.subject.trim() || null,
    content: form.content.trim(),
  };
  try {
    if (editing.value) await dotkin.memories.update(editing.value.id, change);
    else await dotkin.memories.add(change);
    editorOpen.value = false;
    toast.add({ title: 'Memory saved', color: 'success' });
    await load();
  } catch (error) {
    toast.add({ title: 'Could not save', description: errorMessage(error), color: 'error' });
  }
}

const deleting = ref<Memory>();

async function confirmDelete() {
  const memory = deleting.value;
  if (!memory) return;
  try {
    await dotkin.memories.delete(memory.id);
    deleting.value = undefined;
    toast.add({ title: 'Memory deleted', color: 'success' });
    await load();
  } catch (error) {
    toast.add({ title: 'Could not delete', description: errorMessage(error), color: 'error' });
  }
}
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="Memory">
        <template #right>
          <UButton label="Add memory" icon="i-lucide-plus" @click="openEditor()" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="mx-auto flex w-full max-w-3xl flex-col gap-4">
        <p class="text-sm text-muted">
          What your agents remember about you, your business and your people. Each agent sees its
          own memories and shared ones.
        </p>

        <div class="flex flex-col gap-2 sm:flex-row">
          <UInput
            v-model="query"
            type="search"
            icon="i-lucide-search"
            placeholder="Search by words or meaning"
            aria-label="Search memories"
            :loading="loading"
            class="flex-1"
          />
          <USelect
            v-model="filterAgent"
            :items="filterItems"
            aria-label="Show memories of"
            class="sm:w-56"
          />
        </div>

        <p class="sr-only" aria-live="polite">
          {{ loading ? 'Searching' : `${memories.length} memories` }}
        </p>
        <p v-if="!loading && memories.length === 0" class="text-muted">
          {{ query ? 'Nothing matches that search.' : 'Nothing remembered yet. Agents save facts as you chat.' }}
        </p>

        <ul class="flex flex-col gap-2">
          <li v-for="memory in memories" :key="memory.id">
            <UCard>
              <div class="flex items-start gap-3">
                <div class="flex min-w-0 flex-1 flex-col gap-1">
                  <p v-if="memory.subject" class="font-medium">{{ memory.subject }}</p>
                  <p class="whitespace-pre-wrap break-words">{{ memory.content }}</p>
                  <div class="flex flex-wrap items-center gap-2 text-sm text-muted">
                    <UBadge :label="memory.kind" color="neutral" variant="subtle" />
                    <UBadge
                      :label="ownerLabel(memory.agentId)"
                      :color="memory.agentId === null ? 'info' : 'neutral'"
                      variant="outline"
                    />
                    <span>
                      {{ memory.source.userEdited ? 'Edited by you' : 'Saved by an agent' }} ·
                      {{ new Date(memory.updatedAt).toLocaleDateString() }}
                    </span>
                  </div>
                </div>
                <UButton
                  icon="i-lucide-pencil"
                  color="neutral"
                  variant="ghost"
                  :aria-label="`Edit memory: ${summary(memory)}`"
                  @click="openEditor(memory)"
                />
                <UButton
                  icon="i-lucide-trash-2"
                  color="error"
                  variant="ghost"
                  :aria-label="`Delete memory: ${summary(memory)}`"
                  @click="deleting = memory"
                />
              </div>
            </UCard>
          </li>
        </ul>
      </div>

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
                <USelect v-model="form.kind" :items="kinds" class="w-full" />
              </UFormField>
              <UFormField label="Who can see it">
                <USelect v-model="form.owner" :items="ownerItems" class="w-full" />
              </UFormField>
            </div>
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
          <UButton label="Delete" color="error" @click="confirmDelete" />
        </template>
      </UModal>
    </template>
  </UDashboardPanel>
</template>
