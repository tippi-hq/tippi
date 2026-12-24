<script setup lang="ts">
import type { Connector } from '@tippi/protocol';

const platform = platformWords();
/** A new project in four steps: name, agents, connectors, folders. Everything starts switched on. */
const emit = defineEmits<{ close: [] }>();
const tippi = useTippi();
const { projects, upsert } = useProjects();
const { agents, refresh: refreshAgents } = useAgents();
const { attempt } = useProjectActions();

const STEPS = ['Name the project', 'Pick agents', 'Pick connectors', 'Add folders'];
const step = ref(0);
const name = ref('');
const instructions = ref('');
const agentIds = ref<string[]>([]);
const connectors = ref<Connector[]>([]);
const connectorIds = ref<string[]>([]);
const folders = ref<string[]>([]);
const folder = ref('');
const creating = ref(false);

const active = computed(() => agents.value.filter((agent) => agent.status !== 'fired'));
const taken = computed(() => {
  const wanted = name.value.trim().toLowerCase();
  return projects.value.find((project) => project.name.toLowerCase() === wanted);
});
const canContinue = computed(() => step.value > 0 || (name.value.trim() !== '' && !taken.value));


function addFolder(path: string) {
  if (path && !folders.value.includes(path)) folders.value = [...folders.value, path];
  folder.value = '';
}
const pickFolder = usePickFolder();
async function chooseFolder() {
  const path = pickFolder && (await attempt('Could not open the folder picker', pickFolder));
  if (path) addFolder(path);
}

async function create() {
  creating.value = true;
  const made = await attempt('Could not create the project', () =>
    tippi.projects.create({
      name: name.value,
      instructions: instructions.value,
      agentIds: agentIds.value,
      connectorIds: connectorIds.value,
      folders: folders.value,
    }),
  );
  creating.value = false;
  if (!made) return;
  upsert(made);
  emit('close');
  await navigateTo(`/projects/${made.id}`);
}

onMounted(() =>
  attempt('Could not load agents and connectors', async () => {
    await refreshAgents();
    connectors.value = await tippi.connectors.list();
    agentIds.value = active.value.map((agent) => agent.id);
    connectorIds.value = connectors.value.map((connector) => connector.id);
  }),
);
</script>

<template>
  <UModal
    :open="true"
    :title="STEPS[step]"
    :description="`New project · step ${step + 1} of ${STEPS.length}`"
    :ui="{ content: 'max-w-120' }"
    @update:open="(open: boolean) => open || emit('close')"
  >
    <template #body>
      <form id="new-project" class="flex flex-col gap-3" @submit.prevent="step < 3 ? canContinue && step++ : create()">
        <template v-if="step === 0">
          <p class="text-[12.5px] text-(--text-2)">A project keeps one area of work separate: its own chats, files and memory.</p>
          <UFormField
            label="Name"
            :error="taken ? `You already have a project called ${taken.name}. Pick another name.` : undefined"
          >
            <UInput v-model="name" maxlength="60" placeholder="Website relaunch" class="w-full" />
          </UFormField>
          <UFormField
            label="Instructions (optional)"
            help="Every agent in this project follows these. You can change them any time, or ask an agent to."
          >
            <UTextarea v-model="instructions" :rows="4" autoresize maxlength="20000" class="w-full" />
          </UFormField>
        </template>

        <template v-else-if="step === 1">
          <p class="text-[12.5px] text-(--text-2)">All your agents start switched on. Switch off the ones this project does not need.</p>
          <ul class="divide-y divide-(--border) rounded-lg border border-(--border)">
            <li v-for="agent in active" :key="agent.id" class="flex h-11 items-center gap-2.5 px-3">
              <AgentAvatar :agent="agent" class="size-6" />
              <span class="flex-1 truncate text-[13px] text-(--strong)">{{ agent.name }}</span>
              <USwitch
                :model-value="agentIds.includes(agent.id)"
                :aria-label="`Use ${agent.name} in this project`"
                @update:model-value="(on: boolean) => (agentIds = toggled(agentIds, agent.id, on))"
              />
            </li>
          </ul>
          <p class="text-[12px] text-(--text-3)">Each agent keeps separate memory in every project.</p>
        </template>

        <template v-else-if="step === 2">
          <p class="text-[12.5px] text-(--text-2)">Accounts are connected once for the app. Choose which ones this project can use.</p>
          <p v-if="connectors.length === 0" class="text-[12.5px] text-(--text-3)">No connectors yet. Add them on the Connectors page.</p>
          <ul v-else class="divide-y divide-(--border) rounded-lg border border-(--border)">
            <li v-for="connector in connectors" :key="connector.id" class="flex h-11 items-center gap-2.5 px-3">
              <BrandLogo :brand="connectorBrand(connector)" :name="connector.name" class="size-4 rounded-sm text-[9.5px]" />
              <span class="flex-1 truncate text-[13px] text-(--strong)">{{ accountName(connector) }}</span>
              <USwitch
                :model-value="connectorIds.includes(connector.id)"
                :aria-label="`Use ${accountName(connector)} in this project`"
                @update:model-value="(on: boolean) => (connectorIds = toggled(connectorIds, connector.id, on))"
              />
            </li>
          </ul>
        </template>

        <template v-else>
          <p class="text-[12.5px] text-(--text-2)">Agents can only write inside this project. Add existing folders they should work in.</p>
          <ul class="divide-y divide-(--border) rounded-lg border border-(--border)">
            <li class="flex min-h-11 items-center gap-2.5 px-3 py-2">
              <UIcon name="i-tabler-folder" class="size-4 text-(--icon)" />
              <span class="flex min-w-0 flex-1 flex-col">
                <span class="text-[13px] text-(--strong)">Project folder</span>
                <span class="text-[12px] text-(--text-3)">Made for you inside ~/tippi. Agents keep their files here.</span>
              </span>
              <span class="text-[12px] text-(--text-3)">Automatic</span>
            </li>
            <li v-for="path in folders" :key="path" class="flex h-11 items-center gap-2.5 px-3">
              <UIcon name="i-tabler-folder-plus" class="size-4 text-(--icon)" />
              <span class="flex-1 truncate font-mono text-[12px] text-(--text)">{{ path }}</span>
              <UButton
                icon="i-tabler-x"
                color="neutral"
                variant="ghost"
                square
                size="xs"
                :aria-label="`Don’t add ${path}`"
                @click="folders = folders.filter((each) => each !== path)"
              />
            </li>
          </ul>
          <UButton v-if="pickFolder" label="Add folder…" icon="i-tabler-folder-plus" color="neutral" variant="soft" class="self-start" @click="chooseFolder" />
          <div v-else class="flex gap-2">
            <UInput
              v-model="folder"
              placeholder="~/code/site"
              aria-label="Folder to add, by its full path"
              class="min-w-0 flex-1"
              :ui="{ base: 'font-mono text-[12px]' }"
              @keydown.enter.prevent="addFolder(folder.trim())"
            />
            <UButton label="Add folder" icon="i-tabler-plus" color="neutral" variant="soft" :disabled="!folder.trim()" @click="addFolder(folder.trim())" />
          </div>
          <p class="text-[12px] text-(--text-3)">
            The project runs in its own sandbox. It can write to these folders and nowhere else on your {{ platform.computer }}. The same folder
            can be added to several projects.
          </p>
        </template>
      </form>
    </template>
    <template #footer>
      <UButton v-if="step > 0" label="Back" color="neutral" variant="ghost" @click="step--" />
      <UButton v-else label="Cancel" color="neutral" variant="ghost" @click="emit('close')" />
      <span class="flex-1 text-end text-[12px] text-(--text-3)">
        <template v-if="step === 1">{{ agentIds.length }} of {{ active.length }} on</template>
        <template v-else-if="step === 2">{{ count(connectorIds.length, 'account') }}</template>
      </span>
      <UButton :label="step < 3 ? 'Continue' : 'Create project'" type="submit" form="new-project" :disabled="!canContinue" :loading="creating" />
    </template>
  </UModal>
</template>
