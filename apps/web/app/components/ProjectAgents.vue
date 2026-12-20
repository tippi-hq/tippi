<script setup lang="ts">
import type { Memory, Project } from '@tippi/protocol';

/** Which of the app's agents work in this project, and what each remembers here. */
const props = defineProps<{ project: Project }>();
const tippi = useTippi();
const { upsert } = useProjects();
const { agents, refresh } = useAgents();
const { attempt } = useProjectActions();
const memories = ref<Memory[]>([]);

const hired = computed(() => agents.value.filter((agent) => agent.status !== 'fired'));
const remembered = (agentId: string) => memories.value.filter((memory) => memory.agentId === agentId).length;

async function setOn(agentId: string, on: boolean) {
  const agentIds = toggled(props.project.agentIds, agentId, on);
  const saved = await attempt('Could not change the agents', () => tippi.projects.update(props.project.id, { agentIds }));
  if (saved) upsert(saved);
}

onMounted(() =>
  attempt('Could not load agents', async () => {
    await refresh();
    memories.value = await tippi.memories.list({ projectId: props.project.id, limit: 200 });
  }),
);
</script>

<template>
  <div class="flex flex-col gap-3">
    <SettingsSection title="Your agents" description="Agents are hired once for the app. Switch on the ones this project uses.">
      <template #action>
        <UButton label="Manage agents" color="neutral" variant="ghost" size="xs" to="/settings/agents" />
      </template>
      <SettingsRow
        v-for="agent in hired"
        :key="agent.id"
        :label="agent.name"
        :description="project.agentIds.includes(agent.id) ? `${count(remembered(agent.id), 'thing')} remembered here` : 'Off in this project'"
      >
        <template #leading>
          <AgentAvatar :agent="agent" class="size-7" />
        </template>
        <USwitch
          :model-value="project.agentIds.includes(agent.id)"
          :disabled="project.archivedAt !== null"
          :aria-label="`Use ${agent.name} in ${project.name}`"
          @update:model-value="(on: boolean) => setOn(agent.id, on)"
        />
      </SettingsRow>
    </SettingsSection>
    <p class="px-1 text-[12px] text-(--text-3)">
      Each agent keeps separate memory in every project. Switching one off here does not change it anywhere else.
    </p>
  </div>
</template>
