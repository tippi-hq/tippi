<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import type { Agent } from '@tippi/protocol';

/** The agent a chat is assigned to, in its message box: opens to pick another (CHAT-5). */
const props = defineProps<{
  agent: Agent;
  label: string;
  /** Who can take the chat: the agents at work in its project. */
  agents: Agent[];
  disabled?: boolean;
}>();
const emit = defineEmits<{ assign: [agentId: string] }>();

const items = computed<DropdownMenuItem[][]>(() => [
  [
    { type: 'label', label: 'Assign this chat to' },
    ...props.agents.map((agent) => ({
      label: agent.name,
      type: 'checkbox' as const,
      checked: agent.id === props.agent.id,
      disabled: props.disabled,
      onSelect: () => emit('assign', agent.id),
    })),
  ],
  [{ label: `${props.agent.name}’s settings`, icon: 'i-tabler-settings', to: `/settings/agents/${props.agent.id}` }],
]);
</script>

<template>
  <UDropdownMenu :items="items" :content="{ side: 'top', align: 'start' }" :ui="{ content: 'w-60' }">
    <UButton
      :label="label"
      trailing-icon="i-tabler-chevron-down"
      color="neutral"
      variant="ghost"
      class="h-6.5 min-w-0 truncate px-2 font-normal text-(--text-2)"
      :ui="{ trailingIcon: 'size-3.5 text-(--text-3)' }"
      :aria-label="`Assigned to ${agent.name}. Assign this chat to another agent`"
    />
  </UDropdownMenu>
</template>
