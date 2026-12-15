<script setup lang="ts">
import type {
  Agent,
  AgentUsage,
  Authority,
  Budget,
  ModelAlias,
  MonthlyLimit,
  Session,
} from '@dotkin/protocol';

const route = useRoute();
const agentId = computed(() => String(route.params.id));
const dotkin = useDotkin();
const toast = useToast();
const { refresh: refreshAgents } = useAgents();

const agent = ref<Agent>();
const usage = ref<AgentUsage>();
const sessions = ref<Session[]>([]);
const aliases = ref<ModelAlias[]>([]);
/** Select items can't have an empty value; '-' can never be an alias name. */
const NO_FALLBACK = '-';
const edit = reactive({ name: '', jobDescription: '', model: '', fallbackModel: '' });
const confirmFire = ref(false);

async function load() {
  const id = agentId.value;
  [agent.value, usage.value, sessions.value, aliases.value] = await Promise.all([
    dotkin.agents.get(id),
    dotkin.agents.usage(id),
    dotkin.sessions.list(id),
    dotkin.models.aliases(),
  ]);
  edit.name = agent.value.name;
  edit.jobDescription = agent.value.jobDescription;
  edit.model = agent.value.model;
  edit.fallbackModel = agent.value.fallbackModel ?? NO_FALLBACK;
}

async function act(action: () => Promise<unknown>, done: string) {
  try {
    await action();
    await Promise.all([load(), refreshAgents()]);
    toast.add({ title: done, color: 'success' });
  } catch (error) {
    toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
  }
}

const save = () =>
  act(
    () =>
      dotkin.agents.update(agentId.value, {
        name: edit.name,
        jobDescription: edit.jobDescription,
        model: edit.model,
        fallbackModel: edit.fallbackModel === NO_FALLBACK ? null : edit.fallbackModel,
      }),
    'Saved',
  );

const setStatus = (status: 'active' | 'paused') =>
  act(
    () => dotkin.agents.update(agentId.value, { status }),
    status === 'paused' ? 'Paused' : 'Resumed',
  );

const saveLadder = (authority: Authority, shadow?: boolean) =>
  act(() => dotkin.agents.update(agentId.value, { authority, shadow }), 'Ladder saved');
const saveLimits = (budget: Budget, monthlyLimit: MonthlyLimit) =>
  act(() => dotkin.agents.update(agentId.value, { budget, monthlyLimit }), 'Budgets saved');

async function fire() {
  await act(() => dotkin.agents.fire(agentId.value), 'Agent let go');
  await navigateTo('/');
}

async function newChat() {
  const session = await dotkin.sessions.create({ agentId: agentId.value });
  await navigateTo(`/chat/${session.id}`);
}

const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`;
const day = (at: number) => new Date(at).toLocaleDateString();

watch(agentId, load);
onMounted(load);
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar :title="agent?.name ?? 'Agent'">
        <template #right>
          <UButton
            label="Memory"
            icon="i-lucide-brain"
            color="neutral"
            variant="outline"
            :to="`/memory?agent=${agentId}`"
          />
          <UButton label="New chat" icon="i-lucide-message-square-plus" @click="newChat" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div v-if="agent" class="mx-auto flex w-full max-w-3xl flex-col gap-8">
        <div class="flex flex-wrap items-center gap-2">
          <UBadge :label="agent.status" :color="agent.status === 'active' ? 'success' : 'warning'" variant="subtle" />
          <UBadge
            v-if="agent.shadowUntil && agent.shadowUntil > Date.now()"
            :label="`Shadow week until ${day(agent.shadowUntil)}`"
            color="info"
            variant="subtle"
          />
          <UBadge v-if="agent.roleId" :label="`Role: ${agent.roleId}`" color="neutral" variant="subtle" />
        </div>

        <section v-if="usage" class="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <UCard>
            <p class="text-sm text-muted">Tasks</p>
            <p class="text-lg font-medium">{{ usage.tasks }}</p>
          </UCard>
          <UCard>
            <p class="text-sm text-muted">Tokens</p>
            <p class="text-lg font-medium">
              {{ (usage.inputTokens + usage.outputTokens).toLocaleString() }}
            </p>
          </UCard>
          <UCard>
            <p class="text-sm text-muted">Estimated cost</p>
            <p class="text-lg font-medium">{{ dollars(usage.costMicros) }}</p>
          </UCard>
          <UCard>
            <p class="text-sm text-muted">Time working</p>
            <p class="text-lg font-medium">{{ minutes(usage.timeMs) }}</p>
          </UCard>
        </section>

        <section class="flex flex-col gap-2">
          <h2 class="font-medium">Chats</h2>
          <UButton
            v-for="session in sessions"
            :key="session.id"
            :label="session.title"
            :to="`/chat/${session.id}`"
            color="neutral"
            variant="ghost"
            icon="i-lucide-message-square"
            class="justify-start"
          />
        </section>

        <AgentGoals :agent-id="agent.id" />
        <AgentLadder :agent="agent" @change="saveLadder" />
        <AgentLimits :agent="agent" :usage="usage" @change="saveLimits" />

        <section class="flex flex-col gap-4">
          <h2 class="font-medium">Job</h2>
          <UFormField label="Name">
            <UInput v-model="edit.name" class="w-full" />
          </UFormField>
          <UFormField label="Job description">
            <UTextarea v-model="edit.jobDescription" :rows="8" autoresize class="w-full" />
          </UFormField>
          <div class="grid gap-4 sm:grid-cols-2">
            <UFormField label="Model">
              <USelect v-model="edit.model" :items="aliases.map((alias) => alias.alias)" class="w-full" />
            </UFormField>
            <UFormField label="Fallback model">
              <USelect
                v-model="edit.fallbackModel"
                :items="[{ label: 'None', value: NO_FALLBACK }, ...aliases.map((alias) => alias.alias)]"
                class="w-full"
              />
            </UFormField>
          </div>
          <div class="flex gap-2">
            <UButton label="Save" @click="save" />
            <UButton
              v-if="agent.status === 'active'"
              label="Pause"
              color="neutral"
              variant="outline"
              @click="setStatus('paused')"
            />
            <UButton v-else label="Resume" color="neutral" variant="outline" @click="setStatus('active')" />
            <UButton label="Let go" color="error" variant="ghost" class="ms-auto" @click="confirmFire = true" />
          </div>
        </section>
      </div>

      <UModal
        v-model:open="confirmFire"
        title="Let this agent go?"
        description="It stops working. Its chats, tasks and usage stay readable."
      >
        <template #footer>
          <UButton label="Cancel" color="neutral" variant="ghost" @click="confirmFire = false" />
          <UButton label="Let go" color="error" @click="fire" />
        </template>
      </UModal>
    </template>
  </UDashboardPanel>
</template>
