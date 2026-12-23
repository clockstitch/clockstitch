// The real cause of a failed read or write, from SQLite and system error codes.
export type FailureKind = 'damaged' | 'full' | 'denied' | 'unavailable' | 'busy' | 'disk' | 'other';
export type Failure = { kind: FailureKind; code?: string };

const sqlite: Record<number, FailureKind> = {
  3: 'denied', // PERM
  5: 'busy',
  6: 'busy', // LOCKED
  8: 'denied', // READONLY
  10: 'disk', // IOERR
  11: 'damaged', // CORRUPT
  13: 'full',
  14: 'unavailable', // CANTOPEN
  26: 'damaged', // NOTADB
};
const system: Record<string, FailureKind> = {
  ENOSPC: 'full',
  EDQUOT: 'full',
  EACCES: 'denied',
  EPERM: 'denied',
  EROFS: 'denied',
  ENOENT: 'unavailable',
  ENOTDIR: 'unavailable',
  EEXIST: 'unavailable',
  ENODEV: 'unavailable',
  ENXIO: 'unavailable',
  ENOTCONN: 'unavailable',
  EHOSTDOWN: 'unavailable',
  ETIMEDOUT: 'unavailable',
  ESTALE: 'unavailable',
  EBUSY: 'busy',
  EIO: 'disk',
};

function direct(error: Error): Failure | undefined {
  if ('errcode' in error && typeof error.errcode === 'number')
    return { kind: sqlite[error.errcode & 255] ?? 'other', code: 'SQLITE ' + error.errcode };
  if ('code' in error && typeof error.code === 'string' && Object.hasOwn(system, error.code))
    return { kind: system[error.code], code: error.code };
}

// Errors with a message for people keep the original as their cause.
export function classify(error: unknown): Failure {
  for (let depth = 0; error instanceof Error && depth < 5; depth++, error = error.cause) {
    const failure = direct(error);
    if (failure) return failure;
  }
  return { kind: 'other' };
}

// Only SQLITE_CORRUPT or SQLITE_NOTADB can lead to recovery. A busy database,
// permissions problem or full disk must never trigger replacement.
export function isDamagedDatabase(error: unknown) {
  return classify(error).kind === 'damaged';
}

export const advice: Record<Exclude<FailureKind, 'other'>, string> = {
  damaged: 'Part of your saved data is damaged. Restore a backup in Settings under Local backups.',
  full: 'The disk is full. Free up some space and try again.',
  denied: 'Clockstitch does not have permission to write there. Check the folder permissions and try again.',
  unavailable: 'The file or folder is unavailable. Check that it still exists and try again.',
  busy: 'Another app is using the file. Close it there and try again.',
  disk: 'The disk could not be read or written. Check the drive and try again.',
};

// Raw SQLite and system messages name internal files and explain little.
// A message written for people is already clear, so keep it.
export function plainMessage(error: Error) {
  const failure = direct(error);
  return failure && failure.kind !== 'other' ? advice[failure.kind] : error.message;
}
