<script setup lang="ts">
import {
  DEFAULT_PERMISSION_MODE,
  type ModelSource,
  type PermissionMode,
  type RoleSummary,
} from '@tippi/protocol';
import { startingModel } from '~/composables/apiKeyProviders';

// First run (J1): a model to think with, the first agents, optionally apps to work in, then how
// agents ask before acting.
definePageMeta({ layout: false });

const platform = platformWords();
const tippi = useTippi();
const toast = useToast();
const { refresh: refreshAgents } = useAgents();
const { open: openTab } = useChatTabs();

const STEPS = ['model', 'agents', 'connectors', 'permissions'] as const;
const step = ref<(typeof STEPS)[number]>('model');
const stepNumber = computed(() => STEPS.indexOf(step.value) + 1);

/** The source the agents will run on, from step 1. */
const source = ref<ModelSource>();
function modelDone(added: ModelSource) {
  source.value = added;
  step.value = 'agents';
}

// Step 2: the agents. They are hired when setup ends, so going back never hires twice.
const roles = ref<RoleSummary[]>([]);
const pickedRoles = ref<string[]>([]);
const names = ref<Record<string, string>>({});

const hires = computed(() => pickedHires(roles.value, pickedRoles.value, names.value));
const hireSummary = computed(() => namesSummary(hires.value.map((hire) => hire.name)));

// Step 3: connectors.
const hasComposioKey = ref(false);

// Step 4: the app-wide permission mode, then hire and open the first agent's greeting (J1 step 4).
const permissionMode = usePermissionMode();
const mode = ref<PermissionMode>(DEFAULT_PERMISSION_MODE);
const finishing = ref(false);

/** The model to start with from the step 1 source, or nothing to let the engine choose. */
async function agentModels() {
  if (!source.value) return undefined;
  const offered = await tippi.models.available(source.value.id).catch(() => []);
  const model = startingModel(source.value, offered);
  return model ? [{ sourceId: source.value.id, modelId: model.id }] : undefined;
}

async function finish() {
  finishing.value = true;
  try {
    await tippi.permissions.setSettings({ mode: mode.value });
    permissionMode.mode.value = mode.value;
    const models = await agentModels();
    let firstChat: string | undefined;
    // Each hire leaves the picks as it lands, so a retry after a failure never hires twice.
    for (const { role, name } of hires.value.slice()) {
      const { session } = await tippi.agents.hire({ roleId: role.id, name, models });
      firstChat ??= session.id;
      pickedRoles.value = pickedRoles.value.filter((id) => id !== role.id);
    }
    await refreshAgents();
    if (firstChat) openTab(firstChat);
    await navigateTo(firstChat ? `/chat/${firstChat}` : '/', { replace: true });
  } catch (error) {
    toast.add({ title: 'Could not hire', description: errorMessage(error), color: 'error' });
  } finally {
    finishing.value = false;
  }
}

async function load() {
  const [composio, roleList] = await Promise.all([tippi.connectors.composio(), tippi.roles.list()]);
  hasComposioKey.value = composio.hasKey;
  roles.value = roleList;
  pickedRoles.value = roleList.filter((role) => role.lead).map((role) => role.id);
}
const connected = useEngineConnected();
// A phone may have opened this without a connection. Once there are roles, the user's picks stay.
if (onPhone) watch(connected, (isConnected) => isConnected && !roles.value.length && load());
onMounted(load);
</script>

<template>
  <div class="flex h-dvh w-full min-w-0 flex-col bg-(--panel) text-[13px] text-(--text)">
    <!-- The window buttons' row, or a phone's own status bar. -->
    <div class="shrink-0" :class="onPhone ? 'h-[max(env(safe-area-inset-top),1rem)]' : 'h-10'" />
    <div
      role="progressbar"
      :aria-label="`Setup step ${stepNumber} of ${STEPS.length}`"
      :aria-valuenow="stepNumber"
      aria-valuemin="1"
      :aria-valuemax="STEPS.length"
      class="flex shrink-0 justify-center gap-1.5 pt-1"
    >
      <span
        v-for="number in STEPS.length"
        :key="number"
        class="h-0.75 w-7 rounded-xs transition-colors duration-300"
        :class="number <= stepNumber ? 'bg-(--strong)' : 'bg-(--border-strong)'"
      />
    </div>

    <main class="flex min-h-0 flex-1 overflow-y-auto px-6 pb-8 max-md:px-3.5">
      <WelcomeModel v-if="step === 'model'" @done="modelDone" />

      <div v-else-if="step === 'agents'" key="agents" class="tp-stagger m-auto flex w-220 max-w-full flex-col gap-6">
        <WelcomeHeading
          step="Step 2 of 4"
          title="Hire your first agents"
          lead="Pick at least one and name it. Hire more any time."
        />
        <RolePicker v-model:picked="pickedRoles" v-model:names="names" :roles="roles" contained />
        <div class="flex items-center gap-3">
          <UButton label="Back" icon="i-tabler-chevron-left" color="neutral" variant="ghost" @click="step = 'model'" />
          <span class="flex-1" />
          <div v-if="hires.length" class="flex items-center gap-2 ps-1.5">
            <RoleAvatar
              v-for="hire in hires"
              :key="hire.role.id"
              :svg="hire.role.avatar"
              class="-ms-1.5 size-6 shadow-[0_0_0_2px_var(--panel)]"
            />
            <span class="ms-0.5 text-[12px] text-(--text-2)">{{ hireSummary }}</span>
          </div>
          <UButton
            :label="hires.length ? `Hire ${hires.length} ${hires.length === 1 ? 'agent' : 'agents'}` : 'Pick at least one agent'"
            size="md"
            class="min-w-37.5 px-4"
            :disabled="hires.length === 0"
            @click="step = 'connectors'"
          />
        </div>
      </div>

      <div v-else-if="step === 'connectors'" key="connectors" class="tp-stagger m-auto flex w-110 max-w-full flex-col gap-6">
        <WelcomeHeading
          step="Step 3 of 4 · Optional"
          title="Connect your apps"
          lead="Agents reach Gmail, Calendar, GitHub, Slack, Notion and the rest of the Composio catalog. Each agent still asks for its own permissions."
        />
        <div class="flex flex-col gap-3">
          <fieldset class="flex flex-col gap-2">
            <legend class="sr-only">How to connect</legend>
            <ChoiceCard
              group="connect"
              name="Use the tippi relay"
              status="No setup. Requests pass through our relay and are never stored. Not available yet."
              :checked="false"
              disabled
            />
            <ChoiceCard
              group="connect"
              name="Bring your own Composio key"
              :status="`${onPhone ? 'Your' : 'This'} ${platform.computer} calls Composio directly, billed to your Composio account.`"
              checked
            />
          </fieldset>
          <p v-if="hasComposioKey" class="text-[12px] leading-[18px] text-(--text-2)">
            Your Composio key is saved. Connect apps any time from Connectors.
          </p>
          <ComposioKeyForm v-else @saved="hasComposioKey = true" />
        </div>
        <div class="flex flex-col gap-2.5">
          <UButton label="Continue" size="md" block :disabled="!hasComposioKey" @click="step = 'permissions'" />
          <div class="flex items-center justify-between">
            <UButton label="Back" icon="i-tabler-chevron-left" color="neutral" variant="ghost" @click="step = 'agents'" />
            <UButton
              v-if="!hasComposioKey"
              label="Skip for now"
              color="neutral"
              variant="ghost"
              @click="step = 'permissions'"
            />
          </div>
        </div>
      </div>

      <div v-else key="permissions" class="tp-stagger m-auto flex w-110 max-w-full flex-col gap-6">
        <WelcomeHeading
          step="Step 4 of 4"
          title="How should agents ask?"
          lead="Pick how much your agents do on their own. You can change it for any agent or chat later."
        />
        <fieldset class="flex flex-col gap-2">
          <legend class="sr-only">Permission mode</legend>
          <ChoiceCard
            v-for="choice in PERMISSION_MODES"
            :key="choice.value"
            group="permission-mode"
            :name="choice.label"
            :status="choice.description"
            :checked="mode === choice.value"
            @pick="mode = choice.value"
          />
        </fieldset>
        <div class="flex flex-col gap-2.5">
          <UButton label="Open tippi" size="md" block :loading="finishing" @click="finish" />
          <div class="flex items-center">
            <UButton label="Back" icon="i-tabler-chevron-left" color="neutral" variant="ghost" @click="step = 'connectors'" />
          </div>
        </div>
      </div>
    </main>
  </div>
</template>
