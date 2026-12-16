<script setup lang="ts">
/** The bar above a group of rows: a title and a count that fold the group, then any actions. */
defineProps<{ title: string; count?: number; headingId: string }>();
const folded = defineModel<boolean>('folded', { required: true });
</script>

<template>
  <div class="relative mb-0.5 flex h-8 items-center gap-2 rounded-md bg-(--raised) px-2.5">
    <h2 :id="headingId" class="min-w-0 flex-1 text-[12.5px] font-medium text-(--strong)">
      <!-- The button covers the bar, so the whole bar folds the group. -->
      <button
        type="button"
        :aria-expanded="!folded"
        class="flex w-full items-center gap-2 text-left after:absolute after:inset-0 after:rounded-md hover:shadow-none active:scale-100"
        @click="folded = !folded"
      >
        <UIcon
          name="i-tabler-chevron-down"
          class="size-3 shrink-0 text-(--icon) transition-transform duration-200"
          :class="{ '-rotate-90': folded }"
        />
        <span class="truncate">{{ title }}</span>
        <span v-if="count !== undefined" class="text-[12px] font-normal text-(--text-3)">{{ count }}</span>
      </button>
    </h2>
    <div class="relative flex items-center"><slot /></div>
  </div>
</template>
