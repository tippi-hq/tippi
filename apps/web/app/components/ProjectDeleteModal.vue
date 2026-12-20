<script setup lang="ts">
import type { Project } from '@tippi/protocol';

/** Delete, after saying exactly what goes and what stays. */
const props = defineProps<{ project: Project }>();
const emit = defineEmits<{ close: [] }>();
const tippi = useTippi();
const { remove } = useProjects();
const { attempt } = useProjectActions();
const deleting = ref(false);

const folders = computed(() => props.project.folders.map((folder) => folder.path).join(' and '));

async function confirm() {
  deleting.value = true;
  const done = await attempt(`Could not delete ${props.project.name}`, async () => {
    await tippi.projects.delete(props.project.id);
    return true;
  });
  deleting.value = false;
  if (!done) return;
  remove(props.project.id);
  emit('close');
}
</script>

<template>
  <UModal
    :open="true"
    :title="`Delete ${project.name}?`"
    description="This happens at once and cannot be undone. Archive keeps everything instead."
    @update:open="(open: boolean) => open || emit('close')"
  >
    <template #body>
      <p class="mb-1.5 text-[12px] font-medium text-(--text-3)">This removes</p>
      <ul class="flex flex-col gap-1.5 text-[12.5px] text-(--text)">
        <li class="flex gap-2"><UIcon name="i-tabler-message" class="mt-0.5 size-3.5 shrink-0 text-(--icon)" />{{ count(project.chats, 'chat') }} and their files</li>
        <li class="flex gap-2">
          <UIcon name="i-tabler-folder" class="mt-0.5 size-3.5 shrink-0 text-(--icon)" />
          <span class="min-w-0">The project folder <span class="font-mono text-[11.5px] break-all">{{ project.folder }}</span></span>
        </li>
        <li class="flex gap-2"><UIcon name="i-tabler-brain" class="mt-0.5 size-3.5 shrink-0 text-(--icon)" />Project memory and {{ count(project.jobs, 'scheduled job') }}</li>
        <li v-if="folders" class="flex gap-2 text-(--text-2)">
          <UIcon name="i-tabler-shield-check" class="mt-0.5 size-3.5 shrink-0 text-(--icon)" />
          <span class="min-w-0"><span class="font-mono text-[11.5px] break-all">{{ folders }}</span> stay where they are</span>
        </li>
      </ul>
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" @click="emit('close')" />
      <UButton label="Delete project" color="error" :loading="deleting" @click="confirm" />
    </template>
  </UModal>
</template>
