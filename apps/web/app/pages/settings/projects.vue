<script setup lang="ts">
import type { Project } from '@tippi/protocol';

/** Every project, archived ones included: open, unarchive or delete them. */
const { projects, refresh } = useProjects();
const { attempt, unarchive, dialog } = useProjectActions();
const now = Date.now();

const open = computed(() => projects.value.filter((project) => project.archivedAt === null));
const archived = computed(() => projects.value.filter((project) => project.archivedAt !== null));
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

function summary(project: Project) {
  const jobs = project.jobs ? count(project.jobs, 'job') : 'No jobs';
  return `${count(project.chats, 'chat')} · ${jobs} · Active ${ago(project.activeAt, now)}`;
}
function archivedSummary(project: Project) {
  const paused = project.jobs ? ` · ${count(project.jobs, 'job')} paused` : '';
  return `${count(project.chats, 'chat')} · archived ${day(project.archivedAt ?? 0)}${paused}`;
}

onMounted(() => attempt('Could not load projects', refresh));
</script>

<template>
  <SettingsPage title="Projects" description="Every project, including archived ones.">
    <template #actions>
      <UButton label="New project" icon="i-tabler-plus" @click="dialog = { kind: 'create' }" />
    </template>

    <SettingsSection title="Your projects" description="The default project can be renamed but not deleted.">
      <NuxtLink v-for="project in open" :key="project.id" :to="`/projects/${project.id}`" class="tp-r block">
        <SettingsRow :label="project.name" :description="summary(project)">
          <template #leading>
            <TablerIcon :name="project.icon" class="size-4.5 text-(--icon)" />
          </template>
          <template #label>
            {{ project.name }}
            <UBadge v-if="project.isDefault" label="Default" variant="outline" class="ms-1.5" />
          </template>
          <UIcon name="i-tabler-chevron-right" class="size-4 text-(--text-3)" />
        </SettingsRow>
      </NuxtLink>
    </SettingsSection>

    <SettingsSection
      v-if="archived.length"
      title="Archived"
      description="Read-only. Chats can be read but not continued, and scheduled jobs are paused. Search still finds them."
    >
      <SettingsRow v-for="project in archived" :key="project.id" :label="project.name" :description="archivedSummary(project)">
        <template #leading>
          <TablerIcon :name="project.icon" class="size-4.5 text-(--icon)" />
        </template>
        <UButton label="Unarchive" color="neutral" variant="soft" size="xs" @click="unarchive(project)" />
        <UButton
          v-if="!project.isDefault"
          label="Delete"
          color="error"
          variant="ghost"
          size="xs"
          @click="dialog = { kind: 'delete', project }"
        />
      </SettingsRow>
    </SettingsSection>
  </SettingsPage>
</template>
