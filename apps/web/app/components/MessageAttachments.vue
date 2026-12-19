<script setup lang="ts">
import type { Attachment } from '@tippi/protocol';

const props = defineProps<{ workspaceId: string; attachments: Attachment[] }>();
const tippi = useTippi();
const openFile = useOpenFile();

const url = (file: Attachment) => tippi.workspaces.contentUrl(props.workspaceId, file.path);
const isImage = (file: Attachment) => file.mediaType.startsWith('image/');

/** In a browser the link opens the file; the Mac app opens it on disk instead. */
function open(event: MouseEvent, file: Attachment) {
  if (!openFile.inMacApp) return;
  event.preventDefault();
  openFile.open(props.workspaceId, file.path);
}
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
        @click="open($event, file)"
      >
        <img :src="url(file)" :alt="file.name" class="max-h-48 max-w-xs object-contain" />
      </a>
      <UButton
        v-else
        :to="url(file)"
        target="_blank"
        :label="file.name"
        icon="i-tabler-file-text"
        color="neutral"
        variant="outline"
        size="sm"
        @click="open($event, file)"
      />
    </li>
  </ul>
</template>
