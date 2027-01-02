<script setup lang="ts">
import type { ModelOption } from '~/composables/useModelChoices';

/** A menu of models to search, under the account each one runs on. */
const value = defineModel<string>();
const props = defineProps<{ options: ModelOption[] }>();

const picked = computed(() => props.options.find((option) => option.value === value.value));
const groups = computed(() =>
  [...Map.groupBy(props.options, ({ group }) => group)].map(([group, options]) =>
    group ? [{ type: 'label' as const, label: group, value: group }, ...options] : options,
  ),
);
</script>

<template>
  <USelectMenu
    v-model="value"
    :items="groups"
    value-key="value"
    :filter-fields="['label', 'group']"
    :search-input="{ placeholder: 'Find a model', icon: 'i-tabler-search', autofocus: !onPhone }"
    :content="{ align: 'end' }"
    :ui="{ content: 'w-72 max-w-[calc(100vw-1rem)]', itemDescription: 'whitespace-normal' }"
  >
    <template v-if="picked?.brand" #leading>
      <BrandLogo :brand="picked.brand" :name="picked.group ?? picked.label" class="size-3.75 rounded-sm text-[8.5px]" />
    </template>
    <template #empty>No model matches that</template>
  </USelectMenu>
</template>
