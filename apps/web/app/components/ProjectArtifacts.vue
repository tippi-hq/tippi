<script setup lang="ts">
import type { Artifact, Project } from '@tippi/protocol';

/** Every artifact in the project's chats (TP-310). A row opens its chat with the artifact beside it. */
const props = defineProps<{ project: Project }>();
const tippi = useTippi();
const { attempt } = useProjectActions();
const now = Date.now();
const artifacts = ref<Artifact[]>([]);
const loaded = ref(false);
const deleting = ref<Artifact>();
const filter = reactive<ArtifactFilter>({ name: '', type: 'all', chat: 'all', date: 'any' });

const load = () =>
  attempt('Could not load the artifacts', async () => {
    artifacts.value = await tippi.projects.artifacts(props.project.id);
    loaded.value = true;
  });
watch(() => props.project.id, load, { immediate: true });

const found = computed(() => filterArtifacts(artifacts.value, filter, now));
const types = computed(() => [
  { label: 'All types', value: 'all' },
  ...[...new Set(artifacts.value.map((each) => fileType(each.name)))].sort().map((type) => ({ label: type, value: type })),
]);
const chats = computed(() => [
  { label: 'All chats', value: 'all' },
  ...[...new Map(artifacts.value.map((each) => [each.sessionId, each.chat]))].map(([value, label]) => ({ label, value })),
]);
const dates = DATE_RANGES.map(({ label, value }) => ({ label, value }));

function confirmDelete() {
  const artifact = deleting.value;
  deleting.value = undefined;
  if (!artifact) return;
  return attempt('Could not delete the artifact', async () => {
    await tippi.sessions.removeArtifact(artifact.sessionId, artifact.path);
    await load();
  });
}
</script>

<template>
  <SettingsSection
    title="Artifacts"
    description="Files the agents made for you in this project’s chats. Each chat keeps its own artifacts folder, and this list points to them."
  >
    <div v-if="artifacts.length" class="flex flex-wrap items-center gap-1.5 px-3 py-2.5">
      <UInput v-model="filter.name" icon="i-tabler-search" placeholder="Search by name" aria-label="Search artifacts by name" class="min-w-40 flex-1" />
      <USelect v-model="filter.type" :items="types" aria-label="Type" />
      <USelect v-model="filter.chat" :items="chats" aria-label="Chat" class="max-w-44" />
      <USelect v-model="filter.date" :items="dates" aria-label="Date" />
    </div>
    <p v-if="loaded && !found.length" class="px-3.5 py-3 text-[12.5px] text-(--text-3)">
      {{ artifacts.length ? 'No artifacts match.' : 'No artifacts in this project yet.' }}
    </p>
    <div v-for="artifact in found" :key="artifact.path" class="tp-r flex items-center pe-2">
      <ArtifactMenu :project-id="project.id" :file="artifact.versions[0]?.file">
        <NuxtLink
          :to="{ path: `/chat/${artifact.sessionId}`, query: { artifact: artifact.path } }"
          class="flex h-12 min-w-0 flex-1 items-center gap-3 px-3"
        >
          <FileBadge :name="artifact.name" class="size-7 text-[9.5px]" />
          <span class="flex min-w-0 flex-1 flex-col leading-4.25">
            <span class="truncate text-[13px] text-(--strong)">{{ artifact.name }}</span>
            <span class="truncate text-[12px] text-(--text-3)">{{ artifact.chat }}</span>
          </span>
          <span class="shrink-0 text-end md:w-20 text-[12px] text-(--text-3)">{{ artifact.versions.length > 1 ? `${artifact.versions.length} versions` : '' }}</span>
          <span class="shrink-0 text-end md:w-18 text-[12px] text-(--text-3)">{{ ago(changedAt(artifact), now) }}</span>
        </NuxtLink>
      </ArtifactMenu>
      <UButton
        v-if="!project.archivedAt"
        icon="i-tabler-trash"
        color="neutral"
        variant="ghost"
        square
        :aria-label="`Delete ${artifact.name}`"
        @click="deleting = artifact"
      />
    </div>
  </SettingsSection>
  <UModal
    :open="deleting !== undefined"
    title="Delete this artifact?"
    :description="deleting && `“${deleting.name}” will be deleted forever, with every version of it.`"
    @update:open="(open) => !open && (deleting = undefined)"
  >
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" @click="deleting = undefined" />
      <UButton label="Delete" color="error" @click="confirmDelete" />
    </template>
  </UModal>
</template>
