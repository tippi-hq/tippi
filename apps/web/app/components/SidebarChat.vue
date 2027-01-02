<script setup lang="ts">
import type { ChatActivity, Session } from '@tippi/protocol';

/** A chat under its project in the sidebar. Right-clicking it opens its menu, which renames it in place. */
defineProps<{
  session: Session;
  activity?: ChatActivity;
  current: boolean;
  unread: boolean;
  /** The row's text colour, by state. */
  color: string;
  age: string;
  renaming: boolean;
}>();
const emit = defineEmits<{ rename: []; renamed: [] }>();
const link = useTemplateRef('link');

async function endRename(byKey: boolean) {
  emit('renamed');
  await nextTick();
  if (byKey) link.value?.$el.focus();
}
</script>

<template>
  <!-- While renaming, a right-click in the box gets the text menu, for Paste. -->
  <ChatMenu :session="session" :disabled="renaming" @rename="emit('rename')">
    <div
      v-if="renaming"
      class="flex h-7 shrink-0 items-center gap-2 rounded-md bg-(--selected) ps-2 pe-2 text-[12px] text-(--strong)"
    >
      <ChatActivityIcon :activity="activity" :unread="unread" />
      <ChatNameInput :session="session" @done="endRename" />
    </div>
    <NuxtLink
      v-else
      ref="link"
      :to="`/chat/${session.id}`"
      class="tp-c flex h-7 shrink-0 items-center gap-2 rounded-md ps-2 pe-2 text-[12px] data-[state=open]:bg-(--hover)"
      :class="[color, { 'bg-(--selected)': current, 'font-medium': unread }]"
    >
      <ChatActivityIcon :activity="activity" :unread="unread" />
      <span class="flex-1 truncate">{{ session.title }}</span>
      <PinnedIcon v-if="session.pinnedAt" />
      <span class="text-[11px] font-normal text-(--text-3)">{{ age }}</span>
    </NuxtLink>
  </ChatMenu>
</template>
