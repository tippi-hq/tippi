<script setup lang="ts">
import type { Attachment } from '@tippi/protocol';

// A new chat. The first run goes to setup first (J1), and with no agent yet, to hiring one (J2).
const tippi = useTippi();
const toast = useToast();
const { agents, loaded, refresh: refreshAgents } = useAgents();
const { sessions, upsert } = useSessions();
const { open: openTab } = useChatTabs();

const prompt = ref('');
const files = ref<File[]>([]);
const sending = ref(false);
const agentId = ref<string>();

const choices = computed(() =>
  agents.value
    .filter((agent) => agent.status === 'active')
    .map((agent) => ({
      label: agent.name,
      value: agent.id,
      description: agent.models[0]?.modelId,
      agent,
    })),
);

const { newChatAgent } = usePreferences();

/** The one chosen in Settings, else the agent of the latest chat, else the first one hired. */
function defaultAgent() {
  const active = new Set(choices.value.map((choice) => choice.value));
  if (active.has(newChatAgent.value)) return newChatAgent.value;
  return sessions.value.find((session) => active.has(session.agentId))?.agentId ?? choices.value[0]?.value;
}

async function send() {
  const content = prompt.value.trim() || (files.value.length ? 'See the attached files.' : '');
  if (!content || !agentId.value) return;
  sending.value = true;
  try {
    const session = await tippi.sessions.create({ agentId: agentId.value });
    upsert(session);
    const attachments: Attachment[] = [];
    for (const file of files.value) attachments.push(await tippi.sessions.upload(session.id, file, file.name));
    await tippi.sessions.send(session.id, { content, attachments });
    openTab(session.id);
    await navigateTo(`/chat/${session.id}`);
  } catch (error) {
    toast.add({ title: 'Could not start the chat', description: errorMessage(error), color: 'error' });
  } finally {
    sending.value = false;
  }
}

onMounted(async () => {
  if ((await tippi.models.sources()).length === 0) return navigateTo('/welcome', { replace: true });
  if (!loaded.value) await refreshAgents();
  agentId.value ??= defaultAgent();
});
watch(choices, () => {
  agentId.value ??= defaultAgent();
});
</script>

<template>
  <UDashboardPanel id="new-chat">
    <template #body>
      <Teleport defer to="#top-bar">
        <UDashboardNavbar :ui="{ root: 'h-10 border-b-0', left: 'flex-1' }">
          <template #left>
            <ChatTabs />
          </template>
        </UDashboardNavbar>
      </Teleport>
      <div class="tp-stagger mx-auto flex h-full w-full max-w-174 flex-col justify-center gap-6 pb-24">
        <template v-if="loaded && choices.length === 0">
          <div class="flex flex-col gap-2">
            <h1 class="text-[20px] leading-7 font-semibold tracking-[-0.015em] text-(--strong)">Hire your first agent</h1>
            <p class="text-[13.5px] leading-[21px] text-(--text-2)">
              Agents do the work. Each has its own job, personality and models. Start from a role and make it yours.
            </p>
          </div>
          <div>
            <UButton label="Hire an agent" icon="i-tabler-user-plus" size="md" to="/hire" />
          </div>
        </template>
        <template v-else>
          <h1 class="text-[20px] leading-7 font-semibold tracking-[-0.015em] text-(--strong)">What should we work on?</h1>
          <ChatComposer
            v-model="prompt"
            v-model:files="files"
            :status="sending ? 'submitted' : 'ready'"
            :disabled="!agentId"
            placeholder="Ask, or attach files"
            focus-on-open
            @submit="send"
          >
            <template #agent>
              <USelectMenu
                v-model="agentId"
                :items="choices"
                value-key="value"
                :search-input="false"
                variant="ghost"
                aria-label="Agent"
                :content="{ align: 'start' }"
                :ui="{ content: 'w-60' }"
                class="h-6.5 min-w-0 text-(--text-2)"
              >
                <template #item-leading="{ item }">
                  <AgentAvatar :agent="item.agent" class="size-6" />
                </template>
                <template #content-bottom>
                  <div class="border-t border-(--border) p-1">
                    <UButton
                      label="Hire an agent"
                      icon="i-tabler-user-plus"
                      color="neutral"
                      variant="ghost"
                      to="/hire"
                      block
                      class="h-7 justify-start px-2 text-[12.5px] text-(--text)"
                    />
                  </div>
                </template>
              </USelectMenu>
            </template>
          </ChatComposer>
        </template>
      </div>
    </template>
  </UDashboardPanel>
</template>
