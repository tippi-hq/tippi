<script setup lang="ts">
import type { Artifact, JobsPart, Message } from '@tippi/protocol';
import { replyBlocks, waitingBetweenSteps } from '~/composables/replyBlocks';
import { formatSent } from '~/composables/schedules';

/**
 * One message in a chat: the user's as a bubble, the agent's as its text and steps in the order
 * they happened (CHAT-2).
 * A scheduled run's post starts with its run line; job cards and lists come after the text.
 */
const props = defineProps<{
  message: Message;
  projectId?: string;
  /** The chat's, to find the file of the version a card shows. */
  artifacts: Artifact[];
  /** The chat takes no new work now: it is archived, or about to change hands. */
  noRetry?: boolean;
  /** The agent that wrote it. */
  authorName?: string;
  /** It comes right after the line that says its agent took over. */
  afterHandover?: boolean;
}>();
defineEmits<{ retry: []; 'show-artifact': [artifact: ShownArtifact] }>();

const { jobs } = useScheduledJobs();
const calendar = useCalendar();
const fromUser = computed(() => props.message.author === 'user');
const streaming = computed(() => props.message.status === 'streaming');
const blocks = computed(() => replyBlocks(props.message.content, props.message.steps));
const waiting = computed(() => streaming.value && waitingBetweenSteps(blocks.value));
const run = computed(() => props.message.parts.find((part) => part.type === 'run'));
const lists = computed(() => props.message.parts.filter((part): part is JobsPart => part.type === 'jobs'));
const projectParts = computed(() => props.message.parts.filter(isProjectPart));
/** What the agent made is a card that opens it in the side panel; anything else opens as a file. */
const made = computed(() => props.message.attachments.filter((file) => isArtifactPath(file.path)));
const attached = computed(() => props.message.attachments.filter((file) => !isArtifactPath(file.path)));
const assigned = computed(() => props.message.parts.find((part) => part.type === 'chat-assigned'));
const chromeDownload = computed(() => props.message.parts.some((part) => part.type === 'chrome-download'));
const jobCards = computed(() =>
  props.message.parts.flatMap((part) => {
    if (part.type !== 'job') return [];
    const job = jobs.value[part.jobId];
    return job ? [{ part, job }] : [];
  }),
);
// A run is run again with Run now, never by retrying its post.
const retryable = computed(
  () => !fromUser.value && props.message.taskId && !streaming.value && !run.value && !props.noRetry,
);
// Kept even while Retry can't show, so the chat doesn't move when a reply ends.
const roomForRetry = computed(() => !!props.message.taskId && !run.value && props.message.status !== 'failed');
</script>

<template>
  <div
    v-if="fromUser"
    class="max-w-[85%] self-end rounded-lg border border-(--border) bg-(--raised) px-3 py-2 text-[13px] leading-5 whitespace-pre-wrap text-(--text)"
  >
    {{ message.content }}
    <MessageAttachments v-if="projectId" :project-id="projectId" :attachments="message.attachments" class="mt-2" />
  </div>

  <ChatAssignedMarker v-else-if="assigned" :part="assigned" />

  <div
    v-else
    class="reply group relative flex flex-col gap-3 text-[13px] leading-5 text-(--text)"
    :class="{ '-mt-5.25': afterHandover, 'mb-2.5': roomForRetry }"
  >
    <!-- In the gap above the reply, so nothing moves. A touch screen can't point at it: it stays. -->
    <p
      v-if="authorName && !afterHandover"
      class="sent-by pointer-events-none absolute start-0 bottom-full max-w-full truncate text-[12px] leading-4.5 text-(--text-3) opacity-0 transition-opacity select-none group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
    >
      {{ authorName }} · {{ formatSent(message.createdAt, calendar) }}
    </p>
    <RunHeader v-if="run" :part="run" :message="message" />
    <ReplyBlocks :blocks="blocks" :steps="message.steps" :streaming="streaming" />
    <UChatShimmer v-if="waiting" text="Thinking…" class="text-[12.5px]" />
    <MessageAttachments v-if="projectId" :project-id="projectId" :attachments="attached" />
    <ArtifactMenu
      v-for="file in made"
      :key="file.path"
      :project-id="projectId"
      :file="findVersion(artifacts, file)?.file"
    >
      <ArtifactCard :file="file" @open="$emit('show-artifact', { path: file.path, versionId: file.versionId })" />
    </ArtifactMenu>
    <ProjectPartCard v-for="(part, index) in projectParts" :key="`project-${index}`" :part="part" />
    <ChromeDownloadCard v-if="chromeDownload" />
    <template v-if="projectId">
      <JobsTable
        v-for="(part, index) in lists"
        :key="index"
        :project-id="projectId"
        :agent-id="part.agentId"
        :finished="part.finished"
      />
    </template>
    <template v-for="{ part, job } in jobCards" :key="job.id">
      <p v-if="part.view === 'updated'" class="flex items-start gap-2 text-[12.5px] text-(--text-2)">
        <UIcon name="i-tabler-pencil" class="mt-0.75 size-3.5 shrink-0" />
        <span class="min-w-0">{{ job.name }} updated{{ part.note ? `: ${part.note}` : '' }}.</span>
      </p>
      <JobCard v-else :job="job" :view="part.view" :session-id="message.sessionId" />
    </template>
    <p v-if="message.status === 'stopped'" class="text-[12.5px] text-(--text-3)">Stopped.</p>
    <p v-if="message.status === 'failed'" class="text-[12.5px] text-(--danger)">
      This reply failed. Retry it, or check the agent’s models.
    </p>
    <!-- In the gap below, as who wrote it is in the one above, unless the reply failed. Unseen, it takes no taps.
         As wide as the reply, so the pointer can cross to it from anywhere. -->
    <div
      v-if="retryable"
      class="-ms-2 flex"
      :class="message.status === 'failed' ? '-mt-1.5' : 'retry absolute inset-x-0 top-full pt-1 pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100'"
    >
      <UButton label="Retry" icon="i-tabler-rotate" color="neutral" variant="ghost" size="xs" class="h-5" @click="$emit('retry')" />
    </div>
  </div>
</template>

<style scoped>
/* Between two replies, Retry and the next one's name share the gap: the name gives way. */
.reply:has(> .retry:focus-within) + .reply > .sent-by {
  opacity: 0;
}
@media (hover: hover) {
  .reply:hover:has(> .retry) + .reply > .sent-by {
    opacity: 0;
  }
}
</style>
