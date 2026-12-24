<script setup lang="ts">
/** The bar above a page: the open chats and projects on a computer, the page's name and the way back on a phone. */
const props = defineProps<{ title: string; subtitle?: string; current?: string; back?: string }>();
const router = useRouter();

function goBack() {
  // Vue Router notes the page before this one, if there is one in the app.
  if (window.history.state?.back) router.back();
  else navigateTo(props.back ?? '/chats', { replace: true });
}
</script>

<template>
  <Teleport defer to="#top-bar">
    <header v-if="onPhone" class="flex h-12 items-center gap-0.5 border-b border-(--border) px-1.5">
      <UButton
        icon="i-tabler-chevron-left"
        color="neutral"
        variant="ghost"
        square
        aria-label="Back"
        class="size-9 justify-center"
        :ui="{ leadingIcon: 'size-5' }"
        @click="goBack"
      />
      <div class="min-w-0 flex-1">
        <h1 class="truncate text-[14px] leading-[18px] font-semibold text-(--strong)">{{ title }}</h1>
        <p v-if="subtitle" class="truncate text-[11.5px] leading-[15px] text-(--text-3)">{{ subtitle }}</p>
      </div>
      <slot name="right" />
    </header>
    <UDashboardNavbar v-else :ui="{ root: 'h-10 gap-2 border-b-0', left: 'flex-1' }">
      <template #left>
        <ChatTabs :current="current" />
      </template>
      <template #right>
        <slot name="right" />
      </template>
    </UDashboardNavbar>
  </Teleport>
</template>
