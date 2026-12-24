/** Styles can tell a phone app by this, as the Mac app marks its own page. */
export default defineNuxtPlugin(() => {
  if (onPhone) document.documentElement.dataset.shell = 'phone';
});
