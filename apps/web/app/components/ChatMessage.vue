<script setup lang="ts">
import type { JobsPart, Message, ToolActivity } from '@tippi/protocol';

/**
 * One message in a chat: the user's as a bubble, the agent's as tool steps then its reply (CHAT-2).
 * A scheduled run's post starts with its run line; job cards and lists come after the text.
 */
const props = defineProps<{ message: Message; workspaceId?: string }>();
defineEmits<{ retry: [] }>();

const STEP_ICON = {
  running: 'i-tabler-loader-2',
  done: 'i-tabler-check',
  failed: 'i-tabler-x',
  stopped: 'i-tabler-cancel',
} as const;
const STEP_COLOR = { running: 'text-(--text-2)', done: 'text-(--text-2)', failed: 'text-(--danger)', stopped: 'text-(--text-3)' };
const { jobs } = useScheduledJobs();
const fromUser = computed(() => props.message.author === 'user');
const streaming = computed(() => props.message.status === 'streaming');
const tools = computed(() =>
  props.message.parts
    .filter((part): part is ToolActivity => part.type === 'tool')
    .map((part) => ({ ...part, state: stepState(part, props.message.status) })),
);
const run = computed(() => props.message.parts.find((part) => part.type === 'run'));
const lists = computed(() => props.message.parts.filter((part): part is JobsPart => part.type === 'jobs'));
const jobCards = computed(() =>
  props.message.parts.flatMap((part) => {
    if (part.type !== 'job') return [];
    const job = jobs.value[part.jobId];
    return job ? [{ part, job }] : [];
  }),
);
// A run is run again with Run now, never by retrying its post.
const retryable = computed(() => !fromUser.value && props.message.taskId && !streaming.value && !run.value);
</script>

<template>
  <div
    v-if="fromUser"
    class="max-w-[85%] self-end rounded-lg border border-(--border) bg-(--raised) px-3 py-2 text-[13px] leading-5 whitespace-pre-wrap text-(--text)"
  >
    {{ message.content }}
    <MessageAttachments v-if="workspaceId" :workspace-id="workspaceId" :attachments="message.attachments" class="mt-2" />
  </div>

  <div v-else class="group flex flex-col gap-3 text-[13px] leading-5 text-(--text)">
    <RunHeader v-if="run" :part="run" :message="message" />
    <ul v-if="tools.length" class="flex flex-col gap-0.5" aria-label="Steps">
      <li
        v-for="part in tools"
        :key="part.callId"
        class="flex items-center gap-2 text-[12.5px] leading-5"
        :class="STEP_COLOR[part.state]"
      >
        <UIcon
          :name="STEP_ICON[part.state]"
          class="size-3 shrink-0"
          :class="{ 'tp-spin': part.state === 'running', '[--icon-stroke:2.5]': part.state === 'done' }"
        />
        <span class="min-w-0 truncate">{{ part.label }}</span>
      </li>
    </ul>
    <ChatMarkdown v-if="message.content" :value="message.content" :streaming="streaming" />
    <UChatShimmer v-else-if="streaming && tools.length === 0" text="Thinking…" class="text-[12.5px]" />
    <MessageAttachments v-if="workspaceId" :workspace-id="workspaceId" :attachments="message.attachments" />
    <JobsTable v-for="(part, index) in lists" :key="index" :agent-id="part.agentId" :finished="part.finished" />
    <template v-for="{ part, job } in jobCards" :key="job.id">
      <p v-if="part.view === 'updated'" class="flex items-start gap-2 text-[12.5px] text-(--text-2)">
        <UIcon name="i-tabler-pencil" class="mt-0.75 size-3.5 shrink-0" />
        <span>{{ job.name }} updated{{ part.note ? `: ${part.note}` : '' }}.</span>
      </p>
      <JobCard v-else :job="job" :view="part.view" :session-id="message.sessionId" />
    </template>
    <p v-if="message.status === 'stopped'" class="text-[12.5px] text-(--text-3)">Stopped.</p>
    <p v-if="message.status === 'failed'" class="text-[12.5px] text-(--danger)">
      This reply failed. Retry it, or check the agent’s models.
    </p>
    <div
      v-if="retryable"
      class="-mt-1.5 -ms-2 flex"
      :class="{ 'opacity-0 group-hover:opacity-100 focus-within:opacity-100': message.status !== 'failed' }"
    >
      <UButton label="Retry" icon="i-tabler-rotate" color="neutral" variant="ghost" size="xs" @click="$emit('retry')" />
    </div>
  </div>
</template>
