import type { DatabaseSync } from 'node:sqlite';
import { advice, classify } from './failures';

function transaction<T>(db: DatabaseSync, begin: string, work: () => T, end = 'COMMIT') {
  try {
    db.exec(begin);
    const result = work();
    db.exec(end);
    return result;
  } catch (error) {
    // SQLite has already rolled back after some errors, such as a full disk.
    // A second rollback would replace the real cause with its own error.
    try {
      if (db.isTransaction) db.exec('ROLLBACK');
    } catch {
      /* Report the original failure. */
    }
    throw error;
  }
}

// A concurrent connection may continue editing the WAL. Read at one revision.
export function read<T>(db: DatabaseSync, work: () => T) {
  return transaction(db, 'BEGIN', work);
}

export function write<T>(db: DatabaseSync, work: () => T) {
  try {
    return transaction(db, 'BEGIN IMMEDIATE', work);
  } catch (error) {
    const { kind } = classify(error);
    if (kind === 'full')
      throw Error('The disk is full, so this change was not saved. Free up some space and try again.', {
        cause: error,
      });
    if (kind === 'damaged') throw Error('This change was not saved. ' + advice.damaged, { cause: error });
    throw error;
  }
}

// Do the work of a write and undo it, to show what it would change.
export function preview<T>(db: DatabaseSync, work: () => T) {
  return transaction(db, 'BEGIN IMMEDIATE', work, 'ROLLBACK');
}
