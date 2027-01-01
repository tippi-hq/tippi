<script setup lang="ts">
import {
  type Agent,
  type Approval,
  type Artifact,
  type Attachment,
  DEFAULT_PERMISSION_MODE,
  type DecideApproval,
  FINAL_TASK_STATES,
  type Message,
  type PermissionMode,
  type ServerEvent,
} from '@tippi/protocol';
import { TippiApiError } from '@tippi/sdk';

type LiveEvent = Extract<ServerEvent, { type: 'message.delta' | 'message.step' }>;

const route = useRoute();
const sessionId = computed(() => String(route.params.id));
const tippi = useTippi();
const toast = useToast();
const connected = useEngineConnected();
const offline = useEngineOffline();
const outbox = useOutbox();
const { sessions, refresh: refreshSessions } = useSessions();
const { agents, loaded: agentsLoaded, nameOf, loadGone } = useAgents();
const { open: openTab, close: closeTab } = useChatTabs();
const appNotifications = useAppNotifications();
const notificationPrompt = useNotificationPrompt();
const scheduledJobs = useScheduledJobs();
const { find: findProject } = useProjects();
const lastProject = useLastProject();
const { unarchive, dialog } = useProjectActions();
const appMode = usePermissionMode();

const agent = ref<Agent>();
const messages = ref<Message[]>([]);
const approvals = ref<Approval[]>([]);
/** The computer is off, and this phone never read the chat. */
const isMissing = ref(false);
/** The message being written, and files for it, uploaded when it is sent (CHAT-3). */
const { text: prompt, files } = useDraft(() => sessionId.value);
const sending = ref(false);
const paneOpen = ref(false);
/** A phone lists the artifacts over the chat, and shows one on a screen of its own. */
const listOpen = ref(false);
const paneTab = ref('artifacts');
/** What the chat's agents made for the user, last changed first (WS-8). */
const artifacts = ref<Artifact[]>([]);
/** The artifact the panel shows; without a version, its newest. */
const shown = ref<ShownArtifact>();
const openFile = useOpenFile();

const session = computed(() => sessions.value.find((each) => each.id === sessionId.value));
const project = computed(() => findProject(session.value?.projectId));
const projectArchived = computed(() => project.value !== undefined && project.value.archivedAt !== null);
/** Switched off in this project, the agent can't reply here. */
const switchedOff = computed(() => !!project.value && !!agent.value && !project.value.agentIds.includes(agent.value.id));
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
/** Whether a reply comes right after the line that says its agent took over. */
function isAfterHandover(index: number, reply: Message) {
  const before = timeline.value[index - 1];
  if (before?.kind !== 'message') return false;
  return before.message.parts.some((part) => part.type === 'chat-assigned' && part.taken && part.to === reply.agentId);
}
/** What this phone still has to send here. One may have arrived although its answer was lost. */
const waiting = computed(() => {
  const arrived = new Set(messages.value.map((message) => message.sendId));
  return outbox.waiting.value.filter((each) => each.sessionId === sessionId.value && !arrived.has(each.id));
});
const status = computed(() => {
  if (sending.value) return 'submitted';
  return streamingReply.value ? 'streaming' : 'ready';
});
/** The chat's own mode, else its agent's, else the app's; picking one sets the chat's own. */
const mode = computed<PermissionMode>({
  get: () =>
    session.value?.permissionMode ?? agent.value?.permissionMode ?? appMode.mode.value ?? DEFAULT_PERMISSION_MODE,
  set: (next) => act(() => tippi.sessions.setPermissionMode(sessionId.value, { mode: next })),
});
/** An archived chat takes no new messages or retries; work already running finishes. */
const archived = computed(() => Boolean(session.value?.archivedAt));
/** Archived itself or in an archived project: it can be read, not continued. */
const readOnly = computed(() => archived.value || projectArchived.value);
/** The agents that can take this chat over. */
const assignable = computed(() =>
  agents.value.filter((each) => each.status === 'active' && project.value?.agentIds.includes(each.id)),
);
/** The agent about to take over. Until it does, nothing is sent: it would go to the agent leaving. */
const nextAgent = computed(() => {
  const next = session.value?.pendingAgentId;
  return next ? (nameOf(next) ?? 'Another agent') : undefined;
});
const waitingOnUser = computed(() => approvals.value.some((approval) => approval.status === 'pending'));
const placeholder = computed(() => {
  if (archived.value) return 'This chat is archived';
  if (nextAgent.value) return `You can write to ${nextAgent.value} once it takes over`;
  if (agent.value?.status === 'paused') return `${agent.value.name} is paused`;
  if (switchedOff.value && agent.value && project.value) return `${agent.value.name} is switched off in ${project.value.name}`;
  if (onPhone && offline.value) return 'Message sends when your computer is back';
  return undefined;
});
const agentLabel = computed(() => {
  const model = agent.value?.models[0]?.modelId;
  return agent.value && (model ? `${agent.value.name} · ${model}` : agent.value.name);
});

function openPane(tab: string) {
  paneTab.value = tab;
  paneOpen.value = true;
}

function showArtifact(next: ShownArtifact) {
  shown.value = next;
  openPane('artifacts');
}

/** From its card in a reply. A narrow window has no side panel, so the file itself opens. */
function openCard(next: ShownArtifact) {
  const version = findVersion(artifacts.value, next);
  if (!version || !session.value || onPhone || window.matchMedia('(min-width: 48rem)').matches) showArtifact(next);
  else openFile.openVersion(session.value.projectId, version);
}

function pickArtifact(next: ShownArtifact) {
  listOpen.value = false;
  showArtifact(next);
}

async function loadArtifacts() {
  const id = sessionId.value;
  const found = await tippi.sessions.artifacts(id);
  if (id === sessionId.value) artifacts.value = found;
}

/** What came while the chat was read, one list per read: applied again to what it read. */
const arrivedWhileLoading = new Set<(LiveEvent | Message | Approval)[]>();
function arrive(what: LiveEvent | Message | Approval) {
  for (const arrived of arrivedWhileLoading) arrived.push(what);
}

/** The read that was started last. One that ends after it says what was, not what is. */
let latestRead: Promise<void> = Promise.resolve();
function load(): Promise<void> {
  const read = readChat(() => latestRead === read);
  latestRead = read;
  return read;
}

async function readChat(isLatest: () => boolean): Promise<void> {
  const id = sessionId.value;
  const arrived: (LiveEvent | Message | Approval)[] = [];
  arrivedWhileLoading.add(arrived);
  try {
    const [found, asked] = await Promise.all([
      tippi.sessions.messages(id),
      tippi.approvals.list(id),
      loadArtifacts(),
      appMode.load(),
    ]);
    if (!isLatest()) return latestRead;
    messages.value = withArrived(found, arrived.filter((each) => 'author' in each));
    approvals.value = asked;
    for (const each of arrived) {
      if ('type' in each) applyLive(each);
      else if ('action' in each) upsertIn(approvals.value, each);
    }
    isMissing.value = false;
  } catch (error) {
    if (!isLatest()) return latestRead;
    // The connection coming back reads it again.
    if (onPhone && wasLost(error)) {
      if (id === sessionId.value && !messages.value.length) isMissing.value = true;
      return;
    }
    // Deleted, perhaps while this app wasn't listening: its tab closes, as on the delete itself.
    if (!(error instanceof TippiApiError && error.status === 404)) throw error;
    // Not the chat shown before it, while the tab closes.
    messages.value = [];
    approvals.value = [];
    artifacts.value = [];
    discardDraft(id);
    await closeTab(id, sessionId.value);
    return;
  } finally {
    arrivedWhileLoading.delete(arrived);
  }
  // A phone may have the chat, but not the jobs in it.
  if (onPhone) act(() => scheduledJobs.loadFor(messages.value, true));
  else await scheduledJobs.loadFor(messages.value, true);
  if (!session.value) await refreshSessions();
  await loadAgent(session.value?.agentId);
}

/** The agent the chat is assigned to now: it changes when the chat does, or changes hands. */
async function loadAgent(agentId: string | undefined) {
  // On a phone, what it saved may be older than what the computer says now.
  if (!agentId || (!onPhone && agent.value?.id === agentId)) return;
  try {
    const found = await tippi.agents.get(agentId);
    if (agentId === session.value?.agentId) agent.value = found;
  } catch (error) {
    // The connection coming back reads it again.
    if (!(onPhone && wasLost(error))) throw error;
  }
}

function assign(agentId: string) {
  // Shown by its session event: the answer may come after a newer one.
  return act(() => tippi.sessions.assign(sessionId.value, { agentId }));
}

function upsertIn<T extends { id: string }>(list: T[], item: T) {
  const index = list.findIndex((each) => each.id === item.id);
  if (index === -1) list.push(item);
  else list[index] = item;
}
const upsert = (message: Message) => upsertIn(messages.value, message);

function onEvent(event: ServerEvent) {
  // A reply's stopped or failed status comes from its task, so re-read when one ends.
  if (event.type === 'task' && event.task.sessionId === sessionId.value && FINAL_TASK_STATES.includes(event.task.state)) {
    load();
    return;
  }
  if (event.type === 'approval' && event.approval.sessionId === sessionId.value) {
    arrive(event.approval);
    upsertIn(approvals.value, event.approval);
    // A step only the user can do happens in the live view.
    if (!onPhone && event.approval.status === 'pending' && event.approval.action.handover) openPane('browser');
    return;
  }
  if (event.type === 'message' && event.message.sessionId === sessionId.value) {
    arrive(event.message);
    upsert(event.message);
    scheduledJobs.loadFor([event.message]);
    const made = event.message.author === 'agent' && event.message.attachments.at(-1);
    // It would cover a phone's whole chat. There the reply's own card opens it.
    if (made && onPhone) act(loadArtifacts);
    else if (made) act(loadArtifacts).then(() => showArtifact({ path: made.path, versionId: made.versionId }));
    return;
  }
  if (event.type !== 'message.delta' && event.type !== 'message.step') return;
  if (event.sessionId !== sessionId.value) return;
  arrive(event);
  applyLive(event);
}

/** Text or a step added to a reply being written; one already in what was read is skipped. */
function applyLive(event: LiveEvent) {
  const target = messages.value.find((message) => message.id === event.messageId);
  if (target?.status !== 'streaming' || event.seq <= (target.seq ?? 0)) return;
  target.seq = event.seq;
  if (event.type === 'message.delta') {
    target.content += event.delta;
    return;
  }
  const index = target.steps.findIndex((step) => step.id === event.step.id);
  if (index === -1) target.steps.push(event.step);
  else target.steps[index] = event.step;
}

/** Returns whether it worked. */
async function act(action: () => Promise<unknown>): Promise<boolean> {
  try {
    await action();
    return true;
  } catch (error) {
    toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
    return false;
  }
}

async function send() {
  const content = prompt.value.trim() || (files.value.length ? 'See the attached files.' : '');
  if (!content) return;
  if (onPhone) {
    // The user may open another chat before it is stored.
    const id = sessionId.value;
    if (await act(() => outbox.add({ sessionId: id, content, files: files.value }))) discardDraft(id);
    return;
  }
  sending.value = true;
  await act(async () => {
    const attachments: Attachment[] = [];
    for (const file of files.value) {
      attachments.push(await tippi.sessions.upload(sessionId.value, file, file.name));
    }
    const { message, reply } = await tippi.sessions.send(sessionId.value, { content, attachments });
    upsert(message);
    upsert(reply);
    discardDraft(sessionId.value);
  });
  sending.value = false;
}

/** Back into the box, before anything that was typed since. */
async function editWaiting(message: WaitingMessage) {
  await outbox.drop(message.id);
  prompt.value = [message.content, prompt.value].filter(Boolean).join('\n\n');
  files.value = [...message.files, ...files.value];
}

function decide(approval: Approval, answer: DecideApproval) {
  return act(async () => upsertIn(approvals.value, await tippi.approvals.decide(approval.id, answer)));
}

/** Hand back: the handover the tab is under is done. */
async function handBack(approvalId: string) {
  const approval = approvals.value.find(
    (each) => each.status === 'pending' && each.id === approvalId,
  );
  if (!approval) return;
  const isDone = await decide(approval, { decision: 'approve', once: true });
  // It covers a phone's whole chat, where the agent goes on.
  if (isDone && onPhone) paneOpen.value = false;
}

function popOut() {
  const projectId = session.value?.projectId;
  if (!projectId) return;
  openPane('browser');
  return act(() => tippi.browser.popOut(projectId));
}

function stop() {
  const reply = streamingReply.value;
  if (reply) return act(() => tippi.messages.stop(reply.id));
}

function retry(message: Message) {
  return act(() => tippi.messages.retry(message.id).then(upsert));
}

/** The project's Artifacts list opens the chat at one of them. */
function showFromLink() {
  const path = route.query.artifact;
  if (typeof path === 'string') showArtifact({ path });
}

/** A notification opens the chat at what it was about. */
async function scrollToFocus() {
  const focus = route.query.focus;
  if (typeof focus !== 'string') return;
  await nextTick();
  document.getElementById(focus)?.scrollIntoView({ block: 'center' });
}

outbox.onSent((message, reply) => {
  if (message.sessionId !== sessionId.value) return;
  arrive(message);
  arrive(reply);
  upsert(message);
  // Live events may have taken it further by now.
  if (!messages.value.some((each) => each.id === reply.id)) upsert(reply);
});
useEngineEvents(onEvent);
useEngineEvents(scheduledJobs.onEvent);
// Events missed while disconnected are read again, never assumed.
watch(connected, (isConnected) => isConnected && load());
watch(
  sessionId,
  async (id, previous) => {
    openTab(id);
    if (previous) await appNotifications.left(previous);
    await appNotifications.viewing(id);
    shown.value = undefined;
    await load();
    paneOpen.value = !onPhone && artifacts.value.length > 0;
    showFromLink();
    await scrollToFocus();
  },
  { immediate: true },
);
watch(() => session.value?.agentId, (agentId) => act(() => loadAgent(agentId)), { immediate: true });
/** Who wrote here and is no longer hired. */
const unnamed = computed(() => {
  if (!agentsLoaded.value || offline.value) return [];
  const ids = messages.value.flatMap((message) => [
    message.agentId ?? [],
    ...message.parts.flatMap((part) => (part.type === 'chat-assigned' ? [part.from, part.to] : [])),
  ]);
  return ids.flat().filter((id) => !nameOf(id));
});
watch(unnamed, (ids) => act(() => loadGone(ids)));
watch(() => route.query.focus, scrollToFocus);
watch(() => route.query.artifact, showFromLink);
// New chats start in the project the user was last in.
watch(project, (current) => {
  if (current?.archivedAt === null) lastProject.value = current.id;
});
onUnmounted(() => appNotifications.left(sessionId.value));
// The chat in view is read as it changes, in every app; open in a window behind others, it
// isn't. hasFocus counts focus inside the page's frames, such as an artifact preview.
function markRead() {
  const current = session.value;
  if (!current?.unread || !document.hasFocus()) return;
  // Not worth a toast on every click while the engine restarts: reconnecting reads the chats
  // again, which tries once more.
  tippi.sessions
    .markSeen(current.id)
    .catch((error: unknown) => console.warn('chat.mark_read_failed', errorMessage(error)));
}
watch(session, markRead, { immediate: true });
// Coming back by clicking into a frame focuses the frame, not this window: focusin sees both.
addEventListener('focus', markRead);
document.addEventListener('focusin', markRead);
onUnmounted(() => {
  removeEventListener('focus', markRead);
  document.removeEventListener('focusin', markRead);
});
</script>

<template>
  <UDashboardPanel id="chat" :ui="{ body: 'flex-row gap-0 p-0 sm:gap-0 sm:p-0' }">
    <template #body>
      <div class="flex min-w-0 flex-1 flex-col">
        <TopBar :title="session?.title ?? 'Chat'" :subtitle="project?.name" :current="sessionId">
          <template #right>
            <ChatActions v-if="onPhone && session" :session="session" @artifacts="listOpen = true" />
            <template v-else-if="!onPhone">
              <UTooltip v-if="session" text="Move to another project">
                <UButton
                  icon="i-tabler-folder-share"
                  color="neutral"
                  variant="ghost"
                  square
                  aria-label="Move this chat to another project"
                  :ui="{ leadingIcon: 'size-4' }"
                  @click="dialog = { kind: 'move', session }"
                />
              </UTooltip>
              <UButton
                icon="i-tabler-layout-sidebar-right"
                color="neutral"
                variant="ghost"
                square
                :aria-pressed="paneOpen"
                aria-label="Toggle the side panel: artifacts, browser and files"
                :ui="{ leadingIcon: 'size-4' }"
                @click="paneOpen ? (paneOpen = false) : openPane(paneTab)"
              />
            </template>
          </template>
        </TopBar>
        <OfflineNote v-if="onPhone && offline" class="mx-3 mt-2.5 shrink-0" />
        <div class="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto select-text">
          <div class="tp-stagger mx-auto flex w-full max-w-190 flex-col gap-4.5 px-8 max-md:px-3.5 pt-6 pb-5 wrap-break-word">
            <template v-for="(entry, index) in timeline" :key="entry.id">
              <ChatMessage
                v-if="entry.kind === 'message'"
                :id="entry.id"
                :message="entry.message"
                :project-id="session?.projectId"
                :artifacts="artifacts"
                :no-retry="readOnly || !!nextAgent"
                :author-name="nameOf(entry.message.agentId)"
                :after-handover="isAfterHandover(index, entry.message)"
                @retry="retry(entry.message)"
                @show-artifact="openCard"
              />
              <ApprovalCard
                v-else
                :id="entry.id"
                :approval="entry.approval"
                @decide="(answer) => decide(entry.approval, answer)"
                @show-browser="openPane('browser')"
                @pop-out="popOut"
              />
              <NotificationPrompt
                v-if="agent && notificationPrompt?.messageId === entry.id"
                :state="notificationPrompt.state"
                :agent-name="agent.name"
              />
            </template>
            <WaitingBubble
              v-for="message in waiting"
              :key="message.id"
              :message="message"
              @edit="act(() => editWaiting(message))"
              @cancel="act(() => outbox.drop(message.id))"
            />
            <p v-if="isMissing" class="text-center text-[12.5px] text-(--text-3)">
              This chat isn’t on your phone yet. It opens when your computer is back.
            </p>
          </div>
        </div>

        <div class="shrink-0 px-8 pb-[max(env(safe-area-inset-bottom),0.75rem)] max-md:px-2.5">
          <div
            v-if="projectArchived && project"
            class="mx-auto flex max-w-174 items-center gap-3 rounded-[10px] border border-(--border) bg-(--raised) px-3.5 py-3 text-[12.5px] text-(--text-2)"
          >
            <UIcon name="i-tabler-archive" class="size-4 shrink-0 text-(--icon)" />
            <span class="flex-1">{{ project.name }} is archived. You can read this chat but not continue it.</span>
            <UButton label="Unarchive" color="neutral" variant="soft" size="xs" @click="unarchive(project)" />
          </div>
          <div
            v-if="!readOnly && nextAgent"
            role="status"
            class="mx-auto mb-2 flex max-w-174 items-center gap-2 rounded-[10px] border border-(--border) bg-(--raised) px-3 py-1.5 text-[12.5px] text-(--text-2)"
          >
            <UIcon name="i-tabler-arrows-exchange" class="size-3.5 shrink-0 text-(--icon)" />
            <span class="min-w-0 flex-1">
              {{ nextAgent }} takes over when {{ agent?.name ?? 'this agent' }}’s reply is done.{{ waitingOnUser ? ' It is waiting for your answer above.' : '' }}
            </span>
            <UButton label="Cancel" color="neutral" variant="ghost" size="xs" @click="session && assign(session.agentId)" />
          </div>
          <ChatComposer
            v-if="!(projectArchived && project)"
            v-model="prompt"
            v-model:files="files"
            :draft="sessionId"
            :status="status"
            :disabled="readOnly || !!nextAgent || agent?.status !== 'active' || switchedOff"
            :placeholder="placeholder"
            class="mx-auto max-w-174"
            @submit="send"
            @stop="stop"
          >
            <template #agent>
              <AssignChatMenu
                v-if="agent && agentLabel"
                :agent="agent"
                :label="agentLabel"
                :agents="assignable"
                :disabled="readOnly"
                @assign="assign"
              />
              <PermissionModeSelect v-model="mode" />
            </template>
          </ChatComposer>
        </div>
      </div>

      <ProjectPane
        v-if="paneOpen && session"
        v-model:tab="paneTab"
        v-model:shown="shown"
        :project-id="session.projectId"
        :session-id="session.id"
        :artifacts="artifacts"
        :approvals="approvals"
        :class="onPhone || 'shrink-0 max-md:hidden'"
        @close="paneOpen = false"
        @hand-back="handBack"
      />
      <ArtifactSheet
        v-if="onPhone && session"
        v-model:open="listOpen"
        :project-id="session.projectId"
        :artifacts="artifacts"
        @pick="pickArtifact"
      />
    </template>
  </UDashboardPanel>
</template>
