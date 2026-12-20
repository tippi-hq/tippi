<script setup lang="ts">
import type { Attachment, ProjectEntry, ServerEvent } from '@tippi/protocol';
import { CHAT_MIN, fitPaneWidth, PANE_MIN } from '~/composables/usePaneWidth';

/** The chat's side panel: its artifacts, its browser tabs, the project's terminal and files (WS-4). */
const props = defineProps<{ projectId: string; sessionId: string; artifacts: Attachment[] }>();
const emit = defineEmits<{ close: []; 'hand-back': [approvalId: string] }>();
const tab = defineModel<string>('tab', { required: true });
const tippi = useTippi();
const toast = useToast();
const openFile = useOpenFile();

const TABS = [
  { label: 'Artifacts', value: 'artifacts' },
  { label: 'Browser', value: 'browser' },
  { label: 'Terminal', value: 'terminal' },
  { label: 'Files', value: 'files' },
];

// Terminal: what ran in the sandbox, by the agent or the user (WS-4).
type Line = { stream: 'command' | 'stdout' | 'stderr' | 'exit'; text: string };
const lines = ref<Line[]>([]);
const MAX_LINES = 2000;
const command = ref('');
const running = ref(false);
const terminal = ref<HTMLElement>();

// Files.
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

function onEvent(event: ServerEvent) {
  if (!('projectId' in event) || event.projectId !== props.projectId) return;
  if (event.type !== 'sandbox.output') return;
  lines.value.push({ stream: event.stream, text: event.data });
  if (lines.value.length > MAX_LINES) lines.value.splice(0, lines.value.length - MAX_LINES);
  nextTick(() => terminal.value?.scrollTo({ top: terminal.value.scrollHeight }));
}

async function run() {
  const text = command.value.trim();
  if (!text) return;
  running.value = true;
  command.value = '';
  try {
    await tippi.projects.run(props.projectId, text);
    if (tab.value === 'files') await loadFiles();
  } catch (error) {
    toast.add({ title: 'The command didn’t run', description: errorMessage(error), color: 'error' });
  }
  running.value = false;
}

// Width: dragged from the panel's edge, so the chat beside it can be as narrow as the user likes.
const { width, reset } = usePaneWidth(tab);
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
    width.value = fitPaneWidth(startWidth + startX - each.clientX, available);
  };
  handle.setPointerCapture(event.pointerId);
  resizing.value = true;
  handle.addEventListener('pointermove', move);
  handle.addEventListener(
    'lostpointercapture',
    () => {
      handle.removeEventListener('pointermove', move);
      resizing.value = false;
    },
    { once: true },
  );
}

function nudge(by: number) {
  width.value = fitPaneWidth((aside.value?.offsetWidth ?? width.value) + by, room());
}

useEngineEvents(onEvent);
watch(path, loadFiles);
watch(tab, (value) => value === 'files' && loadFiles());
</script>

<template>
  <aside
    ref="aside"
    aria-label="Side panel"
    class="relative flex min-w-0 flex-col"
    :class="resizing && 'select-none'"
    :style="{ width: `${width}px`, minWidth: `${PANE_MIN}px`, maxWidth: `calc(100% - ${CHAT_MIN}px)` }"
  >
    <hr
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

    <ArtifactsView v-if="tab === 'artifacts'" :project-id="projectId" :artifacts="artifacts" />
    <BrowserView
      v-else-if="tab === 'browser'"
      :project-id="projectId"
      :session-id="sessionId"
      @hand-back="(approvalId) => emit('hand-back', approvalId)"
    />

    <div v-else class="flex min-h-0 flex-1 flex-col gap-2 p-3">
      <div v-if="tab === 'terminal'" class="flex min-h-0 flex-1 flex-col gap-2">
        <pre
          ref="terminal"
          class="min-h-0 flex-1 overflow-auto rounded-lg border border-(--border) bg-(--code-bg) px-3 py-2 font-mono text-[12px] leading-5 text-(--code) select-text"
          role="log"
          aria-live="polite"
          aria-label="Terminal output"
        ><template v-for="(line, index) in lines" :key="index"><span v-if="line.stream === 'command'" class="text-(--strong)">$ {{ line.text }}
</span><span v-else-if="line.stream === 'exit'" class="text-(--text-3)">[exit {{ line.text }}]
</span><span v-else :class="line.stream === 'stderr' ? 'text-(--warn)' : ''">{{ line.text }}</span></template><span v-if="!lines.length" class="text-(--text-3)">Commands the agent runs in this project appear here.</span></pre>
        <form class="flex gap-2" @submit.prevent="run">
          <UInput
            v-model="command"
            class="flex-1"
            :ui="{ base: 'font-mono text-[12px]' }"
            placeholder="Run a command in this project"
            aria-label="Command"
            :disabled="running"
          />
          <UButton type="submit" label="Run" color="neutral" variant="soft" :loading="running" />
        </form>
      </div>

      <div v-else class="flex min-h-0 flex-1 flex-col gap-2">
        <UBreadcrumb
          :items="crumbs.map((crumb) => ({ label: crumb.label, onClick: () => (path = crumb.path) }))"
          :ui="{ link: 'text-[12px]' }"
        />
        <ul class="-mx-1.5 flex min-h-0 flex-1 flex-col gap-px overflow-auto" aria-label="Project files">
          <li v-for="entry in entries" :key="entry.path">
            <button
              type="button"
              class="flex h-7.5 w-full items-center gap-2.5 rounded-md px-2 text-left text-[12.5px] text-(--text-2)"
              @click="open(entry)"
            >
              <UIcon :name="entry.kind === 'dir' ? 'i-tabler-folder' : 'i-tabler-file'" class="size-3.5 shrink-0 text-(--icon)" />
              <span class="truncate font-mono text-[12px]">{{ entry.name }}</span>
            </button>
          </li>
          <li v-if="!entries.length" class="px-2 text-[12.5px] text-(--text-3)">Nothing here yet.</li>
        </ul>
      </div>
    </div>
  </aside>
</template>
