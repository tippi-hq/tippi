<script setup lang="ts">
/** Whichever project dialog is open, from anywhere in the app. */
const dialog = useProjectDialog();
const close = () => {
  dialog.value = undefined;
};
</script>

<template>
  <ProjectCreateModal v-if="dialog?.kind === 'create'" @close="close" />
  <ProjectDeleteModal v-else-if="dialog?.kind === 'delete'" :project="dialog.project" @close="close" />
  <ProjectDuplicateModal v-else-if="dialog?.kind === 'duplicate'" :project="dialog.project" @close="close" />
  <MoveChatModal v-else-if="dialog?.kind === 'move'" :session="dialog.session" @close="close" />
  <UModal
    v-else-if="dialog?.kind === 'only-project'"
    :open="true"
    :title="`${dialog.project.name} is your only open project`"
    description="New chats need a project to go to. Archive it once you have another open project."
    @update:open="(open: boolean) => open || close()"
  >
    <template #footer>
      <UButton label="OK" @click="close" />
    </template>
  </UModal>
</template>
