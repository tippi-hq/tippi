<script setup lang="ts">
import { chromeInstalling, downloadProgress, megabytes } from '~/composables/useChromeSetup';

/**
 * Settings › General: the Chrome agents browse with (TP-301). The user's own Google Chrome needs
 * nothing; without it, Chrome can be downloaded ahead of the first browser task.
 */
const chrome = useChromeSetup();
const setup = chrome.setup;

const installing = computed(() => !!setup.value && chromeInstalling(setup.value));
const offer = computed(() => {
  if (!setup.value) return '';
  const { blocked, installs, expected } = setup.value;
  // Where Chrome is installed, the policy that blocks it would block a new one too.
  if (blocked && installs) return blocked;
  const download = `About ${megabytes(expected.download)} MB to download`;
  return installs
    ? `Agents browse in Google Chrome, with tippi’s own profile for each project. This installs it on your computer. ${download}.`
    : `${blocked ? `${blocked} ` : ''}Agents browse in a copy of Chrome from Google, with tippi’s own profile for each project. ${download}, ${megabytes(expected.disk)} MB on disk.`;
});

const checked = computed(() => {
  const at = setup.value?.checkedAt;
  if (!at) return '';
  return ` · checked ${new Date(at).toDateString() === new Date().toDateString() ? 'today' : new Date(at).toLocaleDateString()}`;
});

const systemSetup = shellHandler<'run' | 'status'>('systemSetup');
/** Some Linux systems let Chrome make its sandbox only after tippi's admin setup. */
const needsSetup = ref(false);
const settingUp = ref(false);
const toast = useToast();

async function checkSetup() {
  needsSetup.value = (await systemSetup?.postMessage('status')) === 'needed';
}

async function setUp() {
  settingUp.value = true;
  try {
    await systemSetup?.postMessage('run');
    await checkSetup();
  } catch (error) {
    toast.add({ title: 'The setup didn’t finish', description: errorMessage(error), color: 'error' });
  }
  settingUp.value = false;
}

onMounted(() => Promise.all([chrome.refresh(), checkSetup()]));
</script>

<template>
  <SettingsRow
    v-if="needsSetup"
    label="Set up tippi on this computer"
    wrap
    description="Agents’ commands and browser run in a sandbox. Your system asks for your password once, to allow it."
  >
    <UButton label="Set up" color="neutral" variant="soft" size="xs" :loading="settingUp" @click="setUp" />
  </SettingsRow>
  <template v-if="setup">
    <SettingsRow
      v-if="setup.state === 'ready' && setup.source === 'installed'"
      label="Chrome for browser use"
      wrap
      :description="`Agents use your Google Chrome, version ${setup.version}, with tippi’s own profile for each project. Google keeps it up to date.`"
    />
    <SettingsRow
      v-else-if="setup.state === 'ready' && setup.updateVersion"
      label="Chrome for browser use"
      wrap
      :description="`Version ${setup.updateVersion} is downloaded and takes over the next time the browser restarts.`"
    >
      <UBadge label="Update ready" variant="soft" />
    </SettingsRow>
    <SettingsRow
      v-else-if="setup.state === 'ready'"
      label="Chrome for browser use"
      wrap
      :description="`Version ${setup.version} · ${megabytes(setup.diskBytes ?? setup.expected.disk)} MB on disk${checked}. Updates itself in the background.`"
    />
    <SettingsRow
      v-else-if="setup.state === 'downloading'"
      :label="installing ? 'Installing Chrome' : 'Downloading Chrome'"
      :description="installing ? 'You can keep working.' : `${downloadProgress(setup)}, from Google. You can keep working.`"
    >
      <UButton v-if="!installing" label="Cancel" color="neutral" variant="ghost" size="xs" @click="chrome.cancel()" />
    </SettingsRow>
    <SettingsRow
      v-else-if="setup.state === 'failed'"
      label="Download Chrome for browser use"
      wrap
      :description="installing ? 'Google’s installer didn’t finish. You can also install it yourself from google.com/chrome.' : `The download stopped at ${megabytes(setup.received)} MB. Check your connection.`"
    >
      <UButton label="Try again" color="neutral" variant="soft" size="xs" @click="chrome.download()" />
    </SettingsRow>
    <SettingsRow
      v-else
      label="Download Chrome for browser use"
      wrap
      :description="offer"
    >
      <UButton v-if="!setup.blocked || !setup.installs" label="Download" color="neutral" variant="soft" size="xs" @click="chrome.download()" />
    </SettingsRow>
  </template>
</template>
