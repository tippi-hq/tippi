<script setup lang="ts">
import type { AttentionSettings } from '@dotkin/protocol';

const open = defineModel<boolean>('open', { required: true });
const dotkin = useDotkin();
const toast = useToast();

const form = reactive({
  timeZone: '',
  morningDigest: '08:00',
  eveningDigest: '18:00',
  quiet: true,
  quietStart: '21:00',
  quietEnd: '07:00',
});

watch(open, async (isOpen) => {
  if (!isOpen) return;
  const settings = await dotkin.attention.get();
  form.timeZone = settings.timeZone;
  form.morningDigest = settings.morningDigest;
  form.eveningDigest = settings.eveningDigest;
  form.quiet = settings.quietHours !== null;
  form.quietStart = settings.quietHours?.start ?? '21:00';
  form.quietEnd = settings.quietHours?.end ?? '07:00';
});

async function save() {
  const settings: AttentionSettings = {
    timeZone: form.timeZone,
    morningDigest: form.morningDigest,
    eveningDigest: form.eveningDigest,
    quietHours: form.quiet ? { start: form.quietStart, end: form.quietEnd } : null,
  };
  try {
    await dotkin.attention.set(settings);
    open.value = false;
    toast.add({ title: 'Saved', color: 'success' });
  } catch (error) {
    toast.add({ title: 'Could not save', description: errorMessage(error), color: 'error' });
  }
}
</script>

<template>
  <UModal v-model:open="open" title="Digests and quiet hours">
    <template #body>
      <form id="attention-form" class="flex flex-col gap-4" @submit.prevent="save">
        <p class="text-sm text-muted">
          Agents save what can wait for a morning and an end-of-day digest. Only approvals and
          urgent items interrupt you, and never during quiet hours.
        </p>
        <div class="grid gap-4 sm:grid-cols-2">
          <UFormField label="Morning digest">
            <UInput v-model="form.morningDigest" type="time" class="w-full" />
          </UFormField>
          <UFormField label="End-of-day digest">
            <UInput v-model="form.eveningDigest" type="time" class="w-full" />
          </UFormField>
        </div>
        <USwitch v-model="form.quiet" label="Quiet hours" />
        <div v-if="form.quiet" class="grid gap-4 sm:grid-cols-2">
          <UFormField label="From">
            <UInput v-model="form.quietStart" type="time" class="w-full" />
          </UFormField>
          <UFormField label="Until">
            <UInput v-model="form.quietEnd" type="time" class="w-full" />
          </UFormField>
        </div>
        <UFormField label="Time zone">
          <UInput v-model="form.timeZone" class="w-full" />
        </UFormField>
      </form>
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
      <UButton label="Save" type="submit" form="attention-form" />
    </template>
  </UModal>
</template>
