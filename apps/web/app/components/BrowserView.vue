<script setup lang="ts">
import type { Approval, BrowserState, BrowserTab, LiveInput } from '@tippi/protocol';
import { type LiveViewConnection, openLiveView } from '@tippi/sdk';

/**
 * The live view (TP-301): this chat's tabs in its project's browser, which otherwise stays hidden.
 * The user only watches, except in a tab handed to them, where their mouse and keys reach the page.
 */
const props = defineProps<{ projectId: string; sessionId: string; approvals: Approval[] }>();
const emit = defineEmits<{ 'hand-back': [approvalId: string] }>();
const tippi = useTippi();
const toast = useToast();
const { activity } = useChatStatus();

const state = ref<BrowserState['state']>('closed');
const tabs = ref<BrowserTab[]>([]);
const shown = ref<string | null>(null);
const frame = ref<{ tabId: string; src: string; width: number; height: number }>();
const pane = ref<HTMLElement>();
const screen = ref<HTMLElement>();
const busy = ref(false);
let live: LiveViewConnection | undefined;

const tab = computed(() => tabs.value.find((each) => each.id === shown.value));
const control = computed(() => Boolean(tab.value?.handoverId));
const reason = computed(
  () => props.approvals.find((each) => each.id === tab.value?.handoverId)?.action.handover?.reason,
);
/** On a phone the first answer takes a moment. */
const connecting = ref(onPhone);
const HEADER: Record<BrowserState['state'], string> = {
  running: 'Agent is browsing',
  window: 'In its own window',
  reopening: 'Reopening',
  closed: 'Closed',
};
const header = computed(() => {
  if (connecting.value) return 'Connecting…';
  if (control.value) return 'You are in control';
  // Its tabs stay open between replies, and the browser may be open for another chat.
  const isBrowsing = activity.value[props.sessionId] === 'running' && tabs.value.length > 0;
  if (state.value === 'running' && !isBrowsing) return 'Open';
  return HEADER[state.value];
});

function connect() {
  live?.close();
  live = openLiveView({
    sessionId: props.sessionId,
    fetch: phoneLinkFetch,
    onInputLost: () => toast.add({ id: 'browser-input', title: 'That didn’t reach the page', description: 'Check what it shows, then go on.', color: 'error' }),
    onMessage: (message) => {
      connecting.value = false;
      if (message.type === 'tabs') {
        state.value = message.state;
        tabs.value = message.tabs;
        shown.value = message.shown;
        if (frame.value && frame.value.tabId !== message.shown) frame.value = undefined;
        return;
      }
      if (message.tabId !== shown.value) return;
      const { tabId, data, width, height } = message;
      frame.value = { tabId, src: `data:image/jpeg;base64,${data}`, width, height };
    },
  });
}

async function act(title: string, call: () => Promise<void>) {
  busy.value = true;
  try {
    await call();
  } catch (error) {
    toast.add({ title, description: errorMessage(error), color: 'error' });
  }
  busy.value = false;
}

function closeTab(event: MouseEvent, tabId: string) {
  // Its button goes with the tab, so the keyboard goes on from the tab next to it, or the pane.
  const item = event.currentTarget instanceof Element ? event.currentTarget.closest('li') : null;
  const next = item?.nextElementSibling ?? item?.previousElementSibling;
  (next?.querySelector('button') ?? pane.value)?.focus();
  return act('Couldn’t close the tab', () => tippi.browser.closeTab(props.sessionId, tabId));
}

function select(tabId: string) {
  live?.send({ type: 'select', tabId });
}

// Input, only in a tab the user has. CDP's modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8.
function modifiers(event: KeyboardEvent | MouseEvent): number {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
}

function send(input: LiveInput) {
  if (control.value && shown.value) live?.send({ type: 'input', tabId: shown.value, input });
}

const BUTTONS = ['left', 'middle', 'right'] as const;
let lastMove = 0;

function mouse(event: MouseEvent | WheelEvent, kind: 'down' | 'up' | 'move' | 'wheel') {
  const view = frame.value;
  const box = screen.value?.getBoundingClientRect();
  if (!control.value || !view || !box) return;
  // Moves only matter while a button is held, or now and then for hover menus.
  if (kind === 'move' && event.buttons === 0 && event.timeStamp - lastMove < 50) return;
  if (kind === 'move') lastMove = event.timeStamp;
  if (kind === 'down') screen.value?.focus();
  send({
    type: 'mouse',
    event: kind,
    x: ((event.clientX - box.left) / box.width) * view.width,
    y: ((event.clientY - box.top) / box.height) * view.height,
    button: kind === 'move' || kind === 'wheel' ? 'none' : (BUTTONS[event.button] ?? 'none'),
    buttons: event.buttons,
    clickCount: kind === 'down' || kind === 'up' ? Math.min(Math.max(event.detail, 1), 3) : 0,
    deltaX: event instanceof WheelEvent ? event.deltaX : 0,
    deltaY: event instanceof WheelEvent ? event.deltaY : 0,
    modifiers: modifiers(event),
  });
}

function key(event: KeyboardEvent, kind: 'down' | 'up') {
  if (!control.value) return;
  // ⌘V and Ctrl+V paste through the paste event: the hidden browser can't read the clipboard.
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v') return;
  event.preventDefault();
  // AltGr types a character, such as @, and shows as Ctrl and Alt on Windows.
  const altGr = event.getModifierState('AltGraph');
  const typed = kind === 'down' && !event.metaKey && (!event.ctrlKey || altGr);
  const text = typed ? (event.key.length === 1 ? event.key : event.key === 'Enter' ? '\r' : '') : '';
  send({ type: 'key', event: kind, key: event.key.slice(0, 32), code: event.code.slice(0, 32), text, modifiers: altGr ? 0 : modifiers(event) });
}

function paste(event: ClipboardEvent) {
  const text = event.clipboardData?.getData('text/plain');
  if (!control.value || !text) return;
  event.preventDefault();
  send({ type: 'text', text: text.slice(0, 10_000) });
}

watch(control, (value) => value && nextTick(() => screen.value?.focus()));
// A chat moved to another project shows that project's browser.
watch(() => [props.sessionId, props.projectId], connect);
onMounted(connect);
onBeforeUnmount(() => live?.close());
</script>

<template>
  <div ref="pane" tabindex="-1" class="flex min-h-0 flex-1 flex-col outline-none">
    <div class="flex h-10 shrink-0 items-center gap-2 border-b border-(--border) px-3">
      <span
        class="size-1.75 shrink-0 rounded-full"
        :class="control ? 'bg-(--warn)' : state === 'closed' ? 'bg-(--text-3)' : 'bg-(--add)'"
      />
      <span class="flex-1 truncate text-[12.5px] font-medium" :class="control ? 'text-(--warn)' : 'text-(--strong)'" role="status">
        {{ header }}
      </span>
      <UButton
        v-if="tab?.handoverId"
        :label="onPhone ? 'Hand back to agent' : 'Hand back'"
        color="warning"
        size="xs"
        @click="tab?.handoverId && emit('hand-back', tab.handoverId)"
      />
      <UButton
        v-if="!onPhone && state === 'running'"
        icon="i-tabler-external-link"
        color="neutral"
        variant="ghost"
        size="xs"
        square
        aria-label="Pop out into a window"
        title="Pop out into a window"
        :disabled="busy"
        @click="act('Couldn’t pop the browser out', () => tippi.browser.popOut(projectId))"
      />
      <UButton
        v-if="!onPhone && state === 'window'"
        label="Bring back"
        color="neutral"
        variant="soft"
        size="xs"
        :disabled="busy"
        @click="act('Couldn’t bring the browser back', () => tippi.browser.bringBack(projectId))"
      />
      <UButton
        v-if="state === 'running' || state === 'window'"
        icon="i-tabler-player-stop"
        color="neutral"
        variant="ghost"
        size="xs"
        square
        aria-label="Stop the browser"
        title="Stop the browser"
        :disabled="busy"
        @click="act('Couldn’t stop the browser', () => tippi.browser.stop(projectId))"
      />
    </div>

    <!-- A nav, as WebKit tells a screen reader of a list without bullets only inside one. -->
    <nav v-if="tabs.length" aria-label="Browser tabs" class="shrink-0 overflow-x-auto border-b border-(--border) px-2 py-1">
      <ul class="flex gap-0.5">
        <li
          v-for="each in tabs"
          :key="each.id"
          class="flex h-6.5 max-w-44 shrink-0 items-center gap-0.5 rounded-md pe-1 text-[12px]"
          :class="each.id === shown ? 'bg-(--selected) text-(--strong)' : 'text-(--text-2)'"
        >
          <button
            type="button"
            :aria-current="each.id === shown"
            class="flex h-full min-w-0 items-center gap-1.5 rounded-md ps-2 pe-1"
            @click="select(each.id)"
          >
            <template v-if="each.handoverId">
              <UIcon name="i-tabler-hand-stop" class="size-3 shrink-0 text-(--warn)" />
              <span class="sr-only">Waiting for you:</span>
            </template>
            <span class="truncate">{{ each.title || each.url }}</span>
          </button>
          <UButton
            icon="i-tabler-x"
            color="neutral"
            variant="ghost"
            size="xs"
            square
            class="size-6 shrink-0 justify-center p-0"
            :aria-label="`Close ${each.title || each.url}`"
            title="Close this tab"
            :disabled="busy"
            @click="closeTab($event, each.id)"
          />
        </li>
      </ul>
    </nav>
    <p v-if="tab" class="shrink-0 truncate border-b border-(--border) px-3 py-1 font-mono text-[11.5px] text-(--text-3) select-text">
      {{ tab.url }}
    </p>

    <p v-if="onPhone && reason === 'passkey'" class="shrink-0 border-b border-(--border) px-3 py-2 text-[13px] text-(--strong)">
      Do this on {{ thisComputer }}. A passkey or Touch ID only works there.
    </p>
    <!-- A new one for each handover: what was typed and not sent must not show up in the next. -->
    <BrowserTouch v-if="onPhone && frame && tab" :key="`${tab.id} ${tab.handoverId}`" :frame="frame" :control="control" :reason="reason" @input="send" />
    <div v-else class="flex min-h-0 flex-1 items-start justify-center overflow-auto bg-(--code-bg) p-2">
      <div
        v-if="frame && tab"
        ref="screen"
        role="application"
        :tabindex="control ? 0 : -1"
        class="relative w-full outline-none"
        :class="control ? 'cursor-default ring-2 ring-(--warn)' : 'cursor-not-allowed'"
        :aria-label="control ? 'The page, under your control' : 'The page, as the agent sees it'"
        @mousedown.prevent="mouse($event, 'down')"
        @mouseup="mouse($event, 'up')"
        @mousemove="mouse($event, 'move')"
        @wheel.prevent="mouse($event, 'wheel')"
        @contextmenu.prevent
        @keydown="key($event, 'down')"
        @keyup="key($event, 'up')"
        @paste="paste"
      >
        <img :src="frame.src" alt="" class="block w-full select-none" draggable="false" />
      </div>
      <p v-else-if="connecting" class="m-auto text-[12.5px] text-(--text-3)">Connecting…</p>
      <p v-else-if="state === 'closed'" class="m-auto max-w-60 text-center text-[12.5px] text-(--text-3)">
        Closed. Reopens when an agent needs it. Some sites may ask you to sign in again.
      </p>
      <p v-else-if="state === 'reopening'" class="m-auto max-w-60 text-center text-[12.5px] text-(--text-3)">
        Tabs reload, logins stay.
      </p>
      <p v-else class="m-auto max-w-60 text-center text-[12.5px] text-(--text-3)">
        Pages the agent opens in this chat show here.
      </p>
    </div>
    <p v-if="control && !onPhone" class="shrink-0 px-3 py-1.5 text-[12px] text-(--text-2)">
      You are driving. The agent is paused and picks up when you hand back.
    </p>
    <p v-if="!(onPhone && control)" class="shrink-0 border-t border-(--border) px-3 py-1.5 text-[11.5px] text-(--text-3)">
      Chrome with this project’s own profile · Logins stay on {{ thisComputer }}
    </p>
  </div>
</template>
