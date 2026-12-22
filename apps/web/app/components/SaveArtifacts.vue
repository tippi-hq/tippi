<script setup lang="ts">
/** Before a chat is deleted: how many artifacts go with it, and saving them elsewhere first. */
const props = defineProps<{ sessionId: string; count: number }>();
const tippi = useTippi();
const toast = useToast();
const pickFolder = usePickFolder();
const folder = ref('');
const savedTo = ref('');
/** Deleting waits for this. */
const saving = defineModel<boolean>('saving', { default: false });

async function save() {
  try {
    const target = pickFolder ? await pickFolder() : folder.value.trim();
    if (!target) return;
    saving.value = true;
    savedTo.value = (await tippi.sessions.exportArtifacts(props.sessionId, target)).path;
  } catch (error) {
    toast.add({ title: 'Could not save the artifacts', description: errorMessage(error), color: 'error' });
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="flex flex-col gap-3 text-[13px] text-(--text)">
    <p>{{ count === 1 ? '1 artifact' : `${count} artifacts` }} in this chat will be deleted too.</p>
    <p v-if="savedTo" role="status" class="break-all text-(--text-2)">Saved a copy to {{ savedTo }}.</p>
    <form v-else class="flex gap-2" @submit.prevent="save">
      <UInput
        v-if="!pickFolder"
        v-model="folder"
        placeholder="/Users/you/Documents"
        aria-label="Folder to save the artifacts in, by its full path"
        class="flex-1"
      />
      <UButton
        type="submit"
        :label="count === 1 ? 'Save it to a folder first' : 'Save them to a folder first'"
        icon="i-tabler-folder-down"
        color="neutral"
        variant="soft"
        :loading="saving"
        :disabled="!pickFolder && !folder.trim()"
      />
    </form>
  </div>
</template>
