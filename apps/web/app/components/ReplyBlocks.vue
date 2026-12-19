<script setup lang="ts">
import type { ReplyStep } from '@tippi/protocol';
import type { ReplyBlock } from '~/composables/replyBlocks';

/**
 * A reply's text and steps in the order they happened (CHAT-2), or the run under one step: what
 * it said, thought, planned and ran. Thoughts and long runs of steps start folded.
 */
const props = defineProps<{ blocks: ReplyBlock[]; steps: readonly ReplyStep[]; streaming: boolean }>();

const PLAN_ICON = {
  pending: 'i-tabler-square',
  in_progress: 'i-tabler-square-dot',
  completed: 'i-tabler-square-check',
} as const;
const openThoughts = ref(new Set<string>());

function toggle(id: string) {
  if (!openThoughts.value.delete(id)) openThoughts.value.add(id);
}

function seconds(step: { startedAt: number; endedAt?: number }) {
  return Math.max(1, Math.round(((step.endedAt ?? Date.now()) - step.startedAt) / 1000));
}

/** The last thing a running thought said, for its one line. */
function latest(text: string) {
  return text.trim().split('\n').at(-1) ?? '';
}

const last = computed(() => props.blocks.at(-1)?.key);
</script>

<template>
  <template v-for="block in blocks" :key="block.key">
    <ChatMarkdown v-if="block.kind === 'text'" :value="block.text" :streaming="streaming && block.key === last" />
    <ToolSteps v-else-if="block.kind === 'tools'" :tools="block.steps" :steps="steps" :streaming="streaming" />
    <div v-else-if="block.kind === 'thought'" class="flex flex-col gap-1 text-[12.5px] leading-5 text-(--text-3)">
      <div v-if="block.step.endedAt === undefined && streaming" class="flex min-w-0 items-center gap-2">
        <UIcon name="i-tabler-bulb" class="size-3 shrink-0" />
        <UChatShimmer text="Thinking" class="shrink-0" />
        <span class="min-w-0 truncate">{{ latest(block.step.text) }}</span>
      </div>
      <button v-else type="button" class="flex items-center gap-2 self-start hover:text-(--text-2)" @click="toggle(block.step.id)">
        <UIcon name="i-tabler-bulb" class="size-3 shrink-0" />
        <span>Thought for {{ seconds(block.step) }}s</span>
        <UIcon
          name="i-tabler-chevron-right"
          class="size-3 shrink-0 transition-transform"
          :class="{ 'rotate-90': openThoughts.has(block.step.id) }"
        />
      </button>
      <p
        v-if="openThoughts.has(block.step.id)"
        class="ms-1.5 border-s border-(--border) ps-3 whitespace-pre-wrap"
      >{{ block.step.text }}</p>
    </div>
    <ul v-else-if="block.kind === 'plan'" class="flex flex-col gap-0.5 text-[12.5px] leading-5" aria-label="Plan">
      <li
        v-for="(entry, index) in block.step.entries"
        :key="index"
        class="flex items-start gap-2"
        :class="entry.status === 'completed' ? 'text-(--text-3) line-through' : 'text-(--text-2)'"
      >
        <UIcon :name="PLAN_ICON[entry.status]" class="mt-1 size-3 shrink-0" />
        <span :class="{ 'text-(--text)': entry.status === 'in_progress' }">{{ entry.content }}</span>
      </li>
    </ul>
  </template>
</template>
