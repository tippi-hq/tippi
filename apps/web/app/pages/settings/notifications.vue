<template>
  <SettingsPage title="Notifications" description="When and how tippi gets your attention.">
    <SettingsSection title="Where" soon>
      <SettingsRow label="Notifications on this Mac">
        <USwitch :model-value="true" aria-label="Notifications on this Mac" />
      </SettingsRow>
      <SettingsRow label="Play a sound">
        <USwitch :model-value="false" aria-label="Play a sound" />
      </SettingsRow>
      <SettingsRow label="Push to iPhone" description="Needs a tippi account.">
        <UButton label="Sign in" color="neutral" variant="soft" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Notify me when" soon>
      <SettingsRow label="An agent needs my approval">
        <USwitch :model-value="true" aria-label="An agent needs my approval" />
      </SettingsRow>
      <SettingsRow label="An agent finishes a task">
        <USwitch :model-value="true" aria-label="An agent finishes a task" />
      </SettingsRow>
      <SettingsRow label="An agent hits an error">
        <USwitch :model-value="true" aria-label="An agent hits an error" />
      </SettingsRow>
      <SettingsRow label="An agent has a suggestion" description="Things it noticed while watching your apps.">
        <USwitch :model-value="true" aria-label="An agent has a suggestion" />
      </SettingsRow>
      <SettingsRow label="A scheduled run completes">
        <USwitch :model-value="false" aria-label="A scheduled run completes" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Digests" soon>
      <SettingsRow label="Morning digest" description="What happened overnight and what needs you today.">
        <USelect model-value="8:30" :items="['8:30']" aria-label="Morning digest time" class="w-20" />
        <USwitch :model-value="true" aria-label="Morning digest" />
      </SettingsRow>
      <SettingsRow label="End-of-day digest">
        <USelect model-value="18:00" :items="['18:00']" aria-label="End-of-day digest time" class="w-20" />
        <USwitch :model-value="true" aria-label="End-of-day digest" />
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Quiet hours" soon>
      <SettingsRow label="Hold notifications">
        <USelect model-value="22:00" :items="['22:00']" aria-label="From" class="w-20" />
        <span class="text-[12px] text-(--text-3)">to</span>
        <USelect model-value="7:00" :items="['7:00']" aria-label="To" class="w-20" />
        <USwitch :model-value="true" aria-label="Hold notifications" />
      </SettingsRow>
      <SettingsRow label="Let approvals through" description="Agents waiting on you can still reach you.">
        <USwitch :model-value="false" aria-label="Let approvals through" />
      </SettingsRow>
    </SettingsSection>
  </SettingsPage>
</template>
