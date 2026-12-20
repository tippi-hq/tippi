<script setup lang="ts">
import type { ReplyStep, ToolStep } from '@tippi/protocol';
import { countUnder, stepBlocks } from '~/composables/replyBlocks';
import { foldedSteps, isStepOpen, showsCommand, stepState } from '~/composables/steps';

/**
 * Tool calls made one after another, folded under what the agent said before them: folded, only
 * those running now or opened by the user show. Each opens to what went in and what came out. A
 * call with a run under it, such as a coding agent's, shows that run instead, open while it works.
 */
const props = defineProps<{
  tools: ToolStep[];
  steps: readonly ReplyStep[];
  streaming: boolean;
  unfolded: boolean;
}>();

const STATE_ICON = {
  running: 'i-tabler-loader-2',
  done: 'i-tabler-check',
  failed: 'i-tabler-x',
  stopped: 'i-tabler-cancel',
} as const;
const STATE_COLOR = { running: 'text-(--text-2)', done: 'text-(--text-2)', failed: 'text-(--danger)', stopped: 'text-(--text-3)' };
const DETAIL =
  'max-h-64 overflow-auto rounded-md border border-(--border) bg-(--panel) px-2.5 py-1 font-mono text-[12px] leading-[18px] wrap-anywhere whitespace-pre-wrap';
/** Calls the user opened (true) or closed (false): their choice holds once the call finishes. */
const chosen = ref(new Map<string, boolean>());

const opened = (step: ToolStep) => chosen.value.get(step.id) === true;
const shown = computed(() => (props.unfolded ? props.tools : foldedSteps(props.tools, props.streaming, opened)));

const state = (step: ToolStep) => stepState(step, props.streaming);
const under = (step: ToolStep) => countUnder(props.steps, step.id);
const opens = (step: ToolStep) => Boolean(step.input || step.output || under(step));
const isOpen = (step: ToolStep) => isStepOpen(chosen.value.get(step.id), state(step), under(step));

function toggle(step: ToolStep) {
  chosen.value.set(step.id, !isOpen(step));
}
</script>

<template>
  <ul v-if="shown.length" class="flex flex-col gap-0.5 text-[12.5px] leading-5" aria-label="Steps">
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
