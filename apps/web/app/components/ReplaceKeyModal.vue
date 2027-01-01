<script setup lang="ts">
import type { Connector, RegistryConnector } from '@tippi/protocol';

/** A new key for an MCP server that is connected already (CON-3, CON-6). */
const props = defineProps<{
  connector: Connector;
  /** What a ready-made connector asks for. The user's own server takes a token or headers. */
  asks?: RegistryConnector;
}>();
const emit = defineEmits<{ replaced: []; close: [] }>();

const tippi = useTippi();
const answers = ref<Record<string, string>>({});
const own = reactive({ token: '', headers: '' });
const busy = ref(false);
const problem = ref<string>();
const isAnswered = computed(() =>
  props.asks
    ? props.asks.inputs?.every((input) => answers.value[input.id]?.trim())
    : own.token.trim() || own.headers.trim(),
);

async function replace() {
  // Enter submits the form even while the button is disabled.
  if (!isAnswered.value || busy.value) return;
  busy.value = true;
  problem.value = undefined;
  try {
    await tippi.connectors.replaceKey(
      props.connector.id,
      props.asks ? { inputs: answers.value } : { headers: mcpHeaders(own) },
    );
    emit('replaced');
  } catch (error) {
    problem.value = errorMessage(error);
  } finally {
    busy.value = false;
  }
}

/** Puts the keyboard on the first question, not on the help link before it. */
function focusQuestion(event: Event) {
  if (!(event.target instanceof HTMLElement)) return;
  const question = event.target.querySelector<HTMLElement>('form input, form [role="combobox"]');
  if (!question) return;
  event.preventDefault();
  question.focus();
}
</script>

<template>
  <!-- It can't be taken back once it is sent, so the dialog stays until it is known how it went. -->
  <UModal
    :open="true"
    title="Replace token"
    :description="`${accountName(connector)} keeps its name and the agents that may use it.`"
    :dismissible="!busy"
    :close="{ disabled: busy }"
    :content="{ onOpenAutoFocus: focusQuestion }"
    @update:open="(open: boolean) => { if (!open) emit('close'); }"
  >
    <template #body>
      <RegistryConnectForm v-if="asks" v-model="answers" :connector="asks" :disabled="busy" @submit="replace" />
      <UForm v-else :state="own" :disabled="busy" class="flex flex-col gap-3" @submit="replace">
        <UFormField label="Bearer token">
          <UInput v-model="own.token" type="password" autocomplete="off" class="w-full" />
        </UFormField>
        <UFormField label="Other headers" hint="One “Name: value” per line" help="These replace all the headers it has now.">
          <UTextarea v-model="own.headers" :rows="2" class="w-full" />
        </UFormField>
        <!-- The dialog's own button is outside the form: this one lets Enter submit it. -->
        <button type="submit" class="hidden" />
      </UForm>
      <p v-if="problem" role="alert" class="mt-3 text-[12.5px] leading-[18px] text-(--danger) select-text">{{ problem }}</p>
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" :disabled="busy" @click="emit('close')" />
      <UButton label="Replace" :loading="busy" :disabled="!isAnswered" @click="replace" />
    </template>
  </UModal>
</template>
