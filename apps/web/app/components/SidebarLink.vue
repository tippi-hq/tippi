<script setup lang="ts">
import { NuxtLink } from '#components';

/** One 28px row of the sidebar's top menu: an icon, a label, and a count or shortcut after it. */
defineProps<{ icon: string; label: string; to?: string }>();
defineEmits<{ click: [] }>();
</script>

<template>
  <component
    :is="to ? NuxtLink : 'button'"
    :to="to"
    :type="to ? undefined : 'button'"
    class="tp-c flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[12px] text-(--side) aria-[current=page]:bg-(--selected) aria-[current=page]:text-(--strong)"
    @click="$emit('click')"
  >
    <UIcon :name="icon" class="size-3.75 shrink-0 text-(--icon)" />
    <span class="flex-1 truncate">{{ label }}</span>
    <slot />
  </component>
</template>
