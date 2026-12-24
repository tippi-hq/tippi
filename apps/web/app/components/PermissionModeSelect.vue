<script setup lang="ts">
import type { PermissionMode } from '@tippi/protocol';

/** A chat's permission mode, in its message box. A change applies from the next message. */
const mode = defineModel<PermissionMode>({ required: true });
</script>

<template>
  <USelect
    v-model="mode"
    :items="PERMISSION_MODES"
    variant="ghost"
    aria-label="Permission mode for this chat"
    :ui="{ base: 'h-6.5 text-(--text-2)', content: 'w-72', itemDescription: 'whitespace-normal' }"
  />
</template>
