<script setup lang="ts">
/** A subscription to sign in with, as a radio card: found and ready on this computer, or to sign in to. */
defineProps<{
  name: string;
  icon: string;
  /** The brand's own colour for its mark. */
  tint: string;
  checked: boolean;
  ready: boolean;
  disabled?: boolean;
}>();
defineEmits<{ pick: [] }>();
</script>

<template>
  <label
    class="tp-c flex w-full flex-col gap-2 rounded-[10px] border px-3 py-2.5 text-(--text) has-focus-visible:outline-2 has-focus-visible:outline-offset-1 has-focus-visible:outline-(--focus) has-disabled:opacity-60 has-disabled:hover:shadow-none has-disabled:active:scale-100"
    :class="checked ? 'border-(--primary) bg-(--btn2) shadow-[0_0_0_1px_var(--primary)]' : 'border-(--border-input) bg-(--raised) shadow-(--shadow-sm)'"
  >
    <input type="radio" name="model" :checked="checked" :disabled="disabled" class="sr-only" @change="$emit('pick')" />
    <span class="flex items-center justify-between gap-2">
      <span class="flex size-6.5 shrink-0 items-center justify-center rounded-[7px] border border-(--border-input) bg-(--app)">
        <UIcon :name="icon" class="size-4" :style="{ color: tint }" />
      </span>
      <UIcon v-if="ready" name="i-tabler-check" class="size-4 text-(--add) [--icon-stroke:2.25]" />
    </span>
    <span class="flex min-w-0 flex-col text-[12px] leading-4 text-(--text-2)">
      <span>{{ ready ? `Found on ${thisComputer}` : 'Sign in with' }}</span>
      <span class="text-[14px] leading-5 font-semibold text-(--strong)">{{ name }}</span>
      <span :class="{ 'text-(--add)': ready }">{{ ready ? 'Ready to use' : 'subscription' }}</span>
    </span>
  </label>
</template>
