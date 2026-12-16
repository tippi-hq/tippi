<template>
  <SettingsPage title="Workspace" description="Folders, storage and where your agents run.">
    <SettingsSection title="Workspace folder" description="Where tippi keeps chats, artifacts and agent files." soon>
      <SettingsRow label="Location" description="~/Library/Application Support/tippi" mono>
        <UButton label="Show in Finder" color="neutral" variant="ghost" />
        <UButton label="Change" color="neutral" variant="soft" />
      </SettingsRow>
      <SettingsRow label="Storage used" description="Chats, artifacts and installed packages." />
    </SettingsSection>

    <SettingsSection title="Project folders" description="Agents read and write only inside folders you add here." soon>
      <template #action>
        <UButton label="Add folder" icon="i-tabler-plus" color="neutral" variant="soft" />
      </template>
      <SettingsRow label="No folders yet">
        <template #leading>
          <span class="flex size-7.5 shrink-0 items-center justify-center rounded-md border border-(--border) bg-(--panel)">
            <UIcon name="i-tabler-folder" class="size-3.75 text-(--icon)" />
          </span>
        </template>
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Sandbox" soon>
      <SettingsRow
        label="Run commands in an isolated workspace"
        description="Shell, browser and coding agents never touch the rest of your Mac."
      >
        <USwitch :model-value="true" aria-label="Run commands in an isolated workspace" />
      </SettingsRow>
      <SettingsRow label="Pause the sandbox when idle">
        <USelect model-value="10" :items="[{ label: 'After 10 minutes', value: '10' }]" aria-label="Pause the sandbox" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Where agents run" soon>
      <SettingsRow label="This Mac" description="Agents stop when your Mac sleeps.">
        <UButton label="Move to cloud" icon="i-tabler-cloud-upload" color="neutral" variant="ghost" />
      </SettingsRow>
      <SettingsRow label="Export workspace" description="Everything in one file: agents, memory, chats and files.">
        <UButton label="Export" icon="i-tabler-download" color="neutral" variant="ghost" />
      </SettingsRow>
    </SettingsSection>
  </SettingsPage>
</template>
