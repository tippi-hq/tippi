<script setup lang="ts">
import type { HandoverReason, LiveInput } from '@tippi/protocol';

/**
 * The page in an agent's browser, on a phone (TP-334): fingers for the mouse, and a box to type in.
 * What is typed there is sent at once and never kept.
 */
const props = defineProps<{
  frame: { src: string; width: number; height: number };
  /** Whether the user has the tab. Otherwise they can only look closer. */
  control: boolean;
  reason?: HandoverReason;
}>();
const emit = defineEmits<{ input: [input: LiveInput] }>();

const box = ref<HTMLElement>();
const look = ref<Look>({ scale: 1, x: 0, y: 0 });
const boxSize = () => ({ width: box.value?.clientWidth || 1, height: box.value?.clientHeight || 1 });
const touch = browserTouch({ box: boxSize, page: () => props.frame, look, send: (input) => emit('input', input) });

function finger(event: PointerEvent): Finger {
  const { left = 0, top = 0 } = box.value?.getBoundingClientRect() ?? {};
  return { id: event.pointerId, x: event.clientX - left, y: event.clientY - top };
}

// The keyboard opened, or the phone was turned.
const watcher = new ResizeObserver(() => {
  look.value = fit(look.value, boxSize(), props.frame);
});
watch(box, (element) => element && watcher.observe(element));
onBeforeUnmount(() => watcher.disconnect());

const text = ref('');
const isSecret = computed(() => props.reason === 'sign-in');
const isShown = ref(false);

function type() {
  for (const input of typing(text.value)) emit('input', input);
  text.value = '';
}

function press(key: string, typed = '') {
  type();
  for (const input of pressing(key, key, typed)) emit('input', input);
}
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <div
      ref="box"
      role="application"
      :aria-label="control ? 'The page, under your control' : 'The page, as the agent sees it'"
      class="relative min-h-0 flex-1 touch-none overflow-hidden bg-(--code-bg)"
      @pointerdown="touch.down(finger($event))"
      @pointermove="touch.move(finger($event))"
      @pointerup="touch.up($event.pointerId, $event.timeStamp)"
      @pointercancel="touch.up($event.pointerId, $event.timeStamp, false)"
      @contextmenu.prevent
    >
      <img
        :src="frame.src"
        alt=""
        draggable="false"
        class="pointer-events-none absolute start-0 top-0 w-full origin-top-left select-none"
        :style="{ transform: `translate(${look.x}px, ${look.y}px) scale(${look.scale})` }"
      />
    </div>
    <!-- Pressing a button must not close the keyboard. -->
    <form v-if="control" class="flex shrink-0 items-center gap-1 border-t border-(--border) p-2" @submit.prevent="type">
      <UInput
        v-model="text"
        :type="isSecret && !isShown ? 'password' : 'text'"
        :autocomplete="reason === 'code' ? 'one-time-code' : 'off'"
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
        enterkeyhint="send"
        aria-label="Text to type into the page"
        placeholder="Tap a field, then type here"
        size="md"
        class="min-w-0 flex-1"
      >
        <template v-if="isSecret" #trailing>
          <UButton
            :icon="isShown ? 'i-tabler-eye-off' : 'i-tabler-eye'"
            color="neutral"
            variant="ghost"
            square
            :aria-label="isShown ? 'Hide what I type' : 'Show what I type'"
            class="size-7"
            @pointerdown.prevent
            @click="isShown = !isShown"
          />
        </template>
      </UInput>
      <UButton type="submit" label="Type" color="warning" size="sm" :disabled="!text" @pointerdown.prevent />
      <UButton
        icon="i-tabler-backspace"
        color="neutral"
        variant="ghost"
        square
        aria-label="Delete the last character on the page"
        class="size-9"
        @pointerdown.prevent
        @click="press('Backspace')"
      />
      <UButton
        icon="i-tabler-corner-down-left"
        color="neutral"
        variant="ghost"
        square
        aria-label="Press Enter on the page"
        class="size-9"
        @pointerdown.prevent
        @click="press('Enter', '\r')"
      />
    </form>
  </div>
</template>
