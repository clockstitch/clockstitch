import * as z from 'zod';
import { zoneName } from './billing-calendar';

const id = z.number().int().positive();
const date = z.iso.date().refine((v) => v >= '1970-01-01');
// A year, including a leap year.
export const maxReportDays = 366;
// Explain a custom range that cannot be used. The dates come from date fields,
// which are empty while a date is incomplete.
export function rangeProblem(from: string, to: string, today = to) {
  if (!from || !to) return 'Choose a start date and an end date.';
  if (from < '1970-01-01' || to.length !== 10) return 'Choose dates from 1970 onward.';
  if (to < from) return 'The end date must be on or after the start date.';
  if (from > today) return 'The start date must not be in the future.';
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 >= maxReportDays)
    return 'Choose at most ' + maxReportDays + ' days.';
}
// Leaving out the projects means all of them.
const reported = { projects: z.array(id).min(1).max(100_000).optional() };
const periodQuery = {
  day: z.number().int().min(-86400000).max(253402214400000),
  period: z.enum(['day', 'week', 'month']),
  ...reported,
};
const customQuery = { period: z.literal('custom'), from: date, to: date, ...reported };
const validRange = ({ from, to }: { from: string; to: string }) => !rangeProblem(from, to);
export const billingQuerySchema = z.discriminatedUnion('period', [
  z.strictObject(periodQuery),
  z.strictObject(customQuery).refine(validRange),
]);
export type BillingQuery = z.infer<typeof billingQuerySchema>;
const exported = { trackingOnly: z.boolean().optional(), notes: z.boolean().optional() };
export const reportExportSchema = z.discriminatedUnion('period', [
  z.strictObject({ ...periodQuery, ...exported }),
  z.strictObject({ ...customQuery, ...exported }).refine(validRange),
]);
export type ReportExport = z.infer<typeof reportExportSchema>;
// The list depends on the app version. Offer it for new input, but always
// accept any well-formed code that is already saved.
export const currencies: readonly string[] = Intl.supportedValuesOf('currency');
const supported = new Set(currencies);
export const supportedCurrency = (code: string) => supported.has(code);
export const currencySchema = z.string().regex(/^[A-Z]{3}$/, 'Choose a supported currency.');
export const roundingSchema = z.strictObject({
  mode: z.enum(['off', 'nearest', 'up', 'down']),
  increment: z.number().int().min(1).max(1440),
  scope: z.enum(['day', 'entry']),
});
export type Rounding = z.infer<typeof roundingSchema>;
export const maxAlertThresholds = 10;
export const budgetSchema = z
  .strictObject({
    minutes: z.number().int().min(1).max(60_000_000),
    period: z.enum(['week', 'month', 'quarter', 'custom', 'lifetime']),
    start: date.optional(),
    end: date.optional(),
    basis: z.enum(['tracked', 'billable']),
    overage: z.enum(['warn', 'review', 'cap']),
    thresholds: z.array(z.number().int().min(1).max(100)).max(maxAlertThresholds),
    desktop: z.boolean(),
  })
  .refine(
    (b) => b.period !== 'custom' || (!!b.start && !!b.end && b.start <= b.end),
    'Choose a valid date range.',
  )
  .refine((b) => b.basis === 'billable' || b.overage !== 'cap', 'Only billable hours can be capped.')
  .refine((b) => new Set(b.thresholds).size === b.thresholds.length, 'Use distinct alert thresholds.');
export type Budget = z.infer<typeof budgetSchema>;
export const termsSchema = z
  .strictObject({
    billable: z.boolean(),
    rate: z.number().nonnegative().max(1_000_000).multipleOf(0.0001).nullable(),
    currency: currencySchema,
    rounding: roundingSchema.nullable(),
    budget: budgetSchema.nullable(),
  })
  .refine(
    (t) => t.billable || t.budget?.basis !== 'billable',
    'Enable billing before choosing a billable budget.',
  );
export type BillingTerms = z.infer<typeof termsSchema>;
export const billingChangeSchema = z.strictObject({ effective: date, terms: termsSchema });
export type BillingChange = z.infer<typeof billingChangeSchema>;
const defaultSchema = z.strictObject({ effective: date, rounding: roundingSchema });
const zoneSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/);
const weekSchema = z.strictObject({ effective: date, sunday: z.boolean() });
const instant = z.number().int().nonnegative().max(8640000000000000);
export const maxLocks = 100_000;
export const near = (day: string, t: number) => Math.abs(t - Date.parse(day) - 43_200_000) <= 27 * 3_600_000;
// One project's billed work between two instants. `start` and `end` are the
// first and last calendar dates in the time zone it was billed in.
export const lockSchema = z
  .strictObject({
    id,
    projectId: id,
    start: date,
    end: date,
    from: instant,
    until: instant,
    created: instant,
    entries: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .refine((lock) => lock.start <= lock.end && lock.from < lock.until, 'Choose a valid date range.')
  // Both must describe the same days in some time zone.
  .refine((lock) => near(lock.start, lock.from) && near(lock.end, lock.until - 1), 'Dates do not match.');
export type BillingLock = z.infer<typeof lockSchema>;
const reviewSchema = z.strictObject({
  projectId: id,
  key: z
    .string()
    .min(1)
    .max(300)
    .regex(/^[a-zA-Z0-9_.:|,-]+$/),
  decision: z.enum(['bill', 'exclude']),
});
export const overrideSchema = z.number().int().min(0).max(60_000_000);
export const billingSchema = z.strictObject({
  defaults: z.array(defaultSchema).max(5_000),
  policies: z.array(billingChangeSchema.extend({ projectId: id })).max(20_000),
  reviews: z.array(reviewSchema).max(50_000),
  hideAmounts: z.boolean(),
  // Absent in profiles and backups from before each of these was recorded.
  zone: zoneSchema.optional(),
  weeks: z.array(weekSchema).min(1).max(5_000).optional(),
  locks: z.array(lockSchema).min(1).max(maxLocks).optional(),
});
export type BillingData = z.infer<typeof billingSchema>;
export const billingActions = [
  z.strictObject({ kind: z.literal('rounding'), ...defaultSchema.shape }),
  z.strictObject({ kind: z.literal('hideAmounts'), value: z.boolean() }),
  z.strictObject({
    kind: z.literal('reviewBilling'),
    ...reviewSchema.shape,
    decision: reviewSchema.shape.decision.nullable(),
  }),
  z.strictObject({
    kind: z.literal('billingZone'),
    zone: zoneSchema.refine(zoneName, 'Choose a supported time zone.'),
  }),
  z.strictObject({
    kind: z.literal('markBilled'),
    projectIds: z.array(id).min(1).max(100_000),
    from: date,
    to: date,
  }),
  z.strictObject({ kind: z.literal('unmarkBilled'), ids: z.array(id).min(1).max(maxLocks) }),
] as const;
export const exact: Rounding = { mode: 'off', increment: 15, scope: 'day' };
export const initialTerms: BillingTerms = {
  billable: false,
  rate: null,
  currency: 'USD',
  rounding: null,
  budget: null,
};
export const emptyBilling: BillingData = { defaults: [], policies: [], reviews: [], hideAmounts: false };
