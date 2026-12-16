<script setup lang="ts">
/** The user's own Composio key, so connector calls go straight to Composio (CON-2). */
const emit = defineEmits<{ saved: [] }>();
const tippi = useTippi();
const toast = useToast();

const apiKey = ref('');
const saving = ref(false);

async function save() {
  saving.value = true;
  try {
    await tippi.connectors.setComposioKey({ apiKey: apiKey.value });
    apiKey.value = '';
    toast.add({ title: 'Composio key saved', color: 'success' });
    emit('saved');
  } catch (error) {
    toast.add({ title: 'Composio didn’t accept that key', description: errorMessage(error), color: 'error' });
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <UForm :state="{ apiKey }" class="flex flex-col gap-2" @submit="save">
    <div class="flex gap-2">
      <UInput
        v-model="apiKey"
        type="password"
        autocomplete="off"
        aria-label="Composio API key"
        placeholder="ak_…"
        size="md"
        class="min-w-0 flex-1"
        :ui="{ base: 'font-mono text-[12px]' }"
      />
      <UButton type="submit" label="Verify" color="neutral" variant="soft" size="md" :loading="saving" />
    </div>
    <p class="text-[12px] leading-[18px] text-(--text-3)">
      From your Composio project settings. Stored encrypted on this Mac.
      <ULink to="https://app.composio.dev" target="_blank" class="text-(--text-2) hover:text-(--text)">Where do I find it?</ULink>
    </p>
  </UForm>
</template>
