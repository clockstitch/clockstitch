type PowerEvent = 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen';

// A locked computer can wake repeatedly without the user returning.
export function awayHandler(review: (since: number) => Promise<void>, clock = Date.now) {
  let locked = false;
  let suspended = false;
  let reviewing = false;
  let since: number | undefined;
  const handle = async (event: PowerEvent) => {
    if (event === 'lock-screen' || event === 'unlock-screen') locked = event === 'lock-screen';
    else suspended = event === 'suspend';

    if (locked || suspended) {
      since ??= clock();
      return;
    }
    const from = since;
    since = undefined;
    if (from === undefined || reviewing || clock() - from < 30 * 60000) return;
    reviewing = true;
    try {
      await review(from);
    } finally {
      reviewing = false;
    }
  };
  return Object.assign(handle, { away: () => locked || suspended });
}
