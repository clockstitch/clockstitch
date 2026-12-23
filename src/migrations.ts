import { dirname, join } from 'node:path';
import { classify } from './failures';
import { DatabaseSync } from 'node:sqlite';
import { saveLocalBackup } from './backups';
import { adoptZone, createLockTables } from './billing-store';
import { pruneActivity, requestDigest } from './connections';

// Append steps in order. A release may include any number of schema changes.
const migrations = [
  {
    version: 1,
    apply(db: DatabaseSync) {
      db.exec(`
      CREATE TABLE IF NOT EXISTS projects(
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE COLLATE NOCASE NOT NULL,
        color INTEGER NOT NULL, icon INTEGER NOT NULL,pinned INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS sessions(
        id INTEGER PRIMARY KEY AUTOINCREMENT,projectId INTEGER NOT NULL REFERENCES projects(id),
        start INTEGER NOT NULL,end INTEGER CHECK(end IS NULL OR end>=start),note TEXT NOT NULL DEFAULT ''
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_running ON sessions(projectId) WHERE end IS NULL;
      CREATE INDEX IF NOT EXISTS by_time ON sessions(projectId,start,end);
      CREATE INDEX IF NOT EXISTS by_end ON sessions(end,start);
      CREATE INDEX IF NOT EXISTS by_project_end ON sessions(projectId,end);
      CREATE TABLE IF NOT EXISTS preferences(key TEXT PRIMARY KEY,value INTEGER NOT NULL);
      `);
    },
  },
  {
    version: 2,
    apply(db: DatabaseSync) {
      db.exec(`
      CREATE TABLE IF NOT EXISTS clients(
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE COLLATE NOCASE NOT NULL,
        code TEXT UNIQUE NOT NULL, access TEXT NOT NULL CHECK(access IN ('read','ask','routine'))
      );
      CREATE TABLE IF NOT EXISTS activity(
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, source TEXT NOT NULL,
        op TEXT NOT NULL, projectId INTEGER NOT NULL, project TEXT NOT NULL,
        entryId INTEGER, start INTEGER, end INTEGER, automatic INTEGER NOT NULL,
        undone INTEGER NOT NULL DEFAULT 0, fingerprint TEXT
      );
      `);
    },
  },
  {
    version: 3,
    apply(db: DatabaseSync) {
      db.exec('CREATE TABLE IF NOT EXISTS time_requests(digest BLOB PRIMARY KEY) WITHOUT ROWID');
      // Development builds created connection tables while still at schema 1.
      if (!db.prepare("SELECT 1 FROM pragma_table_info('clients') WHERE name='assistant'").get())
        db.exec("ALTER TABLE clients ADD COLUMN assistant TEXT NOT NULL DEFAULT 'other'");
      if (db.prepare("SELECT 1 FROM pragma_table_info('activity') WHERE name='request'").get()) {
        const save = db.prepare('INSERT OR IGNORE INTO time_requests(digest) VALUES(?)');
        for (const row of db.prepare('SELECT request FROM activity WHERE request IS NOT NULL').iterate())
          save.run(requestDigest(String(row.request)));
        db.exec('UPDATE activity SET request=NULL WHERE request IS NOT NULL');
        pruneActivity(db);
      }
    },
  },
  {
    version: 4,
    apply(db: DatabaseSync) {
      // Only named connections grant access. Keep their credentials and permissions.
      db.exec("DELETE FROM preferences WHERE key IN ('connector','control')");
    },
  },
  {
    version: 5,
    apply(db: DatabaseSync) {
      // Keep the original time rows intact. An absent override means automatic billing,
      // while an explicit zero preserves work the user chose not to charge.
      db.exec(`
        CREATE TABLE IF NOT EXISTS billing_overrides(
          entryId INTEGER PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
          minutes INTEGER NOT NULL CHECK(minutes BETWEEN 0 AND 60000000)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS billing_defaults(
          effective TEXT PRIMARY KEY, rounding TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS billing_policies(
          projectId INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          effective TEXT NOT NULL, terms TEXT NOT NULL, PRIMARY KEY(projectId,effective)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS billing_reviews(
          projectId INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          key TEXT NOT NULL, decision TEXT NOT NULL CHECK(decision IN ('bill','exclude')),
          PRIMARY KEY(projectId,key)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS budget_alerts(digest BLOB PRIMARY KEY) WITHOUT ROWID;
      `);
    },
  },
  {
    version: 6,
    apply(db: DatabaseSync) {
      // Drag-and-drop order replaces pins. Start from the order people already see:
      // pinned projects first, then creation order. Earlier steps may run again on a current schema.
      if (db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name='position'").get()) return;
      db.exec(`
        ALTER TABLE projects ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
        UPDATE projects SET position=(
          SELECT n FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY pinned DESC, id) - 1 AS n FROM projects) o
          WHERE o.id=projects.id
        );
      `);
    },
  },
  {
    version: 7,
    apply(db: DatabaseSync) {
      // Billing days no longer follow the computer's time zone or the current
      // first day of the week. Billed work keeps a copy of its charges.
      createLockTables(db);
      adoptZone(db);
    },
  },
  {
    version: 8,
    apply(db: DatabaseSync) {
      // A retried request can return its first result. Older receipts keep only
      // the digest. Earlier steps may run again on a current schema.
      const has = (table: string, column: string) =>
        db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table, column);
      if (!has('time_requests', 'entryId'))
        db.exec(`
          ALTER TABLE time_requests ADD COLUMN entryId INTEGER;
          ALTER TABLE time_requests ADD COLUMN details BLOB;
        `);
      if (!has('activity', 'clientId')) db.exec('ALTER TABLE activity ADD COLUMN clientId INTEGER');
      if (has('activity', 'at'))
        db.exec('CREATE INDEX IF NOT EXISTS activity_by_client ON activity(clientId, at)');
    },
  },
];

export const schemaVersion = migrations.length;

function version(db: DatabaseSync) {
  const current = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (current > schemaVersion)
    throw Error(
      'This database was created by a newer version of Clockstitch. Update Clockstitch to open it.',
    );
  if (!Number.isInteger(current) || current < 0) throw Error('Unsupported Clockstitch database version.');
  return current;
}

function safeguard(file: string) {
  // VACUUM cannot run in a transaction. A second reader sees the committed WAL
  // while the first connection keeps other writers out until the upgrade commits.
  try {
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      saveLocalBackup(join(dirname(file), 'Backups'), 'upgrade', Date.now(), (path) => {
        reader.prepare('VACUUM INTO ?').run(path);
      });
    } finally {
      reader.close();
    }
  } catch (cause) {
    throw Error(
      'Could not verify a safety backup before upgrading. Check disk space and folder permissions, then reopen Clockstitch.',
      { cause },
    );
  }
}

export function migrate(db: DatabaseSync, file: string) {
  const current = version(db);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
  if (current === schemaVersion) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    // Another process could have migrated the profile while we waited for the lock.
    const from = version(db);
    if (
      from < schemaVersion &&
      file !== ':memory:' &&
      (from > 0 ||
        db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name IN ('projects','sessions','preferences')",
          )
          .get())
    )
      safeguard(file);
    for (let i = from; i < migrations.length; i++) {
      const step = migrations[i];
      if (step.version !== i + 1) throw Error('Missing Clockstitch migration step.');
      step.apply(db);
      db.exec('PRAGMA user_version=' + step.version);
    }
    if (
      db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()
    )
      throw Error('The upgraded database did not pass integrity checks.');
    db.exec('COMMIT');
  } catch (error) {
    try {
      if (db.isTransaction) db.exec('ROLLBACK');
    } catch {
      /* Report the original failure. */
    }
    if (classify(error).kind === 'full')
      throw Error(
        'The disk is full, so Clockstitch could not upgrade your data. Nothing was changed. Free up some space, then reopen Clockstitch.',
        { cause: error },
      );
    throw error;
  }
}
