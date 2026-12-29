<script setup lang="ts">
import type { RegistryConnector, RegistryList, Toolkit } from '@tippi/protocol';

/** Apps to connect: ready-made MCP servers from the tippi Registry, and Composio's apps. */
const props = defineProps<{
  registry: RegistryList;
  toolkits: Toolkit[];
  connectedKeys: ReadonlySet<string>;
  search: string;
  busy: boolean;
}>();
const emit = defineEmits<{ connectServer: [RegistryConnector]; connectApp: [Toolkit] }>();

/** The select can't hold an empty value. */
const EVERY = 'all';
const category = ref(EVERY);
const categories = computed(() => [
  { label: 'All categories', value: EVERY },
  ...props.registry.categories.map(({ id, name }) => ({ label: name, value: id })),
]);
const folded = ref(false);
const browseAll = ref(false);

const term = computed(() => props.search.trim().toLowerCase());
const offers = computed(() =>
  appOffers(props.registry, props.toolkits, {
    term: term.value,
    category: category.value === EVERY ? undefined : category.value,
    connectedKeys: props.connectedKeys,
  }),
);
const isFiltered = computed(() => term.value !== '' || category.value !== EVERY);
const first = computed(() => firstOffers(offers.value));
const shown = computed(() => (browseAll.value || isFiltered.value ? offers.value : first.value));

const connect = (offer: AppOffer) =>
  offer.via === 'MCP' ? emit('connectServer', offer.connector) : emit('connectApp', offer.toolkit);
</script>

<template>
  <section aria-labelledby="add-heading">
    <GroupHeader title="Add an app" heading-id="add-heading" :folded="folded" @update:folded="folded = !folded">
      <button
        v-if="shown.length < offers.length"
        type="button"
        class="text-[12px] text-(--text-2) underline underline-offset-2 hover:text-(--text) hover:shadow-none active:scale-100"
        @click="browseAll = true"
      >
        Browse all
      </button>
    </GroupHeader>
    <template v-if="!folded">
      <USelect
        v-if="registry.categories.length"
        v-model="category"
        :items="categories"
        size="sm"
        aria-label="Category"
        class="mt-1.5 w-60 max-md:w-full"
      />
      <p v-if="offers.length === 0" class="mt-3 px-2.5 text-[12.5px] text-(--text-3)">
        {{ isFiltered ? 'No apps match.' : 'Every app here is connected.' }}
      </p>
      <div v-else class="mt-1.5 grid grid-cols-2 gap-2 max-md:grid-cols-1">
        <div
          v-for="offer in shown"
          :key="offer.key"
          class="flex min-w-0 items-center gap-3 rounded-lg border border-(--border) px-3 py-2.5"
        >
          <span class="flex size-7.5 shrink-0 items-center justify-center rounded-md border border-(--border) bg-(--raised)">
            <BrandLogo :brand="offer.brand" :name="offer.name" class="size-4.5 rounded-sm text-[10.5px]" />
          </span>
          <span class="flex min-w-0 flex-1 flex-col gap-px">
            <span class="truncate text-[13px] font-medium text-(--strong)">{{ offer.name }}</span>
            <span class="truncate text-[12px] text-(--text-3)" :title="offer.description">via {{ offer.via }} · {{ offer.description }}</span>
          </span>
          <UButton
            label="Connect"
            color="neutral"
            variant="soft"
            size="xs"
            :aria-label="`Connect ${offer.name} via ${offer.via}`"
            :disabled="busy"
            @click="connect(offer)"
          />
        </div>
      </div>
    </template>
  </section>
</template>
