<script setup lang="ts">
import {
  type DetectedSource,
  LocalSourceKind,
  type ModelSource,
  type SignInKind,
  SOURCE_NAMES,
  SubscriptionSourceKind,
} from '@tippi/protocol';
import { type ApiKeyProvider, KNOWN_ENDPOINTS, type KnownEndpoint } from '~/composables/apiKeyProviders';
import { ACCOUNT_NAMES, canSignInHere, offeredSubscriptions } from '~/composables/useSignIn';

/** First run, step 1 (J1): sign in with an AI account, or add a key or a local model. */
const emit = defineEmits<{ done: [source: ModelSource] }>();
const tippi = useTippi();
const toast = useToast();
const { view, signIn, cancel } = useSignIn();

const ACCOUNTS = ['claude-code', 'codex', 'antigravity'] as const;
type Account = (typeof ACCOUNTS)[number];
type Local = (typeof LocalSourceKind.options)[number];

const MARKS: Record<Account, { icon: string; tint: string }> = {
  'claude-code': { icon: 'i-tabler-brand-claude', tint: '#d97757' },
  codex: { icon: 'i-tabler-brand-openai', tint: 'var(--strong)' },
  antigravity: { icon: 'i-tabler-brand-google-gemini', tint: '#5b8def' },
};
const OTHERS = ['opencode', 'openrouter', 'kimi', 'deepseek'] as const;

const sources = ref<ModelSource[]>([]);
const detected = ref<DetectedSource[]>([]);
const picked = ref<Account | Local>();
const provider = ref<ApiKeyProvider>('anthropic');
const offered = ref(SubscriptionSourceKind.options);
const busy = ref(false);

const added = (kind: string) => sources.value.find((source) => source.kind === kind);
const found = (kind: string) => detected.value.find((each) => each.kind === kind);
const accounts = computed(() =>
  ACCOUNTS.map((kind) => ({
    kind,
    name: ACCOUNT_NAMES[kind],
    ready: !!added(kind) || !!found(kind)?.ready,
    ...MARKS[kind],
  })),
);
/** Model servers running on this computer, shown only when there are any (MOD-3). */
const locals = computed(() =>
  LocalSourceKind.options.flatMap((kind) => {
    const models = found(kind)?.models.length;
    return models === undefined ? [] : [{ kind, name: SOURCE_NAMES[kind], status: `${models} models ready` }];
  }),
);
const pickedName = computed(
  () => [...accounts.value, ...locals.value].find((each) => each.kind === picked.value)?.name,
);
const cta = computed(() => {
  if (pickedName.value) return `Continue with ${pickedName.value}`;
  return sources.value.length ? 'Continue' : 'Pick an account to continue';
});

/** Runs one way of getting a source, then moves on with it. */
async function use(name: string, get: () => Promise<string | undefined>) {
  busy.value = true;
  try {
    const id = await get();
    if (!id) return;
    sources.value = await tippi.models.sources();
    const source = sources.value.find((each) => each.id === id);
    if (source) emit('done', source);
  } catch (error) {
    toast.add({ title: `Could not use ${name}`, description: errorMessage(error), color: 'error' });
  } finally {
    busy.value = false;
  }
}

const useAccount = (kind: SignInKind) =>
  use(ACCOUNT_NAMES[kind], async () => added(kind)?.id ?? (await signIn(kind)));

function proceed() {
  const kind = picked.value;
  const subscription = SubscriptionSourceKind.safeParse(kind);
  if (subscription.success) return useAccount(subscription.data);
  const local = LocalSourceKind.safeParse(kind);
  if (!local.success) return use('your model', async () => sources.value[0]?.id);
  return use(SOURCE_NAMES[local.data], async () => {
    const existing = added(local.data);
    if (existing) return existing.id;
    const baseUrl = found(local.data)?.baseUrl ?? undefined;
    return (await tippi.models.addSource({ kind: local.data, baseUrl })).id;
  });
}

/** OpenCode signs in where tippi can run it. Elsewhere, as with these others, the user pastes a key. */
function useOther(other: (typeof OTHERS)[number]) {
  if (other === 'openrouter') return openRouter();
  if (other === 'opencode' && offered.value.includes(other)) return useAccount(other);
  getKey(other);
}

/** These have no sign-in for other apps: the user makes a key on their page and pastes it here. */
function getKey(endpoint: KnownEndpoint) {
  provider.value = endpoint;
  window.open(KNOWN_ENDPOINTS[endpoint].keyPage, '_blank', 'noopener');
}

function openRouter() {
  if (canSignInHere('openrouter') || added('openrouter')) return useAccount('openrouter');
  provider.value = 'openrouter';
  toast.add({ title: `Sign in to OpenRouter on ${thisComputer}`, description: 'Or paste an OpenRouter key below.' });
}

const keyAdded = () => use('that key', async () => (await tippi.models.sources()).at(-1)?.id);

async function stop() {
  try {
    await cancel();
  } catch (error) {
    toast.add({ title: 'Could not cancel', description: errorMessage(error), color: 'error' });
  }
}

async function look() {
  try {
    [sources.value, detected.value] = await Promise.all([
      tippi.models.sources(),
      tippi.models.detect(),
      // Known before the slow look for each tool ends, as the user may click at once.
      offeredSubscriptions(tippi.models).then((kinds) => {
        offered.value = kinds;
      }),
    ]);
  } catch (error) {
    toast.add({ title: 'Could not look for your models', description: errorMessage(error), color: 'error' });
  }
  // The first that works right now, unless the user picked while tippi was looking.
  picked.value ??= accounts.value.find((each) => each.ready)?.kind ?? locals.value[0]?.kind;
}
const connected = useEngineConnected();
// This screen stays open when a phone reconnects, so it reads again what it may have missed.
if (onPhone) watch(connected, (isConnected) => isConnected && look());
onMounted(look);
onUnmounted(stop);
</script>

<template>
  <div class="tp-stagger m-auto flex w-110 max-w-full flex-col gap-5">
    <WelcomeHeading step="Step 1 of 4" title="Welcome to tippi" lead="Sign in with the AI account your agents will run on.">
      <div class="mb-1.5 flex size-10 items-center justify-center rounded-[9px] border border-(--tile-border) bg-(--tile)">
        <TippiLogo class="size-[20.8px] text-(--logo)" />
      </div>
    </WelcomeHeading>
    <div class="flex flex-col gap-3">
      <fieldset class="flex flex-col gap-2" :disabled="busy">
        <legend class="sr-only">Sign in with</legend>
        <div class="grid grid-cols-3 gap-2 max-md:grid-cols-1">
          <AccountCard
            v-for="account in accounts"
            :key="account.kind"
            :name="account.name"
            :icon="account.icon"
            :tint="account.tint"
            :ready="account.ready"
            :checked="picked === account.kind"
            :disabled="busy"
            @pick="picked = account.kind"
          />
        </div>
        <div v-if="locals.length" class="grid grid-cols-3 gap-2 max-md:grid-cols-1">
          <ChoiceCard
            v-for="local in locals"
            :key="local.kind"
            group="model"
            :name="local.name"
            :status="local.status"
            :checked="picked === local.kind"
            :disabled="busy"
            @pick="picked = local.kind"
          />
        </div>
      </fieldset>
      <WelcomeDivider label="or sign in with" />
      <fieldset class="grid grid-cols-4 gap-2 max-md:grid-cols-2">
        <legend class="sr-only">Other providers</legend>
        <UButton
          v-for="other in OTHERS"
          :key="other"
          :label="other === 'openrouter' || other === 'opencode' ? ACCOUNT_NAMES[other] : KNOWN_ENDPOINTS[other].name"
          color="neutral"
          variant="soft"
          size="md"
          block
          :disabled="busy"
          @click="useOther(other)"
        />
      </fieldset>
      <WelcomeDivider label="or use an API key" />
      <fieldset :disabled="busy">
        <ApiKeyForm v-model:provider="provider" @added="keyAdded" />
      </fieldset>
    </div>
    <div class="flex flex-col gap-2.5">
      <!-- As tall as the note it replaces, so nothing moves when a sign-in starts. -->
      <div v-if="view" role="status" class="relative flex flex-col overflow-hidden rounded-md bg-(--raised) px-2.5 py-2 text-[12px] leading-[18px] text-(--text-2)">
        <span class="flex gap-3">
          <span class="flex-1 font-medium text-(--strong)">{{ view.title }}</span>
          <!-- Hidden from screen readers, which would read out every change. -->
          <span v-if="view.progress !== null" aria-hidden="true" class="tabular-nums">{{ view.progress }}%</span>
          <ULink v-if="view.url" :to="view.url" target="_blank" class="text-(--text-2) hover:text-(--text)">Page didn’t open?</ULink>
          <button type="button" class="text-(--text-2) hover:text-(--text)" @click="stop">Cancel</button>
        </span>
        <span>{{ view.detail }}</span>
        <span v-if="view.code" class="py-1 font-mono text-[18px] leading-6 tracking-[0.12em] text-(--strong) select-text">{{ view.code }}</span>
        <UProgress :model-value="view.progress" size="xs" aria-label="Setup progress" class="absolute inset-x-0 bottom-0" />
      </div>
      <div v-else class="flex items-start gap-2 rounded-md bg-(--raised) px-2.5 py-2 text-[12px] leading-[18px] text-(--text-2)">
        <UIcon name="i-tabler-info-circle" class="mt-0.5 size-3.5 shrink-0 text-(--text-3)" />
        <span>You can add backup models in Settings later. If this one is down or hits its limit, agents switch to the next one on their own.</span>
      </div>
      <UButton
        :label="cta"
        size="md"
        block
        :loading="busy"
        :disabled="!picked && sources.length === 0"
        @click="proceed"
      />
    </div>
  </div>
</template>
