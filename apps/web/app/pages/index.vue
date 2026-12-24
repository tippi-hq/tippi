<script setup lang="ts">
import type { Attachment, Session } from '@tippi/protocol';

// A new chat. The first run goes to setup first (J1), and with no agent yet, to hiring one (J2).
const tippi = useTippi();
const toast = useToast();
const { agents, loaded, refresh: refreshAgents } = useAgents();
const { listed, upsert } = useSessions();
const { open: openTab } = useChatTabs();
const { projects, loaded: projectsLoaded, refresh: refreshProjects } = useProjects();
const lastProject = useLastProject();
const outbox = useOutbox();

const { text: prompt, files, agentId } = useDraft(() => NEW_CHAT_DRAFT);
const sending = ref(false);

const project = computed(() => startingProject(projects.value, lastProject.value));
const projectChoices = computed(() =>
  projects.value
    .filter((each) => each.archivedAt === null)
    .map((each) => ({ label: each.name, value: each.id, projectIcon: each.icon })),
);
// Only agents switched on in the project can work in it.
const choices = computed(() =>
  agents.value
    .filter((agent) => agent.status === 'active' && (!project.value || project.value.agentIds.includes(agent.id)))
    .map((agent) => ({
      label: agent.name,
      value: agent.id,
      description: agent.models[0]?.modelId,
      agent,
    })),
);
/**
 * False until agents and projects load: an agent kept with a draft may have been paused or let go
 * since, or not be switched on in the project.
 */
const agentActive = computed(() => choices.value.some((choice) => choice.value === agentId.value));

const { newChatAgent } = usePreferences();
const offline = useEngineOffline();

/**
 * The draft's agent while it's still active, else the one chosen in Settings, else the agent of the
 * latest chat, else the first one hired.
 */
function defaultAgent() {
  const active = new Set(choices.value.map((choice) => choice.value));
  if (agentId.value && active.has(agentId.value)) return agentId.value;
  if (active.has(newChatAgent.value)) return newChatAgent.value;
  return listed.value.find((session) => active.has(session.agentId))?.agentId ?? choices.value[0]?.value;
}

async function sendFirst(session: Session, content: string) {
  // The answer to a phone may be lost, and trying again must not send the message twice.
  if (onPhone) return outbox.add({ sessionId: session.id, content, files: files.value });
  const attachments: Attachment[] = [];
  for (const file of files.value) attachments.push(await tippi.sessions.upload(session.id, file, file.name));
  await tippi.sessions.send(session.id, { content, attachments });
}

async function send() {
  const content = prompt.value.trim() || (files.value.length ? 'See the attached files.' : '');
  if (!content || !agentId.value || !agentActive.value) return;
  sending.value = true;
  try {
    const session = await tippi.sessions.create({ agentId: agentId.value, projectId: project.value?.id });
    upsert(session);
    await sendFirst(session, content);
    openTab(session.id);
    await navigateTo(`/chat/${session.id}`);
    // After leaving, so the box doesn't empty while the chat opens.
    discardDraft(NEW_CHAT_DRAFT);
  } catch (error) {
    toast.add({ title: 'Could not start the chat', description: errorMessage(error), color: 'error' });
  } finally {
    sending.value = false;
  }
}

onMounted(async () => {
  if ((await tippi.models.sources()).length === 0) return navigateTo('/welcome', { replace: true });
  if (!loaded.value) await refreshAgents();
  if (!projectsLoaded.value) await refreshProjects();
});
// An agent paused or let go since it was picked, or not switched on in the project, gives way to the
// default.
watch(
  choices,
  () => {
    if (choices.value.length) agentId.value = defaultAgent();
  },
  { immediate: true },
);
</script>

<template>
  <UDashboardPanel id="new-chat">
    <template #body>
      <TopBar title="New chat" />
      <div class="tp-stagger mx-auto flex h-full w-full max-w-174 flex-col justify-center gap-6 pb-24 max-md:pb-4">
        <template v-if="loaded && agents.every((agent) => agent.status !== 'active')">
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
          <div class="flex flex-col gap-1.5">
            <h1 class="flex flex-wrap items-center gap-x-2 text-[20px] leading-7 font-semibold tracking-[-0.015em] text-(--strong)">
              New chat
              <span class="text-(--text-3)">in</span>
              <USelectMenu
                :model-value="project?.id"
                :items="projectChoices"
                value-key="value"
                :search-input="false"
                variant="ghost"
                aria-label="Project"
                :ui="{ base: 'text-[20px] font-semibold text-(--strong)', content: 'w-60' }"
                @update:model-value="(id: string) => (lastProject = id)"
              >
                <template #leading="{ ui }">
                  <TablerIcon v-if="project" :name="project.icon" :class="ui.leadingIcon()" />
                </template>
                <template #item-leading="{ item, ui }">
                  <TablerIcon :name="item.projectIcon" :class="ui.itemLeadingIcon()" />
                </template>
              </USelectMenu>
            </h1>
            <p class="text-[12.5px] text-(--text-3)">
              New chats start in the project you were last in. Agents here can only see this project's chats, files and memory.
            </p>
          </div>
          <ChatComposer
            v-model="prompt"
            v-model:files="files"
            :draft="NEW_CHAT_DRAFT"
            :status="sending ? 'submitted' : 'ready'"
            :disabled="!agentActive || (onPhone && offline)"
            :placeholder="onPhone && offline ? 'Starting a chat needs your computer to be on' : choices.length ? 'Ask, or attach files' : `No agent is switched on in ${project?.name ?? 'this project'}`"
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
