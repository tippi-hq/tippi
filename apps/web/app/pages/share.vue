<script setup lang="ts">
/** Something another app shared with tippi: the user picks the chat that it goes to. */
const { shared, dropShared } = usePhoneFiles();
const { listed } = useSessions();
const { find } = useProjects();
const router = useRouter();
const toast = useToast();
/** The chats that can be written in. */
const chats = computed(() => listed.value.filter((session) => !find(session.projectId)?.archivedAt));
const isTaking = ref(false);

const what = computed(() => shared.value?.files.map((file) => file.name).join(', ') || shared.value?.text);

/** It waits in the message box there. Nothing is sent by itself. */
async function take(key: string, path: string) {
  const share = shared.value;
  if (!share || isTaking.value) return;
  isTaking.value = true;
  try {
    await addToDraft(key, share.text, share.files);
    dropShared(share);
    // Not to come back here, where there is nothing left to share.
    await navigateTo(path, { replace: true });
  } catch (error) {
    isTaking.value = false;
    toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
  }
}

// Back, because the user doesn't want it after all.
onBeforeRouteLeave(() => {
  if (shared.value && !isTaking.value) dropShared(shared.value);
});
onMounted(() => shared.value ?? router.replace('/chats'));
</script>

<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col">
    <TopBar title="Add to a chat" back="/chats" />
    <p class="line-clamp-2 border-b border-(--border) px-3.5 py-2.5 text-[12.5px] break-words text-(--text-2)">{{ what }}</p>
    <p v-if="shared?.isPreparing" class="flex items-center justify-center gap-2 p-8 text-[13px] text-(--text-2)" role="status">
      <UIcon name="i-tabler-loader-2" class="size-4 animate-spin" />
      Getting it ready…
    </p>
    <ul v-else class="min-h-0 flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]" aria-label="Chats">
      <li>
        <button type="button" class="tp-c flex min-h-13 w-full items-center gap-2.5 px-3.5 text-left" @click="take(NEW_CHAT_DRAFT, '/')">
          <UIcon name="i-tabler-edit" class="size-4 shrink-0 text-(--strong)" />
          <span class="text-[13.5px] font-medium text-(--strong)">New chat</span>
        </button>
      </li>
      <li v-for="session in chats" :key="session.id">
        <button
          type="button"
          class="tp-c flex min-h-13 w-full items-center gap-2.5 px-3.5 text-left"
          @click="take(session.id, `/chat/${session.id}`)"
        >
          <UIcon name="i-tabler-message" class="size-4 shrink-0 text-(--icon)" />
          <span class="flex min-w-0 flex-1 flex-col">
            <span class="truncate text-[13.5px] leading-5 text-(--strong)">{{ session.title }}</span>
            <span class="truncate text-[12px] leading-[17px] text-(--text-3)">{{ find(session.projectId)?.name }}</span>
          </span>
        </button>
      </li>
    </ul>
  </div>
</template>
