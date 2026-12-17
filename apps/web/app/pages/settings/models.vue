<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import {
  type AgentUsage,
  ApiKeySourceKind,
  type CodexStatus,
  type DetectedSource,
  LocalSourceKind,
  type ModelSource,
  SOURCE_NAMES,
  SubscriptionSourceKind,
} from '@tippi/protocol';

type Subscription = (typeof SubscriptionSourceKind.options)[number];
type Local = (typeof LocalSourceKind.options)[number];

/** The command each subscription's app installs, as the user would type it. */
const COMMANDS: Record<Subscription, string> = { 'claude-code': 'claude', codex: 'codex', antigravity: 'agy' };
const CODEX_POLL_MS = 1000;

const tippi = useTippi();
const toast = useToast();
const { agents, refresh: refreshAgents } = useAgents();
const { roleOf, load: loadRoles } = useRoles();
const { sources, modelsBySource, refresh: loadModels } = useModelChoices();
const detected = ref<DetectedSource[]>([]);
const usage = ref<Record<string, AgentUsage>>({});
const keyOpen = ref(false);
const busy = ref(false);
/** The app doesn't ship the Codex CLI: tippi downloads it if the user's own is missing or old. */
const codex = ref<CodexStatus>();
let left = false;

const added = (kind: string) => sources.value.find((source) => source.kind === kind);
const found = (kind: string) => detected.value.find((each) => each.kind === kind);
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

const subscriptions = computed(() =>
  SubscriptionSourceKind.options.map((kind) => {
    const source = added(kind);
    let status = 'Not found on this Mac';
    if (source) status = (kind === 'codex' && codexLine(codex.value)) || 'Signed in through its own app';
    else if (found(kind)) status = 'Found on this Mac';
    const download = kind === 'codex' && source ? codexDownload(codex.value) : undefined;
    return { kind, name: SOURCE_NAMES[kind], command: COMMANDS[kind], source, status, canAdd: !source && !!found(kind), download };
  }),
);

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000);
function codexLine(status: CodexStatus | undefined): string | undefined {
  switch (status?.state) {
    case 'downloading':
      return status.totalBytes
        ? `Downloading Codex… ${megabytes(status.receivedBytes)} of ${megabytes(status.totalBytes)} MB`
        : `Downloading Codex… ${megabytes(status.receivedBytes)} MB`;
    case 'missing':
      return 'Codex downloads the first time it’s used';
    case 'failed':
      return status.error;
    default:
      return undefined;
  }
}
/** The progress bar while Codex downloads (null when its size is unknown), or the button to start it. */
function codexDownload(status: CodexStatus | undefined) {
  if (status?.state === 'downloading') {
    return { progress: status.totalBytes ? (status.receivedBytes / status.totalBytes) * 100 : null };
  }
  if (status?.state === 'missing') return { action: 'Download' };
  if (status?.state === 'failed') return { action: 'Retry' };
  return undefined;
}

/** Ask the engine about Codex until any download ends. */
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

async function run(action: () => Promise<unknown>, done: string) {
  busy.value = true;
  try {
    await action();
    await loadModels();
    toast.add({ title: done, color: 'success' });
  } catch (error) {
    toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
  } finally {
    busy.value = false;
  }
}

const remove = (source: ModelSource) =>
  run(() => tippi.models.removeSource(source.id), `${source.name} removed`);
const sourceActions = (source: ModelSource): DropdownMenuItem[] => [
  { label: 'Remove', icon: 'i-tabler-trash', color: 'error', onSelect: () => remove(source) },
];

async function addSubscription(kind: Subscription) {
  await run(() => tippi.models.addSource({ kind }), `${SOURCE_NAMES[kind]} added`);
  if (kind === 'codex') await followCodex();
}

function toggleLocal(kind: Local, on: boolean) {
  const source = added(kind);
  if (!on) return source && remove(source);
  return run(
    () => tippi.models.addSource({ kind, baseUrl: found(kind)?.baseUrl ?? undefined }),
    `${SOURCE_NAMES[kind]} added`,
  );
}

onMounted(async () => {
  try {
    [detected.value] = await Promise.all([tippi.models.detect(), loadModels(), refreshAgents(), loadRoles()]);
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
      <SettingsRow v-for="each in subscriptions" :key="each.kind" :label="each.name" :description="each.status">
        <template #leading>
          <span class="flex size-7.5 shrink-0 items-center justify-center rounded-md border border-(--border) bg-(--panel)">
            <BrandLogo :brand="sourceBrand(each.kind, each.name)" :name="each.name" class="size-4 rounded-sm text-[9px]" />
          </span>
        </template>
        <template #label>
          {{ each.name }}
          <span class="ms-1 font-mono text-[11px] font-normal text-(--text-3) select-text">{{ each.command }}</span>
        </template>
        <UButton v-if="each.canAdd" label="Use" color="neutral" variant="soft" :loading="busy" @click="addSubscription(each.kind)" />
        <UProgress v-if="each.download && 'progress' in each.download" :model-value="each.download.progress" size="xs" class="w-24" aria-label="Codex download" />
        <UButton
          v-if="each.download && 'action' in each.download"
          :label="each.download.action"
          color="neutral"
          variant="soft"
          @click="followCodex(tippi.models.downloadCodex())"
        />
        <UDropdownMenu v-if="each.source" :items="sourceActions(each.source)" :content="{ align: 'end' }">
          <UButton icon="i-tabler-dots" color="neutral" variant="ghost" square class="size-6.5" :aria-label="`More actions for ${each.name}`" />
        </UDropdownMenu>
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="API keys" description="Encrypted on this Mac. Never sent to our servers.">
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
