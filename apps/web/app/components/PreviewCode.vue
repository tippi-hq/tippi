<script setup lang="ts">
import type { ThemedToken } from 'shiki/core';

/** Text or code, with line numbers, coloured once its language has loaded. */
const props = defineProps<{ text: string; name: string }>();
const colorMode = useColorMode();
const plain = computed(() => props.text.split('\n').map((content) => [{ content, color: undefined }]));
const coloured = ref<ThemedToken[][]>();
const lines = computed(() => coloured.value ?? plain.value);

watch(
  [() => props.text, () => colorMode.value],
  async ([text, mode]) => {
    coloured.value = undefined;
    try {
      const tokens = await highlight(text, languageOf(props.name), mode === 'dark');
      if (text === props.text && mode === colorMode.value) coloured.value = tokens;
    } catch (error) {
      // It reads as well without colours.
      console.warn('artifacts.highlight_failed', errorMessage(error));
    }
  },
  { immediate: true },
);
</script>

<template>
  <div class="min-h-full bg-(--code-bg) py-2 font-mono text-[12px] leading-5 text-(--code)">
    <div v-for="(line, index) in lines" :key="index" class="flex whitespace-pre-wrap">
      <span class="w-10 shrink-0 pe-2.5 text-right text-(--ln) select-none">{{ index + 1 }}</span>
      <span class="min-w-0 break-all"><span v-for="(token, at) in line" :key="at" :style="{ color: token.color }">{{ token.content }}</span></span>
    </div>
  </div>
</template>
