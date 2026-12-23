type PowerEvent = 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen';
// Idle and active come from polling the time since the last input.
export type AwayEvent = PowerEvent | 'idle' | 'active';

// A locked computer can wake repeatedly without the user returning. Idle time,
// sleep and a locked screen can overlap, so they share one start and one prompt.
export function awayHandler(
  review: (since: number, until: number) => Promise<void>,
  clock = Date.now,
  threshold = () => 30 * 60000,
) {
  let locked = false;
  let suspended = false;
  let idle = false;
  let reviewing = false;
  let since: number | undefined;
  let returned = -Infinity;
  // Polling notices an idle user after they left, so it passes the earlier time.
  const handle = async (event: AwayEvent, at = clock()) => {
    if (event === 'lock-screen' || event === 'unlock-screen') locked = event === 'lock-screen';
    else if (event === 'suspend' || event === 'resume') suspended = event === 'suspend';
    // Unlocking or waking counts as a return, even before the next poll.
    idle = event === 'idle';

    if (locked || suspended || idle) {
      // Never ask twice about the same time, unless the clock was set back since.
      since ??= returned <= clock() ? Math.max(at, returned) : at;
      return;
    }
    const from = since;
    since = undefined;
    if (from === undefined) return;
    returned = at;
    if (reviewing || at - from < threshold()) return;
    reviewing = true;
    try {
      await review(from, at);
    } finally {
      reviewing = false;
    }
  };
  return Object.assign(handle, { away: () => locked || suspended || idle });
}
