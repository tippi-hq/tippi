/**
 * What every screen shows, for the life of the app's layout: read when it opens and after each
 * reconnect, and kept current by events.
 */
export function useAppData() {
  const route = useRoute();
  const toast = useToast();
  const connected = useEngineConnected();
  const { refresh: refreshAgents } = useAgents();
  const { sessions, refresh: refreshSessions, upsert, forget } = useSessions();
  const { refresh: refreshProjects, upsert: upsertProject, remove: removeProject } = useProjects();
  const { drop: dropTabs, close: closeTab, closeArchived } = useChatTabs();
  const { track, refresh: refreshStatus } = useChatStatus();
  const updates = useUpdates();
  const { setup: chromeSetup } = useChromeSetup();
  const { status: phones, refresh: refreshPhones } = usePhones();

  const failed = (title: string) => (error: unknown) =>
    toast.add({ title, description: errorMessage(error), color: 'error' });

  /** A deleted project's chats and tabs go with it; the page in view moves to a new chat. */
  async function projectDeleted(projectId: string) {
    removeProject(projectId);
    const gone = new Set(
      sessions.value
        .filter((session) => session.projectId === projectId)
        .map((session) => session.id),
    );
    dropTabs((tab) => gone.has(tab) || tabProject(tab) === projectId);
    if (onPhone) for (const id of gone) await dropWaiting(id);
    await refreshSessions();
    const id = String(route.params.id ?? '');
    if (
      route.path === `/projects/${projectId}` ||
      (route.path.startsWith('/chat/') && gone.has(id))
    ) {
      await navigateTo('/');
    }
  }

  const { load: loadPreferences, flush: flushPreferences } = usePreferences();
  if (onPhone) {
    useSavedChats();
    onMounted(useOutbox().start);
  }

  function refresh() {
    return Promise.all([
      refreshAgents(),
      refreshSessions(),
      refreshStatus(),
      refreshProjects(),
      updates.refresh(),
      // The engine tells a phone nothing about the pairings.
      onPhone || refreshPhones(),
      // Read before the app showed, on a phone perhaps from what it had saved.
      onPhone && loadPreferences().then(flushPreferences),
    ]);
  }

  watch(
    [sessions, () => pathTab(route.path)],
    ([all, current], [, previous]) => closeArchived(all, current, previous),
    { immediate: true },
  );

  useEngineEvents((event) => {
    if (event.type === 'session') upsert(event.session);
    if (event.type === 'session.deleted') {
      forget(event.sessionId);
      // Its tab closes; when it was the chat in view, its neighbour opens.
      closeTab(event.sessionId, pathTab(route.path)).catch(failed('Couldn’t close the chat'));
    }
    if (event.type === 'project') upsertProject(event.project);
    if (event.type === 'project.deleted') {
      projectDeleted(event.projectId).catch(failed('Could not update the sidebar'));
    }
    if (event.type === 'task') track(event.task);
    if (event.type === 'updates') updates.status.value = event.status;
    if (event.type === 'browser.setup') chromeSetup.value = event.setup;
    if (event.type === 'phones') phones.value = event.status;
  });
  // Events missed while disconnected are read again, never assumed.
  watch(connected, (isConnected) => isConnected && refresh());
  onMounted(refresh);
}
