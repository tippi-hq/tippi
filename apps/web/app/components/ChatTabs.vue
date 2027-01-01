<script setup lang="ts">
/**
 * Open chats and project pages as tabs along the top of the main area, with each chat's status.
 * When they don't all fit, those not visited for longest collapse to their icons (TP-350).
 */
const props = defineProps<{ current?: string }>();

/** The gap between tabs, and the width of a collapsed one and of the New chat button after them. */
const GAP = 2;
const SQUARE = 26;

const route = useRoute();
const { sessions } = useSessions();
const { find } = useProjects();
const { tabs, visitedAt, close } = useChatTabs();
const { activity } = useChatStatus();

const items = computed(() =>
  tabs.value.map((id) => {
    const projectId = tabProject(id);
    const project = find(projectId);
    const session = projectId ? undefined : sessions.value.find((each) => each.id === id);
    const archived = Boolean(session?.archivedAt);
    return {
      id,
      projectIcon: project?.icon,
      title: projectId ? (project?.name ?? 'Project') : (session?.title ?? 'Chat'),
      activity: activity.value[id],
      archived,
      unread: !archived && session !== undefined && showsUnread(session, route.path),
      to: tabPath(id),
      selected: id === props.current,
      visitedAt: visitedAt(id),
    };
  }),
);

const bar = useTemplateRef('bar');
const list = useTemplateRef('list');
const collapsed = ref(new Set<string>());
/** The collapsed tab whose title shows in a tooltip. */
const hinted = ref<string>();
/** The user scrolled the tabs: they stay there until a chat is opened. */
let browsing = false;
let fits = 0;

/** Measures the tabs in full, then collapses what doesn't fit, all before the window is drawn. */
async function fit() {
  const pass = ++fits;
  collapsed.value = new Set();
  await nextTick();
  // A later one took over: measuring now could be of tabs it has collapsed.
  if (pass !== fits || !bar.value || !list.value) return;
  // Not getBoundingClientRect: in a browser it counts the text size's zoom, and clientWidth doesn't.
  const widths = Array.from(list.value.children, (tab) => (tab instanceof HTMLElement ? tab.offsetWidth + GAP : 0));
  collapsed.value = tabsToCollapse(
    items.value.map((tab, index) => ({ ...tab, width: widths[index] ?? 0 })),
    bar.value.clientWidth - SQUARE,
    SQUARE + GAP,
  );
  if (hinted.value && !collapsed.value.has(hinted.value)) hinted.value = undefined;
  await nextTick();
  if (pass === fits) showCurrent();
}

/** Not the tooltip's own `disabled`: that leaves it open when its tab is shown in full under the pointer. */
function hint(id: string, open: boolean) {
  if (open && collapsed.value.has(id)) hinted.value = id;
  else if (hinted.value === id) hinted.value = undefined;
}

function showCurrent() {
  if (browsing) return;
  const selected = list.value?.querySelector('[aria-current]');
  selected?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// By what they show: the chats themselves change far more often.
watch(() => JSON.stringify(items.value), fit, { flush: 'post' });
// It reports the first size too, as the bar appears.
const resized = new ResizeObserver(fit);
onMounted(() => bar.value && resized.observe(bar.value));
// Titles measured before their font arrived were another width.
document.fonts.addEventListener('loadingdone', fit);
// Also runs for a click on the chat already open, which changes nothing else.
const stopFollowing = useRouter().afterEach(() => {
  browsing = false;
  nextTick(showCurrent);
});
onUnmounted(() => {
  stopFollowing();
  resized.disconnect();
  document.fonts.removeEventListener('loadingdone', fit);
});

/** With no scroll bar to drag, a mouse's wheel scrolls the tabs sideways. */
function scrollSideways(event: WheelEvent) {
  if (!list.value || list.value.scrollWidth <= list.value.clientWidth) return;
  browsing = true;
  if (!event.deltaX) list.value.scrollLeft += event.deltaY;
}
</script>

<template>
  <nav ref="bar" aria-label="Open chats and projects" class="flex min-w-0 flex-1 items-center gap-0.5">
    <div ref="list" class="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" @wheel.passive="scrollSideways">
      <div
        v-for="tab in items"
        :key="tab.id"
        class="relative flex h-6.5 shrink-0 items-center rounded-md text-[12.5px]"
        :class="[
          tab.selected ? 'bg-(--selected) text-(--strong)' : 'text-(--text-2)',
          collapsed.has(tab.id) ? 'w-6.5 justify-center bg-(--hover)' : 'max-w-52.5 gap-1.5 ps-2 pe-0.5',
        ]"
      >
        <TablerIcon v-if="tab.projectIcon" :name="tab.projectIcon" class="size-3.5 text-(--icon)" />
        <ChatActivityIcon
          v-else
          :activity="tab.activity"
          :unread="tab.unread"
          :archived="tab.archived"
          :alone="collapsed.has(tab.id)"
        />
        <UTooltip :text="tab.title" :open="hinted === tab.id" :delay-duration="200" disable-hoverable-content @update:open="hint(tab.id, $event)">
          <NuxtLink
            :to="tab.to"
            :title="collapsed.has(tab.id) ? undefined : tab.title"
            :aria-label="collapsed.has(tab.id) ? tab.title : undefined"
            :aria-current="tab.selected ? 'page' : undefined"
            :class="collapsed.has(tab.id) ? 'absolute inset-0 rounded-md focus-visible:-outline-offset-2' : 'truncate'"
          >{{ collapsed.has(tab.id) ? '' : tab.title }}</NuxtLink>
        </UTooltip>
        <UButton
          v-if="!collapsed.has(tab.id)"
          icon="i-tabler-x"
          color="neutral"
          variant="ghost"
          square
          :aria-label="`Close ${tab.title}`"
          class="size-5 text-(--text-3)"
          :ui="{ leadingIcon: 'size-3' }"
          @click="close(tab.id, current)"
        />
      </div>
    </div>
    <UButton icon="i-tabler-plus" color="neutral" variant="ghost" square to="/" aria-label="New chat" class="size-6.5 shrink-0" :ui="{ leadingIcon: 'size-3.5' }" />
  </nav>
</template>
