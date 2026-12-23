<script setup lang="ts">
import type { ContextMenuItem } from '@nuxt/ui';

/**
 * An artifact's right-click menu (TP-319), around the one element that shows it. Only the Mac app
 * can put a file on the clipboard, so a browser keeps its own menu.
 */
const props = defineProps<{
  /** None while the chat's project is still loading. */
  projectId?: string;
  /** The file of the version shown; none if it was deleted. */
  file?: string;
}>();
const mac = useFileActions();
/** What was right-clicked: a reply that ends while the menu is open can show another artifact. */
let clicked: string | undefined;
const items: ContextMenuItem[] = [
  { label: 'Copy', icon: 'i-tabler-copy', onSelect: () => props.projectId && mac.run('copy', props.projectId, clicked) },
];
</script>

<template>
  <UContextMenu v-if="mac.available && projectId" :items="items" @update:open="(open) => open && (clicked = file)">
    <slot />
  </UContextMenu>
  <slot v-else />
</template>
