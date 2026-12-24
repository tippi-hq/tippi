<script setup lang="ts">
import type { CommandPaletteGroup, CommandPaletteItem } from '@nuxt/ui';
import type { SearchHit } from '@tippi/protocol';

const route = useRoute();
const { agents, refresh: refreshAgents } = useAgents();
const { sessions, listed, refresh: refreshSessions, upsert, forget } = useSessions();
const {
  projects,
  refresh: refreshProjects,
  upsert: upsertProject,
  remove: removeProject,
  find: findProject,
} = useProjects();
const projectDialog = useProjectDialog();
const { drop: dropTabs, close: closeTab } = useChatTabs();
const { track, refresh: refreshStatus } = useChatStatus();
const connected = useEngineConnected();
const toast = useToast();
const macNotifications = useMacNotifications();
const notificationPrompt = useNotificationPrompt();
const updates = useUpdates();
const { setup: chromeSetup } = useChromeSetup();
const { status: phones, refresh: refreshPhones } = usePhones();
/** With Ask first on, a ready update also shows in the sidebar, and as a dot on Settings. */
const updateWaiting = computed(() => {
  const status = updates.status.value;
  return status?.install === 'ask' && status.state.kind === 'ready' ? status.state.update : undefined;
});
const connectorCount = ref(0);
const searchOpen = ref(false);
const sidebarCollapsed = ref(false);

const MINUTE = 60_000;
const now = ref(Date.now());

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

const searchTerm = ref('');
const searching = ref(false);
const hits = ref<SearchHit[]>([]);
let searchTimer: ReturnType<typeof setTimeout> | undefined;
// Chats are searched by the engine, titles and messages in every project, archived ones too.
watch(searchTerm, (term) => {
  clearTimeout(searchTimer);
  if (!term.trim()) {
    hits.value = [];
    return;
  }
  searchTimer = setTimeout(async () => {
    searching.value = true;
    try {
      hits.value = await useTippi().search(term.trim());
    } catch (error) {
      toast.add({ title: 'Could not search', description: errorMessage(error), color: 'error' });
    } finally {
      searching.value = false;
    }
  }, 200);
});

const search = computed<CommandPaletteGroup<CommandPaletteItem>[]>(() => [
  {
    id: 'chats',
    label: 'Chats',
    ignoreFilter: true,
    items: searchTerm.value.trim()
      ? hits.value.map((hit) => ({
          label: hit.title,
          suffix: hit.snippet ?? findProject(hit.projectId)?.name,
          icon: 'i-tabler-message',
          to: `/chat/${hit.sessionId}`,
        }))
      : listed.value.slice(0, 8).map((session) => ({
          label: session.title,
          suffix: findProject(session.projectId)?.name,
          icon: 'i-tabler-message',
          to: `/chat/${session.id}`,
        })),
  },
  {
    id: 'projects',
    label: 'Projects',
    slot: 'project',
    items: projects.value.map((project) => ({
      label: project.name,
      suffix: project.archivedAt === null ? undefined : 'Archived',
      projectIcon: project.icon,
      to: `/projects/${project.id}`,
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
      { label: 'New project', icon: 'i-tabler-folder-plus', onSelect: () => (projectDialog.value = { kind: 'create' }) },
      { label: 'Connectors', icon: 'i-tabler-plug-connected', to: '/connectors' },
      { label: 'Settings', icon: 'i-tabler-settings', to: '/settings' },
      { label: 'Projects', icon: 'i-tabler-folders', to: '/settings/projects' },
      { label: 'Agents', icon: 'i-tabler-users', to: '/settings/agents' },
      { label: 'Memory', icon: 'i-tabler-brain', to: '/settings/memory' },
      { label: 'LLM accounts', icon: 'i-tabler-cpu', to: '/settings/models' },
    ],
  },
]);

/** A deleted project's chats and tabs go with it; the page in view moves to a new chat. */
async function projectDeleted(projectId: string) {
  removeProject(projectId);
  const gone = new Set(sessions.value.filter((session) => session.projectId === projectId).map((session) => session.id));
  dropTabs((tab) => gone.has(tab) || tabProject(tab) === projectId);
  await refreshSessions();
  const id = String(route.params.id ?? '');
  if (route.path === `/projects/${projectId}` || (route.path.startsWith('/chat/') && gone.has(id))) await navigateTo('/');
}

async function refreshConnectors() {
  const connectors = await useTippi().connectors.list();
  connectorCount.value = connectors.filter((connector) => connector.status === 'active').length;
}

function refresh() {
  return Promise.all([
    refreshAgents(),
    refreshSessions(),
    refreshStatus(),
    refreshProjects(),
    refreshConnectors(),
    refreshPhones(),
    updates.refresh(),
  ]);
}

useAppShortcuts();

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
  if (event.type === 'session.deleted') {
    forget(event.sessionId);
    // Its tab closes; when it was the chat in view, its neighbour opens.
    const current = route.path.startsWith('/chat/') ? String(route.params.id) : undefined;
    closeTab(event.sessionId, current).catch((error: unknown) =>
      toast.add({ title: 'Couldn’t close the chat', description: errorMessage(error), color: 'error' }),
    );
  }
  if (event.type === 'project') upsertProject(event.project);
  if (event.type === 'project.deleted') {
    projectDeleted(event.projectId).catch((error: unknown) =>
      toast.add({ title: 'Could not update the sidebar', description: errorMessage(error), color: 'error' }),
    );
  }
  if (event.type === 'task') track(event.task);
  if (event.type === 'updates') updates.status.value = event.status;
  if (event.type === 'browser.setup') chromeSetup.value = event.setup;
  if (event.type === 'phones') phones.value = event.status;
  if (event.type === 'message' && event.message.author === 'user') {
    askForNotifications(event.message.id).catch((error: unknown) =>
      toast.add({ title: 'Couldn’t ask macOS for notifications', description: errorMessage(error), color: 'error' }),
    );
  }
});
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
  <UDashboardGroup unit="px" class="flex-col bg-(--app) text-[13px]">
    <!-- The top row never moves: the logo and toggle, then the page's own bar, such as its open
         chats. Collapsing the sidebar widens only the panel under it. -->
    <div class="flex shrink-0 lg:h-10">
      <SidebarHeader v-model:collapsed="sidebarCollapsed" class="w-60 shrink-0 max-lg:hidden" />
      <div id="top-bar" class="min-w-0 flex-1 lg:pe-2" />
    </div>
    <div class="flex min-h-0 flex-1">
      <UDashboardSidebar
        v-model:collapsed="sidebarCollapsed"
        collapsible
        :inert="sidebarCollapsed"
        :default-size="240"
        :collapsed-size="0"
        :ui="{
          // Not Nuxt UI's min-h-svh: under CSS zoom (text size in a browser) it outgrows the window.
          root: 'tp-slide min-h-0 min-w-0 overflow-hidden border-e-0 bg-(--app)',
          header: 'h-auto p-0',
          // While the width closes, the contents keep theirs and fade, so they clip instead of wrapping.
          body: 'gap-0 px-2 py-0 transition-opacity duration-200 lg:w-60 in-data-[collapsed=true]:opacity-0',
          // Ends where the panel does, 8px above the window's edge.
          footer: 'gap-1.5 px-2 pt-1 pb-2 ps-3 transition-opacity duration-200 lg:w-60 in-data-[collapsed=true]:opacity-0',
        }"
      >
        <template #header>
          <!-- On wide windows the row is drawn once, in the top row above the sidebar. -->
          <SidebarHeader v-model:collapsed="sidebarCollapsed" class="w-full lg:hidden" />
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

          <ProjectTree :now="now" />
          <SidebarLink
            v-if="updateWaiting"
            icon="i-tabler-circle-arrow-up"
            label="Update ready"
            to="/settings"
            class="mb-1.5 shrink-0 bg-(--selected) font-medium text-(--strong)"
          >
            <span class="text-[11px] font-normal text-(--text-3)">build {{ updateWaiting.build }}</span>
          </SidebarLink>
        </template>

        <template #footer>
          <div class="flex min-w-0 flex-1 items-center gap-2 px-1.5">
            <span
              class="relative flex size-7.5 shrink-0 items-center justify-center rounded-full bg-(--btn2) text-(--text)"
            >
              <UIcon name="i-tabler-device-laptop" class="size-4" />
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
          <span class="relative">
            <UButton
              icon="i-tabler-settings"
              color="neutral"
              variant="ghost"
              square
              :to="inSettings ? returnTo : '/settings'"
              :aria-label="inSettings ? 'Close settings' : updateWaiting ? 'Settings, update ready' : 'Settings'"
              class="size-7"
              :class="{ 'bg-(--selected) text-(--strong)': inSettings }"
            />
            <span
              v-if="updateWaiting && !inSettings"
              class="pointer-events-none absolute top-0.75 right-0.75 size-1.75 rounded-full bg-(--primary) shadow-[0_0_0_2px_var(--app)]"
            />
          </span>
        </template>
      </UDashboardSidebar>

      <div
        class="tp-slide relative m-2 flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-[10px] border border-(--border) bg-(--panel) shadow-(--shadow-sm) lg:mt-0"
        :class="{ 'lg:ms-0': !sidebarCollapsed }"
      >
        <div class="flex min-h-0 min-w-0 flex-1 flex-col">
          <UpdateBanner class="mx-3 mt-3 shrink-0" />
          <div class="flex min-h-0 min-w-0 flex-1">
            <slot />
          </div>
        </div>
      </div>
    </div>

    <UDashboardSearch
      v-model:open="searchOpen"
      v-model:search-term="searchTerm"
      :groups="search"
      :loading="searching"
      :color-mode="false"
      placeholder="Search chats, projects, agents and pages"
    >
      <template #project-leading="{ item, ui }">
        <TablerIcon :name="item.projectIcon" :class="ui.itemLeadingIcon()" />
      </template>
    </UDashboardSearch>
    <ProjectDialogs />
  </UDashboardGroup>
</template>
