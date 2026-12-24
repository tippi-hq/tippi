<script setup lang="ts">
import type { ReplyStep, ToolStep } from '@tippi/protocol';
import type { ReplyBlock } from '~/composables/replyBlocks';
import { failedCount, stepsSummary } from '~/composables/steps';

/**
 * A reply's text and steps in the order they happened (CHAT-2), or the run under one step: what
 * it said, thought, planned and ran. Steps sit under the last thing it said, past later thoughts.
 * Thoughts start folded, and so do the steps after each thing it said: a click anywhere on it
 * shows them.
 */
const props = defineProps<{ blocks: ReplyBlock[]; steps: readonly ReplyStep[]; streaming: boolean }>();

const PLAN_ICON = {
  pending: 'i-tabler-square',
  in_progress: 'i-tabler-square-dot',
  completed: 'i-tabler-square-check',
} as const;
const openThoughts = ref(new Set<string>());
/** Blocks whose steps the user unfolded. */
const unfolded = ref(new Set<string>());

function toggle(id: string) {
  if (!openThoughts.value.delete(id)) openThoughts.value.add(id);
}

function toggleSteps(key: string) {
  if (!unfolded.value.delete(key)) unfolded.value.add(key);
}

/** Steps with nothing said before them are summed up in one line, but one step is its own line. */
const summedUp = (block: ReplyBlock) => block.kind === 'tools' && block.steps.length > 1;

/** A click on what the agent said, unless it was on something in it, or ended selecting its text. */
function clickText(event: MouseEvent, key: string) {
  if (event.target instanceof Element && event.target.closest('a, button')) return;
  if (getSelection()?.isCollapsed === false) return;
  toggleSteps(key);
}

/** The chevron's name, with what it hides and how many failed: the visible text is in it too. */
function foldLabel(key: string, tools: readonly ToolStep[]) {
  const failed = failedCount(tools);
  return `${unfolded.value.has(key) ? 'Hide' : 'Show'} steps: ${stepsSummary(tools)}${failed ? `, ${failed} failed` : ''}`;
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
    <div v-if="block.kind === 'text' || block.kind === 'tools'" class="flex flex-col gap-2">
      <!-- What the agent said is the fold: its steps wait under it, but for any running now. -->
      <!-- The chevron is the fold's button for the keyboard and screen readers. -->
      <div v-if="block.kind === 'text'" class="group/fold flex items-start gap-2">
        <ChatMarkdown
          class="min-w-0 flex-1"
          :class="{ 'cursor-pointer': block.steps.length }"
          :value="block.text"
          :streaming="streaming && block.key === last"
          @click="block.steps.length && clickText($event, block.key)"
        />
        <button
          v-if="block.steps.length"
          type="button"
          class="-me-1 flex shrink-0 items-center gap-1.5 rounded px-1 py-0.5 text-[12px] text-(--text-3) group-hover/fold:bg-(--raised) group-hover/fold:text-(--text)"
          :aria-expanded="unfolded.has(block.key)"
          :aria-label="foldLabel(block.key, block.steps)"
          :title="stepsSummary(block.steps)"
          @click="toggleSteps(block.key)"
        >
          <span v-if="failedCount(block.steps)" class="text-(--danger)">{{ failedCount(block.steps) }} failed</span>
          <UIcon
            name="i-tabler-chevron-right"
            class="size-3.5 transition-transform"
            :class="{ 'rotate-90': unfolded.has(block.key) }"
          />
        </button>
      </div>
      <button
        v-else-if="summedUp(block)"
        type="button"
        class="flex items-center gap-2 text-start leading-5 text-(--text-2) hover:text-(--text)"
        :aria-expanded="unfolded.has(block.key)"
        @click="toggleSteps(block.key)"
      >
        <UIcon
          name="i-tabler-chevron-right"
          class="size-3 text-(--text-3) transition-transform"
          :class="{ 'rotate-90': unfolded.has(block.key) }"
        />
        <span>{{ stepsSummary(block.steps) }}</span>
        <span v-if="failedCount(block.steps)" class="text-(--danger)">· {{ failedCount(block.steps) }} failed</span>
      </button>
      <ToolSteps
        v-if="block.steps.length"
        :tools="block.steps"
        :steps="steps"
        :streaming="streaming"
        :unfolded="unfolded.has(block.key) || (block.kind === 'tools' && !summedUp(block))"
        :class="{ 'ps-5': summedUp(block) }"
      />
    </div>
    <div v-else-if="block.kind === 'thought'" class="flex flex-col gap-1 text-[12.5px] leading-5 text-(--text-3)">
      <div v-if="block.step.endedAt === undefined && streaming" class="flex min-w-0 items-center gap-2">
        <UIcon name="i-tabler-bulb" class="size-3 shrink-0" />
        <UChatShimmer text="Thinking" class="shrink-0" />
        <span class="min-w-0 truncate">{{ latest(block.step.text) }}</span>
      </div>
      <button v-else type="button" class="flex items-center gap-2 text-start hover:text-(--text-2)" @click="toggle(block.step.id)">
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
        <span class="min-w-0" :class="{ 'text-(--text)': entry.status === 'in_progress' }">{{ entry.content }}</span>
      </li>
    </ul>
  </template>
</template>
