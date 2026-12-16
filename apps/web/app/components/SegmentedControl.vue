<script setup lang="ts" generic="T extends string">
/** A few choices side by side, one picked. */
defineProps<{ options: { label: string; value: T; icon?: string }[]; label: string }>();
const picked = defineModel<T>({ required: true });
const group = useId();
</script>

<template>
  <fieldset class="flex shrink-0 gap-0.5 rounded-md bg-(--btn2) p-0.5">
    <legend class="sr-only">{{ label }}</legend>
    <label
      v-for="option in options"
      :key="option.value"
      class="tp-c flex h-5.5 items-center gap-1.25 rounded-sm px-2.25 text-[12px] font-medium has-focus-visible:outline-2 has-focus-visible:outline-(--focus)"
      :class="picked === option.value ? 'bg-(--seg-on) text-(--strong) shadow-(--seg-shadow)' : 'text-(--text-3)'"
    >
      <input v-model="picked" type="radio" :name="group" :value="option.value" class="sr-only" />
      <UIcon v-if="option.icon" :name="option.icon" class="size-3.25" />
      {{ option.label }}
    </label>
  </fieldset>
</template>
