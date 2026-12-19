<script setup lang="ts">
import type { ArtifactVersion, Attachment } from '@tippi/protocol';

/** What this chat's agents wrote, with every version kept (CHAT-3, WS-8). Newest first. */
const props = defineProps<{ workspaceId: string; artifacts: Attachment[] }>();

const tippi = useTippi();
const toast = useToast();
const openFile = useOpenFile();

const TEXT_TYPES = ['application/json', 'application/xml', 'application/javascript', 'application/x-yaml'];
/** Larger files open in a new tab rather than load into the pane. */
const PREVIEW_LIMIT = 512 * 1024;

const versions = ref<Record<string, ArtifactVersion[]>>({});
const selectedPath = ref<string>();
const selectedVersion = ref<string>();
const text = ref<string>();

const selected = computed(() => props.artifacts.find((artifact) => artifact.path === selectedPath.value));
const history = computed(() => (selectedPath.value ? (versions.value[selectedPath.value] ?? []) : []));
const version = computed(() => history.value.find((each) => each.id === selectedVersion.value));
const url = computed(() =>
  version.value && tippi.workspaces.versionUrl(props.workspaceId, version.value.id),
);
/** The Mac app opens the file on disk, which is the newest version: older ones only preview here. */
const opensOnMac = computed(
  () => openFile.inMacApp && version.value !== undefined && version.value.id === history.value[0]?.id,
);
const openHint = computed(() => {
  if (!openFile.inMacApp) return 'Open it in a new tab.';
  if (opensOnMac.value) return 'Open it on your Mac.';
  return version.value ? 'Only the newest version opens on your Mac.' : '';
});
const isImage = computed(() => selected.value?.mediaType.startsWith('image/') ?? false);
const isText = computed(() => {
  const type = selected.value?.mediaType ?? '';
  return type.startsWith('text/') || TEXT_TYPES.includes(type);
});
const isMarkdown = computed(() => selected.value?.mediaType === 'text/markdown');
const lines = computed(() => text.value?.split('\n') ?? []);

const shortName = (artifact: Attachment) => artifact.path.replace(/^artifacts\//, '');
const kind = (artifact: Attachment) => artifact.name.split('.').at(-1)?.slice(0, 4) ?? 'file';

async function loadVersions() {
  const entries = await Promise.all(
    props.artifacts.map(async (artifact) => [
      artifact.path,
      await tippi.workspaces.versions(props.workspaceId, artifact.path),
    ] as const),
  );
  versions.value = Object.fromEntries(entries);
  if (!selectedPath.value || !selected.value) selectedPath.value = props.artifacts[0]?.path;
  selectedVersion.value = history.value[0]?.id;
}

async function loadText() {
  text.value = undefined;
  if (!url.value || !isText.value || (version.value?.size ?? 0) > PREVIEW_LIMIT) return;
  const response = await fetch(url.value);
  if (!response.ok) throw new Error(`Could not open the file (${response.status})`);
  text.value = await response.text();
}

async function copy() {
  if (text.value === undefined) return;
  await navigator.clipboard.writeText(text.value);
  toast.add({ title: 'Copied', color: 'success' });
}

function report(error: unknown) {
  toast.add({ title: 'Could not load the artifact', description: errorMessage(error), color: 'error' });
}

watch(() => props.artifacts, () => loadVersions().catch(report), { immediate: true });
watch(selectedPath, () => {
  selectedVersion.value = history.value[0]?.id;
});
watch(url, () => loadText().catch(report));
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <p v-if="artifacts.length === 0" class="p-3.5 text-[12.5px] text-(--text-3)">
      Files the agent writes for you appear here, with every version.
    </p>
    <template v-else>
      <ul class="flex shrink-0 flex-col gap-px p-1.5" aria-label="Artifacts">
        <li v-for="artifact in artifacts" :key="artifact.path">
          <button
            type="button"
            :aria-pressed="artifact.path === selectedPath"
            class="flex h-7.5 w-full items-center gap-2.5 rounded-md px-2 text-left text-[12.5px]"
            :class="artifact.path === selectedPath ? 'bg-(--selected) text-(--strong)' : 'text-(--text-2)'"
            @click="selectedPath = artifact.path"
          >
            <span class="w-7.5 shrink-0 font-mono text-[10.5px] text-(--text-3)">{{ kind(artifact) }}</span>
            <span class="flex-1 truncate font-mono text-[12px]">{{ shortName(artifact) }}</span>
            <span class="text-[11px] text-(--text-3)">v{{ versions[artifact.path]?.[0]?.version ?? 1 }}</span>
          </button>
        </li>
      </ul>

      <div v-if="selected" class="flex h-10 shrink-0 items-center gap-1 border-t border-(--border) ps-3.5 pe-2">
        <span class="flex-1 truncate font-mono text-[12px] text-(--strong)">{{ selected.name }}</span>
        <USelect
          v-if="history.length > 1"
          v-model="selectedVersion"
          :items="history.map((each) => ({ label: `v${each.version} of ${history.length}`, value: each.id }))"
          variant="ghost"
          aria-label="Version"
          :ui="{ base: 'h-6 text-(--text-2)' }"
        />
        <UButton
          v-if="text !== undefined"
          icon="i-tabler-copy"
          color="neutral"
          variant="ghost"
          square
          aria-label="Copy"
          class="size-6.5"
          :ui="{ leadingIcon: 'size-3.5' }"
          @click="copy().catch(report)"
        />
        <UButton
          v-if="selected && opensOnMac"
          icon="i-tabler-external-link"
          color="neutral"
          variant="ghost"
          square
          aria-label="Open"
          class="size-6.5"
          :ui="{ leadingIcon: 'size-3.5' }"
          @click="openFile.open(workspaceId, selected.path)"
        />
        <UButton
          v-else-if="url && !openFile.inMacApp"
          icon="i-tabler-external-link"
          color="neutral"
          variant="ghost"
          square
          :to="url"
          target="_blank"
          aria-label="Open in a new tab"
          class="size-6.5"
          :ui="{ leadingIcon: 'size-3.5' }"
        />
      </div>

      <div class="min-h-0 flex-1 overflow-auto border-t border-(--border) select-text">
        <img v-if="url && isImage" :src="url" :alt="selected?.name" class="m-auto max-w-full p-3" />
        <ChatMarkdown v-else-if="isMarkdown && text !== undefined" :value="text" class="p-3.5 text-[13px] leading-5" />
        <div
          v-else-if="text !== undefined"
          class="min-h-full bg-(--code-bg) py-2 font-mono text-[12px] leading-5 text-(--code)"
        >
          <div v-for="(line, index) in lines" :key="index" class="flex whitespace-pre-wrap">
            <span class="w-8.5 shrink-0 pe-2.5 text-right text-(--ln) select-none">{{ index + 1 }}</span>
            <span class="min-w-0 break-all">{{ line }}</span>
          </div>
        </div>
        <p v-else-if="selected" class="p-3.5 text-[12.5px] text-(--text-3)">
          No preview for this file. {{ openHint }}
        </p>
      </div>
    </template>
  </div>
</template>
