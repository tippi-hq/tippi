<script setup lang="ts">
/** A project's page, opened as a tab beside chats: its settings, chats, picks and memory. */
const route = useRoute();
const id = computed(() => String(route.params.id));
const { find, loaded, refresh } = useProjects();
const { open: openTab } = useChatTabs();
const lastProject = useLastProject();
const { newChat, unarchive, attempt } = useProjectActions();

const TABS = [
  { label: 'Overview', value: 'overview' },
  { label: 'Chats', value: 'chats' },
  { label: 'Artifacts', value: 'artifacts' },
  { label: 'Agents', value: 'agents' },
  { label: 'Connectors', value: 'connectors' },
  { label: 'Memory', value: 'memory' },
];
const project = computed(() => find(id.value));
const tab = computed({
  get: () => (TABS.some((each) => each.value === route.query.tab) ? String(route.query.tab) : 'overview'),
  set: (value: string) => navigateTo({ query: { ...route.query, tab: value } }, { replace: true }),
});

watch(
  id,
  async (projectId) => {
    openTab(projectTab(projectId));
    if (!loaded.value) await attempt('Could not load projects', refresh);
  },
  { immediate: true },
);
watch(project, (current) => {
  if (current?.archivedAt === null) lastProject.value = current.id;
});

/** Rename from the ⋯ menu: the name is edited where it lives, on Overview. */
async function renameHere() {
  await navigateTo({ query: { ...route.query, tab: 'overview' } }, { replace: true });
  await nextTick();
  const field = document.getElementById('project-name');
  if (field instanceof HTMLInputElement) field.select();
}
</script>

<template>
  <UDashboardPanel :ui="{ body: 'gap-0 overflow-hidden p-0 sm:gap-0 sm:p-0' }">
    <template #body>
      <TopBar :title="project?.name ?? 'Project'" :current="projectTab(id)" back="/settings/projects">
        <template v-if="onPhone && project" #right>
          <UButton
            v-if="!project.archivedAt"
            icon="i-tabler-edit"
            color="neutral"
            variant="ghost"
            square
            aria-label="New chat"
            class="size-9 justify-center"
            :ui="{ leadingIcon: 'size-4.5' }"
            @click="newChat(project.id)"
          />
          <ProjectMenu v-slot="{ open }" :project="project" on-page @rename="renameHere">
            <UButton
              icon="i-tabler-dots"
              color="neutral"
              variant="ghost"
              square
              aria-haspopup="menu"
              aria-label="More project actions"
              class="size-9 justify-center"
              :ui="{ leadingIcon: 'size-4.5' }"
              @click="open"
            />
          </ProjectMenu>
        </template>
      </TopBar>
      <template v-if="project">
        <ProjectMenu v-if="!onPhone" v-slot="{ open }" :project="project" on-page @rename="renameHere">
          <header class="flex h-11 shrink-0 items-center gap-2 border-b border-(--border) ps-3.5 pe-2.5">
            <TablerIcon :name="project.icon" class="size-4 text-(--text-2)" />
            <h1 class="min-w-0 flex-1 truncate text-[13px] font-semibold text-(--strong)">{{ project.name }}</h1>
            <UButton v-if="!project.archivedAt" label="New chat" icon="i-tabler-edit" color="neutral" variant="soft" @click="newChat(project.id)" />
            <UButton
              icon="i-tabler-dots"
              color="neutral"
              variant="ghost"
              square
              aria-haspopup="menu"
              aria-label="More project actions"
              :ui="{ leadingIcon: 'size-4' }"
              @click="open"
            />
          </header>
        </ProjectMenu>
        <div class="min-h-0 flex-1 overflow-y-auto">
          <div class="mx-auto flex w-full max-w-225 items-start gap-7 px-8 pt-7 pb-12 max-md:flex-col max-md:gap-4 max-md:px-3.5 max-md:pt-3">
            <UTabs
              v-model="tab"
              :items="TABS"
              :content="false"
              orientation="vertical"
              color="neutral"
              variant="pill"
              aria-label="Project"
              :ui="{
                root: 'sticky top-7 w-38 shrink-0 max-md:static max-md:w-full max-md:overflow-x-auto',
                list: 'w-full gap-px rounded-none bg-transparent p-0 max-md:w-max max-md:flex-row',
                indicator: 'hidden',
                trigger:
                  'h-7 w-full justify-start rounded-md px-2.5 text-[12.5px] max-md:w-auto max-md:shrink-0 font-normal data-[state=inactive]:text-(--text-2) hover:data-[state=inactive]:not-disabled:text-(--text) data-[state=active]:bg-(--selected) data-[state=active]:font-medium data-[state=active]:text-(--strong)',
              }"
            />
            <div class="tp-stagger flex min-w-0 flex-1 flex-col gap-5 max-md:w-full">
              <div
                v-if="project.archivedAt"
                class="flex items-center gap-3 rounded-lg border border-(--border) bg-(--raised) px-3.5 py-3 text-[12.5px] text-(--text-2)"
              >
                <UIcon name="i-tabler-archive" class="size-4 shrink-0 text-(--icon)" />
                <span class="flex-1">Archived. Read-only: chats can be read but not continued, and scheduled jobs are paused.</span>
                <UButton label="Unarchive" color="neutral" variant="soft" size="xs" @click="unarchive(project)" />
              </div>
              <ProjectOverview v-if="tab === 'overview'" :project="project" />
              <ProjectChats v-else-if="tab === 'chats'" :project="project" />
              <ProjectArtifacts v-else-if="tab === 'artifacts'" :project="project" />
              <ProjectAgents v-else-if="tab === 'agents'" :project="project" />
              <ProjectConnectors v-else-if="tab === 'connectors'" :project="project" />
              <ProjectMemory v-else :project="project" />
            </div>
          </div>
        </div>
      </template>
      <p v-else-if="loaded" class="mx-auto pt-24 text-[13px] text-(--text-3)">This project no longer exists.</p>
    </template>
  </UDashboardPanel>
</template>
