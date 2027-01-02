<script setup lang="ts">
import type { ModelChoice } from '@tippi/protocol';
import type { ModelOption } from '~/composables/useModelChoices';

/**
 * An agent's or a project's models: a primary, then up to two backups it moves to when one fails
 * (AGT-3). With `emptyLabel`, the primary can be left empty, e.g. to use the app's default.
 */
const chain = defineModel<ModelChoice[]>({ required: true });
const props = defineProps<{ options: ModelOption[]; emptyLabel?: string; disabled?: boolean }>();

/** Menu items can't have an empty value, and `|` never appears alone in a choice. */
const NONE = '|';
const SLOTS = [
  { label: 'Primary model', help: 'What the agent thinks with.' },
  { label: 'Backup 1', help: 'Used when the primary fails or is unavailable.' },
  { label: 'Backup 2', help: 'Used when both above fail.' },
];

const valueAt = (index: number) => {
  const choice = chain.value[index];
  if (choice) return choiceValue(choice);
  return index === 0 && !props.emptyLabel ? undefined : NONE;
};

function setAt(index: number, value: string | undefined) {
  const choice = choiceFrom(value ?? NONE);
  const next = chain.value.slice(0, index);
  if (choice) next.push(choice, ...chain.value.slice(index + 1));
  chain.value = next;
}
</script>

<template>
  <div class="flex flex-col gap-3">
    <template v-for="(slot, index) in SLOTS" :key="slot.label">
      <UFormField v-if="index <= chain.length" :label="slot.label" :help="slot.help">
        <ModelSelect
          :model-value="valueAt(index)"
          :options="index === 0 && !emptyLabel ? options : [{ label: (index === 0 && emptyLabel) || 'None', value: NONE }, ...options]"
          placeholder="Choose a model"
          :disabled="disabled"
          class="w-full"
          @update:model-value="(value: string | undefined) => setAt(index, value)"
        />
      </UFormField>
    </template>
  </div>
</template>
