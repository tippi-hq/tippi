<script setup lang="ts">
/**
 * A titled card of setting rows. `soon` dims the whole section and marks it Coming soon: nothing
 * backs it yet, so it can't be used.
 */
defineProps<{ title: string; description?: string; soon?: boolean }>();
const headingId = useId();
</script>

<template>
  <section class="flex flex-col gap-2.5" :aria-labelledby="headingId">
    <div class="flex items-end gap-3">
      <div class="min-w-0 flex-1">
        <h2 :id="headingId" class="flex items-center gap-2 text-[13.5px] leading-5 font-semibold text-(--strong)">
          {{ title }}
          <UBadge v-if="soon" label="Coming soon" variant="outline" />
        </h2>
        <p v-if="description" class="mt-0.5 text-[12.5px] leading-[18px] text-(--text-3)">{{ description }}</p>
      </div>
      <div :inert="soon" class="flex items-center gap-2" :class="{ 'opacity-55': soon }"><slot name="action" /></div>
    </div>
    <div v-if="$slots.toolbar" :inert="soon" class="flex items-center gap-2 max-md:flex-wrap" :class="{ 'opacity-55': soon }">
      <slot name="toolbar" />
    </div>
    <div
      :inert="soon"
      class="divide-y divide-(--border) overflow-hidden rounded-lg border border-(--border) bg-(--raised)"
      :class="{ 'opacity-55': soon }"
    >
      <slot />
    </div>
  </section>
</template>
