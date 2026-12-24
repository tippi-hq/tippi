<script setup lang="ts">
import type { ChatAssignedPart } from '@tippi/protocol';

/** Where the chat changed hands and who changed it, or why it didn't change (CHAT-5). */
const props = defineProps<{ part: ChatAssignedPart }>();
const { find, nameOf } = useAgents();
const agent = computed(() => find(props.part.to));
const from = computed(() => nameOf(props.part.from));
const to = computed(() => agent.value?.name ?? 'another agent');
</script>

<template>
  <div class="my-1.75 flex items-center gap-2 text-[13px] leading-5 text-(--text-3)">
    <template v-if="part.taken">
      <AgentAvatar v-if="agent" :agent="agent" class="size-4 text-[9px]" />
      <span class="min-w-0">
        <template v-if="part.picked">You switched from {{ from ?? 'another agent' }} to </template>
        <template v-else>{{ from ?? 'Another agent' }} assigned this chat to </template>
        <span class="font-medium text-(--text-2)">{{ to }}</span>
      </span>
    </template>
    <template v-else>
      <UIcon name="i-tabler-alert-circle" class="size-4 shrink-0" />
      <span class="min-w-0">{{ to }} is paused or switched off in this project, so {{ from ?? 'the same agent' }} still has this chat</span>
    </template>
    <span class="h-px min-w-4 flex-1 bg-(--border)" />
  </div>
</template>
