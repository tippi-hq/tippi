let hasOpened = false;

/** A phone opens on its chats. On a computer they are in the sidebar, beside a new chat. */
export default defineNuxtRouteMiddleware((to) => {
  const isFirst = !hasOpened;
  hasOpened = true;
  if (onPhone && isFirst && to.path === '/') return navigateTo('/chats', { replace: true });
});
