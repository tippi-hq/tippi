<script setup lang="ts">
import type { RoleSummary } from '@tippi/protocol';

/** One role in the picker: tap to hire it, then name it. */
defineProps<{ role: RoleSummary; picked: boolean }>();
defineEmits<{ toggle: [] }>();
const name = defineModel<string>('name', { required: true });
</script>

<template>
  <div
    class="flex min-w-0 flex-col gap-2 rounded-lg border p-2.5 transition-[border-color,background-color] duration-200"
    :class="picked ? 'border-(--primary) bg-(--raised)' : 'border-(--border)'"
  >
    <label
      class="flex h-12 min-w-0 cursor-pointer items-start gap-2.5 rounded-md has-focus-visible:outline-2 has-focus-visible:outline-offset-1 has-focus-visible:outline-(--focus)"
    >
      <input type="checkbox" :checked="picked" class="sr-only" @change="$emit('toggle')" />
      <span class="relative shrink-0">
        <RoleAvatar :svg="role.avatar" class="size-10" />
        <span
          v-if="picked"
          class="absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full border-2 border-(--raised) bg-(--primary)"
        >
          <UIcon name="i-tabler-check" class="size-2.25 text-(--on-primary) [--icon-stroke:4]" />
        </span>
      </span>
      <span class="flex min-w-0 flex-1 flex-col gap-px">
        <span class="truncate text-[12.5px] leading-[17px] font-medium text-(--strong)">{{ role.name }}</span>
        <span class="line-clamp-2 text-[11.5px] leading-[15px] text-(--text-3)">{{ role.summary }}</span>
      </span>
    </label>
    <label
      v-if="picked"
      class="tp-field flex h-6.5 items-center gap-1.5 rounded-md border border-(--border-input) bg-(--input) px-2"
    >
      <span class="text-[11.5px] text-(--text-3)">Name</span>
      <span class="sr-only">for your {{ role.name }}</span>
      <input
        v-model="name"
        type="text"
        maxlength="80"
        class="min-w-0 flex-1 bg-transparent p-0 text-[12.5px] font-medium text-(--strong) outline-none"
      />
    </label>
    <button
      v-else
      type="button"
      :aria-label="`Hire ${role.name}`"
      class="flex h-6.5 w-full items-center justify-center gap-1 rounded-md bg-(--btn2) text-[12px] font-medium text-(--text-2)"
      @click="$emit('toggle')"
    >
      <UIcon name="i-tabler-plus" class="size-3.25" />Hire
    </button>
  </div>
</template>
