// Date keeps using the time zone it first saw, in the main process and in each
// worker separately. Chromium only refreshes its windows. Node asks V8 to detect
// the zone again whenever TZ changes, including when a missing TZ is removed.
export function detectTimeZone(env = process.env) {
  // A zone chosen for this app through TZ stays in place.
  const { TZ } = env;
  if (TZ === undefined) delete env.TZ;
  else env.TZ = TZ;
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

// Returns a check that calls back if the computer moved to another zone.
export function timeZoneWatcher(onChange: () => void, detect: () => string = detectTimeZone) {
  let last = detect();
  return () => {
    const next = detect();
    if (next === last) return;
    last = next;
    onChange();
  };
}
