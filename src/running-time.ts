import type { Entry } from './model';

type Anchor = { start: number; wall: number; mark: number };
type Running = Pick<Entry, 'id' | 'start' | 'end'>;

// Ordinary clock synchronization moves the time by a few seconds, and two
// clocks drift apart a little over a long timer. Neither is worth mentioning.
const material = (elapsed: number) => 5000 + elapsed / 1000;

export type Settled =
  // The clock ran normally.
  | { kind: 'normal' }
  // The timer was watched from its start, so this duration is known.
  | { kind: 'counted'; elapsed: number; notable: boolean }
  // The clock moved back by about this much during a timer from an earlier
  // session. Nothing here can tell which reading of the clock was right.
  | { kind: 'uncertain'; lost: number };

// Detects a system clock that was set back while a timer ran. The steady clock
// only counts forward and ignores changes to the date and time. It may or may
// not advance while the computer sleeps, so it can only prove that at least
// this much time passed. Never use it to shorten an entry.
export class RunningTime {
  private anchors = new Map<number, Anchor>();
  private stopped = new Map<number, Anchor>();
  constructor(private steady: () => number) {}

  // Call for open entries as soon as they are known, and again after changes.
  observe(entries: Iterable<Running>, now: number) {
    for (const { id, start, end } of entries) {
      const anchor = this.anchors.get(id);
      if (end !== null) {
        if (anchor) this.stopped.set(id, anchor);
        this.anchors.delete(id);
      } else if (anchor?.start !== start) this.anchors.set(id, { start, wall: now, mark: this.steady() });
    }
  }

  // The user took back a stop, so the timer counts as if it never stopped.
  // Keep what was known about a clock change before the stop.
  resume(entries: Iterable<Running>, now: number) {
    for (const { id, start, end } of entries) {
      const anchor = this.stopped.get(id);
      if (end === null && anchor?.start === start) this.anchors.set(id, anchor);
    }
    this.observe(entries, now);
  }

  settle({ id, start }: Running, now: number): Settled {
    const shown = now - start;
    const anchor = this.anchors.get(id);
    if (anchor?.start === start) {
      const watched = Math.max(0, Math.round(this.steady() - anchor.mark));
      if (anchor.wall === start) {
        const notable = watched - shown > material(watched);
        return shown < 0 || notable ? { kind: 'counted', elapsed: watched, notable } : { kind: 'normal' };
      }
      const lost = anchor.wall - start + watched - shown;
      if (lost > material(watched)) return { kind: 'uncertain', lost };
    }
    return shown < 0 ? { kind: 'uncertain', lost: -shown } : { kind: 'normal' };
  }
}
