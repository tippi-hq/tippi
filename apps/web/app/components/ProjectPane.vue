<script setup lang="ts">
import type { Artifact, ProjectEntry } from '@tippi/protocol';
import { CHAT_MIN, fitPaneWidth, PANE_MIN } from '~/composables/usePaneWidth';

/** The chat's side panel: its artifacts, its browser tabs and the project's files (WS-4). */
const props = defineProps<{ projectId: string; sessionId: string; artifacts: Artifact[] }>();
const emit = defineEmits<{ close: []; 'hand-back': [approvalId: string] }>();
const tab = defineModel<string>('tab', { required: true });
const shown = defineModel<ShownArtifact>('shown');
const tippi = useTippi();
const { canPick } = usePhoneFiles();
const openFile = useOpenFile();

const TABS = [
  { label: 'Artifacts', value: 'artifacts' },
  // Taking over the browser needs more than this link can carry yet.
  ...(onPhone ? [] : [{ label: 'Browser', value: 'browser' }]),
  { label: 'Files', value: 'files' },
];

const path = ref('');
const entries = ref<ProjectEntry[]>([]);
const crumbs = computed(() => {
  const parts = path.value ? path.value.split('/') : [];
  return [
    { label: 'Project', path: '' },
    ...parts.map((part, index) => ({ label: part, path: parts.slice(0, index + 1).join('/') })),
  ];
});

async function loadFiles() {
  entries.value = await tippi.projects.files(props.projectId, path.value);
}

function open(entry: ProjectEntry) {
  if (entry.kind === 'dir') {
    path.value = entry.path;
    return;
  }
  openFile.open(props.projectId, entry.path);
}

// Width: dragged from the panel's edge, so the chat beside it can be as narrow as the user likes.
const { width: savedWidth, reset } = usePaneWidth(tab);
/** The width while the edge is dragged: only where it's let go is saved. */
const dragged = ref<number>();
const width = computed(() => dragged.value ?? savedWidth.value);
const aside = ref<HTMLElement>();
const resizing = ref(false);
const room = () => aside.value?.parentElement?.clientWidth ?? window.innerWidth;

function startResize(event: PointerEvent) {
  const handle = event.currentTarget;
  if (!(handle instanceof HTMLElement)) return;
  const startX = event.clientX;
  const startWidth = aside.value?.offsetWidth ?? width.value;
  const available = room();
  const move = (each: PointerEvent) => {
    dragged.value = fitPaneWidth(startWidth + startX - each.clientX, available);
  };
  handle.setPointerCapture(event.pointerId);
  resizing.value = true;
  handle.addEventListener('pointermove', move);
  handle.addEventListener(
    'lostpointercapture',
    () => {
      handle.removeEventListener('pointermove', move);
      resizing.value = false;
      if (dragged.value !== undefined) savedWidth.value = dragged.value;
      dragged.value = undefined;
    },
    { once: true },
  );
}

function nudge(by: number) {
  savedWidth.value = fitPaneWidth((aside.value?.offsetWidth ?? width.value) + by, room());
}

watch(path, loadFiles);
watch(tab, (value) => value === 'files' && loadFiles());
</script>

<template>
  <aside
    ref="aside"
    aria-label="Side panel"
    class="flex min-w-0 flex-col"
    :class="[onPhone ? 'phone-screen' : 'relative border-s border-(--border)', resizing && 'select-none']"
    :style="onPhone ? {} : { width: `${width}px`, minWidth: `${PANE_MIN}px`, maxWidth: `calc(100% - ${CHAT_MIN}px)` }"
  >
    <hr
      v-if="!onPhone"
      aria-orientation="vertical"
      aria-label="Resize the side panel"
      :aria-valuenow="width"
      :aria-valuemin="PANE_MIN"
      tabindex="0"
      title="Drag to resize. Double-click for the usual width."
      class="absolute inset-y-0 -start-1 z-10 m-0 h-auto w-2 border-0 cursor-col-resize outline-none transition-colors hover:bg-(--border-strong) focus-visible:bg-(--border-strong)"
      :class="resizing && 'bg-(--border-strong)'"
      @pointerdown.prevent="startResize"
      @dblclick="reset"
      @keydown.left.prevent="nudge(16)"
      @keydown.right.prevent="nudge(-16)"
    />
    <div class="flex h-11 shrink-0 items-center gap-2 border-b border-(--border) ps-2.5 pe-2.5">
      <div role="tablist" aria-label="Side panel" class="flex min-w-0 flex-1 items-center gap-0.5">
        <button
          v-for="item in TABS"
          :key="item.value"
          type="button"
          role="tab"
          :aria-selected="tab === item.value"
          class="flex h-6.5 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12.5px]"
          :class="tab === item.value ? 'bg-(--selected) text-(--strong)' : 'text-(--text-2)'"
          @click="tab = item.value"
        >
          {{ item.label }}
          <UBadge v-if="item.value === 'artifacts' && artifacts.length" :label="artifacts.length" />
        </button>
      </div>
      <UButton
        icon="i-tabler-x"
        color="neutral"
        variant="ghost"
        square
        aria-label="Close the side panel"
        class="size-6.5"
        @click="emit('close')"
      />
    </div>

    <ArtifactsView v-if="tab === 'artifacts'" v-model:shown="shown" :project-id="projectId" :artifacts="artifacts" />
    <BrowserView
      v-else-if="tab === 'browser'"
      :project-id="projectId"
      :session-id="sessionId"
      @hand-back="(approvalId) => emit('hand-back', approvalId)"
    />

    <div v-else class="flex min-h-0 flex-1 flex-col gap-2 p-3">
      <UBreadcrumb
        :items="crumbs.map((crumb) => ({ label: crumb.label, onClick: () => (path = crumb.path) }))"
        :ui="{ link: 'text-[12px]' }"
      />
      <ul class="-mx-1.5 flex min-h-0 flex-1 flex-col gap-px overflow-auto" aria-label="Project files">
        <li v-for="entry in entries" :key="entry.path" class="flex items-center">
          <button
            type="button"
            class="flex h-7.5 min-w-0 flex-1 items-center gap-2.5 rounded-md px-2 text-left text-[12.5px] text-(--text-2)"
            @click="open(entry)"
          >
            <UIcon :name="entry.kind === 'dir' ? 'i-tabler-folder' : 'i-tabler-file'" class="size-3.5 shrink-0 text-(--icon)" />
            <span class="truncate font-mono text-[12px]">{{ entry.name }}</span>
          </button>
          <UButton
            v-if="canPick && entry.kind !== 'dir'"
            icon="i-tabler-download"
            color="neutral"
            variant="ghost"
            square
            :aria-label="`Save ${entry.name} to this phone`"
            class="size-7.5 shrink-0"
            @click="openFile.bring('save', projectId, entry.path)"
          />
        </li>
        <li v-if="!entries.length" class="px-2 text-[12.5px] text-(--text-3)">Nothing here yet.</li>
      </ul>
    </div>
  </aside>
</template>
