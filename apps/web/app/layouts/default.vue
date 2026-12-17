<script setup lang="ts">
import type { CommandPaletteGroup, CommandPaletteItem } from '@nuxt/ui';

const route = useRoute();
const { agents, refresh: refreshAgents } = useAgents();
const { sessions, refresh: refreshSessions, upsert } = useSessions();
const { activity, track, refresh: refreshStatus, unread, remember } = useChatStatus();
const connected = useEngineConnected();
const toast = useToast();
const macNotifications = useMacNotifications();
const notificationPrompt = useNotificationPrompt();
const connectorCount = ref(0);
const searchOpen = ref(false);
const sidebarCollapsed = ref(false);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const now = ref(Date.now());

/** "now", "5m", "3h", "2d": how long ago a chat last changed. */
function age(at: number) {
  const elapsed = now.value - at;
  if (elapsed < MINUTE) return 'now';
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h`;
  return `${Math.floor(elapsed / DAY)}d`;
}

const inSettings = computed(() => route.path.startsWith('/settings'));
/** Where Settings' "Back to app" returns to. */
const returnTo = useState('settings-return', () => '/');
watch(
  () => route.fullPath,
  (path) => {
    if (!inSettings.value) returnTo.value = path;
  },
  { immediate: true },
);

/** Each chat row as designed: bright while working, open or unread; heavier when unread. */
const chatRows = computed(() =>
  sessions.value.map((session) => {
    const isUnread = unread(session);
    const state = activity.value[session.id];
    const current = route.path === `/chat/${session.id}`;
    let color = 'text-(--side)';
    if (current || isUnread) color = 'text-(--strong)';
    else if (state === 'running') color = 'text-(--text)';
    return { session, state, current, color, unread: isUnread, age: age(session.updatedAt) };
  }),
);

const search = computed<CommandPaletteGroup<CommandPaletteItem>[]>(() => [
  {
    id: 'chats',
    label: 'Chats',
    items: sessions.value.map((session) => ({
      label: session.title,
      suffix: agents.value.find((agent) => agent.id === session.agentId)?.name,
      icon: 'i-tabler-message',
      to: `/chat/${session.id}`,
    })),
  },
  {
    id: 'agents',
    label: 'Agents',
    items: agents.value.map((agent) => ({
      label: agent.name,
      icon: 'i-tabler-user',
      to: `/settings/agents/${agent.id}`,
    })),
  },
  {
    id: 'pages',
    label: 'Go to',
    items: [
      { label: 'New chat', icon: 'i-tabler-edit', to: '/' },
      { label: 'Connectors', icon: 'i-tabler-plug-connected', to: '/connectors' },
      { label: 'Settings', icon: 'i-tabler-settings', to: '/settings' },
      { label: 'Agents', icon: 'i-tabler-users', to: '/settings/agents' },
      { label: 'Memory', icon: 'i-tabler-brain', to: '/settings/memory' },
      { label: 'LLM accounts', icon: 'i-tabler-cpu', to: '/settings/models' },
    ],
  },
]);

async function refreshConnectors() {
  const connectors = await useTippi().connectors.list();
  connectorCount.value = connectors.filter((connector) => connector.status === 'active').length;
}

function refresh() {
  return Promise.all([refreshAgents(), refreshSessions(), refreshStatus(), refreshConnectors()]);
}

defineShortcuts({ meta_n: () => navigateTo('/') });

/** macOS asks right after the user's first message, never during onboarding. Once is enough. */
let askedForNotifications = false;
async function askForNotifications(messageId: string) {
  if (askedForNotifications || !macNotifications.available) return;
  askedForNotifications = true;
  await askForPermission(macNotifications, (state) => {
    notificationPrompt.value = { messageId, state };
  });
}

/** A clicked notification opens its chat, whether this page was already up or just loaded. */
async function openFromNotification() {
  const path = await macNotifications.takeOpenPath();
  if (path) await navigateTo(path);
}

useEngineEvents((event) => {
  if (event.type === 'session') upsert(event.session);
  if (event.type === 'task') track(event.task);
  if (event.type === 'message' && event.message.author === 'user') {
    askForNotifications(event.message.id).catch((error: unknown) =>
      toast.add({ title: 'Couldn’t ask macOS for notifications', description: errorMessage(error), color: 'error' }),
    );
  }
});
watch(sessions, remember);
// Events missed while disconnected are read again, never assumed.
watch(connected, (isConnected) => isConnected && refresh());
// The connectors page changes the count; read it again when leaving it.
watch(
  () => route.path,
  (_path, previous) => previous === '/connectors' && refreshConnectors(),
);
const clock = setInterval(() => {
  now.value = Date.now();
}, MINUTE);
onScopeDispose(() => clearInterval(clock));
onMounted(refresh);
onMounted(openFromNotification);
window.addEventListener('tippi-open', openFromNotification);
onScopeDispose(() => window.removeEventListener('tippi-open', openFromNotification));
</script>

<template>
  <UDashboardGroup unit="px" class="bg-(--app) text-[13px]">
    <UDashboardSidebar
      v-model:collapsed="sidebarCollapsed"
      collapsible
      :default-size="240"
      :collapsed-size="0"
      :ui="{
        root: 'min-w-0 overflow-hidden border-e-0 bg-(--app)',
        header: 'h-10 gap-3.5 px-2 ps-4',
        body: 'gap-0 px-2 py-0',
        footer: 'h-11 gap-1.5 px-2 py-0 ps-3',
      }"
    >
      <template #header>
        <!-- The Mac window buttons sit in this row, as designed. -->
        <span class="hidden w-13 shrink-0 in-data-[shell=mac]:block" />
        <NuxtLink to="/" aria-label="New chat" class="text-(--logo)">
          <TippiLogo wordmark class="h-3.75" />
        </NuxtLink>
        <span class="flex-1" />
        <UDashboardSidebarCollapse
          color="neutral"
          variant="ghost"
          size="sm"
          icon="i-tabler-layout-sidebar-left-collapse"
          class="size-6.5"
          aria-label="Collapse sidebar"
        />
      </template>

      <SettingsNav v-if="inSettings" />
      <template v-else>
        <div class="mt-1 flex flex-col gap-px">
          <SidebarLink icon="i-tabler-edit" label="New chat" to="/">
            <UKbd value="⌘N" />
          </SidebarLink>
          <SidebarLink icon="i-tabler-plug-connected" label="Connectors" to="/connectors">
            <span v-if="connectorCount" class="text-[11px] text-(--text-3)">{{ connectorCount }}</span>
          </SidebarLink>
          <SidebarLink icon="i-tabler-search" label="Search" @click="searchOpen = true">
            <UKbd value="⌘K" />
          </SidebarLink>
        </div>

        <nav aria-labelledby="chats-heading" class="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto">
          <div class="mt-3 flex h-7 shrink-0 items-center px-2">
            <h2 id="chats-heading" class="text-[12px] font-medium text-(--text-3)">Chats</h2>
          </div>
          <p v-if="sessions.length === 0" class="px-2 text-[12px] text-(--text-3)">No chats yet.</p>
          <NuxtLink
            v-for="row in chatRows"
            :key="row.session.id"
            :to="`/chat/${row.session.id}`"
            class="tp-c flex h-7 shrink-0 items-center gap-2 rounded-md px-2 text-[12px]"
            :class="[row.color, { 'bg-(--selected)': row.current, 'font-medium': row.unread }]"
          >
            <ChatActivityIcon :activity="row.state" :unread="row.unread" />
            <span class="flex-1 truncate">{{ row.session.title }}</span>
            <span class="text-[11px] font-normal text-(--text-3)">{{ row.age }}</span>
          </NuxtLink>
        </nav>
      </template>

      <template #footer>
        <div class="flex h-9 min-w-0 flex-1 items-center gap-2 px-1.5">
          <span
            class="relative flex size-5.5 shrink-0 items-center justify-center rounded-full bg-(--btn2) text-(--text)"
          >
            <UIcon name="i-tabler-device-laptop" class="size-3" />
            <span
              v-if="!connected"
              class="absolute -right-0.5 -bottom-0.5 size-2 rounded-full border-2 border-(--app) bg-(--warn)"
            />
          </span>
          <span class="flex min-w-0 flex-col leading-[15px]">
            <span class="truncate text-[12px] font-medium text-(--text)">This Mac</span>
            <span class="truncate text-[11px] text-(--text-3)">
              {{ connected ? 'Local · not synced' : 'Reconnecting…' }}
            </span>
          </span>
        </div>
        <UButton
          icon="i-tabler-settings"
          color="neutral"
          variant="ghost"
          square
          :to="inSettings ? returnTo : '/settings'"
          :aria-label="inSettings ? 'Close settings' : 'Settings'"
          class="size-7"
          :class="{ 'bg-(--selected) text-(--strong)': inSettings }"
        />
      </template>
    </UDashboardSidebar>

    <UDashboardSearch
      v-model:open="searchOpen"
      :groups="search"
      :color-mode="false"
      placeholder="Search chats, agents and pages"
    />

    <div
      class="relative m-2 flex min-w-0 flex-1 overflow-hidden rounded-[10px] border border-(--border) bg-(--panel) shadow-(--shadow-sm) lg:ms-0"
      :class="{ 'tp-collapsed lg:ms-2': sidebarCollapsed }"
    >
      <!-- With the sidebar closed, panel headers make room for this button (see .tp-collapsed). -->
      <UButton
        v-if="sidebarCollapsed"
        icon="i-tabler-layout-sidebar-left-expand"
        color="neutral"
        variant="ghost"
        square
        aria-label="Expand sidebar"
        class="absolute start-2.5 top-2.25 z-10 size-6.5 max-lg:hidden in-data-[shell=mac]:start-17.5"
        @click="sidebarCollapsed = false"
      />
      <slot />
    </div>
  </UDashboardGroup>
</template>
