<script setup lang="ts">
/** Pair a phone (RLY-5): a QR code to scan and a short one to type. */
import { DEFAULT_RELAY_URL } from '@tippi/protocol';
import { qrPath } from '~/composables/usePhones';

const open = defineModel<boolean>('open', { required: true });
const phones = usePhones();
const { codes, pairing, trouble, hasTyped, scanOnly, show } = usePairingCodes(open);

/** A phone's first computer decides its relay. Until then it looks typed codes up on tippi's. */
const ownRelay = computed(() => phones.status.value?.relayUrl !== DEFAULT_RELAY_URL);
const description = computed(() =>
  hasTyped.value
    ? 'Open tippi on your phone, then scan the QR code or type the short one.'
    : 'Open tippi on your phone, then scan the QR code.',
);
const qr = computed(() => codes.value && qrPath(codes.value.scan));
</script>

<template>
  <UModal
    v-model:open="open"
    title="Pair a phone"
    :description="description"
  >
    <template #body>
      <div class="flex min-h-76 flex-col items-center justify-center gap-4 text-center" aria-live="polite">
        <template v-if="trouble">
          <p class="max-w-80 text-[13px] leading-5 text-(--text-2)">{{ trouble }}</p>
          <div v-if="scanOnly" class="flex flex-wrap justify-center gap-2">
            <UButton label="Show a new QR code" color="neutral" variant="soft" @click="show(false)" />
            <UButton label="Show both codes" color="neutral" variant="ghost" @click="show(true)" />
          </div>
          <UButton v-else label="Show new codes" color="neutral" variant="soft" @click="show(true)" />
        </template>
        <template v-else-if="codes && pairing === 'paired'">
          <UIcon name="i-tabler-circle-check" class="size-8 text-(--strong)" />
          <p class="text-[13px] leading-5 text-(--text-2)">Your phone is paired.</p>
        </template>
        <template v-else-if="codes && qr && pairing === 'waiting'">
          <!-- Dark on light in every theme, because many cameras can't read it the other way round. -->
          <svg
            :viewBox="`0 0 ${qr.size} ${qr.size}`"
            class="size-56 rounded-lg bg-white"
            role="img"
            aria-label="QR code for pairing"
            shape-rendering="crispEdges"
          >
            <path :d="qr.path" fill="#000" />
          </svg>
          <p
            v-if="codes.typed"
            class="font-mono text-[22px] leading-7 font-medium tracking-wider text-(--strong) select-text"
          >
            {{ codes.typed }}
          </p>
          <p class="max-w-80 text-[12px] leading-[18px] text-(--text-3)">
            Works once, for 5 minutes, while this window is open. Anyone who sees a code can pair, so don’t share it.
          </p>
          <p v-if="ownRelay && codes.typed" class="max-w-80 text-[12px] leading-[18px] text-(--text-3)">
            You use your own relay, so the first time, scan the QR code. The short code works only on a phone already on that relay.
          </p>
        </template>
        <template v-else>
          <UIcon name="i-tabler-loader-2" class="size-6 animate-spin text-(--icon)" />
          <p class="text-[13px] leading-5 text-(--text-2)">{{ codes ? 'Pairing…' : 'Making a code…' }}</p>
        </template>
      </div>
    </template>
    <template #footer>
      <UButton
        :label="pairing === 'paired' && codes ? 'Done' : 'Cancel'"
        color="neutral"
        variant="ghost"
        @click="open = false"
      />
    </template>
  </UModal>
</template>
