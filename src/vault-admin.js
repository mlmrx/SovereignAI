import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { immediate } from './db.js';
import { appendLedger } from './ledger.js';
import { PROTECTED_COLUMNS, sealedSql, textToSeal, valueOpened } from './vault-columns.js';
import { VaultError, isSealed } from './vault.js';

/**
 * Turning the vault on and off, sealing what was left unsealed, changing the
 * passphrase, and reporting where things stand (ADR-32). These are what the
 * "sovereign vault" commands run. No web route reaches any of them.
 *
 * Each change is one transaction: either every protected value was rewritten
 * and the vault row was written or removed, or nothing was. An interruption
 * (a crash, a full disk, a value that will not open) leaves the database as
 * it was.
 *
 * After the transaction the write-ahead log is truncated and the database is
 * rebuilt with VACUUM, so the pages that held the old form of each value are
 * not left inside the file. LIMIT: that clears the database file and its WAL.
 * It cannot clear what the filesystem keeps of freed blocks, what an SSD
 * keeps in spare blocks, or any earlier backup, export or synced copy; those
 * still hold whatever they held.
 */

const PAGE_ROWS = 200;

/**
 * Where the workspace in `dataDir` stands, without the passphrase.
 * → { on: false } or { on: true, format, cipher, kdf: { name, N, r, p },
 * since, rewrappedAt, sealed, unsealed }. `unsealed` counts protected values
 * stored as plaintext while the vault is on: an interrupted "vault on", or
 * rows written by a build from before the vault. "sovereign vault seal"
 * seals them.
 */
export function vaultStatus(dataDir) {
  const dbFile = path.join(dataDir, 'sovereign.db');
  if (!fs.existsSync(dbFile)) return { on: false };
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    if (!tableColumns(db, 'vault').length) return { on: false };
    const row = db.prepare('SELECT * FROM vault WHERE id = 1').get();
    if (!row) return { on: false };
    return {
      on: true,
      format: row.format,
      cipher: row.cipher,
      kdf: { name: row.kdf, N: Number(row.kdf_n), r: Number(row.kdf_r), p: Number(row.kdf_p) },
      since: row.created_at,
      rewrappedAt: row.rewrapped_at,
      ...countProtectedValues(db),
    };
  } finally {
    db.close();
  }
}

/**
 * Turn the vault on: store its row and seal every protected value, as one
 * transaction. `created` is what createVault(passphrase) returned. `store`
 * must have been opened without a vault; afterwards it seals with this one.
 * → { sealed, cleared }: how many values were sealed, and whether the old
 * pages could be cleared (false when another program holds the database open).
 */
export function turnVaultOn(store, { row, vault }) {
  const db = store.db;
  const sealed = immediate(db, () => {
    if (db.prepare('SELECT 1 AS found FROM vault WHERE id = 1').get()) {
      throw new VaultError('Encryption at rest is already on for this workspace.');
    }
    db.prepare(
      `INSERT INTO vault (id, format, cipher, kdf, kdf_n, kdf_r, kdf_p, salt, wrapped_key, key_check, created_at, rewrapped_at)
       VALUES (:id, :format, :cipher, :kdf, :kdf_n, :kdf_r, :kdf_p, :salt, :wrapped_key, :key_check, :created_at, :rewrapped_at)`
    ).run(row);
    // Nothing is sealed yet, whatever it looks like: a note someone wrote
    // that happens to have the shape of a sealed value is sealed like the rest.
    return rewriteProtected(db, {
      where: (column) => `${column} IS NOT NULL`,
      change: (table, column, id, value) => (value === null ? undefined : sealCell(vault, table, column, id, value)),
    });
  });
  store.vault = vault;
  store.vaultCheckedAt = null;
  appendLedger(store, 'config.change', { keys: ['vault.on'] });
  return { sealed, cleared: clearOldPages(db) };
}

/**
 * Seal every protected value that is stored as plaintext while the vault is
 * on. Safe to run again: a value that is already sealed is not touched. The
 * old pages are cleared every time, so this is also how to finish a "vault
 * on" that was interrupted after its transaction but before its VACUUM.
 * → { sealed, cleared }
 */
export function sealRemaining(store) {
  const vault = requireVault(store);
  const db = store.db;
  const sealed = immediate(db, () =>
    rewriteProtected(db, {
      where: (column) => `(${column} IS NOT NULL AND NOT ${sealedSql(column)})`,
      change: (table, column, id, value) => (value === null || isSealed(value) ? undefined : sealCell(vault, table, column, id, value)),
    })
  );
  return { sealed, cleared: clearOldPages(db) };
}

/**
 * Turn the vault off: open every sealed value, write it back as it was, and
 * remove the vault row, as one transaction. A value that does not open stops
 * the whole change, and the error names its table, column and row.
 * → { opened, cleared }
 */
export function turnVaultOff(store) {
  const vault = requireVault(store);
  const db = store.db;
  const opened = immediate(db, () => {
    const count = rewriteProtected(db, {
      where: sealedSql,
      change: (table, column, id, value) =>
        isSealed(value) ? valueOpened(table, column, vault.open(table, column, id, value)) : undefined,
    });
    db.prepare('DELETE FROM vault WHERE id = 1').run();
    return count;
  });
  store.vault = null;
  store.vaultCheckedAt = null;
  appendLedger(store, 'config.change', { keys: ['vault.off'] });
  return { opened, cleared: clearOldPages(db) };
}

/**
 * Store a vault row that wraps the same key under a new passphrase (see
 * `rewrap` in src/vault.js, and its limit). No sealed value is touched.
 * → { cleared }
 */
export function storeRewrappedVault(store, row) {
  requireVault(store);
  const db = store.db;
  immediate(db, () => {
    const result = db
      .prepare(
        `UPDATE vault SET kdf_n = :kdf_n, kdf_r = :kdf_r, kdf_p = :kdf_p, salt = :salt, wrapped_key = :wrapped_key, rewrapped_at = :rewrapped_at
         WHERE id = 1 AND key_check = :key_check`
      )
      .run({
        kdf_n: row.kdf_n,
        kdf_r: row.kdf_r,
        kdf_p: row.kdf_p,
        salt: row.salt,
        wrapped_key: row.wrapped_key,
        rewrapped_at: row.rewrapped_at,
        key_check: row.key_check,
      });
    if (!result.changes) throw new VaultError('The vault was changed by another process in the meantime; the passphrase was not changed.');
  });
  appendLedger(store, 'config.change', { keys: ['vault.passphrase'] });
  // The old wrapped key must not linger in a freed page: it still opens with the old passphrase.
  return { cleared: clearOldPages(db) };
}

function sealCell(vault, table, column, id, value) {
  let text;
  try {
    text = textToSeal(table, column, value);
  } catch {
    // A BLOB where text belongs: not something this program writes. Refuse
    // the whole change rather than leave one value readable and say "sealed".
    throw new VaultError(`${table}.${column} of row "${id}" holds a value that is not text and cannot be sealed. Nothing was changed.`);
  }
  return vault.seal(table, column, id, text);
}

function requireVault(store) {
  if (!store.vault) throw new VaultError('Encryption at rest is off for this workspace.');
  return store.vault;
}

/**
 * Walk every protected column of every table and rewrite the values `where`
 * selects with what `change` returns for them (undefined leaves a value
 * alone). Rows are read a page at a time by rowid, so a table of any size is
 * never held in memory at once. Returns how many values were rewritten.
 */
function rewriteProtected(db, { where, change }) {
  let rewritten = 0;
  for (const [table, protectedColumns] of Object.entries(PROTECTED_COLUMNS)) {
    const columns = existingColumns(db, table, protectedColumns);
    if (!columns.length) continue;
    const page = db.prepare(
      `SELECT rowid AS vault_rowid, id, ${columns.map(quoted).join(', ')} FROM ${quoted(table)}
       WHERE rowid > ? AND (${columns.map((column) => where(quoted(column))).join(' OR ')})
       ORDER BY rowid LIMIT ${PAGE_ROWS}`
    );
    const updates = Object.fromEntries(
      columns.map((column) => [column, db.prepare(`UPDATE ${quoted(table)} SET ${quoted(column)} = ? WHERE rowid = ?`)])
    );
    let after = 0;
    for (let rows = page.all(after); rows.length; rows = page.all(after)) {
      for (const row of rows) {
        after = row.vault_rowid;
        for (const column of columns) {
          const next = change(table, column, row.id, row[column]);
          if (next === undefined) continue;
          updates[column].run(next, row.vault_rowid);
          rewritten++;
        }
      }
    }
  }
  return rewritten;
}

function countProtectedValues(db) {
  let sealed = 0;
  let unsealed = 0;
  for (const [table, protectedColumns] of Object.entries(PROTECTED_COLUMNS)) {
    const columns = existingColumns(db, table, protectedColumns);
    if (!columns.length) continue;
    const counts = db
      .prepare(
        `SELECT ${columns
          .map((column, index) => `COUNT(${quoted(column)}) AS present_${index}, SUM(${sealedSql(quoted(column))}) AS sealed_${index}`)
          .join(', ')} FROM ${quoted(table)}`
      )
      .get();
    columns.forEach((_, index) => {
      const present = Number(counts[`present_${index}`] ?? 0);
      const columnSealed = Number(counts[`sealed_${index}`] ?? 0);
      sealed += columnSealed;
      unsealed += present - columnSealed;
    });
  }
  return { sealed, unsealed };
}

/**
 * Truncate the WAL and rebuild the file, so pages that held the old form of
 * a value are gone from both. → false when it could not be done, which means
 * another program has the database open; the change itself is already
 * committed, and "sovereign vault seal" clears the pages once that program
 * has stopped.
 */
function clearOldPages(db) {
  try {
    db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    db.exec('VACUUM');
    return Number(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) === 0;
  } catch {
    return false;
  }
}

// A database last opened by an older build may lack a table or a column.
function existingColumns(db, table, columns) {
  const present = tableColumns(db, table);
  return columns.filter((column) => present.includes(column));
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${quoted(table)})`).all().map((column) => column.name);
}

function quoted(identifier) {
  return `"${identifier}"`;
}
