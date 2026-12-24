<script setup lang="ts">
import type { Attachment } from '@tippi/protocol';

const props = defineProps<{ projectId: string; attachments: Attachment[] }>();
const tippi = useTippi();
const openFile = useOpenFile();

const url = (file: Attachment) => tippi.projects.contentUrl(props.projectId, file.path);
const isImage = (file: Attachment) => file.mediaType.startsWith('image/');

/** In a browser the link opens the file; the apps open it themselves instead. */
function open(event: MouseEvent, file: Attachment) {
  if (!openFile.inMacApp && !onPhone) return;
  event.preventDefault();
  openFile.open(props.projectId, file.path);
}
</script>

<template>
  <ul v-if="attachments.length" class="flex flex-wrap gap-2" aria-label="Attached files">
    <li v-for="file in attachments" :key="file.path" class="min-w-0">
      <a
        v-if="isImage(file)"
        :href="url(file)"
        target="_blank"
        rel="noopener"
        class="block max-w-xs overflow-hidden rounded-md border border-default"
        @click="open($event, file)"
      >
        <img :src="url(file)" :alt="file.name" class="max-h-48 max-w-full object-contain" />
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
        class="max-w-full"
        @click="open($event, file)"
      />
    </li>
  </ul>
</template>
