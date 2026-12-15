<script setup lang="ts">
import type { ModelAlias, RoleSummary } from '@dotkin/protocol';

const dotkin = useDotkin();
const toast = useToast();
const { refresh } = useAgents();

const roles = ref<RoleSummary[]>([]);
const aliases = ref<ModelAlias[]>([]);
const chosen = ref<RoleSummary | 'scratch' | undefined>();
const hiring = ref(false);
const form = reactive({ name: '', jobDescription: '', model: 'smart', skipShadow: false });

const leads = computed(() => roles.value.filter((role) => role.lead));
const others = computed(() => roles.value.filter((role) => !role.lead));

function choose(role: RoleSummary | 'scratch') {
  chosen.value = role;
  form.name = role === 'scratch' ? '' : role.name;
  form.jobDescription = '';
}

async function hire() {
  if (!chosen.value) return;
  hiring.value = true;
  try {
    const role = chosen.value === 'scratch' ? undefined : chosen.value;
    const { session } = await dotkin.agents.hire({
      roleId: role?.id,
      name: form.name || undefined,
      jobDescription: role ? undefined : form.jobDescription,
      model: form.model,
      skipShadow: form.skipShadow,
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
  [roles.value, aliases.value] = await Promise.all([dotkin.roles.list(), dotkin.models.aliases()]);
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
          v-if="aliases.length === 0"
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
                <p class="text-sm text-muted">Describe the job in your own words.</p>
              </div>
            </div>
          </UCard>
        </div>

        <UForm v-if="chosen" :state="form" class="flex flex-col gap-4" @submit="hire">
          <UFormField label="Name">
            <UInput v-model="form.name" class="w-full" />
          </UFormField>
          <UFormField v-if="chosen === 'scratch'" label="Job description" required>
            <UTextarea v-model="form.jobDescription" :rows="6" autoresize class="w-full" />
          </UFormField>
          <UFormField label="Model" help="You can change which model each name points to in Models.">
            <USelect
              v-model="form.model"
              :items="aliases.map((alias) => alias.alias)"
              class="w-full"
            />
          </UFormField>
          <UCheckbox
            v-model="form.skipShadow"
            label="Skip the shadow week"
            description="By default a new agent spends its first week showing what it would do, without doing it."
          />
          <div>
            <UButton type="submit" label="Hire" :loading="hiring" :disabled="aliases.length === 0" />
          </div>
        </UForm>
      </div>
    </template>
  </UDashboardPanel>
</template>
