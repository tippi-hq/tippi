const MINUTE = 60_000;

/** The time, kept current to the minute, for how long ago something was. */
export function useNow() {
  const now = ref(Date.now());
  const clock = setInterval(() => {
    now.value = Date.now();
  }, MINUTE);
  onScopeDispose(() => clearInterval(clock));
  return now;
}
