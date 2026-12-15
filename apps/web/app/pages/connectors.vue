<script setup lang="ts">
import type { ComposioSetup, Connector, Toolkit } from '@dotkin/protocol';

const POLL_MS = 2000;
const POLL_LIMIT_MS = 10 * 60 * 1000;

const dotkin = useDotkin();
const toast = useToast();

const connectors = ref<Connector[]>([]);
const setup = ref<ComposioSetup>({ hasKey: false });
const toolkits = ref<Toolkit[]>([]);
const search = ref('');
const apiKey = ref('');
const replacingKey = ref(false);
const busy = ref(false);
/** Sign-in pages opened this visit, in case the browser blocked the new window. */
const signIns = reactive<Record<string, string>>({});
const granting = ref<Connector>();
const grantOpen = ref(false);

const connectedKeys = computed(() => new Set(connectors.value.map((connector) => connector.key)));
const statusColors = { active: 'success', pending: 'warning', failed: 'error' } as const;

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
  [connectors.value, setup.value] = await Promise.all([
    dotkin.connectors.list(),
    dotkin.connectors.composio(),
  ]);
  if (setup.value.hasKey) await findToolkits();
}

async function findToolkits() {
  toolkits.value = await dotkin.connectors.toolkits(search.value.trim() || undefined);
}

const saveKey = () =>
  run(async () => {
    await dotkin.connectors.setComposioKey({ apiKey: apiKey.value });
    apiKey.value = '';
    replacingKey.value = false;
    await load();
    toast.add({ title: 'Composio key saved', color: 'success' });
  }, 'Composio didn’t accept that key');

const connect = (toolkit: Toolkit) =>
  run(async () => {
    const started = await dotkin.connectors.connect({ toolkit: toolkit.slug });
    signIns[started.connector.id] = started.redirectUrl;
    window.open(started.redirectUrl, '_blank', 'noopener');
    connectors.value = await dotkin.connectors.list();
    poll(Date.now());
  }, `Could not connect ${toolkit.name}`);

/** While a sign-in is open in the browser, ask the engine whether it finished. */
function poll(startedAt: number) {
  setTimeout(async () => {
    try {
      connectors.value = await dotkin.connectors.refresh();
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
    await dotkin.connectors.remove(connector.id);
    await load();
  }, `Could not remove ${connector.name}`);

function grant(connector: Connector) {
  granting.value = connector;
  grantOpen.value = true;
}

function summary(connector: Connector): string {
  const { tools } = connector.permissions;
  const changing = tools.filter((tool) => tool.changes).length;
  return `${tools.length} tools, ${changing} of them change things`;
}

onMounted(() =>
  run(async () => {
    await load();
    if (connectors.value.some((connector) => connector.status === 'pending')) poll(Date.now());
  }, 'Could not load connectors'),
);
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="Connectors" />
    </template>

    <template #body>
      <div class="mx-auto flex w-full max-w-2xl flex-col gap-8">
        <UAlert
          color="neutral"
          variant="subtle"
          icon="i-lucide-shield"
          title="Where your connector data goes"
          :description="
            setup.hasKey
              ? 'You use your own Composio key, so calls go straight from this Mac to Composio, not through the Dotkin relay.'
              : 'By default, connectors run through Composio via the Dotkin relay, which passes your data along without storing it. Until the relay is available, add your own Composio key: calls then go straight from this Mac to Composio.'
          "
        />

        <section v-if="connectors.length" class="flex flex-col gap-3">
          <h2 class="font-medium">Connected</h2>
          <UCard v-for="connector in connectors" :key="connector.id" :ui="{ body: 'flex items-center gap-3' }">
            <UIcon :name="connector.kind === 'mcp' ? 'i-lucide-server' : 'i-lucide-plug'" class="size-5 text-muted" />
            <div class="min-w-0 flex-1">
              <p class="flex items-center gap-2 font-medium">
                {{ connector.name }}
                <UBadge :label="connector.status" :color="statusColors[connector.status]" variant="subtle" size="sm" />
              </p>
              <p class="truncate text-sm text-muted">{{ connector.detail }}</p>
              <p v-if="connector.status === 'active'" class="text-sm text-muted">{{ summary(connector) }}</p>
              <p v-else-if="connector.status === 'pending'" class="text-sm text-muted">
                Finish signing in, in your browser.
                <ULink v-if="signIns[connector.id]" :to="signIns[connector.id]" target="_blank">Open the sign-in page</ULink>
              </p>
            </div>
            <UButton
              v-if="connector.status === 'active'"
              label="Agents"
              icon="i-lucide-users"
              color="neutral"
              variant="outline"
              @click="grant(connector)"
            />
            <UButton
              icon="i-lucide-trash-2"
              color="neutral"
              variant="ghost"
              aria-label="Remove"
              :disabled="busy"
              @click="remove(connector)"
            />
          </UCard>
        </section>

        <section class="flex flex-col gap-3">
          <h2 class="font-medium">Apps through Composio</h2>
          <UForm v-if="!setup.hasKey || replacingKey" :state="{ apiKey }" class="flex flex-col gap-3" @submit="saveKey">
            <UFormField label="Composio API key" hint="From your Composio project settings">
              <UInput v-model="apiKey" type="password" autocomplete="off" class="w-full" />
            </UFormField>
            <p class="text-sm text-muted">Stored encrypted, with the key in your macOS Keychain.</p>
            <div>
              <UButton type="submit" label="Check and save" :loading="busy" />
            </div>
          </UForm>
          <template v-else>
            <UForm :state="{ search }" class="flex gap-2" @submit="run(findToolkits, 'Could not search')">
              <UInput v-model="search" icon="i-lucide-search" placeholder="Gmail, Slack, GitHub…" class="flex-1" />
              <UButton type="submit" label="Search" color="neutral" variant="outline" />
            </UForm>
            <UCard
              v-for="toolkit in toolkits.filter((found) => !connectedKeys.has(found.slug))"
              :key="toolkit.slug"
              :ui="{ body: 'flex items-center gap-3' }"
            >
              <div class="min-w-0 flex-1">
                <p class="font-medium">{{ toolkit.name }}</p>
                <p class="line-clamp-2 text-sm text-muted">{{ toolkit.description }}</p>
              </div>
              <UButton label="Connect" :disabled="busy" @click="connect(toolkit)" />
            </UCard>
            <div>
              <UButton label="Replace Composio key" color="neutral" variant="link" @click="replacingKey = true" />
            </div>
          </template>
        </section>

        <section class="flex flex-col gap-3">
          <h2 class="font-medium">Add an MCP server</h2>
          <McpServerForm @added="run(load, 'Could not load connectors')" />
        </section>
      </div>

      <ConnectorGrant v-if="granting" v-model:open="grantOpen" :connector="granting" />
    </template>
  </UDashboardPanel>
</template>
