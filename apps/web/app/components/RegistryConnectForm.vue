<script setup lang="ts">
import type { RegistryConnector } from '@tippi/protocol';

/** What a ready-made connector needs from the user, such as an API key or their data centre. */
defineProps<{ connector: RegistryConnector; disabled: boolean }>();
const emit = defineEmits<{ submit: [] }>();
const values = defineModel<Record<string, string>>({ required: true });
</script>

<template>
  <UForm :state="values" :disabled="disabled" class="flex flex-col gap-3" @submit="emit('submit')">
    <UFormField v-for="input in connector.inputs" :key="input.id" :label="input.label">
      <template v-if="input.helpUrl" #hint>
        <ULink :to="input.helpUrl" target="_blank" class="text-[12px]">Where do I find it?</ULink>
      </template>
      <!-- A sign-in at the wrong data centre, say, ends on the other company's error page. -->
      <template v-if="input.options && !asksForSecret(connector)" #help>
        If {{ connector.name }} shows an error after you sign in, try another choice.
      </template>
      <USelect
        v-if="input.options"
        v-model="values[input.id]"
        :items="input.options"
        placeholder="Choose one"
        class="w-full"
      />
      <UInput
        v-else
        v-model="values[input.id]"
        :type="input.secret ? 'password' : 'text'"
        autocomplete="off"
        class="w-full"
      />
    </UFormField>
    <!-- The dialog's own button is outside the form: this one lets Enter submit it. -->
    <button type="submit" class="hidden" />
  </UForm>
</template>
