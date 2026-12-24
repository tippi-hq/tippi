<script setup lang="ts">
import type { ArtifactVersion } from '@tippi/protocol';

/** One version of an artifact, read-only (TP-310). Each viewer loads when a file first needs it. */
const props = defineProps<{ projectId: string; version: ArtifactVersion; name: string }>();
const tippi = useTippi();
const files = useFileActions();

/** Larger files are opened in an app instead: reading them here would stall the page. */
const LIMITS: Partial<Record<PreviewKind, number>> = {
  markdown: 512 * 1024,
  code: 512 * 1024,
  table: 20 * 1024 * 1024,
  word: 20 * 1024 * 1024,
  pdf: 100 * 1024 * 1024,
};

const kind = computed(() => previewKind(props.name));
const url = computed(() => tippi.projects.versionUrl(props.projectId, props.version.id));
const limit = computed(() => LIMITS[kind.value]);
const tooBig = computed(() => limit.value !== undefined && props.version.size > limit.value);
const data = shallowRef<ArrayBuffer>();
const text = computed(() => data.value && new TextDecoder().decode(data.value));
const problem = ref('');
const size = computed(() => {
  const megabytes = props.version.size / 1024 / 1024;
  return megabytes >= 1 ? `${megabytes.toFixed(1)} MB` : `${Math.ceil(props.version.size / 1024)} KB`;
});

const failed = (error: unknown) => (problem.value = errorMessage(error));

watch(
  url,
  async (address) => {
    data.value = undefined;
    problem.value = '';
    // Types without a limit load themselves: images, audio, video and web pages.
    if (limit.value === undefined || tooBig.value) return;
    try {
      const response = await fetch(address);
      if (!response.ok) throw new Error(`Could not open the file (${response.status})`);
      const read = await response.arrayBuffer();
      // Another version was picked while this one loaded.
      if (address === url.value) data.value = read;
    } catch (error) {
      if (address === url.value) failed(error);
    }
  },
  { immediate: true },
);
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col border-t border-(--border)">
    <p v-if="kind === 'html'" class="flex h-7 shrink-0 items-center border-b border-(--border) px-3 text-[11.5px] text-(--text-3)">
      Live · Internet on · No access to tippi or your files
    </p>
    <div class="min-h-0 flex-1 overflow-auto select-text">
      <iframe
        v-if="kind === 'html'"
        :key="version.id"
        :src="tippi.projects.liveUrl(projectId, version.id)"
        sandbox="allow-scripts allow-forms allow-popups"
        referrerpolicy="no-referrer"
        :title="name"
        class="block size-full border-0 bg-white"
      />
      <img v-else-if="kind === 'image'" :src="url" :alt="name" class="m-auto max-w-full p-3">
      <video v-else-if="kind === 'video'" :key="url" :src="url" controls class="m-auto max-h-full max-w-full p-3" />
      <audio v-else-if="kind === 'audio'" :key="url" :src="url" controls class="w-full p-3" />
      <div
        v-else-if="problem || tooBig || kind === 'quick-look' || kind === 'none'"
        class="flex min-h-full flex-col items-center justify-center gap-3 p-6 text-center text-[12.5px] text-(--text-3)"
      >
        <FileBadge :name="name" class="size-12 text-[13px]" />
        <p class="text-(--text)">{{ version.file.split('/').at(-1) }} · {{ size }}</p>
        <p v-if="problem" role="alert" class="text-(--danger)">{{ problem }}</p>
        <p v-else-if="tooBig">This file is too big to preview here.</p>
        <p v-else-if="kind === 'quick-look'">{{ files.quickLook ? 'This type of file opens in Quick Look.' : 'Open this file in its app to see it.' }}</p>
        <p v-else>No preview for this type of file.</p>
        <UButton
          v-if="files.quickLook && kind !== 'none'"
          label="Preview in Quick Look"
          color="neutral"
          variant="soft"
          @click="files.run('quickLook', projectId, version.file)"
        />
      </div>
      <template v-else-if="data">
        <ChatMarkdown v-if="kind === 'markdown'" :value="text ?? ''" class="p-3.5 text-[13px] leading-5" />
        <LazyPreviewCode v-else-if="kind === 'code'" :text="text ?? ''" :name="name" />
        <LazyPreviewPdf v-else-if="kind === 'pdf'" :key="version.id" :data="data" @failed="failed" />
        <LazyPreviewTable v-else-if="kind === 'table'" :key="version.id" :data="data" :name="name" @failed="failed" />
        <LazyPreviewWord v-else-if="kind === 'word'" :key="version.id" :data="data" :name="name" @failed="failed" />
      </template>
    </div>
  </div>
</template>
