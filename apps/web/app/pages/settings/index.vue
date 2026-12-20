<script setup lang="ts">
import { DEFAULT_PERMISSION_MODE, type PermissionMode, type UpdateMode } from '@tippi/protocol';
import type { SendKey, TextSize } from '~/composables/usePreferences';

const toast = useToast();
const colorMode = useColorMode();
const { textSize, sendWith } = usePreferences();
const loginItem = useLoginItem();
const updates = useUpdates();
const permissionMode = usePermissionMode();
const defaultMode = computed<PermissionMode>({
  get: () => permissionMode.mode.value ?? DEFAULT_PERMISSION_MODE,
  set: (mode) => permissionMode.set(mode),
});

const THEMES = [
  { label: 'Light', value: 'light', icon: 'i-tabler-sun' },
  { label: 'Dark', value: 'dark', icon: 'i-tabler-moon' },
  { label: 'System', value: 'system', icon: 'i-tabler-device-desktop' },
] as const;
type Theme = (typeof THEMES)[number]['value'];
const theme = computed<Theme>({
  get: () => THEMES.find((each) => each.value === colorMode.preference)?.value ?? 'system',
  set: (value) => {
    colorMode.preference = value;
  },
});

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
  { label: '⌘ Enter', value: 'meta-enter' },
];

async function setOpenAtLogin(on: boolean) {
  try {
    await loginItem.set(on);
  } catch (error) {
    toast.add({ title: 'macOS didn’t allow that', description: errorMessage(error), color: 'error' });
  }
}

onMounted(async () => {
  await Promise.all([loginItem.read(), updates.refresh(), permissionMode.load()]);
});
</script>

<template>
  <SettingsPage title="General" description="How tippi looks and behaves on this Mac.">
    <SettingsSection title="Appearance">
      <SettingsRow label="Theme" description="Light, dark, or follow your Mac.">
        <SegmentedControl v-model="theme" :options="[...THEMES]" label="Theme" />
      </SettingsRow>
      <SettingsRow label="Text size" description="Applies to the whole window.">
        <SegmentedControl v-model="textSize" :options="TEXT_SIZES" label="Text size" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Startup">
      <SettingsRow
        v-if="loginItem.available"
        label="Open tippi at login"
        description="Agents and schedules start when your Mac does."
      >
        <USwitch
          :model-value="loginItem.enabled.value"
          aria-label="Open tippi at login"
          @update:model-value="setOpenAtLogin"
        />
      </SettingsRow>
      <SettingsRow label="Keep agents running when the window is closed" description="tippi stays in the menu bar." soon>
        <USwitch :model-value="true" aria-label="Keep agents running" />
      </SettingsRow>
      <SettingsRow label="Show menu bar icon" soon>
        <USwitch :model-value="true" aria-label="Show menu bar icon" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Chat">
      <SettingsRow label="Send messages with">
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

    <SettingsSection title="Browser use">
      <ChromeSetupRow />
    </SettingsSection>

    <SettingsSection v-if="updates.status.value" title="Updates">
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
