<script setup lang="ts">
/** The relay (RLY-9): tippi's own, or the address of another. */
import { DEFAULT_RELAY_URL, RelayUrl } from '@tippi/protocol';

const open = defineModel<boolean>('open', { required: true });
const phones = usePhones();

const address = ref('');
const saving = ref(false);
const url = computed(() => RelayUrl.safeParse(address.value).data);
const paired = computed(() => phones.status.value?.phones.length ?? 0);

watch(open, (isOpen) => {
  if (isOpen) address.value = phones.status.value?.relayUrl ?? DEFAULT_RELAY_URL;
});

async function save() {
  if (!url.value) return;
  saving.value = true;
  if (await phones.setRelay(url.value)) open.value = false;
  saving.value = false;
}
</script>

<template>
  <UModal
    v-model:open="open"
    title="Change relay"
    :description="`The relay passes encrypted messages between ${thisComputer} and your phones. It can’t read them.`"
  >
    <template #body>
      <form id="change-relay" class="flex flex-col gap-3" @submit.prevent="save">
        <UFormField label="Address" :error="address && !url ? 'It looks like wss://relay.example.com' : undefined">
          <UInput
            v-model="address"
            autocomplete="off"
            spellcheck="false"
            size="md"
            class="w-full"
            :ui="{ base: 'font-mono text-[12px]' }"
          />
        </UFormField>
        <UButton
          v-if="url !== DEFAULT_RELAY_URL"
          label="Use tippi’s relay"
          color="neutral"
          variant="link"
          size="xs"
          class="self-start px-0"
          @click="address = DEFAULT_RELAY_URL"
        />
        <p v-if="paired" class="text-[12px] leading-[18px] text-(--text-3)">
          Changing it unpairs {{ paired === 1 ? 'your phone' : `your ${paired} phones` }}. Pair again afterwards.
        </p>
      </form>
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
      <UButton
        label="Change relay"
        type="submit"
        form="change-relay"
        :disabled="!url || url === phones.status.value?.relayUrl"
        :loading="saving"
      />
    </template>
  </UModal>
</template>
