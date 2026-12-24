<script setup lang="ts">
import { NotificationSettings, type NotificationType } from '@tippi/protocol';
import type { NotificationPermission } from '@tippi/sdk';

const platform = platformWords();
const tippi = useTippi();
const toast = useToast();
const app = useAppNotifications();

const TYPES: { type: NotificationType; label: string; description?: string }[] = [
  { type: 'approval', label: 'An agent needs my approval', description: 'Or has a question for you.' },
  { type: 'finished', label: 'An agent finishes a task' },
  { type: 'error', label: 'An agent hits an error' },
];

/** On a phone only its own switches count: `desktop` and `sound` are the computer's. */
const settings = ref<Pick<NotificationSettings, 'types'> & Partial<NotificationSettings>>();
const permission = ref<NotificationPermission>();
/** Whether the engine can wake this phone, which it hears from the app once notifications are allowed. */
const canWake = ref(true);

const saveLatest = savesInOrder({
  latest: () => settings.value,
  send: (value) =>
    onPhone
      ? tippi.notifications.setPhoneSettings({ types: value.types })
      : tippi.notifications.setSettings(NotificationSettings.parse(value)),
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
  if (app.available) permission.value = await app.permission();
}

async function turnOn() {
  permission.value = await app.requestPermission();
}

/** Coming back from the system's settings, the answer may have changed. */
function refresh() {
  if (document.visibilityState === 'visible') return readPermission();
}

async function load() {
  try {
    if (!onPhone) {
      settings.value = await tippi.notifications.settings();
      return;
    }
    const phone = await tippi.notifications.phoneSettings();
    settings.value = { types: phone.types };
    canWake.value = phone.canWake;
  } catch (error) {
    toast.add({ title: 'Could not load notification settings', description: errorMessage(error), color: 'error' });
  }
}

onMounted(() => Promise.all([load(), readPermission()]));
window.addEventListener('focus', refresh);
document.addEventListener('visibilitychange', refresh);
onScopeDispose(() => {
  window.removeEventListener('focus', refresh);
  document.removeEventListener('visibilitychange', refresh);
});
</script>

<template>
  <SettingsPage title="Notifications" description="When and how tippi gets your attention.">
    <SettingsSection title="Where">
      <template v-if="onPhone">
        <SettingsRow
          v-if="permission === 'denied'"
          label="Notifications are off for tippi"
          description="Allow them in your phone’s settings to hear from your agents."
          wrap
        >
          <UButton label="Open Settings" color="neutral" variant="soft" @click="app.openSystemSettings()" />
        </SettingsRow>
        <SettingsRow v-else-if="permission === 'undetermined'" label="Notifications on this phone">
          <UButton label="Turn on" color="neutral" variant="soft" @click="turnOn" />
        </SettingsRow>
        <SettingsRow
          v-else-if="permission && !canWake"
          label="Notifications on this phone aren’t set up yet"
          description="They are allowed, but tippi couldn’t reach this phone’s push service. Open the app again while you’re online."
          wrap
        />
        <SettingsRow
          v-else-if="permission"
          label="Notifications on this phone"
          description="It stays quiet while you use your computer. What you choose below is for this phone only."
          wrap
        />
      </template>
      <template v-else-if="app.available">
        <SettingsRow
          v-if="permission === 'denied'"
          :label="`${platform.system} is blocking tippi’s notifications`"
          :description="`Allow them in ${platform.systemSettings} to see anything here.`"
        >
          <UButton :label="`Open ${platform.systemSettings}`" color="neutral" variant="soft" @click="app.openSystemSettings()" />
        </SettingsRow>
        <SettingsRow :label="`Notifications on this ${platform.computer}`">
          <USwitch
            :model-value="settings?.desktop"
            :disabled="!settings"
            :aria-label="`Notifications on this ${platform.computer}`"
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
        label="Notifications show in the tippi app"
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
