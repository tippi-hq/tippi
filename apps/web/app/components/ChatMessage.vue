<script setup lang="ts">
import type { Message } from '@tippi/protocol';

/** One message in a chat: the user's as a bubble, the agent's as tool steps then its reply (CHAT-2). */
const props = defineProps<{ message: Message; workspaceId?: string }>();
defineEmits<{ retry: [] }>();

const TOOL_ICON = { running: 'i-tabler-loader-2', done: 'i-tabler-check', failed: 'i-tabler-x' } as const;
const fromUser = computed(() => props.message.author === 'user');
const streaming = computed(() => props.message.status === 'streaming');
const retryable = computed(() => !fromUser.value && props.message.taskId && !streaming.value);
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
    <ul v-if="message.parts.length" class="flex flex-col gap-0.5" aria-label="Steps">
      <li
        v-for="part in message.parts"
        :key="part.callId"
        class="flex items-center gap-2 text-[12.5px] leading-5"
        :class="part.state === 'failed' ? 'text-(--danger)' : 'text-(--text-2)'"
      >
        <UIcon
          :name="TOOL_ICON[part.state]"
          class="size-3 shrink-0"
          :class="{ 'tp-spin': part.state === 'running', '[--icon-stroke:2.5]': part.state === 'done' }"
        />
        <span class="min-w-0 truncate">{{ part.label }}</span>
      </li>
    </ul>
    <ChatMarkdown v-if="message.content" :value="message.content" :streaming="streaming" />
    <UChatShimmer v-else-if="streaming && message.parts.length === 0" text="Thinking…" class="text-[12.5px]" />
    <MessageAttachments v-if="workspaceId" :workspace-id="workspaceId" :attachments="message.attachments" />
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
