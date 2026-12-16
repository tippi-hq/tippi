<script setup lang="ts">
import { choiceValue } from '~/composables/useModelChoices';

const LAST_USED = 'last';

const { agents, refresh } = useAgents();
const { roleOf, load: loadRoles } = useRoles();
const { options, refresh: loadModels } = useModelChoices();
const { newChatAgent } = usePreferences();

const rows = computed(() =>
  agents.value.map((agent) => {
    const primary = agent.models[0];
    const model = primary && options.value.find((option) => option.value === choiceValue(primary));
    return { agent, role: roleOf(agent)?.name ?? 'Your own role', model: model?.label ?? primary?.modelId ?? 'No model' };
  }),
);
const newChatChoices = computed(() => [
  { label: 'The one used last', value: LAST_USED },
  ...agents.value.filter((agent) => agent.status === 'active').map((agent) => ({ label: agent.name, value: agent.id })),
]);

onMounted(() => Promise.all([refresh(), loadRoles(), loadModels()]));
</script>

<template>
  <SettingsPage title="Agents" description="Everyone you have hired, and how new agents start.">
    <template #actions>
      <UButton label="Add Agent" icon="i-tabler-plus" to="/hire" />
    </template>

    <SettingsSection
      title="Your agents"
      :description="agents.length ? `${agents.length} hired. Click one to change its settings.` : undefined"
    >
      <SettingsRow v-if="agents.length === 0" label="No agents yet" description="Hire one to start a chat." />
      <NuxtLink
        v-for="{ agent, role, model } in rows"
        :key="agent.id"
        :to="`/settings/agents/${agent.id}`"
        class="tp-c tp-r flex min-h-12.5 items-center gap-3 px-3.5 py-2.5"
      >
        <AgentAvatar :agent="agent" class="size-8" />
        <span class="flex min-w-0 flex-1 flex-col gap-px">
          <span class="truncate text-[13px] leading-[18px] font-medium text-(--strong)">{{ agent.name }}</span>
          <span class="truncate text-[12px] leading-[17px] text-(--text-3)">{{ role }}</span>
        </span>
        <span class="truncate text-[12.5px] text-(--text-2)">{{ model }}</span>
        <span class="flex w-29 shrink-0 justify-end"><AgentStatus :agent="agent" /></span>
        <UIcon name="i-tabler-chevron-right" class="size-3.5 shrink-0 text-(--icon)" />
      </NuxtLink>
    </SettingsSection>

    <SettingsSection title="Defaults">
      <SettingsRow label="Agent for new chats" description="Who answers when you start a chat without picking.">
        <USelect v-model="newChatAgent" :items="newChatChoices" aria-label="Agent for new chats" class="w-37" />
      </SettingsRow>
      <SettingsRow
        label="Start new agents in shadow mode"
        description="For the first week they report what they would do, without doing it."
        soon
      >
        <USwitch :model-value="true" aria-label="Start new agents in shadow mode" />
      </SettingsRow>
      <SettingsRow label="Let agents ask each other for help" soon>
        <USwitch :model-value="true" aria-label="Let agents ask each other for help" />
      </SettingsRow>
    </SettingsSection>
  </SettingsPage>
</template>
