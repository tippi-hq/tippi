<script setup lang="ts">
import type { InboxItem, InboxKind } from '@dotkin/protocol';

const NEEDS_YOU = 'pending';
const HISTORY = 'history';

const dotkin = useDotkin();
const toast = useToast();
const { agents, refresh: refreshAgents } = useAgents();

const view = ref(NEEDS_YOU);
const settingsOpen = ref(false);
const items = ref<InboxItem[]>([]);
const loading = ref(false);
const tabs = [
  { label: 'Needs you', value: NEEDS_YOU, icon: 'i-lucide-inbox' },
  { label: 'History', value: HISTORY, icon: 'i-lucide-history' },
];

const kindLabels: Record<InboxKind, string> = {
  approval: 'Needs approval',
  done: 'Done',
  shadow: 'Would have done',
  finding: 'Worth knowing',
  digest: 'Digest',
  conflict: 'Conflict',
  goal: 'Proposed goal',
};

const shown = computed(() =>
  items.value.filter((item) =>
    view.value === NEEDS_YOU ? item.status === 'pending' : item.status !== 'pending',
  ),
);
const agentName = (agentId: string | null) =>
  agents.value.find((agent) => agent.id === agentId)?.name ?? 'An agent';

async function load() {
  loading.value = true;
  try {
    items.value = await dotkin.inbox.list();
  } catch (error) {
    toast.add({ title: 'Could not load the inbox', description: errorMessage(error), color: 'error' });
  } finally {
    loading.value = false;
  }
}

useEngineEvents((event) => {
  if (event.type !== 'inbox') return;
  const index = items.value.findIndex((item) => item.id === event.item.id);
  if (index === -1) items.value.unshift(event.item);
  else items.value[index] = event.item;
});

onMounted(async () => {
  await refreshAgents();
  await load();
});

/** Edited action input, as JSON text, per item being edited. */
const edits = reactive<Record<string, string>>({});

function startEdit(item: InboxItem) {
  edits[item.id] = JSON.stringify(item.action?.input ?? {}, null, 2);
}

function editedInput(item: InboxItem): Record<string, unknown> | undefined | null {
  const text = edits[item.id];
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Approve, and from now on let the agent do this kind of action itself and report it (PRO-5). */
async function approveAndTrust(item: InboxItem) {
  const agent = agents.value.find((each) => each.id === item.agentId);
  if (!agent || !item.action) return;
  await decide(item, 'approve');
  try {
    await dotkin.agents.update(agent.id, {
      authority: { ...agent.authority, [item.action.actionType]: 'do-then-tell' },
    });
    await refreshAgents();
    toast.add({
      title: `${agent.name} will do “${item.action.actionType}” itself from now on`,
      description: 'Change this on the agent’s page.',
      color: 'success',
    });
  } catch (error) {
    toast.add({ title: 'Could not change its ladder', description: errorMessage(error), color: 'error' });
  }
}

async function decide(item: InboxItem, decision: 'approve' | 'reject' | 'dismiss') {
  const input = decision === 'approve' ? editedInput(item) : undefined;
  if (input === null) {
    toast.add({ title: 'The edited details are not valid JSON', color: 'error' });
    return;
  }
  try {
    const decided = await dotkin.inbox.decide(item.id, { decision, input });
    delete edits[item.id];
    const index = items.value.findIndex((each) => each.id === item.id);
    if (index !== -1) items.value[index] = decided;
  } catch (error) {
    toast.add({ title: 'Could not do that', description: errorMessage(error), color: 'error' });
  }
}
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="Inbox">
        <template #right>
          <UButton
            label="Digests and quiet hours"
            icon="i-lucide-bell"
            color="neutral"
            variant="outline"
            @click="settingsOpen = true"
          />
        </template>
      </UDashboardNavbar>
      <UDashboardToolbar>
        <UTabs v-model="view" :items="tabs" :content="false" size="sm" />
      </UDashboardToolbar>
    </template>

    <template #body>
      <div class="mx-auto flex w-full max-w-3xl flex-col gap-4">
        <p class="sr-only" aria-live="polite">{{ loading ? 'Loading' : `${shown.length} ${shown.length === 1 ? 'item' : 'items'}` }}</p>
        <p v-if="!loading && shown.length === 0" class="text-muted">
          {{
            view === NEEDS_YOU
              ? 'Nothing needs you. Agents ask here before anything leaves Dotkin.'
              : 'Nothing decided yet.'
          }}
        </p>

        <ul class="flex flex-col gap-3">
          <li v-for="item in shown" :key="item.id">
            <UCard>
              <div class="flex flex-col gap-2">
                <div class="flex flex-wrap items-center gap-2 text-sm text-muted">
                  <UBadge
                    :label="kindLabels[item.kind]"
                    :color="item.kind === 'approval' ? 'warning' : 'neutral'"
                    variant="subtle"
                  />
                  <UBadge v-if="item.urgent" label="Urgent" color="error" variant="subtle" />
                  <span>{{ agentName(item.agentId) }} · {{ new Date(item.createdAt).toLocaleString() }}</span>
                </div>
                <p class="font-medium">{{ item.title }}</p>
                <p v-if="item.body" class="whitespace-pre-wrap break-words">{{ item.body }}</p>
                <p class="text-sm text-muted">{{ item.why }}</p>

                <ul v-if="item.evidence.length" class="flex flex-col gap-1 text-sm">
                  <li v-for="(evidence, index) in item.evidence" :key="index">
                    <ULink v-if="evidence.url" :to="evidence.url" target="_blank" class="text-primary">
                      {{ evidence.label }}
                    </ULink>
                    <span v-else>{{ evidence.label }}</span>
                    <span class="text-muted"> · {{ evidence.source }}</span>
                  </li>
                </ul>

                <template v-if="item.action">
                  <UTextarea
                    v-if="edits[item.id] !== undefined"
                    v-model="edits[item.id]"
                    :rows="6"
                    autoresize
                    class="w-full font-mono text-sm"
                    aria-label="Details of the action"
                  />
                  <pre
                    v-else
                    class="overflow-x-auto rounded-md bg-elevated p-3 text-sm"
                  >{{ JSON.stringify(item.action.input, null, 2) }}</pre>
                </template>

                <div v-if="item.status === 'pending'" class="flex flex-wrap gap-2">
                  <template v-if="item.kind === 'approval'">
                    <UButton
                      :label="edits[item.id] !== undefined ? 'Approve with changes' : 'Approve'"
                      icon="i-lucide-check"
                      @click="decide(item, 'approve')"
                    />
                    <UButton
                      v-if="item.action && edits[item.id] === undefined && item.agentId"
                      label="Approve and always allow"
                      icon="i-lucide-shield-check"
                      color="neutral"
                      variant="outline"
                      @click="approveAndTrust(item)"
                    />
                    <UButton
                      v-if="item.action && edits[item.id] === undefined"
                      label="Edit"
                      icon="i-lucide-pencil"
                      color="neutral"
                      variant="outline"
                      @click="startEdit(item)"
                    />
                    <UButton
                      label="Reject"
                      icon="i-lucide-x"
                      color="error"
                      variant="outline"
                      @click="decide(item, 'reject')"
                    />
                  </template>
                  <template v-else-if="item.kind === 'conflict'">
                    <UButton label="Do it as asked" icon="i-lucide-check" @click="decide(item, 'approve')" />
                    <UButton
                      label="Leave it"
                      color="neutral"
                      variant="outline"
                      @click="decide(item, 'reject')"
                    />
                  </template>
                  <template v-else-if="item.kind === 'goal'">
                    <UButton label="Confirm goal" icon="i-lucide-target" @click="decide(item, 'approve')" />
                    <UButton
                      label="Turn down"
                      color="neutral"
                      variant="outline"
                      @click="decide(item, 'reject')"
                    />
                  </template>
                  <UButton
                    v-else
                    label="Dismiss"
                    color="neutral"
                    variant="outline"
                    @click="decide(item, 'dismiss')"
                  />
                </div>
                <p v-else class="text-sm text-muted">
                  {{ item.status === 'done' ? 'Done' : item.status[0]?.toUpperCase() + item.status.slice(1) }}
                  <template v-if="item.note"> · {{ item.note }}</template>
                </p>
              </div>
            </UCard>
          </li>
        </ul>
      </div>
      <AttentionSettings v-model:open="settingsOpen" />
    </template>
  </UDashboardPanel>
</template>
