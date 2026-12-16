<script setup lang="ts">
import type { SendKey, TextSize } from '~/composables/usePreferences';

const tippi = useTippi();
const toast = useToast();
const colorMode = useColorMode();
const { textSize, sendWith } = usePreferences();
const loginItem = useLoginItem();
const version = ref<string>();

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
  version.value = (await tippi.health()).version;
  await loginItem.read();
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
      <SettingsRow label="Default permission mode" description="What a new chat starts with." soon>
        <USelect model-value="ask" :items="[{ label: 'Ask before changes', value: 'ask' }]" aria-label="Permission mode" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="About">
      <SettingsRow :label="version ? `Version ${version}` : 'Version'" description="The engine running on this Mac." />
      <SettingsRow label="Check for updates" soon>
        <UButton label="Check for updates" color="neutral" variant="soft" />
      </SettingsRow>
      <SettingsRow label="Install updates automatically" soon>
        <USwitch :model-value="true" aria-label="Install updates automatically" />
      </SettingsRow>
    </SettingsSection>
  </SettingsPage>
</template>
