<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import type { ComposioSetup, Connector, Toolkit } from '@tippi/protocol';

const POLL_MS = 2000;
const POLL_LIMIT_MS = 10 * 60 * 1000;
/** How many apps "Add an app" shows until the user browses them all. */
const FIRST_APPS = 6;
/** Before there is a Composio key to ask, the page offers these, so it reads as it will. */
const POPULAR: Toolkit[] = [
  { slug: 'gmail', name: 'Gmail', description: 'Read, sort and draft email' },
  { slug: 'googlecalendar', name: 'Google Calendar', description: 'Events and free time' },
  { slug: 'googledrive', name: 'Google Drive', description: 'Docs, sheets and files' },
  { slug: 'slack', name: 'Slack', description: 'Channels and messages' },
  { slug: 'github', name: 'GitHub', description: 'Repos, issues and pull requests' },
  { slug: 'notion', name: 'Notion', description: 'Pages and databases' },
  { slug: 'jira', name: 'Jira', description: 'Issues, sprints, boards' },
  { slug: 'linear', name: 'Linear', description: 'Issues and projects' },
  { slug: 'figma', name: 'Figma', description: 'Files and comments' },
  { slug: 'stripe', name: 'Stripe', description: 'Customers and invoices' },
  { slug: 'airtable', name: 'Airtable', description: 'Bases and records' },
  { slug: 'asana', name: 'Asana', description: 'Tasks and projects' },
];

const tippi = useTippi();
const toast = useToast();
const { agents, refresh: refreshAgents } = useAgents();

const connectors = ref<Connector[]>([]);
const setup = ref<ComposioSetup>({ hasKey: false });
const toolkits = ref<Toolkit[]>([]);
const search = ref('');
const busy = ref(false);
/** The app being signed in to. */
const connecting = ref<Toolkit>();
const selectedId = ref<string>();
const keyOpen = ref(false);
const mcpOpen = ref(false);
const browseAll = ref(false);
/** The app the user tried to connect before there was a key: connected once the key is saved. */
const waitingForKey = ref<Toolkit>();

const term = computed(() => search.value.trim().toLowerCase());
const matches = (connector: Connector) =>
  !term.value || `${connector.name} ${connector.detail}`.toLowerCase().includes(term.value);
const apps = computed(() => connectors.value.filter((each) => each.kind === 'composio' && matches(each)));
const servers = computed(() => connectors.value.filter((each) => each.kind === 'mcp' && matches(each)));
const connectedKeys = computed(() => new Set(connectors.value.map((connector) => connector.key)));
const offered = computed(() =>
  setup.value.hasKey
    ? toolkits.value
    : POPULAR.filter((toolkit) => !term.value || toolkit.name.toLowerCase().includes(term.value)),
);
const available = computed(() => offered.value.filter((toolkit) => !connectedKeys.value.has(toolkit.slug)));
const shownApps = computed(() =>
  browseAll.value || term.value ? available.value : available.value.slice(0, FIRST_APPS),
);
const selected = computed(() => connectors.value.find((connector) => connector.id === selectedId.value));

const groups = computed(() =>
  [
    { id: 'connected', title: 'Connected', rows: apps.value },
    { id: 'servers', title: 'MCP servers', rows: servers.value },
  ].filter((group) => group.rows.length),
);
/** Groups the user folded away. */
const folded = reactive(new Set<string>());
const fold = (id: string) => (folded.has(id) ? folded.delete(id) : folded.add(id));
const searchInput = useTemplateRef<{ inputRef?: HTMLInputElement }>('searchInput');

function agentsWith(connector: Connector) {
  const names = agents.value.filter((agent) => agent.access.connectors.includes(connector.key)).map((agent) => agent.name);
  return names.length ? names.join(', ') : 'None yet';
}

function rowActions(connector: Connector): DropdownMenuItem[] {
  return [
    { label: 'Details', icon: 'i-tabler-adjustments', onSelect: () => (selectedId.value = connector.id) },
    { label: 'Rename account', icon: 'i-tabler-pencil', onSelect: () => startRename(connector) },
    ...(connector.kind === 'composio'
      ? [
          {
            label: 'Connect another account',
            icon: 'i-tabler-plus',
            onSelect: () => connect({ slug: connector.key, name: connector.name, description: '' }),
          },
        ]
      : []),
    { label: 'Disconnect', icon: 'i-tabler-plug-connected-x', color: 'error' as const, onSelect: () => remove(connector) },
  ];
}

/** Telling an app's accounts apart, e.g. "work" and "personal": agents see these names too. */
const renaming = ref<Connector>();
const label = ref('');
function startRename(connector: Connector) {
  renaming.value = connector;
  label.value = connector.label;
}
const saveLabel = () =>
  run(async () => {
    const connector = renaming.value;
    if (!connector) return;
    await tippi.connectors.update(connector.id, { label: label.value });
    renaming.value = undefined;
    connectors.value = await tippi.connectors.list();
  }, 'Could not rename the account');

async function run(action: () => Promise<unknown>, failure: string) {
  busy.value = true;
  try {
    await action();
  } catch (error) {
    toast.add({ title: failure, description: errorMessage(error), color: 'error' });
  } finally {
    busy.value = false;
  }
}

async function load() {
  [connectors.value, setup.value] = await Promise.all([tippi.connectors.list(), tippi.connectors.composio()]);
  if (setup.value.hasKey) await findToolkits();
}

async function findToolkits() {
  toolkits.value = await tippi.connectors.toolkits(search.value.trim() || undefined);
}

function connect(toolkit: Toolkit) {
  if (!setup.value.hasKey) {
    waitingForKey.value = toolkit;
    keyOpen.value = true;
    return;
  }
  connecting.value = toolkit;
}

function connected(connector: Connector) {
  connecting.value = undefined;
  selectedId.value = connector.id;
  return run(load, 'Could not load connectors');
}

async function connectCancelled() {
  connecting.value = undefined;
  await run(load, 'Could not load connectors');
  pollPending();
}

/** A sign-in without a popup, as when this page was closed during it, may still finish. */
function pollPending() {
  if (connectors.value.some((connector) => connector.status === 'pending')) poll(Date.now());
}

let pollTimer: ReturnType<typeof setTimeout> | undefined;
function poll(startedAt: number) {
  // Each cancelled sign-in asks for this again: one check at a time is enough.
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    try {
      connectors.value = await tippi.connectors.refresh();
    } catch (error) {
      toast.add({ title: 'Could not check the sign-in', description: errorMessage(error), color: 'error' });
      return;
    }
    const waiting = connectors.value.some((connector) => connector.status === 'pending');
    if (waiting && Date.now() - startedAt < POLL_LIMIT_MS) poll(startedAt);
  }, POLL_MS);
}

const remove = (connector: Connector) =>
  run(async () => {
    await tippi.connectors.remove(connector.id);
    if (selectedId.value === connector.id) selectedId.value = undefined;
    await load();
  }, `Could not disconnect ${connector.name}`);

async function keySaved() {
  const toolkit = waitingForKey.value;
  keyOpen.value = false;
  await run(load, 'Could not load connectors');
  if (toolkit && setup.value.hasKey) connect(toolkit);
}
watch(keyOpen, (open) => {
  if (!open) waitingForKey.value = undefined;
});

function serverAdded() {
  mcpOpen.value = false;
  return run(load, 'Could not load connectors');
}

defineShortcuts({ '/': () => searchInput.value?.inputRef?.focus() });

let searchTimer: ReturnType<typeof setTimeout> | undefined;
watch(search, () => {
  clearTimeout(searchTimer);
  if (setup.value.hasKey) searchTimer = setTimeout(() => run(findToolkits, 'Could not search'), 300);
});

onMounted(() =>
  run(async () => {
    await Promise.all([load(), refreshAgents()]);
    pollPending();
  }, 'Could not load connectors'),
);
</script>

<template>
  <UDashboardPanel id="connectors" :ui="{ body: 'flex-row gap-0 p-0 sm:gap-0 sm:p-0' }">
    <template #body>
      <div class="flex min-w-0 flex-1 flex-col">
        <TopBar v-if="onPhone" title="Connectors" back="/settings">
          <template #right>
            <UButton icon="i-tabler-plus" color="neutral" variant="ghost" square aria-label="Add MCP server" class="size-9 justify-center" @click="mcpOpen = true" />
          </template>
        </TopBar>
        <div v-if="onPhone" class="shrink-0 px-3.5 pt-3">
          <UInput v-model="search" icon="i-tabler-search" placeholder="Search apps" aria-label="Search connectors and apps" class="w-full" />
        </div>
        <UDashboardNavbar v-else title="Connectors" :ui="{ root: 'gap-2', title: 'flex-1' }">
          <template #right>
            <UInput
              ref="searchInput"
              v-model="search"
              icon="i-tabler-search"
              placeholder="Search apps"
              aria-label="Search connectors and apps"
              class="w-55"
            >
              <template #trailing>
                <UKbd value="/" />
              </template>
            </UInput>
            <UButton label="Add MCP server" icon="i-tabler-plus" color="neutral" variant="soft" @click="mcpOpen = true" />
          </template>
        </UDashboardNavbar>
        <div class="min-h-0 flex-1 overflow-y-auto">
          <div class="tp-stagger mx-auto flex w-full max-w-180 flex-col gap-5 px-8 pt-5 pb-14 max-md:px-3.5">
            <p class="flex flex-wrap items-center gap-x-2 gap-y-1 px-2.5 text-[12.5px] text-(--text-3)">
              <UIcon name="i-tabler-shield-check" class="size-3.5" />
              <span v-if="setup.hasKey">Apps connect through Composio with your own key, straight from {{ thisComputer }}.</span>
              <span v-else>Add your own Composio key to connect apps. The tippi relay isn’t available yet.</span>
              <button
                type="button"
                class="text-(--text-2) underline underline-offset-2 hover:text-(--text) hover:shadow-none active:scale-100"
                @click="keyOpen = true"
              >
                {{ setup.hasKey ? 'Replace Composio key' : 'Use your own Composio key' }}
              </button>
            </p>

            <section v-for="group in groups" :key="group.id" :aria-labelledby="`${group.id}-heading`">
              <GroupHeader
                :title="group.title"
                :count="group.rows.length"
                :heading-id="`${group.id}-heading`"
                :folded="folded.has(group.id)"
                @update:folded="() => fold(group.id)"
              />
              <ul v-if="!folded.has(group.id)">
                <li
                  v-for="connector in group.rows"
                  :key="connector.id"
                  class="tp-r relative grid h-9 grid-cols-[minmax(150px,1.1fr)_minmax(160px,1.3fr)_minmax(120px,1fr)_120px_26px] items-center gap-3 rounded-md px-2.5 text-[12.5px] max-md:h-11 max-md:grid-cols-[1fr_auto_26px]"
                  :class="{ 'bg-(--selected)': connector.id === selectedId }"
                >
                  <!-- The name's button covers the row, so the whole row opens the details. -->
                  <button
                    type="button"
                    :aria-pressed="connector.id === selectedId"
                    class="flex min-w-0 items-center gap-2.5 text-left font-medium text-(--strong) after:absolute after:inset-0 after:rounded-md hover:shadow-none active:scale-100"
                    @click="selectedId = connector.id"
                  >
                    <BrandLogo :brand="connectorBrand(connector)" :name="connector.name" class="size-4 rounded-sm text-[9.5px]" />
                    <span class="truncate">{{ accountName(connector) }}</span>
                  </button>
                  <span
                    class="truncate text-(--text-2) max-md:hidden"
                    :class="{ 'font-mono text-[11.5px] select-text': connector.kind === 'mcp' }"
                  >{{ connector.detail }}</span>
                  <span class="truncate text-(--text-3) max-md:hidden">{{ agentsWith(connector) }}</span>
                  <ConnectorStatusLabel :status="connector.status" />
                  <UDropdownMenu :items="rowActions(connector)" :content="{ align: 'end' }">
                    <UButton
                      icon="i-tabler-dots"
                      color="neutral"
                      variant="ghost"
                      square
                      class="relative size-6.5"
                      :aria-label="`More actions for ${connector.name}`"
                    />
                  </UDropdownMenu>
                </li>
              </ul>
            </section>

            <section aria-labelledby="add-heading">
              <GroupHeader
                title="Add an app"
                heading-id="add-heading"
                :folded="folded.has('add')"
                @update:folded="() => fold('add')"
              >
                <button
                  v-if="!browseAll && !term && available.length > FIRST_APPS"
                  type="button"
                  class="text-[12px] text-(--text-2) underline underline-offset-2 hover:text-(--text) hover:shadow-none active:scale-100"
                  @click="browseAll = true"
                >
                  Browse all
                </button>
              </GroupHeader>
              <template v-if="!folded.has('add')">
                <p v-if="available.length === 0" class="mt-3 px-2.5 text-[12.5px] text-(--text-3)">
                  {{ term ? `No apps match “${search.trim()}”.` : 'Every app here is connected.' }}
                </p>
                <div v-else class="mt-1.5 grid grid-cols-2 gap-2 max-md:grid-cols-1">
                  <div
                    v-for="toolkit in shownApps"
                    :key="toolkit.slug"
                    class="flex min-w-0 items-center gap-3 rounded-lg border border-(--border) px-3 py-2.5"
                  >
                    <span class="flex size-7.5 shrink-0 items-center justify-center rounded-md border border-(--border) bg-(--raised)">
                      <BrandLogo :brand="appBrand(toolkit.slug)" :name="toolkit.name" class="size-4.5 rounded-sm text-[10.5px]" />
                    </span>
                    <span class="flex min-w-0 flex-1 flex-col gap-px">
                      <span class="truncate text-[13px] font-medium text-(--strong)">{{ toolkit.name }}</span>
                      <span class="truncate text-[12px] text-(--text-3)" :title="toolkit.description">{{ toolkit.description }}</span>
                    </span>
                    <UButton label="Connect" color="neutral" variant="soft" size="xs" :disabled="busy" @click="connect(toolkit)" />
                  </div>
                </div>
              </template>
            </section>
          </div>
        </div>
      </div>

      <ConnectorDetails
        v-if="selected"
        :connector="selected"
        :class="onPhone ? 'phone-screen' : 'w-90 shrink-0 border-s border-(--border) max-md:hidden'"
        @close="selectedId = undefined"
        @remove="remove(selected)"
      />

      <ConnectAppModal
        v-if="connecting"
        :toolkit="connecting"
        @connected="connected"
        @cancelled="connectCancelled"
      />
      <UModal
        v-model:open="keyOpen"
        title="Your Composio key"
        :description="waitingForKey ? `To connect ${waitingForKey.name}, add the key from your Composio project.` : undefined"
      >
        <template #body>
          <ComposioKeyForm @saved="keySaved" />
        </template>
      </UModal>
      <UModal
        :open="renaming !== undefined"
        title="Rename account"
        description="A short name, such as work or personal, so you and your agents can tell accounts apart."
        @update:open="(open: boolean) => { if (!open) renaming = undefined; }"
      >
        <template #body>
          <form id="account-label" @submit.prevent="saveLabel">
            <UInput v-model="label" maxlength="40" placeholder="work" aria-label="Account name" class="w-full" />
          </form>
        </template>
        <template #footer>
          <UButton label="Cancel" color="neutral" variant="ghost" @click="renaming = undefined" />
          <UButton label="Save" type="submit" form="account-label" :loading="busy" />
        </template>
      </UModal>
      <UModal v-model:open="mcpOpen" title="Add an MCP server">
        <template #body>
          <McpServerForm @added="serverAdded" />
        </template>
      </UModal>
    </template>
  </UDashboardPanel>
</template>
