<script setup lang="ts">
/** Settings › General: the phones paired with this Mac, and the relay that links them. */
import type { Phone } from '@tippi/protocol';

const phones = usePhones();
const status = phones.status;
const pairingOpen = ref(false);
const relayOpen = ref(false);
const leaving = ref<Phone>();
const isUnpairing = ref(false);

const nameOf = (phone: Phone) => phone.name ?? 'Phone';
const pairedOn = (phone: Phone) => `Paired ${new Date(phone.pairedAt).toLocaleDateString()}`;
const offline = computed(() => !!status.value?.phones.length && !status.value.connected);

async function unpair() {
  const phone = leaving.value;
  if (!phone) return;
  isUnpairing.value = true;
  await phones.unpair(phone.id);
  isUnpairing.value = false;
  // The user may have closed this meanwhile, and be asked about another phone by now.
  if (leaving.value?.id === phone.id) leaving.value = undefined;
}
</script>

<template>
  <SettingsSection v-if="status" title="Phones">
    <SettingsRow
      label="Pair a phone"
      wrap
      description="Chat with your agents and approve what they do from the tippi app for iPhone or Android."
    >
      <UButton label="Pair a phone" color="neutral" variant="soft" size="xs" @click="pairingOpen = true" />
    </SettingsRow>
    <SettingsRow
      v-for="phone in status.phones"
      :key="phone.id"
      :label="nameOf(phone)"
      :description="pairedOn(phone)"
    >
      <UButton
        label="Unpair"
        :aria-label="`Unpair ${nameOf(phone)}`"
        color="neutral"
        variant="ghost"
        size="xs"
        @click="leaving = phone"
      />
    </SettingsRow>
    <SettingsRow
      label="Relay"
      wrap
      :description="offline ? `Can’t reach ${status.relayUrl}. Trying again.` : status.relayUrl"
    >
      <UButton label="Change" aria-label="Change relay" color="neutral" variant="ghost" size="xs" @click="relayOpen = true" />
    </SettingsRow>

    <PairPhoneModal v-model:open="pairingOpen" />
    <RelayModal v-model:open="relayOpen" />
    <UModal
      :open="!!leaving"
      :title="leaving && `Unpair ${nameOf(leaving)}?`"
      description="It can no longer reach this Mac. To use it again, pair it again."
      @update:open="(open: boolean) => open || (leaving = undefined)"
    >
      <template #footer>
        <UButton label="Cancel" color="neutral" variant="ghost" @click="leaving = undefined" />
        <UButton label="Unpair" color="error" :loading="isUnpairing" @click="unpair" />
      </template>
    </UModal>
  </SettingsSection>
</template>
