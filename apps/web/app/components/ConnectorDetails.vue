<script setup lang="ts">
import type { Connector } from '@tippi/protocol';

/** One connector: where it reaches, what it can do, and which agents may use it (CON-4). */
const props = defineProps<{ connector: Connector }>();
const emit = defineEmits<{ close: []; remove: []; signIn: []; replaceKey: [] }>();

const tippi = useTippi();
const toast = useToast();
const { agents, refresh } = useAgents();
const chosen = ref<string[]>([]);
const saving = ref(false);

const facts = computed(() => [
  {
    label: props.connector.kind === 'mcp' ? 'Runs' : 'App',
    value: props.connector.detail,
    mono: props.connector.kind === 'mcp',
  },
  {
    label: 'Connected',
    value: new Date(props.connector.createdAt).toLocaleDateString(undefined, { dateStyle: 'medium' }),
    mono: false,
  },
  {
    label: 'Route',
    value: props.connector.kind === 'mcp' ? `Directly from ${thisComputer}` : 'Composio, with your own key',
    mono: false,
  },
]);
const granted = computed(() =>
  agents.value.filter((agent) => agent.access.connectors.includes(props.connector.key)).map((agent) => agent.id),
);
const changed = computed(
  () => chosen.value.length !== granted.value.length || chosen.value.some((id) => !granted.value.includes(id)),
);

function toggle(agentId: string, on: boolean) {
  chosen.value = on ? [...chosen.value, agentId] : chosen.value.filter((id) => id !== agentId);
}

async function save() {
  saving.value = true;
  try {
    const key = props.connector.key;
    for (const agent of agents.value) {
      const wants = chosen.value.includes(agent.id);
      if (agent.access.connectors.includes(key) === wants) continue;
      const connectors = wants
        ? [...agent.access.connectors, key]
        : agent.access.connectors.filter((existing) => existing !== key);
      await tippi.agents.update(agent.id, { access: { ...agent.access, connectors } });
    }
    await refresh();
  } catch (error) {
    toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
  } finally {
    saving.value = false;
  }
}

watch(
  () => props.connector.id,
  async () => {
    await refresh();
    chosen.value = granted.value;
  },
  { immediate: true },
);
</script>

<template>
  <aside :aria-label="`${connector.name} connector`" class="flex min-w-0 flex-col">
    <div class="flex h-11 shrink-0 items-center gap-2 border-b border-(--border) ps-3.5 pe-2.5">
      <BrandLogo :brand="connectorBrand(connector)" :name="connector.name" class="size-4.5 rounded-sm text-[10px]" />
      <h2 class="truncate text-[13px] font-semibold text-(--strong)">{{ accountName(connector) }}</h2>
      <UBadge v-if="connector.status === 'active'" label="Connected" />
      <ConnectorStatusLabel v-else :connector="connector" />
      <span class="flex-1" />
      <UButton icon="i-tabler-x" color="neutral" variant="ghost" square class="size-6.5" aria-label="Close details" @click="emit('close')" />
    </div>

    <div class="tp-stagger flex min-h-0 flex-1 flex-col gap-5.5 overflow-y-auto px-4 py-3.5">
      <p v-if="connector.status === 'pending'" class="text-[12.5px] leading-[18px] text-(--text-2)">
        <template v-if="connector.signInUrl && onPhone">Finish signing in on your computer: open Connectors in tippi there.</template>
        <template v-else>Finish signing in, in your browser.</template>
      </p>

      <div v-if="canSignIn(connector)" class="flex items-center justify-between gap-3 text-[12.5px] text-(--text-2)">
        Agents can’t use it until you sign in.
        <UButton label="Sign in" color="neutral" variant="soft" size="xs" @click="emit('signIn')" />
      </div>
      <div v-if="needsKey(connector)" class="flex items-center justify-between gap-3 text-[12.5px] text-(--text-2)">
        Agents can’t use it until you replace its token.
        <UButton label="Replace token" color="neutral" variant="soft" size="xs" class="shrink-0" @click="emit('replaceKey')" />
      </div>

      <dl>
        <div v-for="fact in facts" :key="fact.label" class="flex min-h-6.5 items-center text-[12.5px]">
          <dt class="w-24 shrink-0 text-(--text-3)">{{ fact.label }}</dt>
          <dd class="min-w-0 truncate text-(--text)" :class="{ 'font-mono text-[11.5px] select-text': fact.mono }" :title="fact.value">
            {{ fact.value }}
          </dd>
        </div>
      </dl>

      <section v-if="connector.permissions.tools.length" aria-labelledby="can-do">
        <div class="mb-1 flex items-baseline justify-between">
          <h3 id="can-do" class="text-[12px] font-medium text-(--text-3)">What agents can do</h3>
          <span class="text-[11.5px] text-(--text-3)">every agent you allow</span>
        </div>
        <ul>
          <li
            v-for="tool in connector.permissions.tools"
            :key="tool.name"
            class="flex min-h-8 items-center gap-3 text-[12.5px] leading-[18px]"
          >
            <span class="flex-1 truncate text-(--text)" :title="tool.description">{{ tool.title }}</span>
            <span class="shrink-0 text-[11.5px]" :class="tool.changes ? 'text-(--warn)' : 'text-(--text-3)'">
              {{ tool.changes ? 'Makes changes' : 'Reads only' }}
            </span>
          </li>
        </ul>
      </section>

      <section v-if="connector.permissions.scopes.length" aria-labelledby="scopes">
        <h3 id="scopes" class="mb-1 text-[12px] font-medium text-(--text-3)">Account permissions</h3>
        <ul class="flex flex-col gap-1 font-mono text-[11.5px] break-all text-(--text-2) select-text">
          <li v-for="scope in connector.permissions.scopes" :key="scope">{{ scope }}</li>
        </ul>
      </section>

      <section aria-labelledby="agents">
        <h3 id="agents" class="mb-1 text-[12px] font-medium text-(--text-3)">Agents that may use it</h3>
        <p class="mb-1.5 text-[12px] text-(--text-3)">
          Access is to {{ connector.name }}: an agent may use each {{ connector.name }} account switched on in its project.
        </p>
        <p v-if="agents.length === 0" class="text-[12.5px] text-(--text-3)">No agents hired yet.</p>
        <label
          v-for="agent in agents"
          :key="agent.id"
          class="tp-c -ms-1.5 flex h-7 w-full items-center gap-2.5 rounded-md px-1.5 text-[12.5px] text-(--text) has-focus-visible:outline-2 has-focus-visible:outline-(--focus)"
        >
          <input
            type="checkbox"
            :checked="chosen.includes(agent.id)"
            class="sr-only"
            @change="toggle(agent.id, !chosen.includes(agent.id))"
          />
          <span
            class="flex size-3.5 shrink-0 items-center justify-center rounded-sm border"
            :class="chosen.includes(agent.id) ? 'border-(--primary) bg-(--primary)' : 'border-(--border-strong)'"
          >
            <UIcon v-if="chosen.includes(agent.id)" name="i-tabler-check" class="size-2.5 text-(--on-primary) [--icon-stroke:3]" />
          </span>
          {{ agent.name }}
        </label>
        <UButton v-if="changed" label="Save" color="primary" variant="solid" size="xs" class="mt-2" :loading="saving" @click="save" />
      </section>
    </div>

    <div class="flex h-12 shrink-0 items-center justify-end border-t border-(--border) px-3">
      <UButton label="Disconnect" icon="i-tabler-plug-connected-x" color="error" variant="ghost" size="xs" @click="emit('remove')" />
    </div>
  </aside>
</template>
