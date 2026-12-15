<script setup lang="ts">
import type { ModelChoice, RoleSummary } from '@dotkin/protocol';

const dotkin = useDotkin();
const toast = useToast();
const { refresh } = useAgents();
const { options, refresh: loadModels } = useModelChoices();

const roles = ref<RoleSummary[]>([]);
const chosen = ref<RoleSummary | 'scratch' | undefined>();
const hiring = ref(false);
const form = reactive({ name: '', jobDescription: '', models: [] as ModelChoice[] });

const leads = computed(() => roles.value.filter((role) => role.lead));
const others = computed(() => roles.value.filter((role) => !role.lead));
const ready = computed(
  () => form.name.trim() !== '' && form.jobDescription.trim() !== '' && form.models.length > 0,
);

/** A template fills in the name and personality, for the user to make their own. */
function choose(role: RoleSummary | 'scratch') {
  chosen.value = role;
  form.name = role === 'scratch' ? '' : role.name;
  form.jobDescription = role === 'scratch' ? '' : role.jobDescription;
}

async function hire() {
  if (!chosen.value || !ready.value) return;
  hiring.value = true;
  try {
    const { session } = await dotkin.agents.hire({
      roleId: chosen.value === 'scratch' ? undefined : chosen.value.id,
      name: form.name.trim(),
      jobDescription: form.jobDescription.trim(),
      models: form.models,
    });
    await refresh();
    await navigateTo(`/chat/${session.id}`);
  } catch (error) {
    toast.add({ title: 'Could not hire', description: errorMessage(error), color: 'error' });
  } finally {
    hiring.value = false;
  }
}

onMounted(async () => {
  [roles.value] = await Promise.all([dotkin.roles.list(), loadModels()]);
  const first = options.value[0];
  const primary = first && choiceFrom(first.value);
  if (primary) form.models = [primary];
});
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="Hire an agent" />
    </template>

    <template #body>
      <div class="mx-auto flex w-full max-w-3xl flex-col gap-6">
        <UAlert
          v-if="options.length === 0"
          color="warning"
          variant="subtle"
          title="Set up a model first"
          description="Agents need a model to think with."
          :actions="[{ label: 'Set up models', to: '/setup' }]"
        />

        <div class="grid gap-3 sm:grid-cols-2">
          <UCard
            v-for="role in [...leads, ...others]"
            :key="role.id"
            as="button"
            class="cursor-pointer text-left transition hover:ring-primary"
            :class="chosen !== 'scratch' && chosen?.id === role.id ? 'ring-2 ring-primary' : ''"
            @click="choose(role)"
          >
            <div class="flex items-start gap-3">
              <UIcon :name="`i-lucide-${role.icon}`" class="mt-0.5 size-5 text-primary" />
              <div>
                <p class="font-medium">{{ role.name }}</p>
                <p class="text-sm text-muted">{{ role.summary }}</p>
              </div>
            </div>
          </UCard>
          <UCard
            as="button"
            class="cursor-pointer text-left"
            :class="chosen === 'scratch' ? 'ring-2 ring-primary' : ''"
            @click="choose('scratch')"
          >
            <div class="flex items-start gap-3">
              <UIcon name="i-lucide-user" class="mt-0.5 size-5 text-muted" />
              <div>
                <p class="font-medium">Start from scratch</p>
                <p class="text-sm text-muted">Write its personality in your own words.</p>
              </div>
            </div>
          </UCard>
        </div>

        <UForm v-if="chosen" :state="form" class="flex flex-col gap-4" @submit="hire">
          <UFormField label="Name">
            <UInput v-model="form.name" class="w-full" />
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
            <UButton type="submit" label="Hire" :loading="hiring" :disabled="!ready" />
          </div>
        </UForm>
      </div>
    </template>
  </UDashboardPanel>
</template>
