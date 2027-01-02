<script setup lang="ts">
import type { Session } from '@tippi/protocol';

/** Renames a chat where its name shows: Enter or leaving the box saves it, Escape doesn't. */
const props = defineProps<{ session: Session }>();
/** `byKey` when a key ended it: focus then belongs on the chat's link, in the box's place. */
const emit = defineEmits<{ done: [byKey: boolean] }>();
const { update } = useSessions();
const { attempt } = useProjectActions();
/** The name may change elsewhere meanwhile: a box left as it was mustn't undo that. */
const before = props.session.title;
const title = ref(before);
const input = useTemplateRef('input');
let isDone = false;
onMounted(() => {
  input.value?.focus();
  input.value?.select();
});
// The chat left the list, such as archived on a phone: half a name isn't saved.
onBeforeUnmount(() => finish(false));

function finish(save: boolean, byKey = false) {
  // The box also loses focus as it goes away.
  if (isDone) return;
  isDone = true;
  emit('done', byKey);
  const next = title.value.trim();
  if (!save || !next || next === before) return;
  attempt('That didn’t work', () => update(props.session.id, { title: next }));
}

/** While text is composed, as in Japanese, Enter and Escape belong to that. */
function onKey(event: KeyboardEvent, save: boolean) {
  if (event.isComposing) return;
  event.preventDefault();
  finish(save, true);
}
</script>

<template>
  <input
    ref="input"
    v-model="title"
    aria-label="Chat name"
    maxlength="200"
    class="min-w-0 flex-1 bg-transparent outline-none"
    @keydown.enter="onKey($event, true)"
    @keydown.esc="onKey($event, false)"
    @blur="finish(true)"
  >
</template>
