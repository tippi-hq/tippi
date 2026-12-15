<script setup lang="ts">
import type { SandboxState, ServerEvent, WorkspaceEntry } from '@dotkin/protocol';

const props = defineProps<{ workspaceId: string }>();
const emit = defineEmits<{ close: [] }>();
const dotkin = useDotkin();
const toast = useToast();

const tab = ref('terminal');
const tabs = [
  { label: 'Terminal', value: 'terminal', icon: 'i-lucide-square-terminal' },
  { label: 'Browser', value: 'browser', icon: 'i-lucide-globe' },
  { label: 'Files', value: 'files', icon: 'i-lucide-folder' },
];

// Terminal: what ran in the sandbox, by the agent or the user (WS-4).
type Line = { stream: 'command' | 'stdout' | 'stderr' | 'exit'; text: string };
const lines = ref<Line[]>([]);
const MAX_LINES = 2000;
const state = ref<SandboxState>();
const command = ref('');
const running = ref(false);
const terminal = ref<HTMLElement>();

// Browser: the last page the sandbox browser reached.
const frame = ref<{ url: string; title: string; screenshot?: string }>();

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
  entries.value = await dotkin.workspaces.files(props.workspaceId, path.value);
}

function open(entry: WorkspaceEntry) {
  if (entry.kind === 'dir') {
    path.value = entry.path;
    return;
  }
  window.open(dotkin.workspaces.contentUrl(props.workspaceId, entry.path), '_blank', 'noopener');
}

function onEvent(event: ServerEvent) {
  if (!('workspaceId' in event) || event.workspaceId !== props.workspaceId) return;
  if (event.type === 'sandbox.state') state.value = event.state;
  if (event.type === 'browser.frame') frame.value = event;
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
    await dotkin.workspaces.run(props.workspaceId, text);
    if (tab.value === 'files') await loadFiles();
  } catch (error) {
    toast.add({ title: 'The command didn’t run', description: errorMessage(error), color: 'error' });
  }
  running.value = false;
}

useEngineEvents(onEvent);
watch(path, loadFiles);
watch(tab, (value) => value === 'files' && loadFiles());
onMounted(async () => {
  state.value = (await dotkin.workspaces.sandbox(props.workspaceId)).state;
});
</script>

<template>
  <div class="flex h-full flex-col gap-2 p-3">
    <div class="flex items-center gap-2">
      <UTabs v-model="tab" :items="tabs" :content="false" size="sm" class="flex-1" />
      <UBadge
        v-if="state"
        :label="`Sandbox ${state}`"
        :color="state === 'running' ? 'success' : 'neutral'"
        variant="subtle"
      />
      <UButton
        icon="i-lucide-x"
        color="neutral"
        variant="ghost"
        aria-label="Close the workspace pane"
        @click="emit('close')"
      />
    </div>

    <div v-if="tab === 'terminal'" class="flex min-h-0 flex-1 flex-col gap-2">
      <pre
        ref="terminal"
        class="min-h-0 flex-1 overflow-auto rounded-md bg-neutral-950 p-3 font-mono text-xs text-neutral-100"
        role="log"
        aria-live="polite"
        aria-label="Sandbox terminal output"
      ><template v-for="(line, index) in lines" :key="index"><span v-if="line.stream === 'command'" class="text-sky-300">$ {{ line.text }}
</span><span v-else-if="line.stream === 'exit'" class="text-neutral-500">[exit {{ line.text }}]
</span><span v-else :class="line.stream === 'stderr' ? 'text-amber-300' : ''">{{ line.text }}</span></template><span v-if="!lines.length" class="text-neutral-500">Commands the agent runs in the sandbox appear here.</span></pre>
      <form class="flex gap-2" @submit.prevent="run">
        <UInput
          v-model="command"
          class="flex-1 font-mono"
          placeholder="Run a command in the sandbox"
          aria-label="Command"
          :disabled="running"
        />
        <UButton type="submit" label="Run" :loading="running" />
      </form>
    </div>

    <div v-else-if="tab === 'browser'" class="flex min-h-0 flex-1 flex-col gap-2">
      <template v-if="frame">
        <p class="truncate text-sm text-muted" :title="frame.url">{{ frame.title || frame.url }}</p>
        <img
          v-if="frame.screenshot"
          :src="`data:image/jpeg;base64,${frame.screenshot}`"
          :alt="`The sandbox browser showing ${frame.title || frame.url}`"
          class="w-full rounded-md border border-default"
        />
      </template>
      <p v-else class="text-sm text-muted">When the agent browses, the page it sees appears here.</p>
    </div>

    <div v-else class="flex min-h-0 flex-1 flex-col gap-2">
      <UBreadcrumb
        :items="crumbs.map((crumb) => ({ label: crumb.label, onClick: () => (path = crumb.path) }))"
      />
      <ul class="min-h-0 flex-1 overflow-auto" aria-label="Workspace files">
        <li v-for="entry in entries" :key="entry.path">
          <UButton
            :icon="entry.kind === 'dir' ? 'i-lucide-folder' : 'i-lucide-file'"
            :label="entry.name"
            color="neutral"
            variant="ghost"
            class="w-full justify-start"
            @click="open(entry)"
          />
        </li>
        <li v-if="!entries.length" class="p-2 text-sm text-muted">Nothing here yet.</li>
      </ul>
    </div>
  </div>
</template>
