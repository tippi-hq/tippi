<script setup lang="ts">
import type { Playbook } from '@dotkin/protocol';

const TEMPLATE = [
  'What this playbook is for, and anything every step should know.',
  '',
  '1. The first step, in plain English',
  '2. Checkpoint: what you want to look at before the run goes on',
  '3. The next step',
  '',
].join('\n');

const dotkin = useDotkin();
const toast = useToast();
const { agents, refresh: refreshAgents } = useAgents();

const playbooks = ref<Playbook[]>([]);
const loading = ref(false);

const agentName = (agentId: string) =>
  agents.value.find((agent) => agent.id === agentId)?.name ?? 'Former agent';
const agentItems = computed(() =>
  agents.value
    .filter((agent) => agent.status !== 'fired')
    .map((agent) => ({ label: agent.name, value: agent.id })),
);

function when(playbook: Playbook): string {
  if (playbook.triggers.length === 0) return 'When you run it';
  const kinds = playbook.triggers.map((trigger) =>
    trigger.kind === 'schedule' ? 'On a schedule' : `On ${trigger.connector} ${trigger.event}`,
  );
  return [...new Set(kinds)].join(' · ');
}

async function load() {
  loading.value = true;
  try {
    playbooks.value = await dotkin.playbooks.list();
  } catch (error) {
    toast.add({ title: 'Could not load playbooks', description: errorMessage(error), color: 'error' });
  } finally {
    loading.value = false;
  }
}

onMounted(async () => {
  await refreshAgents();
  await load();
});

const creating = ref(false);
const form = reactive({ agentId: '', title: '' });

function openCreate() {
  form.agentId = agentItems.value[0]?.value ?? '';
  form.title = '';
  creating.value = true;
}

async function create() {
  try {
    const playbook = await dotkin.playbooks.create({
      agentId: form.agentId,
      title: form.title.trim(),
      document: TEMPLATE,
      triggers: [],
      enabled: false,
    });
    await navigateTo(`/playbooks/${playbook.id}`);
  } catch (error) {
    toast.add({ title: 'Could not create it', description: errorMessage(error), color: 'error' });
  }
}
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="Playbooks">
        <template #right>
          <UButton
            label="New playbook"
            icon="i-lucide-plus"
            :disabled="agentItems.length === 0"
            @click="openCreate"
          />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="mx-auto flex w-full max-w-3xl flex-col gap-4">
        <p class="text-sm text-muted">
          Recurring work your agents follow, written in plain English. Ask an agent in chat to set
          one up, or write it yourself.
        </p>
        <p class="sr-only" aria-live="polite">
          {{ loading ? 'Loading' : `${playbooks.length} ${playbooks.length === 1 ? 'playbook' : 'playbooks'}` }}
        </p>
        <p v-if="!loading && playbooks.length === 0" class="text-muted">
          No playbooks yet. Try telling an agent: “Every Monday at 9, summarise last week and email
          it to me.”
        </p>

        <ul class="flex flex-col gap-2">
          <li v-for="playbook in playbooks" :key="playbook.id">
            <ULink :to="`/playbooks/${playbook.id}`" class="block">
              <UCard class="hover:bg-elevated/50">
                <div class="flex flex-col gap-1">
                  <div class="flex items-center gap-2">
                    <p class="font-medium">{{ playbook.title }}</p>
                    <UBadge v-if="!playbook.enabled" label="Off" color="neutral" variant="subtle" />
                  </div>
                  <p class="text-sm text-muted">
                    {{ agentName(playbook.agentId) }} · {{ playbook.steps.length }} {{ playbook.steps.length === 1 ? 'step' : 'steps' }} ·
                    {{ when(playbook) }}
                    <template v-if="playbook.nextRunAt">
                      · Next {{ new Date(playbook.nextRunAt).toLocaleString() }}
                    </template>
                  </p>
                </div>
              </UCard>
            </ULink>
          </li>
        </ul>
      </div>

      <UModal v-model:open="creating" title="New playbook">
        <template #body>
          <form id="playbook-form" class="flex flex-col gap-4" @submit.prevent="create">
            <UFormField label="Name" required>
              <UInput v-model="form.title" :maxlength="200" class="w-full" />
            </UFormField>
            <UFormField label="Agent that follows it">
              <USelect v-model="form.agentId" :items="agentItems" class="w-full" />
            </UFormField>
          </form>
        </template>
        <template #footer>
          <UButton label="Cancel" color="neutral" variant="ghost" @click="creating = false" />
          <UButton
            label="Create"
            type="submit"
            form="playbook-form"
            :disabled="!form.title.trim() || !form.agentId"
          />
        </template>
      </UModal>
    </template>
  </UDashboardPanel>
</template>
