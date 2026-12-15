<script setup lang="ts">
import type { Connector } from '@dotkin/protocol';

/** Grant a connector to agents, showing what it may do first (CON-4). */
const props = defineProps<{ connector: Connector }>();
const open = defineModel<boolean>('open', { required: true });

const dotkin = useDotkin();
const toast = useToast();
const { agents, refresh } = useAgents();
const chosen = ref<string[]>([]);
const saving = ref(false);

const changing = computed(() => props.connector.permissions.tools.filter((tool) => tool.changes));
const reading = computed(() => props.connector.permissions.tools.filter((tool) => !tool.changes));

watch(open, async (isOpen) => {
  if (!isOpen) return;
  await refresh();
  chosen.value = agents.value
    .filter((agent) => agent.access.connectors.includes(props.connector.key))
    .map((agent) => agent.id);
});

function toggle(agentId: string, on: boolean | 'indeterminate') {
  chosen.value = on === true
    ? [...chosen.value, agentId]
    : chosen.value.filter((id) => id !== agentId);
}

async function save() {
  saving.value = true;
  try {
    const key = props.connector.key;
    for (const agent of agents.value) {
      const has = agent.access.connectors.includes(key);
      const wants = chosen.value.includes(agent.id);
      if (has === wants) continue;
      const connectors = wants
        ? [...agent.access.connectors, key]
        : agent.access.connectors.filter((existing) => existing !== key);
      await dotkin.agents.update(agent.id, { access: { ...agent.access, connectors } });
    }
    await refresh();
    open.value = false;
    toast.add({ title: 'Access updated', color: 'success' });
  } catch (error) {
    toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <UModal v-model:open="open" :title="`Who may use ${connector.name}?`">
    <template #body>
      <div class="flex flex-col gap-5 text-sm">
        <section v-if="changing.length" class="flex flex-col gap-1">
          <h3 class="font-medium">Can change things, after asking you</h3>
          <p class="text-muted">
            These go through approvals: an agent asks first until you trust it with them.
          </p>
          <ul class="list-disc ps-5">
            <li v-for="tool in changing" :key="tool.name">{{ tool.title }}</li>
          </ul>
        </section>
        <section v-if="reading.length" class="flex flex-col gap-1">
          <h3 class="font-medium">Can read</h3>
          <ul class="list-disc ps-5">
            <li v-for="tool in reading" :key="tool.name">{{ tool.title }}</li>
          </ul>
        </section>
        <section v-if="connector.permissions.scopes.length" class="flex flex-col gap-1">
          <h3 class="font-medium">Account permissions</h3>
          <ul class="list-disc ps-5 break-all text-muted">
            <li v-for="scope in connector.permissions.scopes" :key="scope">{{ scope }}</li>
          </ul>
        </section>
        <section class="flex flex-col gap-2">
          <h3 class="font-medium">Agents</h3>
          <p v-if="agents.length === 0" class="text-muted">No agents hired yet.</p>
          <UCheckbox
            v-for="agent in agents"
            :key="agent.id"
            :label="agent.name"
            :model-value="chosen.includes(agent.id)"
            @update:model-value="(on) => toggle(agent.id, on)"
          />
        </section>
      </div>
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
      <UButton label="Save" :loading="saving" @click="save" />
    </template>
  </UModal>
</template>
