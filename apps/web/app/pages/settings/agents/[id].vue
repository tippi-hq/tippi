<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import {
  type Agent,
  type Connector,
  LocalSourceKind,
  type ModelChoice,
  type ModelSourceKind,
  PermissionMode,
  SubscriptionSourceKind,
  type UpdateAgent,
} from '@tippi/protocol';
import { choiceFrom, choiceValue } from '~/composables/useModelChoices';

/** The engine's tool groups (agent.access.tools), as the user reads them. */
const TOOLS = [
  { id: 'memory', label: 'Memory', help: 'Saves and recalls what it learns.' },
  { id: 'web', label: 'Web', help: 'Reads web pages.' },
  { id: 'files', label: 'Files', help: 'Reads and writes the chat’s files, and undoes changes.' },
  { id: 'shell', label: 'Shell', help: 'Runs commands sandboxed to the project folder.' },
  { id: 'coding', label: 'Coding', help: 'Hands bigger coding jobs to Claude Code, Codex, Antigravity or OpenCode.' },
];

const route = useRoute();
const agentId = computed(() => String(route.params.id));
const tippi = useTippi();
const toast = useToast();
const { refresh: refreshAgents } = useAgents();
const { projects, loaded: projectsLoaded, refresh: refreshProjects } = useProjects();
const lastProject = useLastProject();
const { roleOf, load: loadRoles } = useRoles();
const { sources, options, refresh: loadModels } = useModelChoices();
const appMode = usePermissionMode();

const agent = ref<Agent>();
const connectors = ref<Connector[]>([]);
const name = ref('');
const instructions = ref('');
const letGo = ref(false);

const role = computed(() => (agent.value ? roleOf(agent.value)?.name : undefined));
const hired = computed(() =>
  agent.value ? new Date(agent.value.createdAt).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '',
);
/** One row per app: access is to the app, so to each of its accounts a project switches on. */
const connected = computed(() => {
  const apps = new Map<string, { connector: Connector; accounts: number }>();
  for (const connector of connectors.value.filter((each) => each.status === 'active')) {
    const app = apps.get(connector.key);
    if (app) app.accounts += 1;
    else apps.set(connector.key, { connector, accounts: 1 });
  }
  return [...apps.values()];
});
/** `default` stands for the app-wide mode, which the agent then follows. */
const modeItems = computed(() => [
  { label: `App default (${PERMISSION_MODES.find((each) => each.value === appMode.mode.value)?.label ?? 'Manual'})`, value: 'default' },
  ...PERMISSION_MODES.map(({ label, value, description }) => ({ label, value, description })),
]);
const setMode = (value: string) =>
  update({ permissionMode: value === 'default' ? null : PermissionMode.parse(value) });

async function load() {
  try {
    const [found, list] = await Promise.all([
      tippi.agents.get(agentId.value),
      tippi.connectors.list(),
      loadModels(),
      loadRoles(),
      appMode.load(),
    ]);
    agent.value = found;
    connectors.value = list;
    name.value = found.name;
    instructions.value = found.jobDescription;
  } catch (error) {
    toast.add({ title: 'Could not load this agent', description: errorMessage(error), color: 'error' });
  }
}

async function update(change: UpdateAgent) {
  try {
    agent.value = await tippi.agents.update(agentId.value, change);
    await refreshAgents();
  } catch (error) {
    toast.add({ title: 'That didn’t save', description: errorMessage(error), color: 'error' });
  }
}

function saveName() {
  const next = name.value.trim();
  if (!agent.value || next === agent.value.name) return;
  if (next) return update({ name: next });
  name.value = agent.value.name;
}

function saveInstructions() {
  const next = instructions.value.trim();
  if (!agent.value || next === agent.value.jobDescription.trim()) return;
  if (next) return update({ jobDescription: next });
  instructions.value = agent.value.jobDescription;
}

// Models: the primary, then up to two backups, tried in that order (AGT-3).
const primary = computed(() => agent.value?.models[0]);
const backups = computed(() => agent.value?.models.slice(1) ?? []);
function modelLabel(choice: ModelChoice) {
  const option = options.value.find((each) => each.value === choiceValue(choice));
  return option ? `${option.group} · ${option.label}` : choice.modelId;
}
/** How a source is paid for, in the words the backups list uses. */
function kindNote(kind: ModelSourceKind | undefined) {
  if (SubscriptionSourceKind.safeParse(kind).success) return 'Subscription';
  if (LocalSourceKind.safeParse(kind).success) return 'Works offline';
  return 'API key';
}
const backupRows = computed(() =>
  backups.value.map((choice) => {
    const source = sources.value.find((each) => each.id === choice.sourceId);
    return { choice, source, label: modelLabel(choice), note: kindNote(source?.kind) };
  }),
);

function setModels(models: ModelChoice[]) {
  return update({ models });
}
/** With no models of its own, the agent uses each project's, else the app's default. */
const usesProject = computed(() => agent.value?.models.length === 0);
function setUsesProject(on: boolean) {
  if (on) return setModels([]);
  const first = options.value[0] && choiceFrom(options.value[0].value);
  if (first) return setModels([first]);
}
function setPrimary(value = '') {
  const choice = choiceFrom(value);
  if (choice) return setModels([choice, ...backups.value]);
}
const backupOptions = computed(() =>
  options.value.filter((option) => !agent.value?.models.some((choice) => choiceValue(choice) === option.value)),
);
/** Each pick gets a new menu: the old one remembers what was picked, and would show it. */
const backupPicks = ref(0);
function addBackup(value = '') {
  backupPicks.value++;
  const choice = choiceFrom(value);
  if (choice && primary.value) return setModels([primary.value, ...backups.value, choice]);
}
function removeBackup(index: number) {
  if (primary.value) return setModels([primary.value, ...backups.value.filter((_, at) => at !== index)]);
}
const dragging = ref<number>();
function dropBackup(index: number) {
  const from = dragging.value;
  dragging.value = undefined;
  if (from === undefined || from === index || !primary.value) return;
  const order = [...backups.value];
  const [moved] = order.splice(from, 1);
  if (moved) order.splice(index, 0, moved);
  return setModels([primary.value, ...order]);
}

// Access: which connectors and tool groups it may use.
function toggleAccess(list: 'connectors' | 'tools', key: string, on: boolean) {
  const access = agent.value?.access;
  if (!access) return;
  const next = on ? [...access[list], key] : access[list].filter((each) => each !== key);
  return update({ access: { ...access, [list]: next } });
}

const setStatus = (status: 'active' | 'paused') => update({ status });

/** In the project last worked in, or the default, of those the agent is switched on in. */
async function newChat() {
  try {
    if (!projectsLoaded.value) await refreshProjects();
    const project = startingProject(
      projects.value.filter((each) => each.agentIds.includes(agentId.value)),
      lastProject.value,
    );
    if (!project) {
      const name = agent.value?.name ?? 'This agent';
      throw new Error(`${name} is switched off in every open project. Switch it on in one first.`);
    }
    const session = await tippi.sessions.create({ agentId: agentId.value, projectId: project.id });
    await navigateTo(`/chat/${session.id}`);
  } catch (error) {
    toast.add({ title: 'Couldn’t start a chat', description: errorMessage(error), color: 'error' });
  }
}

async function fire() {
  try {
    await tippi.agents.fire(agentId.value);
    await refreshAgents();
    letGo.value = false;
    await navigateTo('/settings/agents');
  } catch (error) {
    toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
  }
}

const moreActions = computed<DropdownMenuItem[]>(() => [
  { label: 'New chat', icon: 'i-tabler-message-plus', onSelect: newChat },
  { label: `Let ${agent.value?.name ?? 'it'} go`, icon: 'i-tabler-user-minus', color: 'error', onSelect: () => (letGo.value = true) },
]);

watch(agentId, load);
onMounted(load);
</script>

<template>
  <SettingsPage v-if="agent" :title="agent.name" :description="`${role ?? 'Your own role'} · hired ${hired}`">
    <template #above>
      <nav aria-label="Breadcrumb" class="flex items-center gap-1.5 text-[12.5px]">
        <NuxtLink to="/settings/agents" class="text-(--text-2) hover:text-(--text)">Agents</NuxtLink>
        <UIcon name="i-tabler-chevron-right" class="size-3 text-(--icon)" />
        <span class="text-(--text)" aria-current="page">{{ agent.name }}</span>
      </nav>
    </template>
    <template #leading>
      <AgentAvatar :agent="agent" class="size-12" />
    </template>
    <template #actions>
      <AgentStatus :agent="agent" />
      <UButton
        v-if="agent.status === 'active'"
        label="Pause"
        icon="i-tabler-player-pause"
        color="neutral"
        variant="soft"
        @click="setStatus('paused')"
      />
      <UButton v-else label="Resume" icon="i-tabler-player-play" color="neutral" variant="soft" @click="setStatus('active')" />
      <UDropdownMenu :items="moreActions" :content="{ align: 'end' }">
        <UButton icon="i-tabler-dots" color="neutral" variant="ghost" square aria-label="More actions" />
      </UDropdownMenu>
    </template>

    <SettingsSection title="Profile">
      <SettingsRow label="Name" description="What you call this agent in chat.">
        <UInput v-model="name" :maxlength="80" aria-label="Name" class="w-45" @blur="saveName" @keydown.enter="saveName" />
      </SettingsRow>
      <SettingsRow label="Role" :description="role ? 'Where its starting instructions came from.' : 'Hired from scratch.'">
        <span class="text-[12.5px] text-(--text-2)">{{ role ?? 'None' }}</span>
      </SettingsRow>
      <details open class="group">
        <summary class="tp-r flex min-h-12.5 cursor-pointer list-none items-center gap-2.5 px-3.5 py-2.5 [&::-webkit-details-marker]:hidden">
          <UIcon name="i-tabler-chevron-right" class="size-3.5 shrink-0 text-(--icon) transition-transform duration-200 group-open:rotate-90" />
          <span class="flex min-w-0 flex-1 flex-col gap-px">
            <span class="text-[13px] leading-[18px] font-medium text-(--strong)">Instructions</span>
            <span class="text-[12px] leading-[17px] text-(--text-3)">Who {{ agent.name }} is, what it does, and the rules it follows.</span>
          </span>
          <span class="shrink-0 text-[12px] text-(--text-3)">Markdown</span>
        </summary>
        <div class="px-3.5 pb-3">
          <textarea
            v-model="instructions"
            aria-label="Instructions, in Markdown"
            rows="13"
            maxlength="20000"
            class="tp-field block min-h-66 w-full resize-y rounded-md border border-(--border-input) bg-(--input) px-2.5 py-2 font-mono text-[12px] leading-[19px] text-(--text) outline-none focus-visible:border-(--border-strong)"
            @blur="saveInstructions"
          />
        </div>
      </details>
    </SettingsSection>

    <SettingsSection title="Model">
      <SettingsRow
        label="Use the project models"
        :description="usesProject ? `${agent.name} uses each project's model, or the app's default.` : `Turn off to give ${agent.name} its own primary and backups.`"
      >
        <USwitch
          :model-value="usesProject"
          :disabled="!usesProject && options.length === 0"
          aria-label="Use the project models"
          @update:model-value="setUsesProject"
        />
      </SettingsRow>
      <SettingsRow v-if="!usesProject" label="Primary model">
        <ModelSelect
          :model-value="primary ? choiceValue(primary) : undefined"
          :options="options"
          placeholder="Choose a model"
          aria-label="Primary model"
          class="w-64 max-md:w-full"
          @update:model-value="setPrimary"
        />
      </SettingsRow>
      <div v-if="!usesProject" class="flex flex-col gap-2 px-3.5 pt-2.5 pb-3">
        <div class="flex items-center gap-3">
          <span class="flex flex-1 flex-col gap-px">
            <span class="text-[13px] leading-[18px] font-medium text-(--strong)">Backup models</span>
            <span class="text-[12px] leading-[17px] text-(--text-3)">
              Tried in this order when the primary is down or hits its limit. Drag to reorder.
            </span>
          </span>
          <ModelSelect
            v-if="primary && backups.length < 2"
            :key="backupPicks"
            :model-value="undefined"
            :options="backupOptions"
            placeholder="Add backup"
            aria-label="Add backup"
            :disabled="backupOptions.length === 0"
            class="w-37"
            @update:model-value="addBackup"
          />
        </div>
        <ol
          v-if="backups.length"
          aria-label="Backup models, in order"
          class="divide-y divide-(--border) rounded-md border border-(--border-input) bg-(--input)"
        >
          <li
            v-for="({ choice, source, label, note }, index) in backupRows"
            :key="choiceValue(choice)"
            draggable="true"
            class="flex h-8.5 items-center gap-2 ps-1.5 pe-1"
            :class="{ 'opacity-50': dragging === index }"
            @dragstart="dragging = index"
            @dragend="dragging = undefined"
            @dragover.prevent
            @drop.prevent="dropBackup(index)"
          >
            <UIcon name="i-tabler-grip-vertical" class="size-3.5 shrink-0 cursor-grab text-(--icon)" />
            <span class="w-4 text-center text-[11.5px] font-medium text-(--text-3)">{{ index + 1 }}</span>
            <BrandLogo
              v-if="source"
              :brand="sourceBrand(source.kind, source.name)"
              :name="source.name"
              class="size-3.75 rounded-sm text-[8.5px]"
            />
            <span class="flex-1 truncate text-[12.5px] text-(--text)">{{ label }}</span>
            <span class="text-[12px] text-(--text-3)">{{ note }}</span>
            <UButton
              icon="i-tabler-x"
              color="neutral"
              variant="ghost"
              square
              size="xs"
              :aria-label="`Remove ${label}`"
              :ui="{ leadingIcon: 'size-3.25' }"
              @click="removeBackup(index)"
            />
          </li>
        </ol>
      </div>
    </SettingsSection>

    <SettingsSection title="Access">
      <div>
        <SettingsRow label="Connectors" :description="`Apps ${agent.name} can reach.`">
          <UButton label="Add connector" icon="i-tabler-plus" color="neutral" variant="soft" size="xs" to="/connectors" />
        </SettingsRow>
        <div class="px-3.5 pb-3">
          <ul aria-label="Connectors this agent can use" class="divide-y divide-(--border) rounded-md border border-(--border-input) bg-(--input)">
            <li v-if="connected.length === 0" class="flex h-8.5 items-center px-2.5 text-[12.5px] text-(--text-3)">
              No apps connected yet.
            </li>
            <li v-for="{ connector, accounts } in connected" :key="connector.key" class="flex h-8.5 items-center gap-2.5 px-2.5">
              <BrandLogo :brand="connectorBrand(connector)" :name="connector.name" class="size-4 rounded-sm text-[9px]" />
              <span class="flex-1 truncate text-[12.5px] text-(--text)">
                {{ connector.name }}
                <span v-if="accounts > 1" class="text-(--text-3)">· all {{ accounts }} accounts</span>
              </span>
              <USwitch
                :model-value="agent.access.connectors.includes(connector.key)"
                :aria-label="connector.name"
                @update:model-value="(on: boolean) => toggleAccess('connectors', connector.key, on)"
              />
            </li>
          </ul>
        </div>
      </div>
      <div>
        <SettingsRow label="Tools" :description="`What ${agent.name} can do on its own.`" />
        <div class="px-3.5 pb-3">
          <ul aria-label="Tools this agent can use" class="divide-y divide-(--border) rounded-md border border-(--border-input) bg-(--input)">
            <li v-for="tool in TOOLS" :key="tool.id" class="flex h-8.5 items-center gap-2.5 px-2.5">
              <span class="shrink-0 text-[12.5px] text-(--text)">{{ tool.label }}</span>
              <span class="min-w-0 flex-1 truncate text-[12px] text-(--text-3)">{{ tool.help }}</span>
              <USwitch
                :model-value="agent.access.tools.includes(tool.id)"
                :aria-label="tool.label"
                @update:model-value="(on: boolean) => toggleAccess('tools', tool.id, on)"
              />
            </li>
          </ul>
        </div>
      </div>
      <SettingsRow label="Permission mode" :description="`How ${agent.name} asks before acting. A chat’s own mode wins.`">
        <USelect
          :model-value="agent.permissionMode ?? 'default'"
          :items="modeItems"
          aria-label="Permission mode"
          class="w-44"
          :ui="{ content: 'w-72', itemDescription: 'whitespace-normal' }"
          @update:model-value="setMode"
        />
      </SettingsRow>
      <SettingsRow label="Skills" :description="`Things ${agent.name} knows how to do.`" soon>
        <UButton label="Add skill" icon="i-tabler-plus" color="neutral" variant="soft" size="xs" />
      </SettingsRow>
      <SettingsRow label="Projects" description="Folders this agent can read and write." soon>
        <USelect model-value="all" :items="[{ label: 'All projects', value: 'all' }]" aria-label="Projects" />
      </SettingsRow>
      <SettingsRow label="Memory" soon>
        <USelect model-value="shared" :items="[{ label: 'Shared with all agents', value: 'shared' }]" aria-label="Memory" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Budget" soon>
      <SettingsRow label="Daily spend limit" :description="`${agent.name} pauses and tells you when it gets here.`">
        <UInput placeholder="$5.00" aria-label="Daily spend limit" class="w-18" />
      </SettingsRow>
      <SettingsRow label="Longest single task">
        <USelect model-value="30" :items="[{ label: '30 minutes', value: '30' }]" aria-label="Longest single task" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Remove">
      <SettingsRow :label="`Let ${agent.name} go`" description="Deletes this agent. Its chats and artifacts stay.">
        <UButton label="Let go" color="error" variant="ghost" @click="letGo = true" />
      </SettingsRow>
    </SettingsSection>

    <UModal
      v-model:open="letGo"
      :title="`Let ${agent.name} go?`"
      description="It stops working and leaves your agents. Its chats and artifacts stay."
    >
      <template #footer>
        <UButton label="Cancel" color="neutral" variant="ghost" @click="letGo = false" />
        <UButton label="Let go" color="error" @click="fire" />
      </template>
    </UModal>
  </SettingsPage>
</template>
