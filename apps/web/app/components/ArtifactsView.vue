<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import type { Artifact } from '@tippi/protocol';

const platform = platformWords();
/** What this chat's agents made: one entry per artifact, with its versions and a preview (WS-8). */
const props = defineProps<{ projectId: string; artifacts: Artifact[] }>();
const shown = defineModel<ShownArtifact>('shown');
const openFile = useOpenFile();
const files = useFileActions();

const picking = ref(false);
const filter = ref('');
const type = ref('all');
const order = ref<'newest' | 'name'>('newest');
const now = Date.now();

const artifact = computed(() =>
  shown.value ? props.artifacts.find((each) => each.path === shown.value?.path) : props.artifacts[0],
);
const version = computed(
  () => artifact.value && findVersion(props.artifacts, shown.value ?? { path: artifact.value.path }),
);
const picked = computed({
  get: () => version.value?.id,
  set: (next) => {
    if (artifact.value && next) shown.value = { path: artifact.value.path, versionId: next };
  },
});
const versions = computed(() => {
  const all = artifact.value?.versions ?? [];
  return all.map((each) => ({
    label: `v${each.version} of ${all.length}`,
    description: new Date(each.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }),
    value: each.id,
  }));
});
const types = computed(() => [
  { label: 'All types', value: 'all' },
  ...[...new Set(props.artifacts.map((each) => fileType(each.name)))].sort().map((each) => ({ label: each, value: each })),
]);
const listed = computed(() => {
  const found = filterArtifacts(props.artifacts, { name: filter.value, type: type.value, chat: 'all', date: 'any' }, now);
  return order.value === 'name' ? found.toSorted((a, b) => a.name.localeCompare(b.name)) : found;
});

function pick(next: Artifact) {
  shown.value = { path: next.path };
  picking.value = false;
}

const act = (action: FileAction) => version.value && files.run(action, props.projectId, version.value.file);
const more: DropdownMenuItem[] = [
  { label: 'Copy file', icon: 'i-tabler-copy', onSelect: () => act('copy') },
  ...(files.quickLook
    ? [{ label: 'Quick Look', icon: 'i-tabler-eye', onSelect: () => act('quickLook') }]
    : []),
];

function open() {
  if (!version.value) return;
  openFile.openVersion(props.projectId, version.value);
}
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <p v-if="!artifacts.length" class="p-3.5 text-[12.5px] text-(--text-3)">
      Files the agent makes for you appear here, with every version.
    </p>
    <template v-else>
      <div class="flex h-10 shrink-0 items-center gap-1 ps-1.5 pe-2">
        <ArtifactMenu :project-id="projectId" :file="version?.file">
          <div class="flex min-w-0">
            <UPopover v-model:open="picking" :content="{ align: 'start' }">
              <button
                type="button"
                class="flex h-7 min-w-0 items-center gap-2 rounded-md ps-1.5 pe-2 text-[12.5px] font-medium text-(--strong) hover:bg-(--hover)"
                :class="picking && 'bg-(--selected)'"
                :aria-label="artifact ? `Choose artifact, ${artifact.name} selected` : 'Choose artifact'"
              >
                <FileBadge v-if="artifact" :name="artifact.name" class="size-5 rounded-[5px] text-[8.5px]" />
                <span class="truncate">{{ artifact?.name ?? 'Choose an artifact' }}</span>
                <UIcon :name="picking ? 'i-tabler-chevron-up' : 'i-tabler-chevron-down'" class="size-3 shrink-0 text-(--text-3)" />
              </button>
              <template #content>
                <div class="flex w-110 max-w-[calc(100vw-2rem)] flex-col">
                  <div class="flex items-center gap-1 p-2 pb-1">
                    <UInput
                      v-model="filter"
                      icon="i-tabler-search"
                      :placeholder="`Filter ${count(artifacts.length, 'file')}`"
                      aria-label="Filter artifacts"
                      class="flex-1"
                    />
                    <USelect v-model="type" :items="types" variant="ghost" aria-label="File type" />
                    <USelect
                      v-model="order"
                      :items="[{ label: 'Newest', value: 'newest' }, { label: 'Name', value: 'name' }]"
                      variant="ghost"
                      aria-label="Sort"
                    />
                  </div>
                  <ul class="flex max-h-85 flex-col gap-px overflow-auto p-1.5 pt-0.5" aria-label="Artifacts in this chat">
                    <li v-for="each in listed" :key="each.path">
                      <ArtifactMenu :project-id="projectId" :file="each.versions[0]?.file">
                        <button
                          type="button"
                          :aria-current="each.path === artifact?.path"
                          class="flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-left text-[12.5px] hover:bg-(--hover)"
                          :class="each.path === artifact?.path ? 'bg-(--selected) text-(--strong)' : 'text-(--text-2)'"
                          @click="pick(each)"
                        >
                          <FileBadge :name="each.name" />
                          <span class="flex-1 truncate">{{ each.name }}</span>
                          <span class="text-[11px] text-(--text-3)">v{{ each.versions[0]?.version }}</span>
                          <span class="w-12 shrink-0 text-end text-[11px] text-(--text-3)">{{ ago(changedAt(each), now) }}</span>
                        </button>
                      </ArtifactMenu>
                    </li>
                    <li v-if="!listed.length" class="px-2 py-1.5 text-[12.5px] text-(--text-3)">No artifacts match.</li>
                  </ul>
                </div>
              </template>
            </UPopover>
          </div>
        </ArtifactMenu>
        <span class="flex-1" />
        <USelect
          v-if="versions.length > 1"
          v-model="picked"
          :items="versions"
          variant="ghost"
          aria-label="Version"
          :ui="{ base: 'h-6.5 shrink-0 text-(--text-2)', content: 'min-w-48' }"
        />
        <UButton v-if="version" label="Open" color="neutral" variant="soft" class="h-6.5 shrink-0" @click="open" />
        <UButton
          v-if="version && onPhone"
          icon="i-tabler-download"
          color="neutral"
          variant="ghost"
          square
          aria-label="Save to this phone"
          class="size-6.5 shrink-0"
          @click="openFile.bringVersion('save', projectId, version)"
        />
        <template v-if="files.available && version">
          <UButton
            icon="i-tabler-grip-vertical"
            color="neutral"
            variant="ghost"
            square
            draggable="true"
            :aria-label="`Drag this version to ${platform.fileManager} or another app`"
            :title="`Drag to ${platform.fileManager} or another app`"
            class="size-6.5 shrink-0 cursor-grab"
            @dragstart.prevent="act('drag')"
          />
          <UButton
            icon="i-tabler-folder"
            color="neutral"
            variant="ghost"
            square
            :aria-label="`Show in ${platform.fileManager}`"
            :title="`Show in ${platform.fileManager}`"
            class="size-6.5 shrink-0"
            @click="act('reveal')"
          />
          <UDropdownMenu :items="more">
            <UButton icon="i-tabler-dots" color="neutral" variant="ghost" square aria-label="More" class="size-6.5 shrink-0" />
          </UDropdownMenu>
        </template>
        <UButton
          :to="`/projects/${projectId}?tab=artifacts`"
          icon="i-tabler-folders"
          color="neutral"
          variant="ghost"
          square
          aria-label="All artifacts in the project"
          title="All in project"
          class="size-6.5 shrink-0"
        />
      </div>
      <ArtifactMenu v-if="artifact && version" :project-id="projectId" :file="version.file">
        <ArtifactPreview :project-id="projectId" :version="version" :name="artifact.name" />
      </ArtifactMenu>
      <p v-else class="border-t border-(--border) p-3.5 text-[12.5px] text-(--text-3)">This artifact was deleted.</p>
    </template>
  </div>
</template>
