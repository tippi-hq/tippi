<script setup lang="ts">
/** One screen at a time, for the phone apps. Each page fills the bar at the top. */
useAppData();
useNotificationAsk();
usePhoneFiles().start();
const offline = useEngineOffline();
const route = useRoute();
</script>

<template>
  <UDashboardGroup unit="px" class="flex-col bg-(--panel) pt-[env(safe-area-inset-top)] text-[13px]">
    <div id="top-bar" class="shrink-0" />
    <OfflineNote v-if="offline && !isChatScreen(route.path)" class="mx-3 mt-2.5 shrink-0" />
    <div class="flex min-h-0 flex-1">
      <slot />
    </div>
    <ProjectDialogs />
  </UDashboardGroup>
</template>
