<script setup lang="ts">
import type { Goal } from '@dotkin/protocol';

const props = defineProps<{ agentId: string }>();
const dotkin = useDotkin();
const toast = useToast();

const goals = ref<Goal[]>([]);
const newGoal = ref('');

async function load() {
  goals.value = await dotkin.goals.list(props.agentId);
}

async function act(action: () => Promise<unknown>) {
  try {
    await action();
    await load();
  } catch (error) {
    toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
  }
}

async function add() {
  const text = newGoal.value.trim();
  if (!text) return;
  await act(() => dotkin.goals.add(props.agentId, { text }));
  newGoal.value = '';
}

async function discover() {
  try {
    await dotkin.discover(props.agentId);
    toast.add({
      title: 'Exploring your data',
      description: 'The discovery report will be in your inbox.',
      color: 'success',
    });
  } catch (error) {
    toast.add({ title: 'Could not start it', description: errorMessage(error), color: 'error' });
  }
}

useEngineEvents((event) => {
  if (event.type === 'inbox' && event.item.kind === 'goal' && event.item.agentId === props.agentId) {
    void load();
  }
});
watch(() => props.agentId, load);
onMounted(load);
</script>

<template>
  <section class="flex flex-col gap-3">
    <div class="flex items-start justify-between gap-2">
      <div>
        <h2 class="font-medium">Standing goals</h2>
        <p class="text-sm text-muted">
          What the agent keeps watching for. It checks regularly and raises only what is relevant,
          actionable, timely and new.
        </p>
      </div>
      <UButton
        label="Discovery report"
        icon="i-lucide-telescope"
        color="neutral"
        variant="outline"
        @click="discover"
      />
    </div>

    <ul class="flex flex-col gap-2">
      <li v-for="goal in goals" :key="goal.id" class="flex items-center gap-2">
        <UIcon
          :name="goal.status === 'active' ? 'i-lucide-target' : 'i-lucide-circle-dashed'"
          class="size-4 shrink-0"
          :class="goal.status === 'active' ? 'text-primary' : 'text-muted'"
        />
        <span class="min-w-0 flex-1">{{ goal.text }}</span>
        <template v-if="goal.status === 'proposed'">
          <UButton
            label="Confirm"
            size="xs"
            @click="act(() => dotkin.goals.update(goal.id, { status: 'active' }))"
          />
          <UButton
            label="Turn down"
            size="xs"
            color="neutral"
            variant="ghost"
            @click="act(() => dotkin.goals.update(goal.id, { status: 'retired' }))"
          />
        </template>
        <UButton
          v-else
          icon="i-lucide-x"
          size="xs"
          color="neutral"
          variant="ghost"
          :aria-label="`Retire goal: ${goal.text}`"
          @click="act(() => dotkin.goals.update(goal.id, { status: 'retired' }))"
        />
      </li>
    </ul>
    <p v-if="goals.length === 0" class="text-sm text-muted">
      No goals yet. The agent proposes some as it learns the job, or add one.
    </p>

    <form class="flex gap-2" @submit.prevent="add">
      <UInput
        v-model="newGoal"
        placeholder="e.g. No invoice is overdue for more than 7 days"
        aria-label="New standing goal"
        class="flex-1"
      />
      <UButton type="submit" label="Add goal" color="neutral" variant="outline" />
    </form>
  </section>
</template>
