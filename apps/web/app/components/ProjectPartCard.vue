<script setup lang="ts">
import type { ProjectPart } from '~/composables/useProjects';

/** What an agent did with projects, or a chat move, as a card in the chat. */
const props = defineProps<{ part: ProjectPart }>();

const tippi = useTippi();
const { projects, find, upsert } = useProjects();
const { agents } = useAgents();
const { attempt } = useProjectActions();
const now = Date.now();

const names = (ids: readonly string[]) =>
  agents.value.filter((agent) => ids.includes(agent.id)).map((agent) => agent.name).join(', ') || 'No agents';
const project = computed(() => ('projectId' in props.part ? find(props.part.projectId) : undefined));
const open = computed(() => projects.value.filter((each) => each.archivedAt === null));
const archived = computed(() => projects.value.length - open.value.length);
const changes = computed(() => (props.part.type === 'instructions' ? lineChanges(props.part.before, props.part.after) : undefined));
const summary = computed(() => {
  const { added = [], removed = [] } = changes.value ?? {};
  return [added.length && `${count(added.length, 'line')} added`, removed.length && `${count(removed.length, 'line')} removed`]
    .filter(Boolean)
    .join(', ');
});
/** Undo only while the text is still what the agent wrote. */
const undoable = computed(
  () => props.part.type === 'instructions' && project.value?.archivedAt === null && project.value.instructions === props.part.after,
);

async function undo() {
  if (props.part.type !== 'instructions') return;
  const { projectId, before } = props.part;
  const restored = await attempt('Could not undo', () => tippi.projects.update(projectId, { instructions: before }));
  if (restored) upsert(restored);
}
</script>

<template>
  <section class="flex flex-col gap-1.5 rounded-lg border border-(--border) bg-(--raised) px-3 py-2.5 text-[12.5px] leading-4.5">
    <template v-if="part.type === 'project-created'">
      <p v-if="!project" class="text-(--text-3)">This project was deleted.</p>
      <template v-else>
        <div class="flex items-center gap-2">
          <TablerIcon :name="project.icon" class="size-4 text-(--icon)" />
          <span class="font-medium text-(--strong)">{{ project.name }}</span>
          <UBadge label="Created" variant="soft" />
        </div>
        <p class="text-(--text-2)">{{ names(project.agentIds) }} · {{ count(project.connectorIds.length, 'connector') }}</p>
        <p class="text-(--text-3)">
          Folder made at ~/tippi. {{ project.folders.length ? `${count(project.folders.length, 'folder')} added.` : 'No folders added yet.' }}
        </p>
        <div class="mt-1 flex gap-1.5">
          <UButton label="Change picks" color="neutral" variant="soft" size="xs" :to="`/projects/${project.id}?tab=agents`" />
          <UButton label="Open project" color="neutral" variant="soft" size="xs" :to="`/projects/${project.id}`" />
        </div>
      </template>
    </template>

    <template v-else-if="part.type === 'projects'">
      <table class="w-full text-left">
        <thead class="text-[11.5px] text-(--text-3)">
          <tr>
            <th class="py-1 font-medium">Project</th>
            <th class="py-1 font-medium">Chats</th>
            <th class="py-1 font-medium">Jobs</th>
            <th class="py-1 font-medium">Agents</th>
            <th class="py-1 font-medium">Last active</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-(--border)">
          <tr v-for="each in open" :key="each.id">
            <td class="py-1.5">
              <NuxtLink :to="`/projects/${each.id}`" class="flex items-center gap-1.5 font-medium text-(--strong)">
                <TablerIcon :name="each.icon" class="size-3.5 text-(--icon)" />{{ each.name }}
              </NuxtLink>
            </td>
            <td class="py-1.5 text-(--text-2)">{{ each.chats }}</td>
            <td class="py-1.5 text-(--text-2)">{{ each.jobs }}</td>
            <td class="py-1.5 text-(--text-2)">{{ names(each.agentIds) }}</td>
            <td class="py-1.5 text-(--text-2)">{{ ago(each.activeAt, now) }}</td>
          </tr>
        </tbody>
      </table>
      <p v-if="archived" class="text-(--text-3)">{{ count(archived, 'archived project') }} {{ archived === 1 ? 'is' : 'are' }} hidden.</p>
    </template>

    <template v-else-if="part.type === 'instructions'">
      <div class="flex items-center gap-2">
        <UIcon name="i-tabler-file-text" class="size-4 text-(--icon)" />
        <span class="font-medium text-(--strong)">{{ project?.name ?? 'Project' }}</span>
        <span class="text-(--text-2)">Instructions updated</span>
      </div>
      <p v-if="summary" class="text-(--text-3)">{{ summary }}</p>
      <ul class="flex flex-col gap-0.5 font-mono text-[11.5px]">
        <li v-for="(line, index) in changes?.added" :key="`a${index}`" class="text-(--add)">+ {{ line }}</li>
        <li v-for="(line, index) in changes?.removed" :key="`r${index}`" class="text-(--del)">− {{ line }}</li>
      </ul>
      <div class="mt-1 flex gap-1.5">
        <UButton v-if="undoable" label="Undo" icon="i-tabler-arrow-back-up" color="neutral" variant="soft" size="xs" @click="undo" />
        <UButton v-if="project" label="Open instructions" color="neutral" variant="soft" size="xs" :to="`/projects/${project.id}`" />
      </div>
    </template>

    <template v-else>
      <div class="flex items-center gap-2">
        <UIcon name="i-tabler-folder-share" class="size-4 text-(--icon)" />
        <span class="text-(--text-2)">Moved to</span>
        <span class="font-medium text-(--strong)">{{ find(part.to)?.name ?? 'another project' }}</span>
        <span class="text-(--text-3)">From {{ find(part.from)?.name ?? 'a deleted project' }}</span>
      </div>
      <p class="text-(--text-2)">This chat and its files</p>
      <p class="text-(--text-3)">
        What agents learned here{{ part.jobsStayed ? ` and ${count(part.jobsStayed, 'scheduled job')}` : '' }} stayed in
        {{ find(part.from)?.name ?? 'the old project' }}.
      </p>
    </template>
  </section>
</template>
