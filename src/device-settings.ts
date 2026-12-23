import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod';

// Preferences for this computer. Like the appearance file, they are never part
// of the database, backups or CSV files. The renderer may only import types.
const schema = z.strictObject({
  clock: z.enum(['system', '12', '24']),
  onStart: z.enum(['ask', 'switch', 'parallel']),
  // Zero turns idle detection off.
  idleMinutes: z.literal([0, 5, 10, 15, 30, 60]),
  // An Electron accelerator, such as CommandOrControl+Shift+Space. Electron
  // decides whether the keys exist and are free when the app registers it.
  miniShortcut: z
    .string()
    .max(64)
    .regex(/^(?:[A-Za-z0-9]+\+)*(?:[A-Za-z0-9]+|[!-*,-/:-@[-`{-~])$/)
    .nullable(),
  autoDownload: z.boolean(),
  // The last billing currency used, offered for the next project.
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable(),
});
const patchSchema = schema.partial();
export type DeviceSettings = z.infer<typeof schema>;

export const deviceDefaults: Readonly<DeviceSettings> = {
  clock: 'system',
  onStart: 'ask',
  idleMinutes: 0,
  miniShortcut: null,
  autoDownload: true,
  currency: null,
};

// Keep every readable preference when another one is damaged or was written by
// a different version.
export function loadDeviceSettings(file: string): DeviceSettings {
  let saved: Record<string, unknown> | null;
  try {
    saved = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { ...deviceDefaults };
  }
  const fields = Object.entries(schema.shape).map(([key, field]) => {
    const result = field.safeParse(saved?.[key]);
    return [key, result.success ? result.data : deviceDefaults[key as keyof DeviceSettings]];
  });
  return Object.fromEntries(fields) as DeviceSettings;
}

// Returns the current object unchanged if the patch makes no difference.
export function saveDeviceSettings(file: string, current: DeviceSettings, patch: unknown): DeviceSettings {
  const parsed = patchSchema.safeParse(patch);
  if (!parsed.success) throw Error('Invalid device setting.');
  const changes = Object.entries(parsed.data).filter(([, value]) => value !== undefined);
  const next: DeviceSettings = { ...current, ...Object.fromEntries(changes) };
  if (isDeepStrictEqual(next, current)) return current;
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return next;
}
