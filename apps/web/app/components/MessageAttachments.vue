<script setup lang="ts">
import type { Attachment } from '@dotkin/protocol';

const props = defineProps<{ workspaceId: string; attachments: Attachment[] }>();
const dotkin = useDotkin();

const url = (file: Attachment) => dotkin.workspaces.contentUrl(props.workspaceId, file.path);
const isImage = (file: Attachment) => file.mediaType.startsWith('image/');
</script>

<template>
  <ul v-if="attachments.length" class="flex flex-wrap gap-2" aria-label="Attached files">
    <li v-for="file in attachments" :key="file.path">
      <a
        v-if="isImage(file)"
        :href="url(file)"
        target="_blank"
        rel="noopener"
        class="block overflow-hidden rounded-md border border-default"
      >
        <img :src="url(file)" :alt="file.name" class="max-h-48 max-w-xs object-contain" />
      </a>
      <UButton
        v-else
        :to="url(file)"
        target="_blank"
        :label="file.name"
        icon="i-lucide-file-text"
        color="neutral"
        variant="outline"
        size="sm"
      />
    </li>
  </ul>
</template>
