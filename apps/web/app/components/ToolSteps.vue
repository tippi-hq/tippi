<script setup lang="ts">
import type { ReplyStep, ToolStep } from '@tippi/protocol';
import { countUnder, stepBlocks } from '~/composables/replyBlocks';
import { showsCommand, stepState } from '~/composables/steps';

/**
 * Tool calls made one after another: the last few show, the rest fold. Each opens to what went in
 * and what came out. A call with a run under it, such as a coding agent's, shows that run instead,
 * open while it works.
 */
const props = defineProps<{ tools: ToolStep[]; steps: readonly ReplyStep[]; streaming: boolean }>();

const SHOWN = 3;
const STATE_ICON = {
  running: 'i-tabler-loader-2',
  done: 'i-tabler-check',
  failed: 'i-tabler-x',
  stopped: 'i-tabler-cancel',
} as const;
const STATE_COLOR = { running: 'text-(--text-2)', done: 'text-(--text-2)', failed: 'text-(--danger)', stopped: 'text-(--text-3)' };
const DETAIL =
  'max-h-64 overflow-auto rounded-md border border-(--border) bg-(--panel) px-2.5 py-1 font-mono text-[12px] leading-[18px] wrap-anywhere whitespace-pre-wrap';
const showAll = ref(false);
/** Calls the user opened or closed: the opposite of how they start. */
const flipped = ref(new Set<string>());

const hidden = computed(() => (showAll.value ? 0 : Math.max(0, props.tools.length - SHOWN)));
const shown = computed(() => props.tools.slice(hidden.value));

const state = (step: ToolStep) => stepState(step, props.streaming);
const under = (step: ToolStep) => countUnder(props.steps, step.id);
const opens = (step: ToolStep) => Boolean(step.input || step.output || under(step));
const isOpen = (step: ToolStep) => {
  const startsOpen = state(step) === 'running' && under(step) > 0;
  return startsOpen !== flipped.value.has(step.id);
};

function toggle(step: ToolStep) {
  if (!flipped.value.delete(step.id)) flipped.value.add(step.id);
}
</script>

<template>
  <ul class="flex flex-col gap-0.5 text-[12.5px] leading-5" aria-label="Steps">
    <li v-if="hidden">
      <button type="button" class="flex items-center gap-2 text-(--text-3) hover:text-(--text-2)" @click="showAll = true">
        <UIcon name="i-tabler-dots" class="size-3 shrink-0" />
        <span>{{ hidden }} more {{ hidden === 1 ? 'step' : 'steps' }}</span>
      </button>
    </li>
    <li v-for="step in shown" :key="step.id" class="flex flex-col gap-1">
      <button
        type="button"
        class="flex max-w-full min-w-0 items-start gap-2 self-start text-start"
        :class="[
          STATE_COLOR[state(step)],
          opens(step) ? 'hover:text-(--text)' : 'cursor-default',
        ]"
        :disabled="!opens(step)"
        :aria-expanded="opens(step) ? isOpen(step) : undefined"
        @click="toggle(step)"
      >
        <UIcon
          :name="STATE_ICON[state(step)]"
          class="mt-1 size-3 shrink-0"
          :class="{ 'tp-spin': state(step) === 'running', '[--icon-stroke:2.5]': state(step) === 'done' }"
        />
        <span class="min-w-0" :class="showsCommand(step) ? 'font-mono text-[12px] wrap-anywhere' : 'truncate'">{{ step.label }}</span>
        <span v-if="under(step)" class="shrink-0 text-(--text-3)">· {{ under(step) }} {{ under(step) === 1 ? 'step' : 'steps' }}</span>
        <UIcon
          v-if="opens(step)"
          name="i-tabler-chevron-right"
          class="mt-1 size-3 shrink-0 text-(--text-3) transition-transform"
          :class="{ 'rotate-90': isOpen(step) }"
        />
      </button>
      <div v-if="isOpen(step) && under(step)" class="ms-1.5 flex flex-col gap-2 border-s border-(--border) py-1 ps-3">
        <ReplyBlocks
          :blocks="stepBlocks(steps, step.id)"
          :steps="steps"
          :streaming="state(step) === 'running'"
        />
      </div>
      <div v-else-if="isOpen(step)" class="ms-5 flex flex-col gap-1">
        <pre v-if="step.input" :class="[DETAIL, 'text-(--text)']">{{ step.input }}</pre>
        <pre v-if="step.output" :class="[DETAIL, 'text-(--text-2)']">{{ step.output }}</pre>
      </div>
    </li>
  </ul>
</template>

