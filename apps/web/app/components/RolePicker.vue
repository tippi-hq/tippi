<script setup lang="ts">
import type { RoleCategory, RoleSummary } from '@tippi/protocol';

/** Every role, filtered by category or search. Picked roles carry the name the user gives them.
 *  `contained` scrolls the roles in a fixed box, so what follows the picker stays in view. */
const props = defineProps<{ roles: RoleSummary[]; contained?: boolean }>();
const picked = defineModel<string[]>('picked', { required: true });
/** Names the user gave picked roles; a picker that hands off to a form can leave this unbound. */
const names = defineModel<Record<string, string>>('names', { default: () => ({}) });

const CATEGORIES: { value: RoleCategory | 'all'; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'work', label: 'Work' },
  { value: 'engineering', label: 'Engineering' },
  { value: 'growth', label: 'Growth' },
  { value: 'operations', label: 'Operations' },
];
const category = ref<RoleCategory | 'all'>('all');
const query = ref('');

const shown = computed(() => {
  const words = query.value.trim().toLowerCase();
  return props.roles.filter(
    (role) =>
      (category.value === 'all' || role.category === category.value) &&
      `${role.name} ${role.summary}`.toLowerCase().includes(words),
  );
});

function toggle(role: RoleSummary) {
  if (picked.value.includes(role.id)) {
    picked.value = picked.value.filter((id) => id !== role.id);
    return;
  }
  picked.value = [...picked.value, role.id];
}

function rename(role: RoleSummary, name: string) {
  names.value = { ...names.value, [role.id]: name };
}
</script>

<template>
  <div class="flex flex-col gap-3">
    <div class="flex items-center gap-3 max-md:flex-col max-md:items-stretch">
      <div class="flex flex-1 gap-0.5 max-md:-mx-2.5">
        <button
          v-for="option in CATEGORIES"
          :key="option.value"
          type="button"
          :aria-pressed="category === option.value"
          class="h-6.5 rounded-md px-2.5 text-[12.5px] font-medium"
          :class="category === option.value ? 'bg-(--selected) text-(--strong)' : 'text-(--text-2)'"
          @click="category = option.value"
        >
          {{ option.label }}
        </button>
      </div>
      <label
        class="tp-field flex h-7 w-55 items-center gap-2 rounded-md max-md:w-full border border-(--border-input) bg-(--input) px-2"
      >
        <UIcon name="i-tabler-search" class="size-3.5 shrink-0 text-(--text-3)" />
        <span class="sr-only">Search roles</span>
        <input
          v-model="query"
          type="search"
          :placeholder="`Search ${roles.length} roles`"
          class="min-w-0 flex-1 bg-transparent p-0 text-[12.5px] text-(--text) outline-none"
        />
      </label>
    </div>
    <fieldset
      class="grid auto-rows-min grid-cols-4 gap-2 max-md:grid-cols-2"
      :class="{ 'h-89 overflow-y-auto pe-1': contained }"
    >
      <legend class="sr-only">Roles</legend>
      <RoleCard
        v-for="role in shown"
        :key="role.id"
        :name="names[role.id] ?? role.agentName"
        :role="role"
        :picked="picked.includes(role.id)"
        @toggle="toggle(role)"
        @update:name="(name) => rename(role, name)"
      />
      <p v-if="shown.length === 0" class="col-span-full my-6 text-center text-[12.5px] text-(--text-3)">
        No roles match. Try another search.
      </p>
    </fieldset>
  </div>
</template>
