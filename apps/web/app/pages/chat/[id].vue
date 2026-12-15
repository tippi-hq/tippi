<script setup lang="ts">
import type { Agent, Approval, Attachment, Message, ServerEvent, Session } from '@dotkin/protocol';

const route = useRoute();
const sessionId = computed(() => String(route.params.id));
const dotkin = useDotkin();
const toast = useToast();
const connected = useEngineConnected();

const session = ref<Session>();
const agent = ref<Agent>();
const messages = ref<Message[]>([]);
const approvals = ref<Approval[]>([]);
const prompt = ref('');
const sending = ref(false);
/** Files picked for the next message; uploaded when it is sent (CHAT-3). */
const files = ref<File[]>([]);
/** The workspace pane opens by itself when the sandbox starts working (J4). */
const paneOpen = ref(false);

const streamingReply = computed(() =>
  messages.value.find((message) => message.author === 'agent' && message.status === 'streaming'),
);
/** Messages and approval requests, in the order they happened. */
const timeline = computed(() =>
  [
    ...messages.value.map((message) => ({ kind: 'message' as const, id: message.id, at: message.createdAt, message })),
    ...approvals.value.map((approval) => ({ kind: 'approval' as const, id: approval.id, at: approval.createdAt, approval })),
  ].sort((a, b) => a.at - b.at),
);
const status = computed(() => {
  if (sending.value) return 'submitted';
  return streamingReply.value ? 'streaming' : 'ready';
});

async function load() {
  [messages.value, approvals.value] = await Promise.all([
    dotkin.sessions.messages(sessionId.value),
    dotkin.approvals.list(sessionId.value),
  ]);
  session.value ??= (await dotkin.sessions.list()).find((each) => each.id === sessionId.value);
  if (session.value && !agent.value) agent.value = await dotkin.agents.get(session.value.agentId);
}

function upsertIn<T extends { id: string }>(list: T[], item: T) {
  const index = list.findIndex((each) => each.id === item.id);
  if (index === -1) list.push(item);
  else list[index] = item;
}
const upsert = (message: Message) => upsertIn(messages.value, message);

const FINAL_STATES = ['done', 'failed', 'expired', 'discarded'];

function onEvent(event: ServerEvent) {
  if (
    (event.type === 'sandbox.output' || event.type === 'browser.frame') &&
    event.workspaceId === session.value?.workspaceId
  ) {
    paneOpen.value = true;
  }
  // A reply's stopped or failed status comes from its task, so re-read when one ends.
  if (
    event.type === 'task' &&
    event.task.sessionId === sessionId.value &&
    FINAL_STATES.includes(event.task.state)
  ) {
    load();
    return;
  }
  if (event.type === 'approval' && event.approval.sessionId === sessionId.value) {
    upsertIn(approvals.value, event.approval);
    return;
  }
  if (event.type === 'message' && event.message.sessionId === sessionId.value) {
    upsert(event.message);
    return;
  }
  if (event.type !== 'message.delta' && event.type !== 'message.activity') return;
  if (event.sessionId !== sessionId.value) return;
  const target = messages.value.find((message) => message.id === event.messageId);
  if (target?.status !== 'streaming') return;
  if (event.type === 'message.delta') {
    target.content += event.delta;
    return;
  }
  const index = target.parts.findIndex((part) => part.callId === event.activity.callId);
  if (index === -1) target.parts.push(event.activity);
  else target.parts[index] = event.activity;
}

async function act(action: () => Promise<unknown>) {
  try {
    await action();
  } catch (error) {
    toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
  }
}

async function send() {
  const content = prompt.value.trim() || (files.value.length ? 'See the attached files.' : '');
  if (!content) return;
  sending.value = true;
  await act(async () => {
    const attachments: Attachment[] = [];
    for (const file of files.value) {
      attachments.push(await dotkin.sessions.upload(sessionId.value, file, file.name));
    }
    const { message, reply } = await dotkin.sessions.send(sessionId.value, { content, attachments });
    upsert(message);
    upsert(reply);
    prompt.value = '';
    files.value = [];
  });
  sending.value = false;
}

function decide(approval: Approval, decision: 'approve' | 'decline') {
  return act(async () => upsertIn(approvals.value, await dotkin.approvals.decide(approval.id, { decision })));
}

function stop() {
  const reply = streamingReply.value;
  if (reply) return act(() => dotkin.messages.stop(reply.id));
}

function actions(message: Message) {
  if (message.author !== 'agent' || !message.taskId || message.status === 'streaming') return [];
  const retry = () => act(() => dotkin.messages.retry(message.id).then(upsert));
  return [{ label: 'Retry', icon: 'i-lucide-rotate-ccw', onClick: retry }];
}

useEngineEvents(onEvent);
// Events missed while disconnected are read again, never assumed.
watch(connected, (isConnected) => isConnected && load());
watch(sessionId, () => {
  session.value = undefined;
  agent.value = undefined;
  load();
});
onMounted(load);
</script>

<template>
  <UDashboardPanel :ui="{ body: 'p-0 sm:p-0' }">
    <template #header>
      <UDashboardNavbar :title="agent?.name ?? 'Chat'">
        <template #right>
          <UButton
            icon="i-lucide-panel-right"
            color="neutral"
            variant="ghost"
            :aria-pressed="paneOpen"
            aria-label="Workspace: terminal, browser and files"
            @click="paneOpen = !paneOpen"
          />
          <UButton
            v-if="agent"
            icon="i-lucide-user-cog"
            color="neutral"
            variant="ghost"
            :to="`/agents/${agent.id}`"
            aria-label="Agent settings"
          />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="flex h-full flex-col">
        <div class="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-4 overflow-y-auto px-4 py-6">
          <template v-for="entry in timeline" :key="entry.id">
            <UChatMessage
              v-if="entry.kind === 'message'"
              :id="entry.message.id"
              :role="entry.message.author === 'user' ? 'user' : 'assistant'"
              :side="entry.message.author === 'user' ? 'right' : 'left'"
              :variant="entry.message.author === 'user' ? 'soft' : 'naked'"
              :parts="[]"
              :actions="actions(entry.message)"
            >
              <template #content>
                <div class="flex flex-col gap-2">
                  <UChatTool
                    v-for="part in entry.message.parts"
                    :key="part.callId"
                    :text="part.label"
                    icon="i-lucide-wrench"
                    :loading="part.state === 'running'"
                    :error="part.state === 'failed'"
                    disabled
                  />
                  <ChatMarkdown
                    v-if="entry.message.author === 'agent' && entry.message.content"
                    :value="entry.message.content"
                    :streaming="entry.message.status === 'streaming'"
                  />
                  <p v-else-if="entry.message.content" class="whitespace-pre-wrap">{{ entry.message.content }}</p>
                  <UChatShimmer
                    v-else-if="entry.message.status === 'streaming' && entry.message.parts.length === 0"
                    text="Thinking…"
                  />
                  <MessageAttachments
                    v-if="session"
                    :workspace-id="session.workspaceId"
                    :attachments="entry.message.attachments"
                  />
                  <p v-if="entry.message.status === 'stopped'" class="text-sm text-muted">Stopped.</p>
                  <p v-if="entry.message.status === 'failed'" class="text-sm text-error">
                    This reply failed. Retry it, or check the agent’s models.
                  </p>
                </div>
              </template>
            </UChatMessage>
            <ApprovalCard v-else :approval="entry.approval" @decide="(decision) => decide(entry.approval, decision)" />
          </template>
        </div>

        <div class="mx-auto w-full max-w-3xl px-4 pb-4">
          <UChatPrompt
            v-model="prompt"
            v-model:files="files"
            :attachment="{ removable: true }"
            :disabled="agent?.status !== 'active'"
            @submit="send"
          >
            <template #footer="{ open }">
              <UButton
                icon="i-lucide-paperclip"
                color="neutral"
                variant="ghost"
                aria-label="Attach files"
                @click="open()"
              />
            </template>
            <UChatPromptSubmit :status="status" @stop="stop" />
          </UChatPrompt>
        </div>
      </div>
    </template>
  </UDashboardPanel>
  <UDashboardPanel
    v-if="paneOpen && session"
    id="workspace-pane"
    resizable
    :default-size="35"
    :min-size="25"
    :ui="{ body: 'p-0 sm:p-0' }"
  >
    <template #body>
      <WorkspacePane :workspace-id="session.workspaceId" @close="paneOpen = false" />
    </template>
  </UDashboardPanel>
</template>