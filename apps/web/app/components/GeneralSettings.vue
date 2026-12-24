<script setup lang="ts">
import {
  DEFAULT_PERMISSION_MODE,
  type PermissionMode,
  type SendKey,
  type TextSize,
  type Theme,
  type UpdateMode,
} from '@tippi/protocol';

const platform = platformWords();
const toast = useToast();
const { theme, textSize, sendWith } = usePreferences();
const loginItem = useLoginItem();
const updates = useUpdates();
const permissionMode = usePermissionMode();
const defaultMode = computed<PermissionMode>({
  get: () => permissionMode.mode.value ?? DEFAULT_PERMISSION_MODE,
  set: (mode) => permissionMode.set(mode),
});

const THEMES: { label: string; value: Theme; icon: string }[] = [
  { label: 'Light', value: 'light', icon: 'i-tabler-sun' },
  { label: 'Dark', value: 'dark', icon: 'i-tabler-moon' },
  { label: 'System', value: 'system', icon: 'i-tabler-device-desktop' },
];

const TEXT_SIZES: { label: string; value: TextSize }[] = [
  { label: 'Compact', value: 'compact' },
  { label: 'Default', value: 'default' },
  { label: 'Large', value: 'large' },
];
const INSTALL_MODES: { label: string; value: UpdateMode }[] = [
  { label: 'Ask first', value: 'ask' },
  { label: 'Automatically', value: 'auto' },
];
const installMode = computed<UpdateMode>({
  get: () => updates.status.value?.install ?? 'ask',
  set: (install) => updates.setInstall(install),
});

const SEND_KEYS: { label: string; value: SendKey }[] = [
  { label: 'Enter', value: 'enter' },
  { label: platform.enter, value: 'meta-enter' },
];

async function setOpenAtLogin(on: boolean) {
  try {
    await loginItem.set(on);
  } catch (error) {
    toast.add({ title: `${platform.system} didn’t allow that`, description: errorMessage(error), color: 'error' });
  }
}

onMounted(async () => {
  await Promise.all([loginItem.read(), updates.refresh(), permissionMode.load()]);
});
</script>

<template>
  <SettingsPage title="General" :description="`How tippi looks and behaves on ${thisComputer}.`">
    <SettingsSection title="Appearance">
      <SettingsRow label="Theme" :description="`Light, dark, or follow your ${onPhone ? 'phone' : platform.computer}.`">
        <SegmentedControl v-model="theme" :options="THEMES" label="Theme" />
      </SettingsRow>
      <SettingsRow label="Text size" description="Applies to the whole window.">
        <SegmentedControl v-model="textSize" :options="TEXT_SIZES" label="Text size" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection v-if="!onPhone" title="Startup">
      <SettingsRow
        v-if="loginItem.available"
        label="Open tippi at login"
        :description="`Agents and schedules start when your ${platform.computer} does.`"
      >
        <USwitch
          :model-value="loginItem.enabled.value"
          aria-label="Open tippi at login"
          @update:model-value="setOpenAtLogin"
        />
      </SettingsRow>
      <SettingsRow label="Keep agents running when the window is closed" :description="`tippi stays in the ${platform.tray}.`" soon>
        <USwitch :model-value="true" aria-label="Keep agents running" />
      </SettingsRow>
      <SettingsRow :label="`Show ${platform.tray} icon`" soon>
        <USwitch :model-value="true" :aria-label="`Show ${platform.tray} icon`" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Chat">
      <!-- A phone has a button for it, and its Return key starts a new line. -->
      <SettingsRow v-if="!onPhone" label="Send messages with">
        <SegmentedControl v-model="sendWith" :options="SEND_KEYS" label="Send messages with" />
      </SettingsRow>
      <SettingsRow
        label="Default permission mode"
        wrap
        description="Manual asks the first time each app action is used in a chat. Auto works on its own and asks only before something risky. Agents and chats can change it."
      >
        <SegmentedControl v-model="defaultMode" :options="PERMISSION_MODES" label="Default permission mode" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection v-if="!onPhone" title="Browser use">
      <ChromeSetupRow />
    </SettingsSection>

    <PhonesSection />

    <SettingsSection v-if="!onPhone && updates.status.value" title="Updates">
      <UpdateVersionRow :status="updates.status.value" />
      <SettingsRow
        v-if="updates.status.value.enabled"
        label="Install updates"
        wrap
        description="tippi downloads updates in the background. Ask first waits for your go-ahead. Automatically installs when your agents reach a safe point."
      >
        <SegmentedControl v-model="installMode" :options="INSTALL_MODES" label="Install updates" />
      </SettingsRow>
    </SettingsSection>
  </SettingsPage>
</template>
