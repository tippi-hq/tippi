<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import {
  type AgentUsage,
  ApiKeySourceKind,
  type CodexStatus,
  type DetectedSource,
  LocalSourceKind,
  type ModelSource,
  type SignInKind,
  SOURCE_NAMES,
  SubscriptionSourceKind,
} from '@tippi/protocol';
import { ACCOUNT_NAMES, offeredSubscriptions } from '~/composables/useSignIn';

type Subscription = (typeof SubscriptionSourceKind.options)[number];
type Local = (typeof LocalSourceKind.options)[number];

/** The command each subscription's app installs, as the user would type it. */
const COMMANDS: Record<Subscription, string> = { 'claude-code': 'claude', codex: 'codex', antigravity: 'agy', opencode: 'opencode' };
const CODEX_POLL_MS = 1000;

const tippi = useTippi();
const toast = useToast();
const { agents, refresh: refreshAgents } = useAgents();
const { roleOf, load: loadRoles } = useRoles();
const { sources, modelsBySource, refresh: loadModels } = useModelChoices();
const detected = ref<DetectedSource[]>([]);
const usage = ref<Record<string, AgentUsage>>({});
/** False until the first look for the subscriptions' tools ends. */
const looked = ref(false);
const { kind: settingUp, view: setup, signIn, running, leave, cancel } = useSignIn();
const keyOpen = ref(false);
const busy = ref(false);
/** The app doesn't ship the Codex CLI: tippi installs it if the user's own is missing or old. */
const codex = ref<CodexStatus>();
let left = false;

const added = (kind: string) => sources.value.find((source) => source.kind === kind);
const found = (kind: string) => detected.value.find((each) => each.kind === kind);
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

const offered = ref<Subscription[]>([]);
const subscriptions = computed(() =>
  offered.value.map((kind) => {
    const source = added(kind);
    const tool = found(kind);
    const progress = settingUp.value === kind ? setup.value : undefined;
    // tippi keeps OpenCode's sign-in itself, so only here can the user put it right.
    const broken = kind === 'opencode' && !!source && looked.value && !tool?.ready;
    let status = `Not found on ${thisComputer}`;
    if (progress) status = progress.code ? `${progress.title}. ${progress.detail}` : progress.title;
    else if (broken) status = tool ? 'Signed out' : status;
    else if (source) status = (kind === 'codex' && codexLine(codex.value)) || 'Signed in through its own app';
    else if (tool?.ready) status = `Found on ${thisComputer}`;
    // Codex is only found once it is signed in.
    else if (tool || kind === 'codex') status = `Not signed in on ${thisComputer}`;
    const install = kind === 'codex' && source ? codexInstall(codex.value) : undefined;
    const action = tool?.ready ? 'Use' : broken && tool ? 'Sign in' : 'Set up';
    return { kind, name: SOURCE_NAMES[kind], command: COMMANDS[kind], source, broken, status, progress, action, install };
  }),
);

function codexLine(status: CodexStatus | undefined): string | undefined {
  switch (status?.state) {
    case 'downloading':
      return 'Installing Codex… This can take a few minutes';
    case 'missing':
      return 'Codex installs the first time it’s used';
    case 'failed':
      return status.error;
    default:
      return undefined;
  }
}
/** Whether Codex is being installed, or the button to start it. */
function codexInstall(status: CodexStatus | undefined) {
  if (status?.state === 'missing') return { running: false, action: 'Install' };
  if (status?.state === 'failed') return { running: false, action: 'Retry' };
  return status?.state === 'downloading' ? { running: true } : undefined;
}

/** Ask the engine about Codex until any install ends. */
async function followCodex(started?: Promise<CodexStatus>) {
  try {
    codex.value = await (started ?? tippi.models.codex());
  } catch (error) {
    toast.add({ title: 'Could not check on Codex', description: errorMessage(error), color: 'error' });
    return;
  }
  if (codex.value.state === 'downloading' && !left) setTimeout(followCodex, CODEX_POLL_MS);
}
onUnmounted(() => {
  left = true;
  // It goes on without this screen, which finds it again when the user is back.
  leave();
});
const keys = computed(() => sources.value.filter((source) => ApiKeySourceKind.safeParse(source.kind).success));
const locals = computed(() =>
  LocalSourceKind.options.map((kind) => {
    const source = added(kind);
    const detection = found(kind);
    const models = source ? (modelsBySource.value[source.id] ?? []) : (detection?.models ?? []);
    const running = !!detection;
    let status = 'Not running';
    if (running) status = `Running · ${models.length} ${models.length === 1 ? 'model' : 'models'}`;
    return { kind, name: SOURCE_NAMES[kind], source, detection, models, status };
  }),
);

const usageRows = computed(() =>
  agents.value.map((agent) => ({ agent, role: roleOf(agent)?.name ?? 'Your own role', spent: usage.value[agent.id] })),
);
const tokens = (each: AgentUsage) => {
  const total = each.inputTokens + each.outputTokens;
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M tokens`;
  if (total >= 1_000) return `${Math.round(total / 1_000)}K tokens`;
  return `${total} tokens`;
};
const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;

async function run(action: () => Promise<unknown>) {
  busy.value = true;
  try {
    await action();
    await loadModels();
  } catch (error) {
    toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
  } finally {
    busy.value = false;
  }
}

const remove = (source: ModelSource) =>
  run(async () => {
    await tippi.models.removeSource(source.id);
    // Removing OpenCode also ends its sign-in.
    if (source.kind === 'opencode') await look();
  });
const sourceActions = (source: ModelSource): DropdownMenuItem[] => [
  { label: 'Remove', icon: 'i-tabler-trash', color: 'error', onSelect: () => remove(source) },
];

/** Installs the subscription's tool and signs in, whichever is still needed, then adds it. */
async function setUp(kind: SignInKind) {
  try {
    if (await signIn(kind)) await loadModels();
    if (kind === 'codex' && added(kind)) await followCodex();
  } catch (error) {
    toast.add({ title: `Could not set up ${ACCOUNT_NAMES[kind]}`, description: errorMessage(error), color: 'error' });
  }
  // The tool may be here now, even if the sign-in failed or was cancelled.
  if (!left) await run(look);
}

async function look() {
  detected.value = await tippi.models.detect();
  looked.value = true;
}

async function stopSetup() {
  try {
    await cancel();
  } catch (error) {
    toast.add({ title: 'Could not cancel', description: errorMessage(error), color: 'error' });
  }
}

function toggleLocal(kind: Local, on: boolean) {
  const source = added(kind);
  if (!on) return source && remove(source);
  return run(() => tippi.models.addSource({ kind, baseUrl: found(kind)?.baseUrl ?? undefined }));
}

onMounted(async () => {
  try {
    offered.value = await offeredSubscriptions(tippi.models);
    const unfinished = await running(offered.value);
    if (unfinished) setUp(unfinished);
    await Promise.all([look(), loadModels(), refreshAgents(), loadRoles()]);
    const entries = await Promise.all(agents.value.map(async (agent) => [agent.id, await tippi.agents.usage(agent.id)] as const));
    usage.value = Object.fromEntries(entries);
    if (added('codex')) await followCodex();
  } catch (error) {
    toast.add({ title: 'Could not load your models', description: errorMessage(error), color: 'error' });
  }
});
</script>

<template>
  <SettingsPage title="LLM accounts" description="The models your agents run on.">
    <SettingsSection title="Which model agents use" soon>
      <SettingsRow label="Primary model" description="Every agent uses this unless it has its own.">
        <USelect model-value="none" :items="[{ label: 'Set per agent', value: 'none' }]" aria-label="Primary model" />
      </SettingsRow>
      <SettingsRow label="Backup models" description="Tried in this order when the primary is down or hits its limit.">
        <UButton label="Add backup" icon="i-tabler-plus" color="neutral" variant="soft" size="xs" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Subscriptions" description="Use a plan you already pay for, through its own app.">
      <SettingsRow v-for="each in subscriptions" :key="each.kind" :label="each.name" :description="each.status" :wrap="!!each.progress?.code">
        <template #leading>
          <span class="flex size-7.5 shrink-0 items-center justify-center rounded-md border border-(--border) bg-(--panel)">
            <BrandLogo :brand="sourceBrand(each.kind, each.name)" :name="each.name" class="size-4 rounded-sm text-[9px]" />
          </span>
        </template>
        <template #label>
          {{ each.name }}
          <span class="ms-1 font-mono text-[11px] font-normal text-(--text-3) select-text">{{ each.command }}</span>
        </template>
        <template v-if="each.progress">
          <span v-if="each.progress.code" class="font-mono text-[14px] tracking-[0.1em] text-(--strong) select-text">{{ each.progress.code }}</span>
          <ULink v-if="each.progress.url" :to="each.progress.url" target="_blank" class="text-[12px] text-(--text-2) hover:text-(--text)">Page didn’t open?</ULink>
          <UProgress :model-value="each.progress.progress" size="xs" class="w-24" :aria-label="`Setting up ${each.name}`" />
          <UButton label="Cancel" color="neutral" variant="ghost" @click="stopSetup" />
        </template>
        <UButton
          v-else-if="looked && (!each.source || each.broken)"
          :label="each.action"
          color="neutral"
          variant="soft"
          :disabled="busy || !!settingUp"
          :aria-label="`${each.action} ${each.name}`"
          @click="setUp(each.kind)"
        />
        <UProgress v-if="each.install?.running" :model-value="null" size="xs" class="w-24" aria-label="Installing Codex" />
        <UButton
          v-if="each.install?.action"
          :label="each.install.action"
          color="neutral"
          variant="soft"
          @click="followCodex(tippi.models.downloadCodex())"
        />
        <UDropdownMenu v-if="each.source && !each.progress" :items="sourceActions(each.source)" :content="{ align: 'end' }">
          <UButton icon="i-tabler-dots" color="neutral" variant="ghost" square class="size-6.5" :aria-label="`More actions for ${each.name}`" />
        </UDropdownMenu>
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="API keys" :description="`Encrypted on ${thisComputer}. Never sent to our servers.`">
      <template #action>
        <UButton label="Add API key" icon="i-tabler-plus" color="neutral" variant="soft" @click="keyOpen = true" />
      </template>
      <SettingsRow v-if="keys.length === 0" label="No API keys yet" description="Anthropic, OpenAI, Google, OpenRouter or any OpenAI-compatible endpoint." />
      <SettingsRow
        v-for="source in keys"
        :key="source.id"
        :label="source.name"
        :description="`${source.hasSecret ? 'Key saved' : 'No key'} · added ${day(source.createdAt)}`"
        mono
      >
        <template #leading>
          <span class="flex size-7.5 shrink-0 items-center justify-center rounded-md border border-(--border) bg-(--panel)">
            <BrandLogo :brand="sourceBrand(source.kind, source.name)" :name="source.name" class="size-4 rounded-sm text-[9px]" />
          </span>
        </template>
        <span class="text-[12px] text-(--text-3)">{{ modelsBySource[source.id]?.length ?? 0 }} models</span>
        <UDropdownMenu :items="sourceActions(source)" :content="{ align: 'end' }">
          <UButton icon="i-tabler-dots" color="neutral" variant="ghost" square class="size-6.5" :aria-label="`More actions for ${source.name}`" />
        </UDropdownMenu>
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Local models" description="Found automatically. These work offline.">
      <template v-for="each in locals" :key="each.kind">
        <SettingsRow :label="each.name" :description="each.status">
          <template #leading>
            <span class="flex size-7.5 shrink-0 items-center justify-center rounded-md border border-(--border) bg-(--panel)">
              <BrandLogo :brand="sourceBrand(each.kind, each.name)" :name="each.name" class="size-4 rounded-sm text-[9px]" />
            </span>
          </template>
          <USwitch
            :model-value="!!each.source"
            :disabled="busy || (!each.source && !each.detection)"
            :aria-label="`Use ${each.name}`"
            @update:model-value="(on: boolean) => toggleLocal(each.kind, on)"
          />
        </SettingsRow>
        <div v-if="each.source && each.models.length" class="flex flex-col py-1.5 ps-15.5 pe-3.5">
          <span v-for="model in each.models" :key="model.id" class="truncate py-1 font-mono text-[12px] text-(--text-2) select-text">{{ model.id }}</span>
        </div>
      </template>
    </SettingsSection>

    <SettingsSection title="Usage" description="Estimated cost for API keys since each agent was hired. Subscriptions count against your plan.">
      <SettingsRow v-if="agents.length === 0" label="No agents yet" />
      <SettingsRow v-for="{ agent, role, spent } in usageRows" :key="agent.id" :label="agent.name" :description="role">
        <template #leading>
          <AgentAvatar :agent="agent" class="size-6.5" />
        </template>
        <template v-if="spent">
          <span class="text-[12.5px] text-(--text-3)">{{ tokens(spent) }}</span>
          <span class="w-12 text-end text-[12.5px] text-(--text-2)">{{ dollars(spent.costMicros) }}</span>
        </template>
      </SettingsRow>
    </SettingsSection>

    <ApiKeyModal v-model:open="keyOpen" @added="loadModels" />
  </SettingsPage>
</template>
