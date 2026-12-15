<script setup lang="ts">
// First run goes model → hire → chat (J1, J2); afterwards, straight to the first agent.
const dotkin = useDotkin();
const { agents, refresh } = useAgents();

onMounted(async () => {
  if ((await dotkin.models.sources()).length === 0) return navigateTo('/setup', { replace: true });
  await refresh();
  const first = agents.value[0];
  return navigateTo(first ? `/agents/${first.id}` : '/hire', { replace: true });
});
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <div class="flex h-full items-center justify-center">
        <UIcon name="i-lucide-loader-circle" class="size-6 animate-spin text-muted" />
      </div>
    </template>
  </UDashboardPanel>
</template>
