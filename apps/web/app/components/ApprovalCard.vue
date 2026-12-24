<script setup lang="ts">
import type { Approval, DecideApproval, HandoverReason } from '@tippi/protocol';
import { megabytes } from '~/composables/useChromeSetup';

/**
 * Something the agent asks before doing, waiting for the user's answer (SAFE-1, SAFE-2). The
 * answer holds for what the action covers: a Deny for the rest of the chat, an Always there or in
 * every chat of the project. A one-off question, such as lifting a refusal, is answered for that
 * call only. An irreversible browser action can be allowed once or always in the project; a
 * handover waits while the user does a step in the live view (TP-301). A locked PDF is unlocked
 * by typing its password here, for the engine only (TP-308). A program it needs is installed only
 * after a click.
 */
const props = defineProps<{ approval: Approval }>();
const emit = defineEmits<{ decide: [answer: DecideApproval]; 'show-browser': []; 'pop-out': [] }>();

const OUTCOME: Record<Approval['status'], string> = {
  pending: 'Waiting for you',
  approved: 'Allowed in this chat',
  declined: 'Denied in this chat',
  done: 'Allowed in this chat · done',
  expired: 'Expired · not done',
};
/** Allowed in every chat of the project. A Deny is never kept beyond the chat. */
const IN_PROJECT_OUTCOME: Record<Approval['status'], string> = {
  ...OUTCOME,
  approved: 'Allowed in this project',
  done: 'Allowed in this project · done',
};
/** A one-off question lifts something the user refused earlier in the chat. */
const ONCE_OUTCOME: Record<Approval['status'], string> = {
  pending: 'Waiting for you',
  approved: 'Allowed again',
  declined: 'Still refused',
  done: 'Allowed again',
  expired: 'Expired · not done',
};
const PROJECT_OUTCOME: Record<Approval['status'], string> = {
  pending: 'Waiting for you',
  approved: 'Allowed',
  declined: 'Denied',
  done: 'Allowed · done',
  expired: 'Expired · not done',
};
const HANDOVER_OUTCOME: Record<Approval['status'], string> = {
  pending: 'Waiting on you',
  approved: 'Done',
  declined: 'Not done',
  done: 'Done',
  expired: 'Expired',
};
const UNLOCK_OUTCOME: Record<Approval['status'], string> = {
  pending: 'Waiting for you',
  approved: 'Unlocked',
  declined: 'Not unlocked',
  done: 'Unlocked',
  expired: 'Expired',
};
const INSTALL_OUTCOME: Record<Approval['status'], string> = {
  pending: 'Waiting for you',
  approved: 'Allowed',
  declined: 'Not installed',
  done: 'Installed',
  expired: 'Expired',
};
/** What the user does in the live view, under the card's title. */
const HANDOVER_HELP: Record<HandoverReason, string> = {
  'sign-in': 'Type it in the live view · I never see or type passwords',
  passkey: onPhone ? `Do this on ${thisComputer}` : 'Needs a real window',
  code: 'Type it in the live view. I wait here.',
  'human-check': 'Solve it in the live view and I will carry on.',
};

const handover = computed(() => props.approval.action.handover);
const unlock = computed(() => props.approval.action.unlock);
const install = computed(() => props.approval.action.install);
const chrome = useChromeSetup();
onMounted(() => install.value && !chrome.setup.value && chrome.refresh());
const projectWide = computed(() => props.approval.action.always === 'project');
const once = computed(() => props.approval.action.once && !handover.value && !unlock.value && !install.value);
const allowedInProject = computed(() => props.approval.alwaysIn === 'project');
const outcome = computed(() => {
  if (handover.value) return HANDOVER_OUTCOME[props.approval.status];
  if (unlock.value) return UNLOCK_OUTCOME[props.approval.status];
  if (install.value) return INSTALL_OUTCOME[props.approval.status];
  if (projectWide.value) return PROJECT_OUTCOME[props.approval.status];
  if (once.value) return ONCE_OUTCOME[props.approval.status];
  return (allowedInProject.value ? IN_PROJECT_OUTCOME : OUTCOME)[props.approval.status];
});
const pending = computed(() => props.approval.status === 'pending');
const covers = computed(() => props.approval.action.covers.map((scope) => scope.label).join(', '));

/** Typed for the engine to open the PDF with; cleared once sent, as a wrong one is typed again. */
const password = ref('');
function sendPassword() {
  if (!password.value) return;
  emit('decide', { decision: 'approve', once: true, password: password.value });
  password.value = '';
}
</script>

<template>
  <fieldset
    class="flex min-w-0 flex-col gap-2.5 rounded-lg border px-3 py-2.5"
    :class="pending ? 'border-(--warn-border) bg-(--warn-bg)' : 'border-(--border)'"
  >
    <legend class="sr-only">{{ pending ? 'Approval needed' : 'Approval' }}</legend>
    <div class="flex items-center gap-2 text-[13px] font-medium text-(--strong)">
      <UIcon
        :name="handover ? 'i-tabler-hand-stop' : unlock ? 'i-tabler-lock' : install ? 'i-tabler-download' : pending ? 'i-tabler-alert-triangle' : 'i-tabler-shield-check'"
        class="size-3.75 shrink-0"
        :class="pending ? 'text-(--warn)' : 'text-(--icon)'"
      />
      <span class="min-w-0 flex-1">{{ approval.action.label }}</span>
      <span class="text-[12px] font-normal" :class="pending ? 'text-(--warn)' : 'text-(--text-3)'">
        {{ pending && !handover && !unlock && !install ? '' : outcome }}
      </span>
    </div>

    <template v-if="handover">
      <p class="text-[12.5px] text-(--text-2)">{{ HANDOVER_HELP[handover.reason] }}</p>
      <p v-if="pending && handover.reason === 'sign-in'" class="text-[12px] text-(--text-3)">
        Remembered for every chat in this project, on {{ thisComputer }} only.
      </p>
      <p v-if="pending && handover.reason === 'passkey'" class="text-[12px] text-(--text-3)">
        <template v-if="onPhone">A passkey or Touch ID only works there. Open this chat on {{ thisComputer }} and pop the browser out.</template>
        <template v-else>Pop the browser out and finish it there. Tabs reload, logins stay.</template>
      </p>
      <div v-if="pending" class="flex items-center justify-end gap-1.5">
        <UButton
          label="I’m done"
          color="neutral"
          variant="ghost"
          size="xs"
          @click="emit('decide', { decision: 'approve', once: true })"
        />
        <UButton
          v-if="handover.reason === 'passkey' && !onPhone"
          label="Pop out"
          color="warning"
          size="xs"
          @click="emit('pop-out')"
        />
        <UButton v-else label="Show the live view" color="warning" size="xs" @click="emit('show-browser')" />
      </div>
    </template>

    <template v-else-if="unlock">
      <p class="text-[12.5px] text-(--text-2)">It’s locked with a password. Type it here · the agent never sees it.</p>
      <form v-if="pending" class="flex items-center gap-1.5" @submit.prevent="sendPassword">
        <UInput
          v-model="password"
          type="password"
          autocomplete="off"
          aria-label="PDF password"
          placeholder="Password"
          size="xs"
          class="min-w-0 flex-1"
        />
        <UButton label="Cancel" color="neutral" variant="ghost" size="xs" @click="emit('decide', { decision: 'decline', once: true })" />
        <UButton type="submit" label="Unlock" color="warning" size="xs" :disabled="!password" />
      </form>
      <p v-if="pending" class="text-[12px] text-(--text-3)">Kept for this chat until tippi restarts, never saved.</p>
    </template>

    <template v-else-if="install">
      <p v-if="pending" class="text-[12.5px] text-(--text-2)">
        I browse in Chrome, which {{ thisComputer }} doesn’t have. It comes from Google, about
        {{ megabytes(chrome.setup.value?.expected.download ?? 0) }} MB, and is installed for you only. Needed once.
      </p>
      <div v-if="pending" class="flex items-center justify-end gap-1.5">
        <UButton label="Not now" color="neutral" variant="ghost" size="xs" @click="emit('decide', { decision: 'decline', once: true })" />
        <UButton label="Download and install" color="warning" size="xs" @click="emit('decide', { decision: 'approve', once: true })" />
      </div>
    </template>

    <template v-else>
      <pre
        v-if="!once"
        class="max-h-48 overflow-auto rounded-md border border-(--border) bg-(--panel) px-2.5 py-1.5 font-mono text-[12.5px] leading-5 whitespace-pre-wrap text-(--text)"
      >{{ JSON.stringify(approval.action.input, null, 2) }}</pre>
      <div v-if="pending && once" class="flex items-center justify-end gap-1.5">
        <span class="flex-1 truncate text-[12px] text-(--text-3)">You said no to this earlier in this chat.</span>
        <UButton label="Keep refusing" color="neutral" variant="ghost" size="xs" @click="emit('decide', { decision: 'decline' })" />
        <UButton label="Allow" color="warning" size="xs" @click="emit('decide', { decision: 'approve' })" />
      </div>
      <div v-else-if="pending && projectWide" class="flex items-center justify-end gap-1.5">
        <span class="flex-1 truncate text-[12px] text-(--text-3)">This can’t be undone from here.</span>
        <UButton label="Deny" color="neutral" variant="ghost" size="xs" @click="emit('decide', { decision: 'decline', once: true })" />
        <UButton
          label="Always in this project"
          color="neutral"
          variant="soft"
          size="xs"
          :title="covers ? `Covers ${covers} in every chat in this project` : undefined"
          @click="emit('decide', { decision: 'approve' })"
        />
        <UButton label="Allow once" color="warning" size="xs" @click="emit('decide', { decision: 'approve', once: true })" />
      </div>
      <div v-else-if="pending" class="flex items-center justify-end gap-1.5">
        <span v-if="covers" class="flex-1 truncate text-[12px] text-(--text-3)">Your answer covers {{ covers }}.</span>
        <UButton label="Deny" color="neutral" variant="ghost" size="xs" @click="emit('decide', { decision: 'decline' })" />
        <UButton
          label="Always in this project"
          color="neutral"
          variant="soft"
          size="xs"
          :title="covers ? `Covers ${covers} in every chat in this project` : undefined"
          @click="emit('decide', { decision: 'approve', alwaysIn: 'project' })"
        />
        <UButton
          label="Always in this chat"
          color="warning"
          size="xs"
          :title="covers ? `Covers ${covers} for the rest of this chat` : undefined"
          @click="emit('decide', { decision: 'approve', alwaysIn: 'chat' })"
        />
      </div>
    </template>
  </fieldset>
</template>
