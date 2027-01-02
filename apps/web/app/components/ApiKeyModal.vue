<script setup lang="ts">
/** Add an API key (MOD-1): check it, choose the model new agents start with, then save it. */
import type { AvailableModel } from '@tippi/protocol';
import { API_KEY_PROVIDERS, type ApiKeyFields, apiKeySource, startingModel } from '~/composables/apiKeyProviders';

const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ added: [] }>();
const tippi = useTippi();
const toast = useToast();

const blank = (): ApiKeyFields => ({ kind: 'anthropic', apiKey: '', name: '', baseUrl: '' });
const form = reactive(blank());
/** What the key offers, once verified. */
const offered = ref<AvailableModel[]>();
const modelId = ref<string>();
const verifying = ref(false);
const saving = ref(false);

const compatible = computed(() => form.kind === 'openai-compatible');
const placeholder = computed(() => API_KEY_PROVIDERS.find((each) => each.value === form.kind)?.placeholder);
const modelItems = computed(() => (offered.value ?? []).map((model) => ({ label: model.name, value: model.id })));
const modelPlaceholder = computed(() => {
  if (!offered.value) return 'Verify the key to choose a model';
  return offered.value.length ? 'Choose a model' : 'This key offers no models';
});

// A changed key or endpoint has to be verified again.
watch(
  () => [form.kind, form.apiKey, form.baseUrl],
  () => {
    offered.value = undefined;
    modelId.value = undefined;
  },
);

watch(open, (isOpen) => {
  if (isOpen) return;
  Object.assign(form, blank());
});

async function verify() {
  verifying.value = true;
  try {
    const source = apiKeySource(form);
    offered.value = await tippi.models.verify(source);
    modelId.value = startingModel(source, offered.value)?.id;
  } catch (error) {
    toast.add({ title: 'That key didn’t work', description: errorMessage(error), color: 'error' });
  } finally {
    verifying.value = false;
  }
}

async function add() {
  saving.value = true;
  try {
    await tippi.models.addSource(apiKeySource(form, modelId.value));
    open.value = false;
    emit('added');
  } catch (error) {
    toast.add({ title: 'That key didn’t work', description: errorMessage(error), color: 'error' });
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <UModal v-model:open="open" title="Add API key" :description="`Encrypted on ${thisComputer}. Never sent to our servers.`">
    <template #body>
      <form id="add-api-key" class="flex flex-col gap-3" @submit.prevent="add">
        <UFormField label="Provider">
          <USelect v-model="form.kind" :items="[...API_KEY_PROVIDERS]" size="md" class="w-full" />
        </UFormField>
        <template v-if="compatible">
          <UFormField label="Name">
            <UInput v-model="form.name" placeholder="My server" size="md" class="w-full" />
          </UFormField>
          <UFormField label="Base URL">
            <UInput v-model="form.baseUrl" placeholder="https://…/v1" size="md" class="w-full" />
          </UFormField>
        </template>
        <UFormField label="API key">
          <div class="flex gap-2">
            <UInput
              v-model="form.apiKey"
              type="password"
              autocomplete="off"
              :placeholder="placeholder"
              size="md"
              class="min-w-0 flex-1"
              :ui="{ base: 'font-mono text-[12px]' }"
            />
            <UButton label="Verify" color="neutral" variant="soft" size="md" :loading="verifying" @click="verify" />
          </div>
        </UFormField>
        <UFormField label="Model" hint="New agents start with it">
          <ModelSelect
            v-model="modelId"
            :options="modelItems"
            :placeholder="modelPlaceholder"
            :disabled="!modelItems.length"
            size="md"
            class="w-full"
          />
        </UFormField>
        <p class="text-[12px] leading-[18px] text-(--text-3)">
          Anthropic, OpenAI, Google, OpenRouter or any OpenAI-compatible endpoint.
        </p>
      </form>
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
      <UButton label="Add key" type="submit" form="add-api-key" :loading="saving" />
    </template>
  </UModal>
</template>
