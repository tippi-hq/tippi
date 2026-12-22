<script setup lang="ts">
import type { Attachment } from '@tippi/protocol';

/** An artifact a reply made: opens that version in the side panel (CHAT-3). */
defineProps<{ file: Attachment }>();
defineEmits<{ open: [] }>();
</script>

<template>
  <button
    type="button"
    class="flex max-w-full min-w-75 items-center gap-2.5 self-start rounded-lg border border-(--border) bg-(--raised) py-2 ps-2 pe-3 text-left"
    @click="$emit('open')"
  >
    <FileBadge :name="file.name" class="size-8 text-[10.5px]" />
    <span class="flex min-w-0 flex-1 flex-col leading-4.5">
      <span class="truncate text-[13px] font-medium text-(--strong)">{{ file.name }}</span>
      <span class="text-[12px] text-(--text-3)">{{ fileType(file.name) }}{{ file.version ? ` · v${file.version}` : '' }}</span>
    </span>
  </button>
</template>
