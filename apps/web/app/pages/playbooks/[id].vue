<script setup lang="ts">
import type { Playbook, PlaybookTrigger } from '@dotkin/protocol';

const route = useRoute();
const playbookId = computed(() => String(route.params.id));
const dotkin = useDotkin();
const toast = useToast();
const { agents, refresh: refreshAgents } = useAgents();

const playbook = ref<Playbook>();
const edit = reactive({
  title: '',
  document: '',
  enabled: false,
  triggers: [] as PlaybookTrigger[],
});
const confirmDelete = ref(false);
const history = ref<{ load(): Promise<void> }>();

const agentName = computed(
  () => agents.value.find((agent) => agent.id === playbook.value?.agentId)?.name ?? 'Former agent',
);
const dirty = computed(() => {
  const saved = playbook.value;
  return (
    !!saved &&
    (edit.title !== saved.title ||
      edit.document !== saved.document ||
      edit.enabled !== saved.enabled ||
      JSON.stringify(edit.triggers) !== JSON.stringify(saved.triggers))
  );
});

function show(saved: Playbook) {
  playbook.value = saved;
  edit.title = saved.title;
  edit.document = saved.document;
  edit.enabled = saved.enabled;
  edit.triggers = structuredClone(saved.triggers);
}

async function load() {
  try {
    show(await dotkin.playbooks.get(playbookId.value));
  } catch (error) {
    toast.add({ title: 'Could not load it', description: errorMessage(error), color: 'error' });
  }
}

async function save(): Promise<boolean> {
  try {
    show(
      await dotkin.playbooks.update(playbookId.value, {
        title: edit.title.trim(),
        document: edit.document,
        enabled: edit.enabled,
        triggers: edit.triggers,
      }),
    );
    toast.add({ title: 'Saved', color: 'success' });
    return true;
  } catch (error) {
    toast.add({ title: 'Could not save', description: errorMessage(error), color: 'error' });
    return false;
  }
}

/** Runs the saved version, saving first if there are changes. */
async function runNow() {
  if (dirty.value && !(await save())) return;
  try {
    await dotkin.playbooks.run(playbookId.value);
    await history.value?.load();
    toast.add({ title: 'Running', color: 'success' });
  } catch (error) {
    toast.add({ title: 'Could not run it', description: errorMessage(error), color: 'error' });
  }
}

async function remove() {
  try {
    await dotkin.playbooks.remove(playbookId.value);
    await navigateTo('/playbooks');
  } catch (error) {
    toast.add({ title: 'Could not delete it', description: errorMessage(error), color: 'error' });
  }
}

watch(playbookId, load);
onMounted(async () => {
  await Promise.all([refreshAgents(), load()]);
});
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar :title="playbook?.title ?? 'Playbook'">
        <template #right>
          <UButton
            label="Run now"
            icon="i-lucide-play"
            color="neutral"
            variant="outline"
            :disabled="!playbook"
            @click="runNow"
          />
          <UButton label="Save" icon="i-lucide-save" :disabled="!dirty || !edit.title.trim()" @click="save" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div v-if="playbook" class="mx-auto flex w-full max-w-3xl flex-col gap-8">
        <section class="flex flex-col gap-4">
          <div class="flex flex-wrap items-center gap-3 text-sm text-muted">
            <span>Followed by {{ agentName }}</span>
            <USwitch v-model="edit.enabled" label="Triggers on" />
            <span v-if="playbook.nextRunAt">
              Next run {{ new Date(playbook.nextRunAt).toLocaleString() }}
            </span>
          </div>
          <UFormField label="Name">
            <UInput v-model="edit.title" :maxlength="200" class="w-full" />
          </UFormField>
          <UFormField
            label="Playbook"
            help="Plain English. Number the steps (1. 2. 3.). Start a step with “Checkpoint:” to approve the run before it goes on. Everything else is context every step sees."
          >
            <UTextarea
              v-model="edit.document"
              :rows="14"
              :maxlength="50000"
              autoresize
              class="w-full font-mono text-sm"
            />
          </UFormField>
          <div class="flex flex-col gap-1 text-sm">
            <p class="text-muted">Steps in the saved version</p>
            <p v-if="playbook.steps.length === 0" class="text-warning">
              No steps yet: write them as a numbered list.
            </p>
            <ol class="flex list-decimal flex-col gap-1 ps-5">
              <li v-for="(step, index) in playbook.steps" :key="index">
                <UBadge
                  v-if="step.checkpoint"
                  label="Checkpoint"
                  color="warning"
                  variant="subtle"
                  class="me-1"
                />
                <span class="whitespace-pre-wrap">{{ step.text }}</span>
              </li>
            </ol>
          </div>
        </section>

        <section class="flex flex-col gap-3">
          <h2 class="font-medium">Triggers</h2>
          <PlaybookTriggers v-model="edit.triggers" />
        </section>

        <section class="flex flex-col gap-3">
          <h2 class="font-medium">Runs</h2>
          <PlaybookRuns ref="history" :playbook-id="playbook.id" />
        </section>

        <div>
          <UButton label="Delete playbook" color="error" variant="ghost" @click="confirmDelete = true" />
        </div>
      </div>

      <UModal
        v-model:open="confirmDelete"
        title="Delete this playbook?"
        description="Its schedules stop. Past runs stay in the task history."
      >
        <template #footer>
          <UButton label="Cancel" color="neutral" variant="ghost" @click="confirmDelete = false" />
          <UButton label="Delete" color="error" @click="remove" />
        </template>
      </UModal>
    </template>
  </UDashboardPanel>
</template>
