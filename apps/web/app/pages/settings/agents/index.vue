<script setup lang="ts">
import type { TeamSettings } from '@tippi/protocol';
import { choiceValue } from '~/composables/useModelChoices';

const LAST_USED = 'last';

const { agents, refresh } = useAgents();
const { roleOf, load: loadRoles } = useRoles();
const { options, refresh: loadModels } = useModelChoices();
const { newChatAgent } = usePreferences();
const tippi = useTippi();
const toast = useToast();
const team = ref<TeamSettings>();

async function loadTeam() {
  team.value = await tippi.team.settings();
}

async function setAskEachOther(askEachOther: boolean) {
  team.value = { askEachOther };
  try {
    await tippi.team.setSettings(team.value);
  } catch (error) {
    toast.add({ title: 'Could not save that', description: errorMessage(error), color: 'error' });
    await loadTeam();
  }
}

const rows = computed(() =>
  agents.value.map((agent) => {
    const primary = agent.models[0];
    const model = primary && options.value.find((option) => option.value === choiceValue(primary));
    return { agent, role: roleOf(agent)?.name ?? 'Your own role', model: model ? `${model.group} · ${model.label}` : (primary?.modelId ?? 'The project’s model') };
  }),
);
const newChatChoices = computed(() => [
  { label: 'The one used last', value: LAST_USED },
  ...agents.value.filter((agent) => agent.status === 'active').map((agent) => ({ label: agent.name, value: agent.id })),
]);

onMounted(() => Promise.all([refresh(), loadRoles(), loadModels(), loadTeam()]));
</script>

<template>
  <SettingsPage title="Agents" description="Everyone you have hired, and how new agents start.">
    <template #actions>
      <UButton label="Add Agent" icon="i-tabler-plus" to="/hire" />
    </template>

    <SettingsSection
      title="Your agents"
      :description="agents.length ? `${agents.length} hired. Pick one to change its settings.` : undefined"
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
          <span class="truncate text-[12px] leading-[17px] text-(--text-3)">{{ role }}<span class="md:hidden"> · {{ model }}</span></span>
        </span>
        <span class="truncate text-[12.5px] text-(--text-2) max-md:hidden">{{ model }}</span>
        <span class="flex shrink-0 justify-end md:w-29"><AgentStatus :agent="agent" /></span>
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
      <SettingsRow
        label="Let agents ask each other for help"
        description="They can hand work to each other, and set up scheduled jobs for each other."
      >
        <USwitch
          :model-value="team?.askEachOther"
          :disabled="!team"
          aria-label="Let agents ask each other for help"
          @update:model-value="setAskEachOther"
        />
      </SettingsRow>
    </SettingsSection>
  </SettingsPage>
</template>
