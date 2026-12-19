<script setup lang="ts">
import type { Attachment, ServerEvent, WorkspaceEntry } from '@tippi/protocol';

/** The chat's side panel: its artifacts, the workspace's terminal and its files (WS-4). */
const props = defineProps<{ workspaceId: string; artifacts: Attachment[] }>();
const emit = defineEmits<{ close: [] }>();
const tab = defineModel<string>('tab', { required: true });
const tippi = useTippi();
const toast = useToast();

const TABS = [
  { label: 'Artifacts', value: 'artifacts' },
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
const entries = ref<WorkspaceEntry[]>([]);
const crumbs = computed(() => {
  const parts = path.value ? path.value.split('/') : [];
  return [
    { label: 'Workspace', path: '' },
    ...parts.map((part, index) => ({ label: part, path: parts.slice(0, index + 1).join('/') })),
  ];
});

async function loadFiles() {
  entries.value = await tippi.workspaces.files(props.workspaceId, path.value);
}

function open(entry: WorkspaceEntry) {
  if (entry.kind === 'dir') {
    path.value = entry.path;
    return;
  }
  window.open(tippi.workspaces.contentUrl(props.workspaceId, entry.path), '_blank', 'noopener');
}

function onEvent(event: ServerEvent) {
  if (!('workspaceId' in event) || event.workspaceId !== props.workspaceId) return;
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
    await tippi.workspaces.run(props.workspaceId, text);
    if (tab.value === 'files') await loadFiles();
  } catch (error) {
    toast.add({ title: 'The command didn’t run', description: errorMessage(error), color: 'error' });
  }
  running.value = false;
}

useEngineEvents(onEvent);
watch(path, loadFiles);
watch(tab, (value) => value === 'files' && loadFiles());
</script>

<template>
  <aside aria-label="Side panel" class="flex min-w-0 flex-col">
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

    <ArtifactsView v-if="tab === 'artifacts'" :workspace-id="workspaceId" :artifacts="artifacts" />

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
</span><span v-else :class="line.stream === 'stderr' ? 'text-(--warn)' : ''">{{ line.text }}</span></template><span v-if="!lines.length" class="text-(--text-3)">Commands the agent runs in this workspace appear here.</span></pre>
        <form class="flex gap-2" @submit.prevent="run">
          <UInput
            v-model="command"
            class="flex-1"
            :ui="{ base: 'font-mono text-[12px]' }"
            placeholder="Run a command in this workspace"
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
        <ul class="-mx-1.5 flex min-h-0 flex-1 flex-col gap-px overflow-auto" aria-label="Workspace files">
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
