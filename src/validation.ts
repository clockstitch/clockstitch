import * as z from 'zod';
import { colors, symbolNames } from './project-style';
import { billingActions, billingChangeSchema, overrideSchema } from './billing-model';
import { maxSearchPage } from './entry-search';
import { assistants, type Assistant } from './model';

const resumeOverlap = z.enum(['recorded', 'running']);
export type ResumeOverlap = z.infer<typeof resumeOverlap>;
const id = z.number().int().positive();
const mode = z.enum(['parallel', 'switch']).optional();
const instant = z.number().int().nonnegative().max(8640000000000000);
const entryNote = z.string().trim().max(500);
export const projectFields = {
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine((n) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(n)),
  color: z
    .number()
    .int()
    .min(0)
    .max(colors.length - 1),
  icon: z
    .number()
    .int()
    .min(0)
    .max(symbolNames.length - 1),
  pinned: z.boolean(),
};
const clientAccess = z.enum(['read', 'ask', 'routine']);
export const schema = z.discriminatedUnion('kind', [
  ...billingActions,
  z.strictObject({
    kind: z.literal('connect'),
    access: clientAccess.optional(),
    name: projectFields.name,
    assistant: z.enum(Object.keys(assistants) as Assistant[]).optional(),
  }),
  z.strictObject({ kind: z.literal('permission'), id, access: clientAccess }),
  z.strictObject({ kind: z.literal('disconnect'), id }),
  z.strictObject({ kind: z.literal('disconnectAll') }),
  z.strictObject({ kind: z.literal('undoAutomatic'), id, overlap: resumeOverlap.optional() }),
  z.strictObject({
    kind: z.literal('create'),
    ...projectFields,
    pinned: projectFields.pinned.optional(),
    start: z.boolean(),
    mode,
    billing: billingChangeSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('update'),
    id,
    ...projectFields,
    pinned: projectFields.pinned.optional(),
    billing: billingChangeSchema.optional(),
  }),
  z.strictObject({ kind: z.literal('archive'), id, archived: z.boolean() }),
  z.strictObject({ kind: z.literal('deleteProject'), id }),
  // Every active project, top to bottom.
  z.strictObject({ kind: z.literal('reorder'), ids: z.array(id).min(1).max(100000) }),
  z.strictObject({ kind: z.literal('start'), id, mode, note: entryNote.optional() }),
  z.strictObject({ kind: z.literal('stop'), id }),
  z.strictObject({ kind: z.literal('stopAll') }),
  z.strictObject({
    kind: z.literal('save'),
    id: id.optional(),
    projectId: id,
    start: instant,
    end: z.union([instant, z.literal('now')]).nullable(),
    note: entryNote,
    billableMinutes: overrideSchema.nullable().optional(),
  }),
  z.strictObject({ kind: z.literal('delete'), id }),
  z.strictObject({
    kind: z.literal('settings'),
    key: z.enum(['seconds', 'sundayStart', 'shortcuts']),
    value: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('answer'),
    request: z.string(),
    decision: z.enum(['deny', 'disconnect', 'allow', 'parallel', 'switch']),
  }),
]);
export type Action = z.infer<typeof schema>;
export const searchSchema = z.strictObject({
  text: z.string().max(200),
  projectId: id.optional(),
  from: instant.optional(),
  until: instant.optional(),
  before: z.strictObject({ start: instant, id }).optional(),
  limit: z.number().int().positive().max(maxSearchPage),
});
export const timeFields = {
  date: z.iso.date(),
  minutes: z.number().int().positive().max(1500),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
};
export const toolSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('projects') }),
  z.strictObject({ op: z.literal('status') }),
  z.strictObject({ op: z.literal('check') }),
  z.strictObject({ op: z.literal('ping') }),
  z.strictObject({ op: z.literal('report'), period: z.enum(['today', 'week']) }),
  z.strictObject({ op: z.literal('start'), id }),
  z.strictObject({ op: z.literal('stop'), id }),
  z.strictObject({ op: z.literal('add'), id, ...timeFields }),
  z.strictObject({ op: z.literal('edit'), entryId: id, minutes: timeFields.minutes }),
  z.strictObject({ op: z.literal('delete'), entryId: id }),
  z.strictObject({ op: z.literal('create'), name: projectFields.name }),
  z.strictObject({ op: z.literal('import') }),
  z.strictObject({ op: z.literal('export') }),
]);
export type Tool = z.infer<typeof toolSchema>;
