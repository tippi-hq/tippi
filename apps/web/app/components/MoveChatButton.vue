<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import type { Session } from '@tippi/protocol';

/** In the open chat's top bar: lists the projects the chat can move to. */
const props = defineProps<{ session: Session }>();
const targets = useMoveTargets(() => props.session);
</script>

<template>
  <UDropdownMenu :items="targets" :content="{ align: 'end' }" :ui="{ content: 'w-56' }">
    <UTooltip text="Move to another project" ignore-non-keyboard-focus>
      <UButton
        icon="i-tabler-folder-share"
        color="neutral"
        variant="ghost"
        square
        aria-label="Move this chat to another project"
        :ui="{ leadingIcon: 'size-4' }"
      />
    </UTooltip>
    <template #project-leading="{ item }: { item: DropdownMenuItem }">
      <TablerIcon :name="item.projectIcon" class="size-3.5 text-(--icon)" />
    </template>
  </UDropdownMenu>
</template>
