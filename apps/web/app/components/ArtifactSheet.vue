<script setup lang="ts">
import type { Artifact } from '@tippi/protocol';

/** A phone's list of what this chat's agents made, over the chat. */
defineProps<{ projectId: string; artifacts: Artifact[] }>();
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ pick: [artifact: ShownArtifact] }>();
</script>

<template>
  <UDrawer v-model:open="open" title="Artifacts in this chat" description="Files its agents made for you.">
    <template #content>
      <div class="flex min-h-0 flex-col px-4 pt-3 pb-[max(env(safe-area-inset-bottom),1rem)]">
        <div class="flex items-center justify-between gap-3 pb-2">
          <h2 class="text-[15px] font-semibold text-(--strong)">Artifacts in this chat</h2>
          <NuxtLink :to="`/projects/${projectId}?tab=artifacts`" class="text-[12.5px] text-(--text-2)">All in project</NuxtLink>
        </div>
        <ul class="flex min-h-0 flex-col overflow-y-auto">
          <li v-for="each in artifacts" :key="each.path">
            <button type="button" class="flex min-h-13 w-full items-center gap-3 text-left" @click="emit('pick', { path: each.path })">
              <FileBadge :name="each.name" class="size-8 text-[9.5px]" />
              <span class="flex min-w-0 flex-1 flex-col">
                <span class="truncate text-[13.5px] leading-5 text-(--strong)">{{ each.name }}</span>
                <span class="text-[11.5px] leading-4 text-(--text-3)">
                  {{ fileType(each.name) }}<template v-if="each.versions.length > 1"> · {{ count(each.versions.length, 'version') }}</template>
                </span>
              </span>
              <UIcon name="i-tabler-chevron-right" class="size-4 shrink-0 text-(--text-3)" />
            </button>
          </li>
          <li v-if="!artifacts.length" class="py-3 text-[12.5px] text-(--text-3)">
            Files the agent makes for you appear here, with every version.
          </li>
        </ul>
      </div>
    </template>
  </UDrawer>
</template>
