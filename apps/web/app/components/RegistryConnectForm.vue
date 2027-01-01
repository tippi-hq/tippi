<script setup lang="ts">
import type { RegistryConnector } from '@tippi/protocol';

/** What a ready-made connector needs from the user, such as an API key or their data centre. */
const props = defineProps<{ connector: RegistryConnector; busy: boolean }>();
const emit = defineEmits<{ connect: [Record<string, string>] }>();

const platform = platformWords();
const values = reactive<Record<string, string>>({});
const hasSecret = computed(() => props.connector.inputs?.some((input) => input.secret));
const isComplete = computed(() => props.connector.inputs?.every((input) => values[input.id]?.trim()));
</script>

<template>
  <UForm :state="values" class="flex flex-col gap-3" @submit="emit('connect', { ...values })">
    <UFormField v-for="input in connector.inputs" :key="input.id" :label="input.label">
      <template v-if="input.helpUrl" #hint>
        <ULink :to="input.helpUrl" target="_blank" class="text-[12px]">Where do I find it?</ULink>
      </template>
      <!-- A sign-in at the wrong data centre, say, ends on the other company's error page. -->
      <template v-if="input.options && !hasSecret" #help>
        If {{ connector.name }} shows an error after you sign in, try another choice.
      </template>
      <USelect v-if="input.options" v-model="values[input.id]" :items="input.options" placeholder="Choose one" class="w-full" />
      <UInput
        v-else
        v-model="values[input.id]"
        :type="input.secret ? 'password' : 'text'"
        autocomplete="off"
        class="w-full"
      />
    </UFormField>
    <p class="text-[12px] leading-[18px] text-(--text-3)">
      <template v-if="hasSecret">Stored encrypted, with the key in {{ onPhone ? 'your computer’s own store for passwords' : platform.secrets }}.</template>
      <ULink v-if="connector.support" :to="connector.support" target="_blank">Get help from {{ connector.name }}</ULink>
    </p>
    <div>
      <UButton type="submit" label="Connect" :disabled="!isComplete" :loading="busy" />
    </div>
  </UForm>
</template>
