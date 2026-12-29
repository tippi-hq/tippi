<script setup lang="ts">
/** Add a model source by API key, in one row for onboarding (MOD-1). The engine checks the key before saving it. */
import { API_KEY_PROVIDERS, type ApiKeyFields, type ApiKeyProvider, apiKeySource } from '~/composables/apiKeyProviders';

/** Whose key it is. A page can pick it, to send the user here with a key to paste. */
const provider = defineModel<ApiKeyProvider>('provider', { default: 'anthropic' });
const emit = defineEmits<{ added: [] }>();
const tippi = useTippi();
const toast = useToast();

const form = reactive<Omit<ApiKeyFields, 'kind'>>({ apiKey: '', name: '', baseUrl: '' });
const saving = ref(false);
const placeholder = computed(() => API_KEY_PROVIDERS.find((each) => each.value === provider.value)?.placeholder);

async function save() {
  saving.value = true;
  try {
    await tippi.models.addSource(apiKeySource({ kind: provider.value, ...form }));
    form.apiKey = '';
    emit('added');
  } catch (error) {
    toast.add({ title: 'That key didn’t work', description: errorMessage(error), color: 'error' });
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <UForm :state="form" class="flex flex-col gap-2" @submit="save">
    <div class="flex gap-2">
      <USelect v-model="provider" :items="[...API_KEY_PROVIDERS]" size="md" aria-label="Provider" class="w-28 shrink-0" />
      <UInput
        v-model="form.apiKey"
        type="password"
        autocomplete="off"
        aria-label="API key"
        :placeholder="placeholder"
        size="md"
        class="min-w-0 flex-1"
        :ui="{ base: 'font-mono text-[12px]' }"
      />
      <UButton type="submit" label="Verify" color="neutral" variant="soft" size="md" :loading="saving" />
    </div>
    <div v-if="provider === 'openai-compatible'" class="flex gap-2">
      <UInput v-model="form.name" aria-label="Name" placeholder="Name" size="md" class="w-28 shrink-0" />
      <UInput v-model="form.baseUrl" aria-label="Base URL" placeholder="https://…/v1" size="md" class="min-w-0 flex-1" />
    </div>
    <p class="text-[12px] leading-[18px] text-(--text-3)">
      Anthropic, OpenAI, Google or any OpenAI-compatible endpoint. Keys stay encrypted on {{ thisComputer }}.
    </p>
  </UForm>
</template>
