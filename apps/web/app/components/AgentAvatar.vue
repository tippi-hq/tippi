<script setup lang="ts">
import type { Agent } from '@tippi/protocol';

/** An agent's role illustration, or its first letter when it was hired without a role. */
const props = defineProps<{ agent: Agent }>();
const { load, roleOf } = useRoles();
const role = computed(() => roleOf(props.agent));
onMounted(load);
</script>

<template>
  <RoleAvatar v-if="role" :svg="role.avatar" />
  <AppMark v-else :name="agent.name" class="rounded-full text-[10px]" />
</template>
