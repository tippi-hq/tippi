<script setup lang="ts">
import type { Connector } from '@tippi/protocol';
import type { ComponentPublicInstance } from 'vue';

/**
 * Connecting an app (J8): asks for what it needs, such as a data centre, says the browser takes
 * over, waits there, and closes when it is done.
 */
const props = defineProps<{ app: AppToConnect }>();
const emit = defineEmits<{ connected: [connector: Connector]; cancelled: [] }>();

/** Long enough to read that it worked, as the user's eyes come back from the browser. */
const DONE_MS = 1400;

const toast = useToast();
const isMcp = props.app.via === 'MCP';
const isElsewhere = isMcp && onPhone;
const browser = isElsewhere ? elsewhere : signInWindow();
const { step, problem, start, show, cancel, back, leave } = appSignIn(useTippi().connectors, browser, props.app.begin);
const done = ref<Connector>();
const platform = platformWords();
const { asks } = props.app;
const answers = ref<Record<string, string>>({});
const isAnswered = computed(() => asks?.inputs?.every((input) => answers.value[input.id]?.trim()) ?? true);
const hasSecret = asks !== undefined && asksForSecret(asks);

const waiting = computed(() => !done.value && (step.value === 'waiting' || step.value === 'left'));
const words = computed(() => {
  const { name } = props.app;
  if (done.value) return { title: `${accountName(done.value)} is connected`, text: 'Next, choose which agents may use it.' };
  switch (step.value) {
    case 'waiting':
      if (isElsewhere) {
        return { title: `Finish signing in to ${name}`, text: 'Open Connectors in tippi on your computer, and sign in there.' };
      }
      return {
        title: `Finish signing in to ${name}`,
        text: browser.closes
          ? 'Use the browser window that just opened. It closes by itself when you’re done.'
          : 'Use the browser tab that just opened, then come back here. You can close that tab. If none opened, open the page again.',
      };
    case 'left':
      return {
        title: 'The browser window was closed',
        text: 'If you finished signing in, this takes a moment. If not, open it again.',
      };
    case 'failed':
      return { title: `${name} didn’t connect`, text: 'The sign-in was refused, or took too long.' };
    case 'cancelling':
      return { title: `Cancelling the sign-in to ${name}`, text: 'This takes a moment.' };
    default:
      return { title: `Connect ${name} to tippi`, text: undefined };
  }
});
const signInText = computed(() => {
  const { name } = props.app;
  // Only asking the server tells whether it wants a sign-in.
  if (isElsewhere) return `If ${name} asks you to sign in, you do that on your computer.`;
  const where = isMcp ? `If ${name} asks you to sign in, you do that` : `You sign in to ${name}`;
  return browser.closes
    ? `${where} in a browser window. It closes by itself when you’re done.`
    : `${where} in your browser, then come back here.`;
});
const promises = computed(() => {
  if (hasSecret) {
    const store = onPhone ? 'your computer’s own store for passwords' : platform.secrets;
    return [{ icon: 'i-tabler-lock', text: `Stored encrypted, with the key in ${store}. You choose which agents get access.` }];
  }
  return [
    { icon: 'i-tabler-browser', text: signInText.value },
    { icon: 'i-tabler-lock', text: 'tippi never sees your password, and you choose which agents get access.' },
  ];
});

async function open() {
  // Enter and a click can both come before the button is disabled.
  if (!isAnswered.value || done.value || (step.value !== 'ready' && step.value !== 'failed')) return;
  finish(await start(asks && { ...answers.value }));
}

let closing: ReturnType<typeof setTimeout> | undefined;
/** An attempt the user went back from gives no account, perhaps after the next one has. */
function finish(account: Connector | undefined) {
  if (!account || done.value) return;
  done.value = account;
  closing = setTimeout(close, DONE_MS);
}

async function close() {
  if (done.value) {
    emit('connected', done.value);
    return;
  }
  // Closing before the account is gone would leave it in the list.
  if (step.value === 'cancelling') return;
  try {
    await cancel();
  } catch (error) {
    toast.add({ title: `Could not cancel ${props.app.name}`, description: errorMessage(error), color: 'error' });
  }
  emit('cancelled');
}

const form = useTemplateRef<ComponentPublicInstance>('form');
/** Puts the keyboard on the first question, not on the help link before it. */
function focusQuestion(event?: Event) {
  const question = (form.value?.$el as HTMLElement | undefined)?.querySelector<HTMLElement>('input, [role="combobox"]');
  if (!question) return;
  event?.preventDefault();
  question.focus();
}
// The questions were disabled or gone meanwhile, which took the keyboard off them.
watch(step, (now) => {
  if (now === 'ready' && !done.value) focusQuestion();
}, { flush: 'post' });

onBeforeUnmount(() => {
  clearTimeout(closing);
  return leave();
});
</script>

<template>
  <!-- A stray click outside must not end a sign-in that is under way in the browser. -->
  <UModal
    :open="true"
    :title="`Connect ${app.name}`"
    :description="hasSecret ? 'Enter your key for the app.' : 'Sign in to the app in your browser.'"
    :dismissible="step === 'ready' || step === 'failed'"
    :content="{ onOpenAutoFocus: focusQuestion }"
    :ui="{ content: 'max-w-90 gap-0 overflow-x-hidden overflow-y-auto p-0' }"
    @update:open="(open: boolean) => { if (!open) close(); }"
  >
    <template #content>
      <!-- The app's own logo, blurred until only its colours are left. -->
      <div aria-hidden="true" class="pointer-events-none absolute inset-x-0 top-0 h-44 overflow-hidden mask-b-from-20%">
        <BrandLogo
          :brand="app.brand"
          :name="app.name"
          class="absolute -top-28 left-1/2 size-90 -translate-x-1/2 opacity-30 blur-3xl saturate-150"
        />
      </div>
      <div class="relative flex flex-col items-center px-6 pt-9 text-center">
        <div aria-hidden="true" class="flex items-center">
          <span class="flex size-14 items-center justify-center rounded-[14px] bg-(--panel) text-(--logo) shadow-(--shadow-sm) ring ring-(--border)">
            <TippiLogo class="size-6.5" />
          </span>
          <ConnectLink :state="done ? 'connected' : step === 'failed' ? 'broken' : step === 'waiting' ? 'live' : 'idle'" />
          <span class="flex size-14 items-center justify-center rounded-[14px] bg-(--panel) shadow-(--shadow-sm) ring ring-(--border)">
            <BrandLogo :brand="app.brand" :name="app.name" class="size-7.5 rounded-md text-[15px]" />
          </span>
        </div>

        <!-- One height for every step without questions, so the buttons stay under the pointer. -->
        <div class="mt-5 flex min-h-32 w-full flex-col items-center" aria-live="polite">
          <h2 class="text-[17px] leading-6 font-semibold tracking-[-0.01em] text-balance text-(--strong)">{{ words.title }}</h2>
          <p v-if="words.text" class="mt-1.5 max-w-70 text-[13px] leading-5 text-pretty text-(--text-2)">{{ words.text }}</p>
          <template v-else>
            <RegistryConnectForm
              v-if="asks"
              ref="form"
              v-model="answers"
              :connector="asks"
              :disabled="step === 'opening'"
              class="mt-4.5 w-full text-start"
              @submit="open"
            />
            <ul class="mt-4.5 flex flex-col gap-3 text-start">
              <li v-for="promise in promises" :key="promise.icon" class="flex items-start gap-3">
                <span class="flex size-8 shrink-0 items-center justify-center rounded-full bg-(--btn2)">
                  <UIcon :name="promise.icon" class="size-4 text-(--icon)" />
                </span>
                <span class="text-[12.5px] leading-[18px] text-(--text-2)">{{ promise.text }}</span>
              </li>
            </ul>
          </template>
          <p v-if="problem" class="mt-3 text-[12.5px] leading-[18px] text-(--danger) select-text">{{ problem }}</p>
        </div>
      </div>

      <div class="relative flex flex-col gap-1.5 px-6 pt-4 pb-5">
        <UButton v-if="waiting && !isElsewhere" label="Open the page again" color="neutral" variant="soft" size="md" block @click="show" />
        <UButton
          v-else
          :label="step === 'failed' ? 'Try again' : hasSecret ? 'Connect' : isMcp ? 'Continue' : 'Continue in browser'"
          size="md"
          block
          :loading="step === 'opening'"
          :disabled="!isAnswered || done !== undefined || waiting || step === 'cancelling'"
          :class="{ invisible: done || waiting || step === 'cancelling' }"
          @click="open"
        />
        <UButton
          v-if="asks && (waiting || step === 'failed')"
          label="Back"
          color="neutral"
          variant="ghost"
          size="md"
          block
          @click="back().then(finish)"
        />
        <UButton
          v-else
          label="Cancel"
          color="neutral"
          variant="ghost"
          size="md"
          block
          :loading="step === 'cancelling'"
          :class="{ invisible: done }"
          @click="close"
        />
        <p class="mt-1.5 text-center text-[11.5px] text-(--text-3)">
          {{ isMcp ? `Straight from ${thisComputer}, through MCP` : 'Through Composio, with your own key' }}
          <template v-if="asks?.support"> · <ULink :to="asks.support" target="_blank" class="underline underline-offset-2">Get help</ULink></template>
        </p>
      </div>
      <!-- Last, as the dialog puts the keyboard on its first button. -->
      <UButton
        icon="i-tabler-x"
        color="neutral"
        variant="ghost"
        square
        class="absolute end-3 top-3"
        aria-label="Close"
        :disabled="step === 'cancelling'"
        @click="close"
      />
    </template>
  </UModal>
</template>
