<script setup lang="ts">
import {
  type AvailableModel,
  type DetectedSource,
  type ModelAlias,
  type ModelSource,
  SOURCE_NAMES,
  SubscriptionSourceKind,
} from '@dotkin/protocol';

const dotkin = useDotkin();
const toast = useToast();

const sources = ref<ModelSource[]>([]);
const detected = ref<DetectedSource[]>([]);
const aliases = ref<ModelAlias[]>([]);
const modelsBySource = ref<Record<string, AvailableModel[]>>({});
const busy = ref(false);

const keyKinds = [
  { label: 'Anthropic', value: 'anthropic' },
  { label: 'OpenAI', value: 'openai' },
  { label: 'Google', value: 'google' },
  { label: 'OpenRouter', value: 'openrouter' },
  { label: 'OpenAI-compatible', value: 'openai-compatible' },
] as const;
type KeyKind = (typeof keyKinds)[number]['value'];
const form = reactive({ kind: 'anthropic' as KeyKind, apiKey: '', name: '', baseUrl: '' });

const unusedDetected = computed(() =>
  detected.value.filter((found) => !sources.value.some((source) => source.kind === found.kind)),
);

const aliasOptions = computed(() =>
  sources.value.flatMap((source) =>
    (modelsBySource.value[source.id] ?? []).map((model) => ({
      label: `${source.name} · ${model.name}`,
      value: `${source.id}|${model.id}`,
    })),
  ),
);

async function load() {
  [sources.value, aliases.value] = await Promise.all([
    dotkin.models.sources(),
    dotkin.models.aliases(),
  ]);
  const entries = await Promise.all(
    sources.value.map(async (source) => {
      const models = await dotkin.models.available(source.id).catch(() => []);
      return [source.id, models] as const;
    }),
  );
  modelsBySource.value = Object.fromEntries(entries);
}

async function run(action: () => Promise<unknown>, done: string) {
  busy.value = true;
  try {
    await action();
    await load();
    toast.add({ title: done, color: 'success' });
  } catch (error) {
    toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
  } finally {
    busy.value = false;
  }
}

function addKey() {
  const input =
    form.kind === 'openai-compatible'
      ? {
          kind: form.kind,
          name: form.name,
          baseUrl: form.baseUrl,
          apiKey: form.apiKey || undefined,
        }
      : { kind: form.kind, apiKey: form.apiKey };
  return run(async () => {
    await dotkin.models.addSource(input);
    form.apiKey = '';
  }, 'Model source added');
}

function setAlias(alias: string, choice: string) {
  const [sourceId, modelId] = choice.split('|');
  if (!sourceId || !modelId) return;
  return run(() => dotkin.models.setAlias({ alias, sourceId, modelId }), `“${alias}” updated`);
}

const aliasValue = (alias: ModelAlias) => `${alias.sourceId}|${alias.modelId}`;
const isSubscription = (kind: string) => SubscriptionSourceKind.safeParse(kind).success;

onMounted(async () => {
  await load();
  detected.value = await dotkin.models.detect();
});
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="Models" />
    </template>

    <template #body>
      <div class="mx-auto flex w-full max-w-2xl flex-col gap-8">
        <p v-if="sources.length === 0" class="text-muted">
          Agents need a model to think with. Use a subscription you already have (Claude Code,
          Codex or Antigravity), a model running on this Mac, or an API key. Keys are stored
          encrypted, with the key to them in your macOS Keychain.
        </p>

        <section v-if="sources.length" class="flex flex-col gap-3">
          <h2 class="font-medium">Your models</h2>
          <UCard v-for="source in sources" :key="source.id" :ui="{ body: 'flex items-center gap-3' }">
            <UIcon name="i-lucide-cpu" class="size-5 text-muted" />
            <div class="flex-1">
              <p class="font-medium">{{ source.name }}</p>
              <p class="text-sm text-muted">
                {{ modelsBySource[source.id]?.length ?? 0 }} models
                <span v-if="source.hasSecret"> · key saved</span>
              </p>
            </div>
            <UButton
              icon="i-lucide-trash-2"
              color="neutral"
              variant="ghost"
              aria-label="Remove"
              :disabled="busy"
              @click="run(() => dotkin.models.removeSource(source.id), 'Removed')"
            />
          </UCard>
        </section>

        <section v-if="unusedDetected.length" class="flex flex-col gap-3">
          <h2 class="font-medium">Found on this Mac</h2>
          <UCard v-for="found in unusedDetected" :key="found.kind" :ui="{ body: 'flex items-center gap-3' }">
            <UIcon
              :name="isSubscription(found.kind) ? 'i-lucide-badge-check' : 'i-lucide-laptop'"
              class="size-5 text-muted"
            />
            <div class="flex-1">
              <p class="font-medium">{{ SOURCE_NAMES[found.kind] }}</p>
              <p class="text-sm text-muted">
                {{
                  isSubscription(found.kind)
                    ? 'Your subscription, through its own app and sign-in'
                    : `${found.models.length} models ready`
                }}
              </p>
            </div>
            <UButton
              label="Use"
              :loading="busy"
              @click="
                run(
                  () => dotkin.models.addSource({ kind: found.kind, baseUrl: found.baseUrl ?? undefined }),
                  `${SOURCE_NAMES[found.kind]} added`,
                )
              "
            />
          </UCard>
        </section>

        <section class="flex flex-col gap-3">
          <h2 class="font-medium">Add an API key</h2>
          <UForm :state="form" class="flex flex-col gap-3" @submit="addKey">
            <UFormField label="Provider">
              <USelect v-model="form.kind" :items="[...keyKinds]" class="w-full" />
            </UFormField>
            <template v-if="form.kind === 'openai-compatible'">
              <UFormField label="Name">
                <UInput v-model="form.name" class="w-full" />
              </UFormField>
              <UFormField label="Base URL">
                <UInput v-model="form.baseUrl" placeholder="https://…/v1" class="w-full" />
              </UFormField>
            </template>
            <UFormField label="API key">
              <UInput v-model="form.apiKey" type="password" autocomplete="off" class="w-full" />
            </UFormField>
            <div>
              <UButton type="submit" label="Check and save" :loading="busy" />
            </div>
          </UForm>
        </section>

        <section v-if="aliases.length" class="flex flex-col gap-3">
          <h2 class="font-medium">Which model does what</h2>
          <p class="text-sm text-muted">
            Agents ask for “smart” or “fast”, never a specific model, so you can switch here.
          </p>
          <UFormField v-for="alias in aliases" :key="alias.alias" :label="alias.alias">
            <USelect
              :model-value="aliasValue(alias)"
              :items="aliasOptions"
              class="w-full"
              @update:model-value="(choice: string) => setAlias(alias.alias, choice)"
            />
          </UFormField>
        </section>

        <div v-if="sources.length">
          <UButton label="Hire your first agent" trailing-icon="i-lucide-arrow-right" to="/hire" />
        </div>
      </div>
    </template>
  </UDashboardPanel>
</template>
