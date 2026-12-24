<script setup lang="ts">
/** A settings screen: a large title over a centred 720px column of sections. */
defineProps<{ title: string; description?: string; back?: string }>();
</script>

<template>
  <UDashboardPanel :ui="{ body: 'gap-0 p-0 sm:gap-0 sm:p-0' }">
    <template #body>
      <TopBar v-if="onPhone" :title="title" :back="back ?? '/settings'">
        <template #right><slot name="actions" /></template>
      </TopBar>
      <div class="tp-stagger mx-auto flex w-full max-w-180 flex-col gap-7 px-8 pt-9 pb-14 max-md:gap-6 max-md:px-3.5 max-md:pt-4">
        <header v-if="!onPhone" class="flex flex-col gap-2.5">
          <slot name="above" />
          <div class="flex items-center gap-3.5">
            <slot name="leading" />
            <div class="min-w-0 flex-1">
              <h1 class="truncate text-[22px] leading-7 font-semibold tracking-[-0.02em] text-(--strong)">{{ title }}</h1>
              <p v-if="description" class="mt-[3px] text-[13px] leading-5 text-(--text-2)">{{ description }}</p>
            </div>
            <slot name="actions" />
          </div>
        </header>
        <slot />
      </div>
    </template>
  </UDashboardPanel>
</template>
