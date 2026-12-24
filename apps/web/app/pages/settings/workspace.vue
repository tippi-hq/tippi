<script setup lang="ts">
import type { WorkspaceSettings } from '@tippi/protocol';

const platform = platformWords();
const tippi = useTippi();
const toast = useToast();
const settings = ref<WorkspaceSettings>();

/** Sizes as Finder shows them: decimal units. */
function size(bytes: number): string {
  if (bytes < 1000) return `${bytes} bytes`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

const snapshots = computed(() => {
  if (!settings.value) return undefined;
  const { available, bytes } = settings.value.snapshots;
  if (!available) return 'Off: undo needs git, which isn’t installed.';
  return `${size(bytes)} used. Kept for 14 days, at most 1 GB per project.`;
});

const setup = useSystemSetup();
const settingUp = ref(false);

async function setUp() {
  settingUp.value = true;
  try {
    await setup?.();
    await load();
  } catch (error) {
    toast.add({ title: 'The setup didn’t finish', description: errorMessage(error), color: 'error' });
  }
  settingUp.value = false;
}

async function load() {
  try {
    settings.value = await tippi.workspace.settings();
  } catch (error) {
    toast.add({ title: 'Could not load workspace settings', description: errorMessage(error), color: 'error' });
  }
}

async function showFolder() {
  try {
    await tippi.workspace.showFolder();
  } catch (error) {
    toast.add({ title: 'Could not open the folder', description: errorMessage(error), color: 'error' });
  }
}

onMounted(load);
</script>

<template>
  <SettingsPage title="Workspace" description="Folders, storage and where your agents run.">
    <SettingsSection title="Workspace folder" description="Each project has its own folder here: its chats, artifacts and files. Add other folders from a project’s page.">
      <SettingsRow label="Location" :description="settings?.folder" mono>
        <UButton v-if="!onPhone" :label="`Show in ${platform.fileManager}`" color="neutral" variant="ghost" :disabled="!settings" @click="showFolder" />
      </SettingsRow>
      <SettingsRow label="Undo history" :description="snapshots" wrap />
    </SettingsSection>

    <SettingsSection title="Sandbox">
      <SettingsRow
        v-if="!settings || settings.sandbox.available"
        label="Always on"
        description="Commands and coding agents can change files only in their project’s folders. They can use your command-line logins (gh, gcloud, az), but can’t read your other files or SSH keys, and never see tippi’s keys. The network stays open."
        wrap
      />
      <SettingsRow
        v-else
        label="Not available"
        :description="`${settings.sandbox.problem ?? 'No sandbox here.'} Until then, agents can’t run commands or coding agents.`"
        wrap
      >
        <template #leading>
          <UIcon name="i-tabler-alert-triangle" class="size-4 shrink-0 text-(--warn)" />
        </template>
        <UButton v-if="setup" label="Set up" color="neutral" variant="soft" :loading="settingUp" @click="setUp" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Where agents run" soon>
      <SettingsRow :label="onPhone ? 'Your computer' : `This ${platform.computer}`" :description="`Agents stop when your ${platform.computer} sleeps.`">
        <UButton label="Move to cloud" icon="i-tabler-cloud-upload" color="neutral" variant="ghost" />
      </SettingsRow>
      <SettingsRow label="Export workspace" description="Everything in one file: agents, memory, chats and files.">
        <UButton label="Export" icon="i-tabler-download" color="neutral" variant="ghost" />
      </SettingsRow>
    </SettingsSection>
  </SettingsPage>
</template>
