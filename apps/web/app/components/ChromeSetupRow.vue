<script setup lang="ts">
import { CHROME_DISK_BYTES, CHROME_DOWNLOAD_BYTES, downloadProgress, megabytes } from '~/composables/useChromeSetup';

/**
 * Settings › General: the Chrome agents browse with (TP-301). The Mac's own Google Chrome needs
 * nothing; without it, Chrome can be downloaded ahead of the first browser task.
 */
const chrome = useChromeSetup();
const setup = chrome.setup;

const checked = computed(() => {
  const at = setup.value?.checkedAt;
  if (!at) return '';
  return ` · checked ${new Date(at).toDateString() === new Date().toDateString() ? 'today' : new Date(at).toLocaleDateString()}`;
});

onMounted(() => chrome.refresh());
</script>

<template>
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
      :description="`Version ${setup.version} · ${megabytes(setup.diskBytes ?? CHROME_DISK_BYTES)} MB on disk${checked}. Updates itself in the background.`"
    />
    <SettingsRow
      v-else-if="setup.state === 'downloading'"
      label="Downloading Chrome"
      :description="`${downloadProgress(setup)}, from Google. You can keep working.`"
    >
      <UButton label="Cancel" color="neutral" variant="ghost" size="xs" @click="chrome.cancel()" />
    </SettingsRow>
    <SettingsRow
      v-else-if="setup.state === 'failed'"
      label="Download Chrome for browser use"
      wrap
      :description="`The download stopped at ${megabytes(setup.received)} MB. Check your connection.`"
    >
      <UButton label="Try again" color="neutral" variant="soft" size="xs" @click="chrome.download()" />
    </SettingsRow>
    <SettingsRow
      v-else
      label="Download Chrome for browser use"
      wrap
      :description="`${setup.blocked ? `${setup.blocked} ` : ''}Agents browse in a copy of Chrome from Google, with tippi’s own profile for each project. About ${megabytes(CHROME_DOWNLOAD_BYTES)} MB to download, ${megabytes(CHROME_DISK_BYTES)} MB on disk.`"
    >
      <UButton label="Download" color="neutral" variant="soft" size="xs" @click="chrome.download()" />
    </SettingsRow>
  </template>
</template>
