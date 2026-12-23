import { useState } from 'react';
import { ReceiptText } from 'lucide-react';
import type { BilledPeriod, ProjectSummary } from '../billing-report';
import { dateKey, type Money } from '../billing';
import type { Entry, Project } from '../model';
import { moneyList } from './Billing';
import { Dialog } from './Dialogs';
import { dateFormatter, dateLabel, span, style, Tile, type UI } from './shared';

// What marking one project as billed would save, and what stands in its way.
export type BillableWork = {
  project: Project;
  periods: BilledPeriod[];
  open: { count: number; billable: number; earnings: Money };
  unpriced: boolean;
  running: boolean;
  reviews: number;
};
export function billableWork(
  item: ProjectSummary & { project: Project },
  entries: Entry[],
  { from, until }: { from: number; until: number },
  now: number,
): BillableWork {
  const { project, billed, billable, earnings, rates } = item;
  return {
    project,
    periods: billed?.periods ?? [],
    open: billed?.open ?? { count: rates.length, billable, earnings },
    unpriced: item.unpriced > 0,
    running: entries.some(
      (e) => e.end === null && e.projectId === project.id && e.start < until && now > from,
    ),
    reviews: item.overages.filter((row) => row.status === 'pending').length,
  };
}

const day = dateFormatter({ month: 'short', day: 'numeric', year: 'numeric' });
export function dateRange(start: string, end: string) {
  const [from, to] = [start, end].map((date) => Date.parse(date + 'T00:00'));
  return start === end ? day(from) : day(from) + ' – ' + day(to);
}

function openTotals({ billable, earnings }: BillableWork['open'], showMoney: boolean) {
  return (
    span(billable) +
    ' billable' +
    (showMoney && Object.keys(earnings).length ? ' · ' + moneyList(earnings) : '')
  );
}

// Describe a difference without revealing hidden amounts.
export function describeChange(change: NonNullable<BilledPeriod['change']>, showMoney: boolean) {
  // Keep the sign on the same line as its amount.
  const sign = (n: number) => (n < 0 ? '−' : '+') + '\u2060';
  const parts = [];
  if (change.tracked) parts.push(sign(change.tracked) + span(Math.abs(change.tracked)) + ' tracked');
  if (change.billable) parts.push(sign(change.billable) + span(Math.abs(change.billable)) + ' billable');
  if (showMoney)
    for (const [currency, amount] of Object.entries(change.earnings))
      parts.push(sign(amount) + moneyList({ [currency]: Math.abs(amount) }));
  if (parts.length) return 'Billing it again would change it by ' + parts.join(' · ') + '.';
  return Object.keys(change.earnings).length
    ? 'Billing it again would change the hidden amount.'
    : 'The totals are still the same.';
}

export function BilledStatus({
  work,
  showMoney,
  mark,
}: {
  work: BillableWork[];
  showMoney: boolean;
  mark: () => void;
}) {
  const open = work.filter((item) => item.open.count > 0);
  const marked = work.some((item) => item.periods.length > 0);
  if (!open.length && !marked) return null;
  const earnings: Money = {};
  let billable = 0;
  for (const item of open) {
    billable += item.open.billable;
    for (const [code, amount] of Object.entries(item.open.earnings))
      earnings[code] = (earnings[code] ?? 0) + amount;
  }
  // The totals above already show the amounts until part of them is billed.
  return (
    <div className="spread billed-status" tabIndex={-1}>
      <p>
        <ReceiptText aria-hidden />
        <strong>{!open.length ? 'Billed' : marked ? 'Partly billed' : 'Not billed yet'}</strong>
        <span>
          {open.length
            ? openTotals({ count: open.length, billable, earnings }, showMoney && marked) +
              (marked ? ' left' : '')
            : 'All finished billable work in this period is marked as billed.'}
        </span>
      </p>
      {open.length > 0 && (
        <button className="outline" onClick={mark}>
          Mark as billed
        </button>
      )}
    </div>
  );
}

export function BilledDetails({
  work,
  showMoney,
  mark,
  unmark,
}: {
  work: BillableWork;
  showMoney: boolean;
  mark: () => void;
  unmark: (period: BilledPeriod) => void;
}) {
  const { project, periods, open } = work;
  if (!periods.length && !open.count) return null;
  return (
    <div className="billed-details">
      {periods.map((period) => {
        const range = dateRange(period.start, period.end);
        return (
          <div className="spread" key={period.id}>
            <div className="stack">
              <strong>Billed · {range}</strong>
              <small>Marked {dateLabel(period.created, true)}</small>
              {period.change && (
                <p className="billed-change">
                  Entries changed after this was marked as billed. {describeChange(period.change, showMoney)}
                </p>
              )}
            </div>
            <button
              className="tlink"
              aria-label={'Unmark ' + project.name + ', ' + range}
              onClick={() => unmark(period)}
            >
              Unmark
            </button>
          </div>
        );
      })}
      {open.count > 0 && (
        <div className="spread">
          <small>
            {periods.length ? 'Left to bill' : 'Not billed yet'} · {openTotals(open, showMoney)}
          </small>
          <button className="outline" aria-label={'Mark as billed, ' + project.name} onClick={mark}>
            Mark as billed
          </button>
        </div>
      )}
    </div>
  );
}

function blocker({ running, reviews }: BillableWork) {
  return [
    running && 'Stop its timer first',
    reviews > 0 && 'Review ' + (reviews === 1 ? '1 overage' : reviews + ' overages') + ' first',
  ]
    .filter(Boolean)
    .join(' · ');
}

export function MarkBilled({
  ui,
  work,
  from,
  to,
  showMoney,
  close,
  submit,
}: {
  ui: UI;
  work: BillableWork[];
  from: number;
  to: number;
  showMoney: boolean;
  close: () => void;
  submit: (ids: number[], dates: { from: string; to: string }) => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  const dates = { from: dateKey(from), to: dateKey(to) };
  const open = work.filter((item) => item.open.count > 0);
  const ready = open.filter((item) => !blocker(item));
  const blocked = open.filter(blocker);
  const row = (item: BillableWork, detail: string) => (
    <li key={item.project.id} className="project" style={style(item.project.color)}>
      <Tile p={item.project} />
      <span className="stack">
        <strong>{item.project.name}</strong>
        <small>{detail}</small>
      </span>
    </li>
  );
  return (
    <Dialog title="Mark as billed" close={close}>
      <div className="billed-dialog">
        <p>
          <strong>{dateRange(dates.from, dates.to)}</strong>
        </p>
        {ready.length > 0 && (
          <ul aria-label="Will be marked as billed">
            {ready.map((item) => row(item, openTotals(item.open, showMoney)))}
          </ul>
        )}
        {blocked.length > 0 && (
          <>
            <h3>{ready.length ? 'Left out' : 'Not ready to bill'}</h3>
            <ul aria-label="Left out">{blocked.map((item) => row(item, blocker(item)))}</ul>
          </>
        )}
        {ready.length > 0 && (
          <div className="stack">
            <small>
              Saves these charges as they are now. Later changes to entries, rates, rounding or reviews won’t
              change them. You can unmark them from the project’s details.
            </small>
            {showMoney && ready.some((item) => item.unpriced) && (
              <small>Some hours have no rate and are saved without an amount.</small>
            )}
            {to === ui.today && <small>Time you track later today stays unbilled.</small>}
          </div>
        )}
      </div>
      <div className="right">
        <button className="ghost" data-initial onClick={close}>
          {ready.length ? 'Cancel' : 'Close'}
        </button>
        {ready.length > 0 && (
          <button
            className="primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await submit(
                ready.map((item) => item.project.id),
                dates,
              );
              close();
            }}
          >
            {ready.length === 1 ? 'Mark as billed' : 'Mark ' + ready.length + ' projects as billed'}
          </button>
        )}
      </div>
    </Dialog>
  );
}

export function UnmarkBilled({
  project,
  period,
  showMoney,
  close,
  submit,
}: {
  project: Project;
  period: BilledPeriod;
  showMoney: boolean;
  close: () => void;
  submit: () => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title="Unmark as billed?" close={close}>
      <p className="dialogcopy">
        {project.name} · {dateRange(period.start, period.end)}
      </p>
      <p className="dialogcopy">
        The saved charges for all of these dates are removed. They are calculated again from your current
        entries, rates, rounding and reviews.
        {period.change && ' ' + describeChange(period.change, showMoney)}
      </p>
      <div className="right">
        <button className="ghost" data-initial onClick={close}>
          Cancel
        </button>
        <button
          className="primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await submit();
            close();
          }}
        >
          Unmark
        </button>
      </div>
    </Dialog>
  );
}
