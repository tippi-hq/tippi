<script setup lang="ts">
import type { NotificationSettings, NotificationType } from '@tippi/protocol';
import type { NotificationPermission } from '~/composables/useMacNotifications';

const tippi = useTippi();
const toast = useToast();
const mac = useMacNotifications();

const TYPES: { type: NotificationType; label: string; description?: string }[] = [
  { type: 'approval', label: 'An agent needs my approval', description: 'Or has a question for you.' },
  { type: 'finished', label: 'An agent finishes a task' },
  { type: 'error', label: 'An agent hits an error' },
];

const settings = ref<NotificationSettings>();
const permission = ref<NotificationPermission>();

const saveLatest = savesInOrder({
  latest: () => settings.value,
  send: (value) => tippi.notifications.setSettings(value),
  failed: async (error) => {
    toast.add({ title: 'Could not save that', description: errorMessage(error), color: 'error' });
    // Show what the engine kept, not a snapshot that later changes may have moved past.
    await load();
  },
});

function save(change: Partial<NotificationSettings>) {
  if (!settings.value) return;
  settings.value = { ...settings.value, ...change };
  return saveLatest();
}

const setType = (type: NotificationType, on: boolean) =>
  settings.value && save({ types: { ...settings.value.types, [type]: on } });

async function readPermission() {
  if (mac.available) permission.value = await mac.permission();
}

async function load() {
  try {
    settings.value = await tippi.notifications.settings();
  } catch (error) {
    toast.add({ title: 'Could not load notification settings', description: errorMessage(error), color: 'error' });
  }
}

onMounted(() => Promise.all([load(), readPermission()]));
// Coming back from System Settings, the answer may have changed.
window.addEventListener('focus', readPermission);
onScopeDispose(() => window.removeEventListener('focus', readPermission));
</script>

<template>
  <SettingsPage title="Notifications" description="When and how tippi gets your attention.">
    <SettingsSection title="Where">
      <template v-if="mac.available">
        <SettingsRow
          v-if="permission === 'denied'"
          label="macOS is blocking tippi’s notifications"
          description="Allow them in System Settings to see anything here."
        >
          <UButton label="Open System Settings" color="neutral" variant="soft" @click="mac.openSystemSettings()" />
        </SettingsRow>
        <SettingsRow label="Notifications on this Mac">
          <USwitch
            :model-value="settings?.desktop"
            :disabled="!settings"
            aria-label="Notifications on this Mac"
            @update:model-value="save({ desktop: $event })"
          />
        </SettingsRow>
        <SettingsRow label="Play a sound">
          <USwitch
            :model-value="settings?.sound"
            :disabled="!settings?.desktop"
            aria-label="Play a sound"
            @update:model-value="save({ sound: $event })"
          />
        </SettingsRow>
      </template>
      <SettingsRow
        v-else
        label="Notifications show in the tippi Mac app"
        description="What you choose below applies there."
      />
    </SettingsSection>

    <SettingsSection title="Notify me when">
      <SettingsRow v-for="each in TYPES" :key="each.type" :label="each.label" :description="each.description">
        <USwitch
          :model-value="settings?.types[each.type]"
          :disabled="!settings"
          :aria-label="each.label"
          @update:model-value="setType(each.type, $event)"
        />
      </SettingsRow>
      <SettingsRow label="An agent has a suggestion" description="Things it noticed while watching your apps." soon>
        <USwitch :model-value="true" aria-label="An agent has a suggestion" />
      </SettingsRow>
      <SettingsRow label="A scheduled run completes">
        <USwitch
          :model-value="settings?.types.scheduled"
          :disabled="!settings"
          aria-label="A scheduled run completes"
          @update:model-value="setType('scheduled', $event)"
        />
      </SettingsRow>
    </SettingsSection>
  </SettingsPage>
</template>
