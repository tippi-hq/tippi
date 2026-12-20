<script setup lang="ts">
import type { ContextMenuItem } from '@nuxt/ui';
import type { ChatActivity, Session } from '@tippi/protocol';

/** A chat under its project in the sidebar. Its right-click menu renames it in place, archives or deletes it (TP-279). */
const props = defineProps<{
  session: Session;
  activity?: ChatActivity;
  current: boolean;
  unread: boolean;
  /** The row's text colour, by state. */
  color: string;
  age: string;
}>();

const { update, remove } = useSessions();
const toast = useToast();
const renaming = ref(false);
const deleting = ref(false);
const title = ref('');
const input = useTemplateRef('input');

const menu: ContextMenuItem[] = [
  { label: 'Rename', icon: 'i-tabler-cursor-text', onSelect: startRenaming },
  { label: 'Archive', icon: 'i-tabler-archive', onSelect: archive },
  { type: 'separator' },
  { label: 'Delete', icon: 'i-tabler-trash', color: 'error', onSelect: () => (deleting.value = true) },
];

/** Only a failure is shown: a change that worked shows in the sidebar itself. */
async function act(action: () => Promise<void>) {
  try {
    await action();
  } catch (error) {
    toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
  }
}

function startRenaming() {
  title.value = props.session.title;
  renaming.value = true;
}

/** The menu gives focus back to the row as it closes: the rename box or the dialog keeps it. */
function onMenuClosed(event: Event) {
  if (!renaming.value && !deleting.value) return;
  event.preventDefault();
  input.value?.select();
}

function rename() {
  if (!renaming.value) return;
  renaming.value = false;
  const next = title.value.trim();
  if (next && next !== props.session.title) act(() => update(props.session.id, { title: next }));
}

function archive() {
  act(() => update(props.session.id, { archived: true }));
}

function confirmDelete() {
  deleting.value = false;
  act(() => remove(props.session.id));
}
</script>

<template>
  <!-- While renaming, a right-click in the box gets the text menu, for Paste. -->
  <UContextMenu :items="menu" :disabled="renaming" :content="{ onCloseAutoFocus: onMenuClosed }">
    <div
      v-if="renaming"
      class="flex h-7 shrink-0 items-center gap-2 rounded-md bg-(--selected) ps-2 pe-2 text-[12px] text-(--strong)"
    >
      <ChatActivityIcon :activity="activity" :unread="unread" />
      <input
        ref="input"
        v-model="title"
        aria-label="Chat name"
        maxlength="200"
        class="min-w-0 flex-1 bg-transparent outline-none"
        @keydown.enter="!$event.isComposing && rename()"
        @keydown.esc.prevent="renaming = false"
        @blur="rename"
      >
    </div>
    <NuxtLink
      v-else
      :to="`/chat/${session.id}`"
      class="tp-c flex h-7 shrink-0 items-center gap-2 rounded-md ps-2 pe-2 text-[12px] data-[state=open]:bg-(--hover)"
      :class="[color, { 'bg-(--selected)': current, 'font-medium': unread }]"
    >
      <ChatActivityIcon :activity="activity" :unread="unread" />
      <span class="flex-1 truncate">{{ session.title }}</span>
      <span class="text-[11px] font-normal text-(--text-3)">{{ age }}</span>
    </NuxtLink>
  </UContextMenu>

  <UModal
    v-model:open="deleting"
    title="Delete this chat?"
    :description="`“${session.title}” will be deleted forever, with its files and scheduled jobs.`"
  >
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" @click="deleting = false" />
      <UButton label="Delete" color="error" @click="confirmDelete" />
    </template>
  </UModal>
</template>
