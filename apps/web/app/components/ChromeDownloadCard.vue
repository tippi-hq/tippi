<script setup lang="ts">
import { chromeInstalling, downloadProgress, megabytes } from '~/composables/useChromeSetup';

/**
 * The card under the first browser task's message (TP-301): the Chrome download as it runs,
 * with Cancel, and Retry once it was cancelled or failed.
 */
const chrome = useChromeSetup();
const setup = chrome.setup;
const percent = computed(() => {
  const value = setup.value;
  if (!value?.total) return undefined;
  return Math.round((value.received / value.total) * 100);
});
const view = computed(() => {
  const value = setup.value;
  if (!value) return undefined;
  if (value.state === 'ready') return 'ready';
  if (value.state === 'downloading') return 'downloading';
  return value.state === 'failed' ? 'failed' : 'cancelled';
});
const installing = computed(() => !!setup.value && chromeInstalling(setup.value));

onMounted(() => {
  if (!setup.value) chrome.refresh();
});
</script>

<template>
  <section
    v-if="setup && view"
    class="flex flex-col gap-1.5 rounded-lg border border-(--border) bg-(--raised) px-3 py-2.5 text-[12.5px] leading-4.5"
  >
    <template v-if="view === 'downloading'">
      <div class="flex items-center gap-2">
        <UIcon name="i-tabler-download" class="size-4 text-(--icon)" />
        <span class="flex-1 font-medium text-(--strong)">{{ installing ? 'Installing Chrome' : 'Downloading Chrome' }}</span>
        <span v-if="!installing" class="text-(--text-3) tabular-nums">{{ downloadProgress(setup) }}</span>
      </div>
      <UProgress :model-value="installing ? null : percent" size="xs" aria-label="Chrome download" />
      <div class="flex items-center gap-2">
        <span class="flex-1 text-(--text-3)">
          Needed once, for browser tasks. From Google{{ setup.installs ? `, and installed on ${thisComputer}` : `, about ${megabytes(setup.expected.disk)} MB on disk` }}.
        </span>
        <UButton v-if="!installing" label="Cancel" color="neutral" variant="ghost" size="xs" @click="chrome.cancel()" />
      </div>
    </template>

    <template v-else-if="view === 'cancelled'">
      <div class="flex items-center gap-2">
        <UIcon name="i-tabler-download-off" class="size-4 text-(--icon)" />
        <span class="flex-1 font-medium text-(--strong)">Chrome was not downloaded</span>
        <UBadge label="Cancelled" variant="soft" color="neutral" />
      </div>
      <p class="text-(--text-2)">Nothing was downloaded. I can’t do browser tasks without it.</p>
      <div class="flex justify-end">
        <UButton label="Retry" color="neutral" variant="soft" size="xs" @click="chrome.download()" />
      </div>
    </template>

    <template v-else-if="view === 'failed'">
      <div class="flex items-center gap-2">
        <UIcon name="i-tabler-alert-circle" class="size-4 text-(--danger)" />
        <span class="flex-1 font-medium text-(--strong)">{{ installing ? 'Chrome wasn’t installed' : 'Chrome download stopped' }}</span>
        <UBadge label="Failed" variant="soft" color="error" />
      </div>
      <p v-if="!installing" class="text-(--text-2) tabular-nums">{{ downloadProgress(setup) }}</p>
      <div class="flex items-center gap-2">
        <span class="flex-1 text-(--text-3)">{{ installing ? 'Try again, or install it yourself from google.com/chrome.' : 'Check your connection, then try again.' }}</span>
        <UButton label="Retry" color="neutral" variant="soft" size="xs" @click="chrome.download()" />
      </div>
    </template>

    <template v-else>
      <div class="flex items-center gap-2">
        <UIcon name="i-tabler-circle-check" class="size-4 text-(--icon)" />
        <span class="flex-1 font-medium text-(--strong)">Chrome is ready</span>
        <UBadge label="Ready" variant="soft" />
      </div>
      <p class="text-(--text-3)">
        <template v-if="setup.source === 'installed'">Using your Google Chrome, version {{ setup.version }}, with tippi’s own profile.</template>
        <template v-else>Version {{ setup.version }} · {{ megabytes(setup.diskBytes ?? setup.expected.disk) }} MB on disk</template>
      </p>
    </template>
  </section>
</template>
