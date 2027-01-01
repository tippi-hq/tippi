<script setup lang="ts">
import type { Session } from '@tippi/protocol';

/** Move a chat and its files to another project. What agents learned and its jobs stay. */
const props = defineProps<{ session: Session }>();
const emit = defineEmits<{ close: [] }>();
const tippi = useTippi();
const { projects, find } = useProjects();
const { refresh: refreshSessions } = useSessions();
const { attempt } = useProjectActions();
const { activity } = useChatStatus();
const lastProject = useLastProject();
const jobs = ref(0);
const moving = ref(false);

const from = computed(() => find(props.session.projectId));
/** Goes away by itself, such as when the reply finishes. */
const reason = computed(() => whyNotMovable(from.value, activity.value[props.session.id]));
const targets = computed(() =>
  projects.value
    .filter((project) => project.archivedAt === null && project.id !== props.session.projectId)
    .map((project) => ({
      label: project.name,
      value: project.id,
      projectIcon: project.icon,
      disabled: !project.agentIds.includes(props.session.agentId),
    })),
);
const to = ref(targets.value.find((target) => !target.disabled)?.value);

async function move() {
  const target = to.value;
  if (!target || reason.value) return;
  moving.value = true;
  const moved = await attempt('Could not move the chat', async () => {
    await tippi.sessions.move(props.session.id, target);
    return true;
  });
  moving.value = false;
  if (!moved) return;
  lastProject.value = target;
  await refreshSessions();
  emit('close');
}

onMounted(() =>
  attempt('Could not read the chat’s jobs', async () => {
    jobs.value = (await tippi.scheduledJobs.list({ sessionId: props.session.id })).length;
  }),
);
</script>

<template>
  <UModal :open="true" :title="`Move “${session.title}”`" @update:open="(open: boolean) => open || emit('close')">
    <template #body>
      <form id="move-chat" class="flex flex-col gap-4 text-[12.5px]" @submit.prevent="move">
        <p
          v-if="reason"
          role="status"
          class="rounded-lg border border-(--border) bg-(--raised) px-3 py-2.5 text-(--text)"
        >
          {{ reason }}
        </p>
        <UFormField label="To project" help="Projects where this chat’s agent is switched off can’t take it.">
          <USelect v-model="to" :items="targets" placeholder="No other project" class="w-full">
            <template #leading="{ item, ui }">
              <TablerIcon v-if="item" :name="item.projectIcon" :class="ui.leadingIcon()" />
            </template>
            <template #item-leading="{ item, ui }">
              <TablerIcon :name="item.projectIcon" :class="ui.itemLeadingIcon()" />
            </template>
          </USelect>
        </UFormField>
        <div>
          <p class="mb-1.5 text-[12px] font-medium text-(--text-3)">Moves</p>
          <p class="text-(--text)">The chat and its files</p>
        </div>
        <div v-if="from">
          <p class="mb-1.5 text-[12px] font-medium text-(--text-3)">Stays in {{ from.name }}</p>
          <ul class="flex flex-col gap-1 text-(--text-2)">
            <li>What agents learned in this chat</li>
            <li v-if="jobs">{{ count(jobs, 'scheduled job') }}. {{ jobs === 1 ? 'It keeps' : 'They keep' }} running and {{ jobs === 1 ? 'posts' : 'post' }} to a new chat in {{ from.name }}.</li>
          </ul>
        </div>
      </form>
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" @click="emit('close')" />
      <UButton label="Move chat" type="submit" form="move-chat" :disabled="!to || !!reason" :loading="moving" />
    </template>
  </UModal>
</template>
