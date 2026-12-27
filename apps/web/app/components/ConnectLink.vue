<script setup lang="ts">
/** The two lines between tippi and an app being connected: how the sign-in is going. */
defineProps<{ state: 'idle' | 'live' | 'broken' | 'connected' }>();
</script>

<template>
  <span class="relative flex w-12 flex-col gap-2">
    <span
      v-for="way in ['out', 'back']"
      :key="way"
      class="h-0.5 overflow-hidden"
      :class="state === 'broken' ? 'border-t-2 border-dashed border-(--border-strong)' : state === 'connected' ? 'bg-(--add)' : 'bg-(--border-strong)'"
    >
      <span
        v-if="state === 'live'"
        class="tp-signal block h-full w-4 bg-(--strong)"
        :class="{ 'tp-signal-back': way === 'back' }"
      />
    </span>
    <span
      v-if="state === 'broken' || state === 'connected'"
      class="absolute top-1/2 left-1/2 flex size-5 -translate-1/2 items-center justify-center rounded-full text-(--panel) [--icon-stroke:3]"
      :class="state === 'connected' ? 'bg-(--add)' : 'bg-(--danger)'"
    >
      <UIcon :name="state === 'connected' ? 'i-tabler-check' : 'i-tabler-x'" class="size-3" />
    </span>
  </span>
</template>
