import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, History } from 'lucide-react';
import { billingDate, defaultAt, rounded, termsAt } from '../billing';
import { calendarFor, systemZone, zoneName } from '../billing-calendar';
import type { AlertDelivery as Delivery, AlertPermission } from '../budget';
import { defaultThresholds, ThresholdPicker } from './ThresholdPicker';
import {
  billingChangeSchema,
  currencies,
  exact,
  initialTerms,
  roundingSchema,
  supportedCurrency,
  type BillingChange,
  type BillingTerms,
  type Budget,
  type Rounding,
} from '../billing-model';
import { durationMs, minute, splitDuration, type DurationFields } from '../duration';
import type { Project } from '../model';
import { api, type ProjectSection, type UI } from './shared';
import { Dialog, useUnsaved } from './Dialog';

const presets = [1, 5, 6, 10, 15, 30, 60];
const currencyOptions = currencies.map((code) => <option key={code}>{code}</option>);
const modeNames = { off: 'Off', nearest: 'Nearest', up: 'Round up', down: 'Round down' };
const sample = [5, 6, 15];
const sampleTotal = sample.reduce((sum, n) => sum + n, 0);
const validDate = (date: string) => date.length === 10 && date >= '1970-01-01';

function describe(rule: Rounding, compact = false) {
  if (rule.mode === 'off') return 'Off';
  const unit = compact ? 'min/' : 'min per ';
  return `${modeNames[rule.mode]} · ${rule.increment} ${unit}${rule.scope}`;
}

function EffectiveDate({
  date,
  history,
  onDate,
  reset,
  today,
}: {
  date: string;
  history: { effective: string }[];
  onDate: (value: string) => void;
  reset?: () => void;
  today: string;
}) {
  const dates = history
    .map((row) => row.effective)
    .sort()
    .reverse();
  const next = dates.findLast((d) => d > date);
  const current = dates.find((d) => d <= today);
  const version = dates.find((d) => d <= date);
  const [open, setOpen] = useState(false);
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const format = (day: string, full = false) =>
    new Date(day + 'T12:00').toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: full || day.slice(0, 4) !== today.slice(0, 4) ? 'numeric' : undefined,
    });
  const context = [
    version &&
      (version === current ? 'Current since ' : version > today ? 'Scheduled for ' : 'Saved ') +
        format(version),
    next && 'Next change ' + format(next),
  ]
    .filter(Boolean)
    .join(' · ');
  const resetButton = reset && (
    <button className="tlink" type="button" onClick={reset}>
      Reset edits
    </button>
  );
  return (
    <div className="billing-date stack">
      <div className="effective-control">
        <label>
          Apply changes from
          <input
            type="date"
            min="1970-01-01"
            max="9999-12-31"
            required
            value={date}
            onChange={(e) => {
              setOpen(false);
              onDate(e.target.value);
            }}
          />
        </label>
        {dates.length ? (
          <button
            type="button"
            ref={trigger}
            className="tlink"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen(!open)}
          >
            <History aria-hidden />
            {open ? 'Hide history' : 'View history'}
          </button>
        ) : (
          resetButton
        )}
      </div>
      {!!dates.length && (
        <div id={id} className="date-history" role="group" aria-label="Settings history" hidden={!open}>
          {open && (
            <>
              {reset && <small>Reset edits to load a saved version.</small>}
              {dates.map((d) => (
                <button
                  key={d}
                  type="button"
                  disabled={!!reset}
                  aria-pressed={d === date}
                  onClick={() => {
                    onDate(d);
                    setOpen(false);
                    trigger.current?.focus();
                  }}
                >
                  <time dateTime={d}>{format(d, true)}</time>
                  <small>{d > today ? 'Scheduled' : d === current ? 'Current' : 'Past'}</small>
                </button>
              ))}
            </>
          )}
        </div>
      )}
      {(context || !validDate(date)) && (
        <div className="spread">
          <small aria-live="polite">
            {!validDate(date) ? (
              'Choose a date from 1970 onward.'
            ) : (
              <>
                {context}
                {reset && dates.includes(date) && '. Saving replaces this date’s settings.'}
              </>
            )}
          </small>
          {!!dates.length && resetButton}
        </div>
      )}
    </div>
  );
}

type RuleDraft = {
  mode: Rounding['mode'] | 'inherit';
  scope: Rounding['scope'];
  custom: boolean;
  increment: string;
};

function draftRule(rule: Rounding | null, fallback = exact): RuleDraft {
  const { scope, increment } = rule ?? fallback;
  return {
    mode: rule?.mode ?? 'inherit',
    scope,
    custom: !presets.includes(increment),
    increment: String(increment),
  };
}

function ruleValue(draft: RuleDraft): Rounding | null {
  if (draft.mode === 'inherit') return null;
  if (draft.mode === 'off') return exact;
  return {
    mode: draft.mode,
    increment: /^\d+$/.test(draft.increment) ? Number(draft.increment) : NaN,
    scope: draft.scope,
  };
}

function RoundingFields({
  value,
  change,
  fallback,
}: {
  value: RuleDraft;
  change: (rule: RuleDraft) => void;
  fallback?: Rounding;
}) {
  const rule = ruleValue(value) ?? fallback ?? exact;
  const incrementError = useId();
  const custom = value.mode !== 'inherit' && value.mode !== 'off';
  const valid = roundingSchema.safeParse(rule).success;
  const entries = sample.map((n) => rounded(n * minute, rule) / minute);
  const active = rule.mode !== 'off' && rule.scope;
  return (
    <>
      <label>
        Rounding
        <select
          data-initial={!fallback || undefined}
          value={value.mode}
          title={value.mode === 'inherit' ? describe(rule) : undefined}
          onChange={(e) => change({ ...value, mode: e.target.value as RuleDraft['mode'] })}
        >
          {fallback && <option value="inherit">Default · {describe(fallback, true)}</option>}
          {Object.entries(modeNames).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {custom && (
        <div className="billing-pair">
          <label>
            Increment
            <select
              value={value.custom ? 'custom' : value.increment}
              onChange={(e) => {
                const chosen = e.target.value;
                change({
                  ...value,
                  custom: chosen === 'custom',
                  increment: chosen === 'custom' ? value.increment : chosen,
                });
              }}
            >
              {presets.map((n) => (
                <option key={n} value={n}>
                  {n} min
                </option>
              ))}
              <option value="custom">Custom</option>
            </select>
          </label>
          {value.custom && (
            <label>
              Custom minutes
              <input
                inputMode="numeric"
                maxLength={4}
                value={value.increment}
                aria-invalid={!valid}
                aria-describedby={!valid ? incrementError : undefined}
                onChange={(e) => change({ ...value, increment: e.target.value })}
              />
            </label>
          )}
          <label>
            Round each
            <select
              value={value.scope}
              onChange={(e) => change({ ...value, scope: e.target.value as Rounding['scope'] })}
            >
              <option value="day">Project day</option>
              <option value="entry">Time entry</option>
            </select>
          </label>
        </div>
      )}
      {!valid ? (
        <small id={incrementError} className="error" role="alert">
          Use 1 to 1,440 whole minutes.
        </small>
      ) : !active ? (
        <small>Billable time follows tracked time.</small>
      ) : (
        <div className="billing-preview" aria-live="polite">
          <small>
            Example · {sample.join(' + ')} min = {sampleTotal} min tracked
          </small>
          <div className="billing-pair">
            <div className={active === 'day' ? 'selected' : ''}>
              Per day <b>{rounded(sampleTotal * minute, rule) / minute} min</b>
            </div>
            <div className={active === 'entry' ? 'selected' : ''}>
              Per entry <b>{entries.reduce((sum, n) => sum + n, 0)} min</b>
            </div>
          </div>
          <small>
            {rule.scope === 'entry'
              ? 'Overnight entries bill once on the start date.'
              : 'Daily rounding excludes manual billable overrides.'}
          </small>
        </div>
      )}
    </>
  );
}

function DefaultRounding({ ui, close }: { ui: UI; close: () => void }) {
  const data = ui.state.billing;
  const today = billingDate(data, ui.now);
  const [date, setDate] = useState(today);
  const [draft, setDraft] = useState<RuleDraft>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const fields = draft ?? draftRule(defaultAt(data, date));
  const rounding = ruleValue(fields);
  const valid = !!draft && validDate(date) && roundingSchema.safeParse(rounding).success;
  const unsaved = useUnsaved(close, () => !!draft || date !== today);
  async function save() {
    if (!valid || !rounding || busy) return;
    setBusy(true);
    const ok = await ui.act({ kind: 'rounding', effective: date, rounding });
    if (ok) close();
    else {
      setBusy(false);
      setFailed(true);
    }
  }
  return (
    <Dialog title="Default rounding" close={unsaved.close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <small>Applies to billable projects using the default. Tracked time stays exact.</small>
        <EffectiveDate
          today={today}
          date={date}
          history={data?.defaults ?? []}
          onDate={setDate}
          reset={draft && (() => setDraft(undefined))}
        />
        <RoundingFields value={fields} change={setDraft} />
        {failed && (
          <p className="error" role="alert">
            Couldn’t save rounding. Try again.
          </p>
        )}
        <div className="toolbar">
          <div className="right">
            <button className="ghost" type="button" onClick={unsaved.close}>
              Cancel
            </button>
            <button className="primary" disabled={!valid || busy}>
              Save rounding
            </button>
          </div>
        </div>
      </form>
      {unsaved.confirm}
    </Dialog>
  );
}

// Etc/GMT+3 is three hours behind UTC. Show the sign people expect.
export const zoneLabel = (zone: string) =>
  zone
    .replace(/^Etc\/GMT([+-])(\d+)$/, (_, sign, hours) => 'UTC' + (sign === '+' ? '−' : '+') + hours)
    .replaceAll('_', ' ');

function BillingZone({ ui, zone, close }: { ui: UI; zone: string; close: () => void }) {
  const [selected, select] = useState(zone);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const system = systemZone();
  const zones = useMemo(
    () => [...new Set([...Intl.supportedValuesOf('timeZone'), system, zone])].sort(),
    [system, zone],
  );
  const unsaved = useUnsaved(close, () => selected !== zone);
  async function save() {
    setBusy(true);
    if (await ui.act({ kind: 'billingZone', zone: selected })) return close();
    setBusy(false);
    setFailed(true);
  }
  return (
    <Dialog title="Billing time zone" close={unsaved.close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label>
          Time zone
          <select data-initial value={selected} onChange={(e) => select(e.target.value)}>
            {zones.map((name) => (
              <option key={name} value={name}>
                {zoneLabel(name)}
              </option>
            ))}
          </select>
        </label>
        {selected !== system && (
          <button type="button" className="tlink" onClick={() => select(system)}>
            Use this computer’s time zone, {zoneLabel(system)}
          </button>
        )}
        <small>
          Unbilled work is recalculated when you save. Entries can move to another date, which can change
          daily rounding, budget totals and overage reviews. Work marked as billed keeps its charges.
        </small>
        {failed && (
          <p className="error" role="alert">
            Couldn’t save the time zone. Try again.
          </p>
        )}
        <div className="toolbar">
          <div className="right">
            <button className="ghost" type="button" onClick={unsaved.close}>
              Cancel
            </button>
            <button className="primary" disabled={selected === zone || busy}>
              Recalculate and save
            </button>
          </div>
        </div>
      </form>
      {unsaved.confirm}
    </Dialog>
  );
}

// The dates that billing and budgets use, whatever this computer is set to.
export function ZoneSetting({ ui }: { ui: UI }) {
  const [editing, setEditing] = useState(false);
  const zone = ui.state.billing?.zone;
  if (!zone) return null;
  const differs = calendarFor(zone).zoned || zoneName(zone) === undefined;
  return (
    <>
      <div className="setting">
        <div className="stack">
          <strong>Billing time zone</strong>
          <p>
            {zoneLabel(zone)}. Billing dates and budget periods stay the same when you travel.
            {differs && ' This computer uses ' + zoneLabel(systemZone()) + '.'}
          </p>
        </div>
        <button className="outline" aria-label="Change billing time zone" onClick={() => setEditing(true)}>
          Change <ChevronRight />
        </button>
      </div>
      {editing && <BillingZone ui={ui} zone={zone} close={() => setEditing(false)} />}
    </>
  );
}

export function BillingSettings({ ui }: { ui: UI }) {
  const [editing, setEditing] = useState(false);
  const data = ui.state.billing;
  return (
    <>
      <div className="setting">
        <div className="stack">
          <strong>Default rounding</strong>
          <p>
            {describe(defaultAt(data, billingDate(data, ui.now)))}. Billable projects can use their own rules.
          </p>
        </div>
        <button className="outline" aria-label="Edit default rounding" onClick={() => setEditing(true)}>
          Edit <ChevronRight />
        </button>
      </div>
      <div className="setting">
        <div className="stack">
          <strong>Hide financial amounts</strong>
          <p>When on, rates and earnings stay hidden and billing CSVs include hours only.</p>
        </div>
        <input
          type="checkbox"
          role="switch"
          className="toggle"
          aria-label="Hide financial amounts"
          checked={data?.hideAmounts ?? false}
          onChange={(e) => void ui.act({ kind: 'hideAmounts', value: e.target.checked })}
        />
      </div>
      <ZoneSetting ui={ui} />
      {editing && <DefaultRounding ui={ui} close={() => setEditing(false)} />}
    </>
  );
}

type BudgetDraft = Omit<Budget, 'minutes'> & DurationFields;
type ProjectDraft = {
  billable: boolean;
  currency: string;
  rate: string;
  rule: RuleDraft;
  budget: BudgetDraft;
  enabled: boolean;
};

function draftProject(saved: BillingTerms, fallback: Rounding): ProjectDraft {
  const { billable, currency, rate, rounding, budget } = saved;
  return {
    billable,
    currency,
    rate: rate?.toString() ?? '',
    rule: draftRule(rounding, fallback),
    enabled: !!budget,
    budget: budget
      ? { ...budget, ...splitDuration(budget.minutes * minute) }
      : {
          hours: '',
          minutes: '',
          period: 'month',
          basis: billable ? 'billable' : 'tracked',
          overage: 'review',
          thresholds: defaultThresholds,
          desktop: true,
        },
  };
}

// Keep a temporarily disabled cap intact if billing is turned back on before saving.
function availableBudget({ billable, budget }: ProjectDraft): BudgetDraft {
  if (billable || budget.basis === 'tracked') return budget;
  return { ...budget, basis: 'tracked', overage: budget.overage === 'cap' ? 'review' : budget.overage };
}

function budgetValue(draft: BudgetDraft): Budget {
  const { hours, minutes, start, end, thresholds, ...rest } = draft;
  return {
    ...rest,
    minutes: (durationMs({ hours, minutes }) ?? 0) / minute,
    ...(draft.period === 'custom' ? { start, end } : {}),
    thresholds: thresholds.toSorted((a, b) => a - b),
  };
}

function overageHint({ overage, basis }: BudgetDraft, billable: boolean) {
  if (overage === 'cap') return 'Stops billing at the limit. All tracked time is kept.';
  if (overage === 'warn')
    return billable ? 'Tracking and billing continue past the limit.' : 'Tracking continues past the limit.';
  if (basis === 'billable') return 'Holds only the excess until you decide whether to bill it.';
  return billable ? 'Flags extra time for review. Billing continues.' : 'Flags extra time for review.';
}

const alertMessages = {
  checking: 'Checking notification permission…',
  sending: 'Sending…',
  allowed: '',
  'first-use': 'Click Test alert so Windows can register Clockstitch and check notification settings.',
  disabled: 'Notifications are off for Clockstitch. Turn them on in system settings, then click Test alert.',
  quiet: 'Notification banners are off. Turn on banners for Clockstitch, then click Test alert.',
  unknown: 'Couldn’t check notification permission. Try a test alert or check system settings.',
  sent: 'Test alert sent. If it didn’t appear, check notification settings and Focus or Do Not Disturb.',
  unavailable: 'Desktop alert unavailable. Check your system notification settings.',
  unconfirmed: 'Delivery unconfirmed. Check your notifications and system settings.',
  manual: 'Open Notifications in system settings and allow notifications for Clockstitch.',
};

// Ask the system once when `check` is set, then let the user test delivery.
export function AlertDelivery({ check, inApp = false }: { check: boolean; inApp?: boolean }) {
  const [result, setResult] = useState<AlertPermission | Delivery | 'checking' | 'sending' | 'manual'>();
  const request = useRef(0);
  async function run(test: boolean) {
    const id = ++request.current;
    setResult(test ? 'sending' : 'checking');
    try {
      const status = await (test ? api.testBudgetAlert() : api.checkAlertPermission());
      if (request.current === id) setResult(status);
    } catch {
      if (request.current === id) setResult(test ? 'unavailable' : 'unknown');
    }
  }
  async function settings() {
    const id = ++request.current;
    const opened = await api.openNotificationSettings().catch(() => false);
    if (!opened && request.current === id) setResult('manual');
  }
  useEffect(() => {
    const requests = request;
    if (check) void run(false);
    return () => {
      requests.current++;
    };
  }, [check]);
  const busy = result === 'checking' || result === 'sending';
  const message = result && alertMessages[result];
  const fallback = inApp && (result === 'disabled' || result === 'unavailable');
  return (
    <>
      <button type="button" className="tlink" onClick={() => void run(true)} disabled={busy}>
        Test alert
      </button>
      {message && <small role="status">{message + (fallback ? ' In-app alerts still work.' : '')}</small>}
      {result && !busy && result !== 'allowed' && (
        <button type="button" className="tlink" onClick={() => void settings()}>
          Open notification settings
        </button>
      )}
    </>
  );
}

function DesktopAlerts({
  enabled,
  fresh,
  change,
}: {
  enabled: boolean;
  fresh: boolean;
  change: (enabled: boolean) => void;
}) {
  // Opening a saved budget stays quiet. Turning alerts on checks the permission.
  // A new budget starts with alerts on, so it says right away if they can't appear.
  const [turnedOn, setTurnedOn] = useState(fresh);
  return (
    <div className="desktop-alerts">
      <label className="check">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => {
            setTurnedOn(e.target.checked);
            change(e.target.checked);
          }}
        />
        Send desktop alerts
      </label>
      {enabled && <AlertDelivery check={turnedOn} inApp />}
    </div>
  );
}

function BudgetFields({
  billable,
  fresh,
  effective,
  value,
  change,
  custom,
  onCustom,
}: {
  billable: boolean;
  fresh: boolean;
  effective: string;
  value: BudgetDraft;
  change: (value: BudgetDraft, pending?: string | null) => void;
  custom: string | null;
  onCustom: (value: string | null) => void;
}) {
  const budget = budgetValue(value);
  const timeError = useId();
  const overageHelp = useId();
  const invalidTime = !budget.minutes || budget.minutes > 60_000_000;
  const update = (patch: Partial<BudgetDraft>) => change({ ...value, ...patch });
  return (
    <>
      <div className="billing-pair budget-amount">
        <label>
          Budget hours
          <input
            inputMode="decimal"
            placeholder="e.g. 20"
            value={value.hours}
            aria-invalid={invalidTime}
            aria-describedby={invalidTime ? timeError : undefined}
            onChange={(e) => update({ hours: e.target.value })}
          />
        </label>
        <label>
          Extra minutes
          <input
            inputMode="numeric"
            placeholder="0"
            value={value.minutes}
            aria-invalid={invalidTime}
            aria-describedby={invalidTime ? timeError : undefined}
            onChange={(e) => update({ minutes: e.target.value })}
          />
        </label>
        <label>
          Budget period
          <select
            value={value.period}
            onChange={(e) =>
              update({ period: e.target.value as Budget['period'], start: value.start || effective })
            }
          >
            <option value="week">Weekly</option>
            <option value="month">Monthly</option>
            <option value="quarter">Quarterly</option>
            <option value="custom">Date range</option>
            <option value="lifetime">Project lifetime</option>
          </select>
        </label>
      </div>
      {invalidTime && (
        <small id={timeError} className="error" role="alert">
          Enter 1 minute to 1,000,000 hours. Use whole hours with 0–59 extra minutes, or decimal hours alone.
        </small>
      )}
      <div className="billing-pair budget-options">
        {billable && (
          <label>
            Count toward limit
            <select
              value={value.basis}
              onChange={(e) => {
                const basis = e.target.value as Budget['basis'];
                update({
                  basis,
                  overage: basis === 'tracked' && value.overage === 'cap' ? 'review' : value.overage,
                });
              }}
            >
              <option value="tracked">Tracked hours</option>
              <option value="billable">Billable hours</option>
            </select>
          </label>
        )}
        <label>
          When over budget
          <select
            value={value.overage}
            aria-describedby={overageHelp}
            onChange={(e) => update({ overage: e.target.value as Budget['overage'] })}
          >
            <option value="warn">Warn only</option>
            <option value="review">Flag for review</option>
            {value.basis === 'billable' && <option value="cap">Cap billable hours</option>}
          </select>
        </label>
      </div>
      <small id={overageHelp} aria-live="polite">
        {overageHint(value, billable)}
      </small>
      {value.period === 'custom' && (
        <>
          <div className="billing-pair">
            <label>
              Start date
              <input
                type="date"
                min="1970-01-01"
                max="9999-12-31"
                required
                value={value.start ?? ''}
                onChange={(e) => update({ start: e.target.value })}
              />
            </label>
            <label>
              End date (inclusive)
              <input
                type="date"
                min={value.start || '1970-01-01'}
                max="9999-12-31"
                required
                value={value.end ?? ''}
                onChange={(e) => update({ end: e.target.value })}
              />
            </label>
          </div>
          {(!value.start || !value.end || value.start > value.end) && (
            <small className="error" role="alert">
              Choose a start date and an end date on or after it.
            </small>
          )}
          {value.end && value.end < effective && (
            <small className="error" role="status">
              This range ends before the settings take effect. Change the effective date to apply this budget.
            </small>
          )}
        </>
      )}
      <ThresholdPicker
        thresholds={value.thresholds}
        budgetMs={invalidTime ? undefined : budget.minutes * minute}
        custom={custom}
        onCustom={onCustom}
        onChange={(thresholds, pending) => change({ ...value, thresholds }, pending)}
      />
      <DesktopAlerts enabled={value.desktop} fresh={fresh} change={(desktop) => update({ desktop })} />
    </>
  );
}

function projectValue(date: string, draft: ProjectDraft, saved: BillingTerms, hidden: boolean) {
  const { billable, currency, rate, rule, enabled } = draft;
  const editRate = billable && !hidden;
  const amount = rate.trim().replace(',', '.');
  const price =
    amount === '' ? null : /^(?:\d+(?:\.\d{0,4})?|\.\d{1,4})$/.test(amount) ? Number(amount) : NaN;
  return billingChangeSchema.safeParse({
    effective: date,
    terms: {
      billable,
      rate: editRate ? price : saved.rate,
      currency: editRate ? currency : saved.currency,
      rounding: billable ? ruleValue(rule) : saved.rounding,
      budget: enabled ? budgetValue(availableBudget(draft)) : null,
    },
  });
}

export function BillingFields({
  ui,
  project,
  section,
  setSection,
  children,
  onChange,
}: {
  ui: UI;
  section: ProjectSection;
  setSection: (section: ProjectSection) => void;
  children: ReactNode;
  project?: Project;
  onChange: (change: BillingChange | null | undefined) => void;
}) {
  const data = ui.state.billing;
  const hidden = data?.hideAmounts ?? false;
  const rateError = useId();
  const today = billingDate(data, ui.now);
  const [date, setDate] = useState(today);
  const [draft, setDraft] = useState<ProjectDraft>();
  // Keep an unconfirmed percentage across tabs without writing it into the budget.
  const [custom, setCustom] = useState<string | null>(null);
  const rules = data?.policies.filter((row) => row.projectId === project?.id) ?? [];
  // Offer the last currency used on this computer until the project has its own.
  const offered = !rules.some((row) => row.terms.billable) && ui.device.currency;
  const savedAt = (day: string) => ({
    ...(project ? termsAt(data, project.id, day) : initialTerms),
    ...(offered && { currency: offered }),
  });
  const saved = savedAt(date);
  const fallback = defaultAt(data, date);
  const fields = draft ?? draftProject(saved, fallback);
  const { billable, rate, currency, enabled, rule, budget } = fields;
  const result = projectValue(date, fields, saved, hidden);
  const invalidRate = result.error?.issues.some((issue) => issue.path.includes('rate'));

  function edit(next: ProjectDraft | undefined, day = date, pending = custom) {
    setDate(day);
    setDraft(next);
    if (next && !next.enabled) pending = null;
    setCustom(pending);
    if (pending !== null) return onChange(null);
    if (!next) return onChange(validDate(day) ? undefined : null);
    const change = projectValue(day, next, savedAt(day), hidden);
    onChange(change.success ? change.data : null);
  }

  function toggleBilling(checked: boolean) {
    edit({
      ...fields,
      billable: checked,
      budget: checked && !enabled ? { ...budget, basis: 'billable' } : budget,
    });
  }

  const errors = result.error?.issues ?? [];
  const invalidBudget = errors.some((issue) => issue.path.includes('budget'));
  const invalidBilling = errors.some(
    (issue) => !issue.path.includes('budget') && !issue.path.includes('effective'),
  );
  const tabs = [
    ['details', 'Details', false],
    ['billing', 'Billing', invalidBilling],
    ['budget', 'Budget', invalidBudget || (custom !== null && section !== 'budget')],
  ] as const;

  return (
    <>
      <div className="seg project-tabs" role="group" aria-label="Project settings">
        {tabs.map(([key, title, invalid]) => (
          <button
            key={key}
            type="button"
            aria-pressed={section === key}
            className={section === key ? 'picked' : ''}
            data-initial={(key === section && key !== 'details') || undefined}
            aria-label={title}
            onClick={() => setSection(key)}
          >
            {title}
            {invalid && (
              <span className="invalid-tab" title="Check fields" aria-hidden="true">
                !
              </span>
            )}
          </button>
        ))}
      </div>
      <div hidden={section !== 'details'} className="project-details">
        {children}
      </div>
      {section !== 'details' && (
        <div className="billing-fields" key={section}>
          <EffectiveDate
            today={today}
            date={date}
            history={rules}
            onDate={(day) => edit(custom === null ? draft : fields, day)}
            reset={
              draft || custom !== null || !validDate(date)
                ? () => edit(undefined, validDate(date) ? date : today, null)
                : undefined
            }
          />
          {section === 'billing' ? (
            <div className="billing-section">
              <label className="check section-control">
                <input
                  className="toggle"
                  role="switch"
                  type="checkbox"
                  checked={billable}
                  onChange={(e) => toggleBilling(e.target.checked)}
                />
                Billable project
              </label>
              {!billable && (
                <p className="setup-hint">
                  Turn on billing to set an hourly rate and round billable time. Your recorded time stays
                  exact.
                </p>
              )}
              {billable && (
                <>
                  {hidden ? (
                    <small>
                      {ui.billingEnabled
                        ? 'Hourly rates are hidden. Show financial amounts in Settings to edit them.'
                        : 'Save this billable project, then show financial amounts in Settings to edit rates.'}
                    </small>
                  ) : (
                    <>
                      <div className="billing-pair">
                        <label>
                          Hourly rate
                          <input
                            inputMode="decimal"
                            autoComplete="off"
                            value={rate}
                            placeholder="Optional"
                            aria-invalid={invalidRate}
                            aria-describedby={invalidRate ? rateError : undefined}
                            onChange={(e) => edit({ ...fields, rate: e.target.value })}
                          />
                        </label>
                        <label>
                          Currency
                          <select
                            value={currency}
                            onChange={(e) => edit({ ...fields, currency: e.target.value })}
                          >
                            {currencyOptions}
                            {!supportedCurrency(saved.currency) && <option>{saved.currency}</option>}
                          </select>
                        </label>
                      </div>
                      {invalidRate && (
                        <small id={rateError} className="error" role="alert">
                          Use 0 to 1,000,000 with up to four decimal places.
                        </small>
                      )}
                    </>
                  )}
                  <RoundingFields
                    value={rule}
                    change={(rule) => edit({ ...fields, rule })}
                    fallback={fallback}
                  />
                </>
              )}
            </div>
          ) : (
            <div className="billing-section">
              <label className="check section-control">
                <input
                  className="toggle"
                  role="switch"
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => edit({ ...fields, enabled: e.target.checked })}
                />
                Hour budget
              </label>
              {!enabled && (
                <p className="setup-hint">
                  Set an hour limit, choose when it resets and get alerts as you approach it.
                </p>
              )}
              {!billable && enabled && budget.basis === 'tracked' && (
                <small>This budget counts tracked time.</small>
              )}
              {!billable && enabled && budget.basis === 'billable' && (
                <small role="status">
                  With billing off, this budget uses tracked hours
                  {budget.overage === 'cap' ? ' and flags extra time for review' : ''}.
                </small>
              )}
              {enabled && (
                <BudgetFields
                  effective={date}
                  value={availableBudget(fields)}
                  billable={billable}
                  fresh={!saved.budget}
                  custom={custom}
                  onCustom={(value) => edit(draft, date, value)}
                  change={(budget, pending) => edit({ ...fields, budget }, date, pending)}
                />
              )}
            </div>
          )}
        </div>
      )}
      {custom !== null && section !== 'budget' ? (
        <small role="alert" className="error">
          Add or cancel the custom alert in Budget before saving.
        </small>
      ) : (
        !result.success &&
        ((section === 'details' && !validDate(date)) ||
          (section !== 'billing' && invalidBilling) ||
          (section !== 'budget' && invalidBudget)) && (
          <small role="alert" className="error">
            Check {invalidBudget && section !== 'budget' ? 'Budget' : 'Billing'} before saving.
          </small>
        )
      )}
    </>
  );
}
