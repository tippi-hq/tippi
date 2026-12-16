<script setup lang="ts">
import type { ModelChoice, RoleSummary } from '@tippi/protocol';

const tippi = useTippi();
const toast = useToast();
const { refresh } = useAgents();
const { open: openTab } = useChatTabs();
const { options, refresh: loadModels } = useModelChoices();

const roles = ref<RoleSummary[]>([]);
/** The picked role's id as the picker's one-item list; empty when starting from scratch. */
const picked = ref<string[]>([]);
const names = ref<Record<string, string>>({});
const scratch = ref(false);
const hiring = ref(false);
const form = reactive({ name: '', jobDescription: '', models: [] as ModelChoice[] });

const role = computed(() => roles.value.find((each) => each.id === picked.value[0]));
const name = computed(() => (role.value ? (names.value[role.value.id] ?? role.value.agentName) : form.name).trim());
const ready = computed(() => name.value !== '' && form.jobDescription.trim() !== '' && form.models.length > 0);

// A role fills in the personality, for the user to make their own.
watch(role, (next) => {
  if (!next) return;
  scratch.value = false;
  form.jobDescription = next.jobDescription;
});

function startFromScratch() {
  picked.value = [];
  scratch.value = true;
  form.name = '';
  form.jobDescription = '';
}

async function hire() {
  if (!ready.value) return;
  hiring.value = true;
  try {
    const { session } = await tippi.agents.hire({
      roleId: role.value?.id,
      name: name.value,
      jobDescription: form.jobDescription.trim(),
      models: form.models,
    });
    await refresh();
    openTab(session.id);
    await navigateTo(`/chat/${session.id}`);
  } catch (error) {
    toast.add({ title: 'Could not hire', description: errorMessage(error), color: 'error' });
  } finally {
    hiring.value = false;
  }
}

onMounted(async () => {
  [roles.value] = await Promise.all([tippi.roles.list(), loadModels()]);
  const first = options.value[0];
  const primary = first && choiceFrom(first.value);
  if (primary) form.models = [primary];
});
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="Hire an agent">
        <template #right>
          <UButton label="Start from scratch" icon="i-tabler-pencil" color="neutral" variant="ghost" @click="startFromScratch" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="tp-stagger mx-auto flex w-full max-w-220 flex-col gap-6">
        <UAlert
          v-if="options.length === 0"
          color="warning"
          variant="subtle"
          title="Set up a model first"
          description="Agents need a model to think with."
          :actions="[{ label: 'Set up models', to: '/settings/models' }]"
        />

        <RolePicker v-model:picked="picked" v-model:names="names" :roles="roles" single />

        <UForm v-if="role || scratch" :state="form" class="flex max-w-110 flex-col gap-4" @submit="hire">
          <UFormField v-if="scratch" label="Name" required>
            <UInput v-model="form.name" maxlength="80" class="w-full" />
          </UFormField>
          <UFormField
            label="Personality"
            help="Who it is, what it owns and how it works. It follows this in every chat."
            required
          >
            <UTextarea v-model="form.jobDescription" :rows="8" autoresize class="w-full" />
          </UFormField>
          <ModelChainPicker v-model="form.models" :options="options" />
          <div>
            <UButton type="submit" :label="name ? `Hire ${name}` : 'Hire'" size="md" :loading="hiring" :disabled="!ready" />
          </div>
        </UForm>
      </div>
    </template>
  </UDashboardPanel>
</template>
