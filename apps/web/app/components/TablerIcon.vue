<script setup lang="ts">
import { DEFAULT_PROJECT_ICON } from '@tippi/protocol';

/**
 * A Tabler icon named at runtime, such as a project's, which the build can't bundle ahead.
 * An unknown name draws the folder. Decorative, so screen readers skip it.
 */
const props = defineProps<{ name: string }>();
const { icons } = useTablerIcons();
const body = computed(
  () => icons.value?.bodies.get(props.name) ?? icons.value?.bodies.get(DEFAULT_PROJECT_ICON) ?? '',
);
</script>

<template>
  <!-- The body is SVG from the bundled Tabler set; a name only picks which one. -->
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 24 24"
    width="1em"
    height="1em"
    aria-hidden="true"
    class="iconify iconify--tabler shrink-0"
    v-html="body"
  />
</template>
