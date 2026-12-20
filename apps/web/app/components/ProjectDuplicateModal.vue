<script setup lang="ts">
import type { Project } from '@tippi/protocol';

/** A copy of a project's settings and picks, without its chats or folders. */
const props = defineProps<{ project: Project }>();
const emit = defineEmits<{ close: [] }>();
const tippi = useTippi();
const { upsert } = useProjects();
const { attempt } = useProjectActions();
const name = ref(`${props.project.name} copy`);
const copying = ref(false);

async function duplicate() {
  copying.value = true;
  const copy = await attempt('Could not duplicate the project', () => tippi.projects.duplicate(props.project.id, name.value));
  copying.value = false;
  if (!copy) return;
  upsert(copy);
  emit('close');
  await navigateTo(`/projects/${copy.id}`);
}
</script>

<template>
  <UModal :open="true" :title="`Duplicate ${project.name}`" @update:open="(open: boolean) => open || emit('close')">
    <template #body>
      <form id="duplicate-project" class="flex flex-col gap-4" @submit.prevent="duplicate">
        <UFormField label="Name">
          <UInput v-model="name" maxlength="60" class="w-full" />
        </UFormField>
        <div class="grid grid-cols-2 gap-4 text-[12.5px]">
          <div>
            <p class="mb-1.5 text-[12px] font-medium text-(--text-3)">Copied</p>
            <ul class="flex flex-col gap-1 text-(--text)">
              <li>Instructions</li>
              <li>Picked agents, connectors and model</li>
            </ul>
          </div>
          <div>
            <p class="mb-1.5 text-[12px] font-medium text-(--text-3)">Not copied</p>
            <ul class="flex flex-col gap-1 text-(--text-2)">
              <li>Chats</li>
              <li>Added folders</li>
            </ul>
          </div>
        </div>
      </form>
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" @click="emit('close')" />
      <UButton label="Duplicate" type="submit" form="duplicate-project" :disabled="!name.trim()" :loading="copying" />
    </template>
  </UModal>
</template>
