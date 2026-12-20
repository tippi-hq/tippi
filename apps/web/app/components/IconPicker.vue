<script setup lang="ts">
/** Every Tabler icon, with a search on their names. Picking one emits its name. */
const emit = defineEmits<{ pick: [name: string] }>();

/** Thousands of icons at once would stall the popover, so more are drawn as the list scrolls. */
const PAGE = 180;
const { icons, failed } = useTablerIcons();
const query = ref('');
const limit = ref(PAGE);
const list = useTemplateRef('list');
const found = computed(() => findIcons(icons.value?.names ?? [], query.value));
const shown = computed(() => found.value.slice(0, limit.value));

watch(query, () => {
  limit.value = PAGE;
  list.value?.scrollTo({ top: 0 });
});
function more() {
  const el = list.value;
  if (el && el.scrollTop + el.clientHeight > el.scrollHeight - 120) limit.value += PAGE;
}
</script>

<template>
  <div class="flex w-76 flex-col">
    <div class="border-b border-(--border) p-2">
      <UInput v-model="query" icon="i-tabler-search" placeholder="Search icons" aria-label="Search icons" class="w-full" />
    </div>
    <div ref="list" class="h-72 overflow-y-auto p-2" @scroll.passive="more">
      <p v-if="failed" class="pt-6 text-center text-[12px] text-(--text-3)">The icons could not load.</p>
      <p v-else-if="icons && !found.length" class="pt-6 text-center text-[12px] text-(--text-3)">No icon called “{{ query.trim() }}”.</p>
      <div class="grid grid-cols-9 gap-px">
        <button
          v-for="name in shown"
          :key="name"
          type="button"
          :title="name"
          :aria-label="name"
          class="flex size-7.5 items-center justify-center rounded-md text-(--text-2) hover:bg-(--hover) hover:text-(--strong) hover:shadow-none focus-visible:bg-(--hover) focus-visible:outline-none active:scale-100"
          @click="emit('pick', name)"
        >
          <TablerIcon :name="name" class="size-4.5" />
        </button>
      </div>
    </div>
  </div>
</template>
