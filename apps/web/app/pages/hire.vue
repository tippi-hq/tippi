<script setup lang="ts">
import type { ModelChoice, RoleSummary } from '@tippi/protocol';

const tippi = useTippi();
const toast = useToast();
const { refresh } = useAgents();
const { open: openTab } = useChatTabs();
const { options, refresh: loadModels } = useModelChoices();
const { projects } = useProjects();
const lastProject = useLastProject();

const roles = ref<RoleSummary[]>([]);
/** The picked role's id as the picker's one-item list; empty when starting from scratch. */
const picked = ref<string[]>([]);
const scratch = ref(false);
const hiring = ref(false);
const form = reactive({ name: '', jobDescription: '', models: [] as ModelChoice[] });

const role = computed(() => roles.value.find((each) => each.id === picked.value[0]));
const name = computed(() => form.name.trim());
const ready = computed(() => name.value !== '' && form.jobDescription.trim() !== '' && form.models.length > 0);

// A role fills in the name and personality, for the user to make their own.
watch(role, (next) => {
  if (!next) return;
  scratch.value = false;
  form.name = next.agentName;
  form.jobDescription = next.jobDescription;
});

function startFromScratch() {
  picked.value = [];
  scratch.value = true;
  form.name = '';
  form.jobDescription = '';
}

function backToRoles() {
  picked.value = [];
  scratch.value = false;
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
      // Hired from a project, the agent starts out switched on there, with its first chat.
      projectId: startingProject(projects.value, lastProject.value)?.id,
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
      <TopBar v-if="onPhone" title="Hire an agent" back="/settings/agents">
        <template #right>
          <UButton v-if="!role && !scratch" label="From scratch" color="neutral" variant="ghost" @click="startFromScratch" />
        </template>
      </TopBar>
      <UDashboardNavbar v-else title="Hire an agent">
        <template #right>
          <UButton
            v-if="!role && !scratch"
            label="Start from scratch"
            icon="i-tabler-pencil"
            color="neutral"
            variant="ghost"
            @click="startFromScratch"
          />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="tp-stagger mx-auto flex w-full max-w-220 flex-col gap-6 max-md:p-0">
        <UAlert
          v-if="options.length === 0"
          color="warning"
          variant="subtle"
          title="Set up a model first"
          description="Agents need a model to think with."
          :actions="[{ label: 'Set up models', to: '/settings/models' }]"
        />

        <!-- Picking a role, or starting from scratch, swaps the roles for the form. -->
        <UForm v-if="role || scratch" :state="form" class="mx-auto flex w-full max-w-110 flex-col gap-4" @submit="hire">
          <div class="flex items-center gap-3">
            <UButton icon="i-tabler-arrow-left" color="neutral" variant="ghost" square aria-label="Back to roles" @click="backToRoles" />
            <RoleAvatar v-if="role" :svg="role.avatar" class="size-10" />
            <div class="min-w-0">
              <p class="truncate text-[13px] leading-[18px] font-medium text-(--strong)">{{ role?.name ?? 'From scratch' }}</p>
              <p class="truncate text-[12px] leading-[17px] text-(--text-3)">
                {{ role?.summary ?? 'Describe the agent yourself.' }}
              </p>
            </div>
          </div>
          <UFormField label="Name" required>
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
        <RolePicker v-else v-model:picked="picked" :roles="roles" />
      </div>
    </template>
  </UDashboardPanel>
</template>
