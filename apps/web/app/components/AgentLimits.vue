<script setup lang="ts">
import type { Agent, AgentUsage, Budget, MonthlyLimit } from '@dotkin/protocol';

const props = defineProps<{ agent: Agent; usage?: AgentUsage }>();
const emit = defineEmits<{ change: [budget: Budget, monthlyLimit: MonthlyLimit] }>();

/** Form values in the units people think in; empty means no limit. */
const form = reactive({
  taskTokens: '',
  taskDollars: '',
  taskMinutes: '',
  monthTokens: '',
  monthDollars: '',
});

const text = (value: number | undefined, scale = 1) =>
  value === undefined ? '' : String(value / scale);

watch(
  () => [props.agent.budget, props.agent.monthlyLimit] as const,
  ([budget, monthly]) => {
    form.taskTokens = text(budget.tokens);
    form.taskDollars = text(budget.costMicros, 1_000_000);
    form.taskMinutes = text(budget.timeMs, 60_000);
    form.monthTokens = text(monthly.tokens);
    form.monthDollars = text(monthly.costMicros, 1_000_000);
  },
  { immediate: true },
);

function amount(value: string | number, scale: number): number | undefined {
  const number = Number(value);
  return String(value).trim() === '' || !Number.isFinite(number) || number <= 0
    ? undefined
    : Math.round(number * scale);
}

function save() {
  emit(
    'change',
    {
      tokens: amount(form.taskTokens, 1),
      costMicros: amount(form.taskDollars, 1_000_000),
      timeMs: amount(form.taskMinutes, 60_000),
    },
    { tokens: amount(form.monthTokens, 1), costMicros: amount(form.monthDollars, 1_000_000) },
  );
}

const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
</script>

<template>
  <section class="flex flex-col gap-3">
    <div>
      <h2 class="font-medium">Budgets</h2>
      <p class="text-sm text-muted">
        Hard stops. When a limit is reached the agent stops and asks you. Leave a field empty for
        no limit.
      </p>
    </div>
    <p class="text-sm font-medium">Each task</p>
    <div class="grid gap-3 sm:grid-cols-3">
      <UFormField label="Tokens">
        <UInput v-model="form.taskTokens" type="number" min="0" class="w-full" />
      </UFormField>
      <UFormField label="Cost (USD)">
        <UInput v-model="form.taskDollars" type="number" min="0" step="0.01" class="w-full" />
      </UFormField>
      <UFormField label="Time (minutes)">
        <UInput v-model="form.taskMinutes" type="number" min="0" class="w-full" />
      </UFormField>
    </div>
    <p class="text-sm font-medium">Each month</p>
    <div class="grid gap-3 sm:grid-cols-3">
      <UFormField label="Tokens">
        <UInput v-model="form.monthTokens" type="number" min="0" class="w-full" />
      </UFormField>
      <UFormField label="Cost (USD)">
        <UInput v-model="form.monthDollars" type="number" min="0" step="0.01" class="w-full" />
      </UFormField>
      <p v-if="usage" class="self-end pb-2 text-sm text-muted">
        This month: {{ usage.thisMonth.tokens.toLocaleString() }} tokens,
        {{ dollars(usage.thisMonth.costMicros) }}
      </p>
    </div>
    <div>
      <UButton label="Save budgets" @click="save" />
    </div>
  </section>
</template>
