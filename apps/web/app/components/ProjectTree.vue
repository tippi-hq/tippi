<script setup lang="ts">
import type { Project, Session } from '@tippi/protocol';

/**
 * The sidebar's projects, each with its chats. Clicking a name opens or closes its chats; the
 * project page opens from its ⋯ button, and the rest is in the row's right-click menu.
 */
const props = defineProps<{ now: number }>();

/** Chats shown under a project besides its pinned ones; View all opens the rest on the project's page. */
const FIRST_CHATS = 8;

const route = useRoute();
const { projects } = useProjects();
const { listed, loadProject } = useSessions();
const { activity } = useChatStatus();
const lastProject = useLastProject();
const { rename, newChat, dialog, attempt } = useProjectActions();

const { preferences, remember } = usePreferences();
const opened = computed(() => new Set(Object.keys(preferences.value.openProjects)));
const renaming = ref<string>();
const newName = ref('');
/** The chat whose name is being edited, and the chats its project showed then. */
const renamingChat = ref<{ id: string; projectId: string; shown: string[] }>();

function toggle(id: string) {
  remember({ openProjects: { [id]: opened.value.has(id) ? null : true } });
}
// The project in view, or the one new chats go to, shows its chats.
watch(
  lastProject,
  (id) => {
    if (id && !opened.value.has(id)) toggle(id);
  },
  { immediate: true },
);

// An open project shows its own chats, not only those among the latest of all.
watch(
  () => [...opened.value],
  (ids, before: string[] = []) => {
    for (const id of ids.filter((each) => !before.includes(each))) {
      attempt('Could not load the chats', () => loadProject(id));
    }
  },
  { immediate: true },
);

const byProject = computed(() => chatsByProject(listed.value));
const unreadIds = computed(() => unreadProjects(listed.value, route.path));
const rows = computed(() =>
  projects.value
    .filter((project) => project.archivedAt === null)
    .map((project) => {
      const chats = byProject.value.get(project.id) ?? [];
      const held = renamingChat.value?.projectId === project.id ? renamingChat.value.shown : undefined;
      const shown = chatsShown(chats, FIRST_CHATS, held);
      return {
        project,
        open: opened.value.has(project.id),
        current: route.path === `/projects/${project.id}`,
        more: chats.length > shown.length,
        count: chats.length,
        unread: unreadIds.value.has(project.id),
        chats: shown.map((session) => {
          const state = activity.value[session.id];
          const current = route.path === `/chat/${session.id}`;
          const unread = showsUnread(session, route.path);
          let color = 'text-(--side)';
          if (current || unread) color = 'text-(--strong)';
          else if (state === 'running') color = 'text-(--text)';
          return { session, state, current, color, unread, age: age(session.updatedAt, props.now) };
        }),
      };
    }),
);

function startRenameChat({ id, projectId }: Session, shown: { session: Session }[]) {
  renamingChat.value = { id, projectId, shown: shown.map((chat) => chat.session.id) };
}

/** Another chat's rename may have begun since. */
function endRenameChat(id: string) {
  if (renamingChat.value?.id === id) renamingChat.value = undefined;
}

const renameInput = useTemplateRef<{ inputRef?: HTMLInputElement }[]>('renameInput');
async function startRename(project: Project) {
  newName.value = project.name;
  renaming.value = project.id;
  await nextTick();
  renameInput.value?.[0]?.inputRef?.select();
}
async function finishRename(project: Project) {
  if (renaming.value !== project.id) return;
  if (await rename(project, newName.value)) renaming.value = undefined;
}
</script>

<template>
  <nav aria-labelledby="projects-heading" class="tp-side-scroll flex min-h-0 flex-1 flex-col gap-px">
    <div class="mt-3 flex h-7 shrink-0 items-center ps-2">
      <h2 id="projects-heading" class="flex-1 text-[12px] font-medium text-(--text-3)">Projects</h2>
      <UButton
        icon="i-tabler-plus"
        color="neutral"
        variant="ghost"
        square
        aria-label="New project"
        class="size-6 text-(--text-3)"
        :ui="{ leadingIcon: 'size-3.5' }"
        @click="dialog = { kind: 'create' }"
      />
    </div>
    <template v-for="row in rows" :key="row.project.id">
      <ProjectMenu :project="row.project" :disabled="renaming === row.project.id" @rename="startRename(row.project)">
      <div
        class="group tp-c flex h-7 shrink-0 items-center gap-1 rounded-md ps-2 pe-0.5 text-[12px] text-(--side) data-[state=open]:bg-(--hover)"
        :class="{ 'bg-(--selected) text-(--strong)': row.current }"
      >
        <UInput
          v-if="renaming === row.project.id"
          ref="renameInput"
          v-model="newName"
          size="xs"
          maxlength="60"
          :aria-label="`New name for ${row.project.name}`"
          class="min-w-0 flex-1"
          @keydown.enter.prevent="finishRename(row.project)"
          @keydown.escape.stop="renaming = undefined"
          @blur="finishRename(row.project)"
        />
        <button
          v-else
          type="button"
          :aria-expanded="row.open"
          class="flex h-full min-w-0 flex-1 items-center gap-2 text-left hover:shadow-none active:scale-100"
          @click="toggle(row.project.id)"
        >
          <TablerIcon :name="row.project.icon" class="size-3.75 text-(--icon)" />
          <span class="truncate">{{ row.project.name }}</span>
          <ChatActivityIcon :unread="row.unread" />
          <span v-if="!row.open && row.count" class="ms-auto pe-1.5 text-[11px] text-(--text-3) group-hover:hidden group-data-[state=open]:hidden">{{ row.count }}</span>
        </button>
        <span v-if="renaming !== row.project.id" class="hidden items-center group-focus-within:flex group-hover:flex group-data-[state=open]:flex">
          <UButton
            icon="i-tabler-dots"
            color="neutral"
            variant="ghost"
            square
            :to="`/projects/${row.project.id}`"
            :aria-label="`Settings for ${row.project.name}`"
            class="size-6 text-(--text-3)"
            :ui="{ leadingIcon: 'size-3.5' }"
          />
          <UButton
            icon="i-tabler-plus"
            color="neutral"
            variant="ghost"
            square
            :aria-label="`New chat in ${row.project.name}`"
            class="size-6 text-(--text-3)"
            :ui="{ leadingIcon: 'size-3.5' }"
            @click="newChat(row.project.id)"
          />
        </span>
      </div>
      </ProjectMenu>
      <!-- The line down the side, from under the project's icon, groups its chats. -->
      <div v-if="row.open" class="ms-[15px] flex shrink-0 flex-col gap-px border-s border-(--border) ps-1.5">
        <p v-if="row.count === 0" class="ps-2 text-[12px] leading-7 text-(--text-3)">No chats yet.</p>
        <SidebarChat
          v-for="chat in row.chats"
          :key="chat.session.id"
          :session="chat.session"
          :activity="chat.state"
          :current="chat.current"
          :unread="chat.unread"
          :color="chat.color"
          :age="chat.age"
          :renaming="renamingChat?.id === chat.session.id && renamingChat.projectId === row.project.id"
          @rename="startRenameChat(chat.session, row.chats)"
          @renamed="endRenameChat(chat.session.id)"
        />
        <NuxtLink
          v-if="row.more"
          :to="`/projects/${row.project.id}?tab=chats`"
          class="flex h-7 shrink-0 items-center gap-1 rounded-md ps-2 text-[12px] text-(--text-3) hover:text-(--text-2)"
        >
          View all
          <UIcon name="i-tabler-arrow-right" class="size-3.5" />
        </NuxtLink>
      </div>
    </template>
  </nav>
</template>
