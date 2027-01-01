<script setup lang="ts">
import { AutoArchiveDays, type Project } from '@tippi/protocol';

/** A project's settings, folders, model, what is in it, and Duplicate, Archive and Delete. */
const props = defineProps<{ project: Project }>();

const tippi = useTippi();
const { upsert } = useProjects();
const { options, refresh: loadModels } = useModelChoices();
const { attempt, archive, dialog } = useProjectActions();
const { agents } = useAgents();

const name = ref(props.project.name);
const instructions = ref(props.project.instructions);
const days = ref(String(props.project.autoArchiveDays));
const folder = ref('');
const connectorNames = ref<string[]>([]);
const readOnly = computed(() => props.project.archivedAt !== null);
watch(
  () => props.project,
  (project) => {
    name.value = project.name;
    instructions.value = project.instructions;
    days.value = String(project.autoArchiveDays);
  },
);

const agentNames = computed(() =>
  agents.value.filter((agent) => props.project.agentIds.includes(agent.id)).map((agent) => agent.name),
);
const models = computed({
  get: () => props.project.models,
  set: (chain) => save({ models: chain }, 'Could not change the model'),
});
/** Offered at a click; the picker has every other icon. */
const QUICK_ICONS = ['folder', 'code', 'rocket', 'briefcase', 'world', 'book'];
const quickIcons = computed(() =>
  QUICK_ICONS.includes(props.project.icon) ? QUICK_ICONS : [props.project.icon, ...QUICK_ICONS.slice(0, -1)],
);
const picking = ref(false);
function pickIcon(icon: string) {
  picking.value = false;
  if (icon !== props.project.icon) save({ icon }, 'Could not change the icon');
}


async function save(change: Parameters<typeof tippi.projects.update>[1], failure = 'Could not save the project') {
  const saved = await attempt(failure, () => tippi.projects.update(props.project.id, change));
  if (saved) upsert(saved);
  return saved;
}
async function saveName() {
  const next = name.value.trim();
  if (next === props.project.name) return;
  if (!next || !(await save({ name: next }, 'Could not rename the project'))) name.value = props.project.name;
}
async function saveDays() {
  const next = Number(days.value);
  if (next === props.project.autoArchiveDays) return;
  const valid = AutoArchiveDays.safeParse(next).success;
  if (!valid || !(await save({ autoArchiveDays: next }, 'Could not change the days'))) {
    days.value = String(props.project.autoArchiveDays);
  }
}
function saveInstructions() {
  if (instructions.value !== props.project.instructions) return save({ instructions: instructions.value });
}
const pickFolder = usePickFolder();
async function addFolder(path: string) {
  if (!path) return;
  const saved = await attempt('Could not add the folder', () => tippi.projects.addFolder(props.project.id, path));
  if (!saved) return;
  upsert(saved);
  folder.value = '';
}
async function chooseFolder() {
  const path = pickFolder && (await attempt('Could not open the folder picker', pickFolder));
  if (path) await addFolder(path);
}
async function removeFolder(folderId: string) {
  const saved = await attempt('Could not remove the folder', () => tippi.projects.removeFolder(props.project.id, folderId));
  if (saved) upsert(saved);
}

onMounted(() =>
  attempt('Could not load models and connectors', async () => {
    await loadModels();
    const connectors = await tippi.connectors.list();
    connectorNames.value = connectors.filter((each) => props.project.connectorIds.includes(each.id)).map(accountName);
  }),
);
</script>

<template>
  <div class="flex flex-col gap-7">
    <SettingsSection title="Project">
      <SettingsRow label="Name" description="Must be different from your other projects.">
        <UInput id="project-name" v-model="name" :disabled="readOnly" maxlength="60" aria-label="Project name" class="w-56" @blur="saveName" @keydown.enter="saveName" />
      </SettingsRow>
      <SettingsRow label="Icon" description="Shown beside the name in the sidebar and on tabs.">
        <div class="flex items-center gap-0.5">
          <UButton
            v-for="icon in quickIcons"
            :key="icon"
            color="neutral"
            :variant="icon === project.icon ? 'soft' : 'ghost'"
            square
            size="xs"
            :aria-pressed="icon === project.icon"
            :aria-label="`Icon ${icon}`"
            :disabled="readOnly"
            class="size-6 justify-center text-(--icon)"
            @click="pickIcon(icon)"
          >
            <TablerIcon :name="icon" class="size-4" />
          </UButton>
          <UPopover v-model:open="picking" :content="{ align: 'end' }" :ui="{ content: 'bg-(--raised) ring-0 border border-(--border) shadow-(--shadow) rounded-lg' }">
            <UButton
              icon="i-tabler-pencil"
              color="neutral"
              variant="ghost"
              square
              size="xs"
              aria-label="Choose another icon"
              :disabled="readOnly"
              class="size-6 justify-center text-(--icon)"
            />
            <template #content>
              <IconPicker @pick="pickIcon" />
            </template>
          </UPopover>
        </div>
      </SettingsRow>
      <div class="flex flex-col gap-2 px-3.5 py-3">
        <span class="text-[13px] font-medium text-(--strong)">Instructions</span>
        <span class="text-[12px] text-(--text-3)">
          Every agent in this project follows these. If an agent's own instructions say otherwise, the agent's win.
        </span>
        <textarea
          v-model="instructions"
          aria-label="Instructions, in Markdown"
          rows="8"
          maxlength="20000"
          :disabled="readOnly"
          class="tp-field block w-full resize-y rounded-md border border-(--border-input) bg-(--input) px-2.5 py-2 font-mono text-[12px] leading-[19px] text-(--text) outline-none focus-visible:border-(--border-strong)"
          @blur="saveInstructions"
        />
      </div>
    </SettingsSection>

    <SettingsSection title="Folders" description="The project runs in its own sandbox and can write to these folders and nowhere else.">
      <SettingsRow label="Project folder" :description="project.folder" mono />
      <div v-for="each in project.folders" :key="each.id" class="flex items-center gap-3 px-3.5 py-2">
        <span class="min-w-0 flex-1 truncate font-mono text-[11.5px] leading-[17px] text-(--text-3) select-text" :title="each.path">
          {{ each.path }}
        </span>
        <UButton
          icon="i-tabler-x"
          color="neutral"
          variant="ghost"
          square
          size="xs"
          :disabled="readOnly"
          :aria-label="`Remove ${each.path} from this project`"
          @click="removeFolder(each.id)"
        />
      </div>
      <!-- A phone can't show the computer's folders to pick from. -->
      <SettingsRow v-if="onPhone" label="To add a folder, open this project on your computer." />
      <div v-else-if="!readOnly && pickFolder" class="px-3.5 py-2.5">
        <UButton label="Add folder…" icon="i-tabler-folder-plus" color="neutral" variant="soft" @click="chooseFolder" />
      </div>
      <form v-else-if="!readOnly" class="flex gap-2 px-3.5 py-2.5" @submit.prevent="addFolder(folder.trim())">
        <UInput
          v-model="folder"
          placeholder="~/code/site"
          aria-label="Folder to add, by its full path"
          class="min-w-0 flex-1"
          :ui="{ base: 'font-mono text-[12px]' }"
        />
        <UButton label="Add folder" icon="i-tabler-plus" type="submit" color="neutral" variant="soft" :disabled="!folder.trim()" />
      </form>
    </SettingsSection>

    <SettingsSection title="Model" description="An agent with its own model keeps it. Otherwise this one is used.">
      <div class="px-3.5 py-3">
        <ModelChainPicker v-model="models" :options="options" empty-label="App default" :disabled="readOnly" />
      </div>
    </SettingsSection>

    <SettingsSection title="Chats" description="Archived chats can be read and unarchived any time from the Chats tab.">
      <SettingsRow label="Auto-archive inactive chats" description="Keeps the sidebar clean.">
        <USwitch
          :model-value="project.autoArchive"
          :disabled="readOnly"
          aria-label="Auto-archive inactive chats"
          @update:model-value="(on: boolean) => save({ autoArchive: on }, 'Could not change auto-archive')"
        />
      </SettingsRow>
      <SettingsRow label="Archive after" description="Days a chat can go without any activity.">
        <UInput
          v-model="days"
          type="number"
          min="1"
          max="365"
          :disabled="readOnly || !project.autoArchive"
          aria-label="Days without activity before archiving"
          class="w-16"
          :ui="{ base: 'text-end tabular-nums' }"
          @blur="saveDays"
          @keydown.enter="saveDays"
        />
        <span class="text-[12.5px] text-(--text-2)">days</span>
      </SettingsRow>
      <div class="flex items-start gap-2.5 px-3.5 py-2.5">
        <UIcon name="i-tabler-info-circle" class="mt-0.5 size-3.5 shrink-0 text-(--text-3)" />
        <span class="text-[12px] leading-[17px] text-(--text-3)">
          Never auto-archived: pinned chats, chats with scheduled jobs, and chats waiting on you for an approval, a permission or a browser step.
        </span>
      </div>
    </SettingsSection>

    <SettingsSection title="In this project">
      <SettingsRow label="Agents" :description="agentNames.join(', ') || 'None switched on'">
        <span class="text-[12.5px] text-(--text-2)">{{ agentNames.length }}</span>
      </SettingsRow>
      <SettingsRow label="Connectors" :description="connectorNames.join(', ') || 'None switched on'">
        <span class="text-[12.5px] text-(--text-2)">{{ count(project.connectorIds.length, 'account') }}</span>
      </SettingsRow>
      <SettingsRow label="Chats and scheduled jobs" description="Jobs are set up in chat and live with their chat.">
        <span class="text-[12.5px] text-(--text-2)">{{ count(project.chats, 'chat') }} · {{ count(project.jobs, 'job') }}</span>
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Manage">
      <SettingsRow label="Duplicate" description="Copies instructions, picks, model and auto-archive. Not chats or folders.">
        <UButton label="Duplicate" color="neutral" variant="soft" size="xs" @click="dialog = { kind: 'duplicate', project }" />
      </SettingsRow>
      <SettingsRow
        v-if="!project.archivedAt"
        label="Archive"
        description="Read-only, and its scheduled jobs pause. Unarchive any time from Settings."
      >
        <UButton label="Archive" color="neutral" variant="soft" size="xs" @click="archive(project)" />
      </SettingsRow>
      <!-- The default project can be renamed but not deleted. -->
      <SettingsRow
        v-if="!project.isDefault"
        label="Delete"
        description="Removes chats, the project folder, memory and jobs. Added folders are not touched."
      >
        <UButton label="Delete" color="error" variant="soft" size="xs" @click="dialog = { kind: 'delete', project }" />
      </SettingsRow>
    </SettingsSection>
  </div>
</template>
