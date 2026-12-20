<script setup lang="ts">
import type { Connector, Project } from '@tippi/protocol';

/** The connector accounts this project can use. */
const props = defineProps<{ project: Project }>();
const tippi = useTippi();
const { upsert } = useProjects();
const { attempt } = useProjectActions();
const connectors = ref<Connector[]>([]);

async function setOn(connectorId: string, on: boolean) {
  const connectorIds = toggled(props.project.connectorIds, connectorId, on);
  const saved = await attempt('Could not change the connectors', () => tippi.projects.update(props.project.id, { connectorIds }));
  if (saved) upsert(saved);
}

onMounted(() =>
  attempt('Could not load connectors', async () => {
    connectors.value = await tippi.connectors.list();
  }),
);
</script>

<template>
  <div class="flex flex-col gap-3">
    <SettingsSection
      title="Accounts this project can use"
      description="Accounts are connected once for the app. Switch on the ones this project can use."
    >
      <template #action>
        <UButton label="Manage connectors" color="neutral" variant="ghost" size="xs" to="/connectors" />
      </template>
      <p v-if="connectors.length === 0" class="px-3.5 py-3 text-[12.5px] text-(--text-3)">Nothing is connected yet.</p>
      <SettingsRow v-for="connector in connectors" :key="connector.id" :label="accountName(connector)" :description="connector.detail">
        <template #leading>
          <BrandLogo :brand="connectorBrand(connector)" :name="connector.name" class="size-5 rounded-sm text-[10px]" />
        </template>
        <USwitch
          :model-value="project.connectorIds.includes(connector.id)"
          :disabled="project.archivedAt !== null"
          :aria-label="`Use ${accountName(connector)} in ${project.name}`"
          @update:model-value="(on: boolean) => setOn(connector.id, on)"
        />
      </SettingsRow>
    </SettingsSection>
    <p class="px-1 text-[12px] text-(--text-3)">
      With two accounts for one app switched on, the agent picks the one that fits, or you name one in chat. What each agent
      may do with an account is set once on the Connectors page and is the same in every project.
    </p>
  </div>
</template>
