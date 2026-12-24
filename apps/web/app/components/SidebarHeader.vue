<script setup lang="ts">
/** The sidebar's top row: room for the window buttons, the logo and the toggle. It stays put
 *  when the sidebar collapses, so the app's title never moves. */
const collapsed = defineModel<boolean>('collapsed', { required: true });
</script>

<template>
  <div class="flex h-10 shrink-0 items-center gap-3.5 ps-[calc(16px+var(--window-start,0px))] pe-2">
    <!-- The Mac window buttons sit in this row, as designed. -->
    <span class="hidden w-13 shrink-0 in-data-[shell=mac]:block" />
    <NuxtLink to="/" aria-label="New chat" class="text-(--logo)">
      <TippiLogo wordmark class="h-3.75" />
    </NuxtLink>
    <span class="flex-1" />
    <UButton
      :icon="collapsed ? 'i-tabler-layout-sidebar-left-expand' : 'i-tabler-layout-sidebar-left-collapse'"
      color="neutral"
      variant="ghost"
      size="sm"
      :aria-label="collapsed ? 'Expand sidebar' : 'Collapse sidebar'"
      class="size-6.5 max-lg:hidden"
      @click="collapsed = !collapsed"
    />
  </div>
</template>
