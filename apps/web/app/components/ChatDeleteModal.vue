<script setup lang="ts">
import type { Session } from '@tippi/protocol';

/** Asks before a chat is deleted for good, and offers to save what its agents made. */
const props = defineProps<{ session: Session }>();
const open = defineModel<boolean>('open', { required: true });
const { remove } = useSessions();
const { attempt } = useProjectActions();
const tippi = useTippi();
/** The chat's artifacts, counted when the user asks to delete it: until then, deleting waits. */
const artifacts = ref<number>();
const saving = ref(false);

watch(open, (isOpen) => {
  if (!isOpen) return;
  artifacts.value = undefined;
  attempt('That didn’t work', async () => {
    artifacts.value = (await tippi.sessions.artifacts(props.session.id)).length;
  });
});

function confirm() {
  open.value = false;
  attempt('That didn’t work', () => remove(props.session.id));
}
</script>

<template>
  <UModal
    v-model:open="open"
    title="Delete this chat?"
    :description="`“${session.title}” will be deleted forever, with its files and scheduled jobs.`"
  >
    <template v-if="artifacts" #body>
      <!-- Saving a copy puts it on the computer, which a phone can't pick a folder on. -->
      <p v-if="onPhone" class="text-[13px] text-(--text)">{{ count(artifacts, 'artifact') }} in this chat will be deleted too.</p>
      <SaveArtifacts v-else :session-id="session.id" :count="artifacts" v-model:saving="saving" />
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
      <UButton label="Delete" color="error" :disabled="saving || artifacts === undefined" @click="confirm" />
    </template>
  </UModal>
</template>
