<script setup lang="ts">
/**
 * One setting: its name and a line on what it does, with its control on the right. `soon` marks
 * a single setting nothing backs yet, in a section that otherwise works. `wrap` lets a longer
 * description run onto more lines instead of being cut off.
 */
defineProps<{ label: string; description?: string; mono?: boolean; soon?: boolean; wrap?: boolean }>();
</script>

<template>
  <div class="flex min-h-12.5 items-center gap-3 px-3.5 py-2.5 max-md:flex-wrap">
    <slot name="leading" />
    <span class="flex min-w-0 flex-1 flex-col gap-px max-md:min-w-32">
      <span class="text-[13px] leading-[18px] font-medium" :class="soon ? 'text-(--text-3)' : 'text-(--strong)'">
        <slot name="label">{{ label }}</slot>
      </span>
      <span
        v-if="description"
        class="text-(--text-3)"
        :class="[{ 'md:truncate': !wrap }, mono ? 'font-mono text-[11.5px] leading-[17px] select-text' : 'text-[12px] leading-[17px]']"
        :title="description"
      >{{ description }}</span>
    </span>
    <span class="flex shrink-0 items-center gap-2">
      <UBadge v-if="soon" label="Coming soon" variant="outline" />
      <span v-if="soon" inert class="flex items-center gap-2 opacity-50"><slot /></span>
      <slot v-else />
    </span>
  </div>
</template>
