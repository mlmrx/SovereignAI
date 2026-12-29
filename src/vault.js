import crypto from 'node:crypto';
import { MIN_PASSPHRASE, SCRYPT, SCRYPT_BOUNDS, SCRYPT_MAXMEM } from './portability.js';
import { now } from './util.js';

/**
 * The vault (ADR-32): encryption at rest for what a person wrote, inside the
 * database, under a passphrase only they hold. Off unless turned on with
 * "sovereign vault on".
 *
 * One random 32-byte data key seals every protected value with AES-256-GCM
 * (a fresh 12-byte IV per value). The data key is itself sealed ("wrapped")
 * by a key derived from the passphrase with scrypt, and only the wrapped form
 * is stored, in the single-row `vault` table. Which columns are protected is
 * decided in src/vault-columns.js; this file is only the cryptography.
 *
 * WHAT IT PROTECTS: a copy of the data folder read by someone who does not
 * have the passphrase: a backup, a synced folder, a stolen or discarded disk,
 * another account on the same computer, a repair shop.
 *
 * WHAT IT DOES NOT, stated wherever a person decides:
 *  - Anything running as you while the workspace is open (malware, another
 *    program reading this process's memory): the data key is in memory then,
 *    and JavaScript cannot reliably wipe a key from memory afterwards.
 *  - The shape of the data: how many conversations, messages and memories
 *    there are, when each was written, how long each is (a sealed value is
 *    as long as its text plus a constant), roles, model names, ids.
 *  - Integrity of the whole: a sealed value cannot be altered or moved to
 *    another cell without failing to open, but a row can still be deleted, or
 *    an older sealed value of the same cell put back, by anyone who can write
 *    the file. Someone who can write the file can also delete the `vault`
 *    row; what is already sealed stays unreadable to them, but a program
 *    started afterwards would write new rows unsealed.
 *  - A weak passphrase. scrypt makes each guess cost about 128 MiB and a
 *    large fraction of a second; it slows guessing, it does not stop it.
 *  - A lost passphrase. There is no recovery: nothing else can unwrap the key.
 *
 * One data key seals everything, with random IVs. NIST SP 800-38D asks that
 * no more than 2^32 values be sealed under one key that way; a workspace is
 * orders of magnitude below that, and "vault off" then "vault on" makes a new
 * key.
 */

export const VAULT_FORMAT = 'sovereignai-vault/1';
export const VAULT_CIPHER = 'aes-256-gcm';
export const VAULT_KDF = 'scrypt';
/** Every sealed value starts with this; a stored value without it is plaintext. */
export const SEALED_PREFIX = 'sv1:';
/** Where a non-interactive run (a service, Docker, an MCP client) supplies the passphrase. */
export const PASSPHRASE_ENV = 'SOVEREIGN_PASSPHRASE';
export const MIN_VAULT_PASSPHRASE = MIN_PASSPHRASE;

/**
 * What a person is told wherever they decide: when the vault is turned on,
 * in "sovereign vault status", in docs/OPERATIONS.md and in ADR-32. One list,
 * so the command line and the documents cannot drift apart.
 */
export const VAULT_LIMITS = [
  'There is no recovery. If the passphrase is lost, everything sealed is lost with it: nothing else can open it, this program included.',
  'It protects a copy of the data folder: a backup, a synced folder, a stolen or discarded disk, another account on this computer. ' +
    'It does not protect against anything running as you while the workspace is open, and JavaScript cannot reliably wipe a key from memory.',
  'Not covered: API keys and the list of terms to mask in sovereign.config.json; the activity ledger (hosts, model names, byte counts, ids) ' +
    'and its signing key; exports, unless made with --encrypt.',
  'Still visible in a copy: how many conversations, messages, memories and documents there are, when each was written, about how long each is, ' +
    'which models were used, and the ids that tie them together (for imported email, the Message-ID, which usually names the sending domain).',
  'Still readable elsewhere: every backup, export and synced copy made before the vault was turned on, and whatever the filesystem or an SSD ' +
    'keeps of blocks the database used to occupy.',
  'A weak passphrase can be guessed by anyone who holds a copy: scrypt slows guessing, it does not stop it.',
];

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
// Shortest possible sealed body: an IV and a tag around an empty text, base64url.
const MIN_SEALED_BODY = Math.ceil(((IV_BYTES + TAG_BYTES) * 4) / 3);
const WRAP_AAD = Buffer.from(`${VAULT_FORMAT}\nwrapped_key`, 'utf8');
const KEY_CHECK_INFO = Buffer.from(`${VAULT_FORMAT} key-check`, 'utf8');

/** The passphrase did not unwrap the data key. */
export class VaultPassphraseError extends Error {
  constructor(message = 'Wrong passphrase: it does not open this workspace.') {
    super(message);
    this.name = 'VaultPassphraseError';
  }
}

/** The workspace is encrypted at rest and no passphrase was supplied. */
export class VaultLockedError extends Error {
  constructor(
    message = `This workspace is encrypted at rest and needs its passphrase. Set ${PASSPHRASE_ENV}, or run the command in a terminal to be asked for it.`
  ) {
    super(message);
    this.name = 'VaultLockedError';
  }
}

/** A sealed value or the vault row itself is not what it should be. Never carries content. */
export class VaultError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VaultError';
  }
}

/**
 * True when a stored value has the shape `seal` writes: the prefix, then
 * base64url of at least an IV and a tag. Text a person typed that merely
 * begins with the prefix does not qualify unless the rest of it is one
 * unbroken run of 38 or more base64url characters. SEALED_SQL in
 * src/vault-columns.js is the same test written for SQLite.
 */
export function isSealed(value) {
  return (
    typeof value === 'string' &&
    value.length >= SEALED_PREFIX.length + MIN_SEALED_BODY &&
    value.startsWith(SEALED_PREFIX) &&
    !/[^A-Za-z0-9_-]/.test(value.slice(SEALED_PREFIX.length))
  );
}

/**
 * An open vault: the data key, held in a private field so it is not printed
 * by console.log, JSON.stringify or util.inspect, and the two operations that
 * use it. There is no method that returns the key.
 */
class Vault {
  #key;

  constructor(key) {
    this.#key = key;
    /** Derived from the data key; equal to the row's `key_check` exactly when this is that row's key. */
    this.keyCheck = keyCheckOf(key);
    Object.freeze(this);
  }

  /**
   * Seal one cell. The table, column and row id are bound in as associated
   * data, so the result opens only in the cell it was sealed for.
   */
  seal(table, column, id, text) {
    if (typeof text !== 'string') throw new TypeError(`Only text can be sealed (${table}.${column})`);
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv(VAULT_CIPHER, this.#key, iv);
    cipher.setAAD(cellAad(table, column, id));
    const body = Buffer.concat([iv, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    return SEALED_PREFIX + body.toString('base64url');
  }

  /**
   * Open one cell. A value that is not sealed is returned as it is: a row
   * written before the vault was turned on, or by an older build, stays
   * readable instead of fatal ("sovereign vault seal" then seals it). A sealed
   * value that does not authenticate throws, naming the cell and never the
   * content.
   */
  open(table, column, id, stored) {
    if (!isSealed(stored)) return stored;
    const body = Buffer.from(stored.slice(SEALED_PREFIX.length), 'base64url');
    try {
      if (body.length < IV_BYTES + TAG_BYTES) throw new Error('too short');
      const decipher = crypto.createDecipheriv(VAULT_CIPHER, this.#key, body.subarray(0, IV_BYTES));
      decipher.setAAD(cellAad(table, column, id));
      decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
      return Buffer.concat([decipher.update(body.subarray(IV_BYTES, body.length - TAG_BYTES)), decipher.final()]).toString('utf8');
    } catch {
      throw new VaultError(
        `The sealed value in ${table}.${column} of row "${oneLine(id)}" does not open: ` +
          'it was altered, moved from another row or column, or sealed under a different key. Nothing was changed.'
      );
    }
  }

  /** Wrap this vault's data key under a passphrase, for createVault and rewrap. */
  wrapUnder(passphrase) {
    assertNewPassphrase(passphrase);
    const salt = crypto.randomBytes(16);
    const kdf = { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p };
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv(VAULT_CIPHER, deriveWrappingKey(passphrase, salt, kdf), iv);
    cipher.setAAD(WRAP_AAD);
    const wrapped = Buffer.concat([iv, cipher.update(this.#key), cipher.final(), cipher.getAuthTag()]);
    return {
      kdf_n: kdf.N,
      kdf_r: kdf.r,
      kdf_p: kdf.p,
      salt: salt.toString('base64url'),
      wrapped_key: wrapped.toString('base64url'),
    };
  }
}

/**
 * Make a new vault: a fresh random data key, wrapped under `passphrase`.
 * → { row, vault }: `row` is what the `vault` table stores (no key, no
 * passphrase), `vault` is the open vault to seal with.
 */
export function createVault(passphrase) {
  const vault = new Vault(crypto.randomBytes(KEY_BYTES));
  const row = {
    id: 1,
    format: VAULT_FORMAT,
    cipher: VAULT_CIPHER,
    kdf: VAULT_KDF,
    ...vault.wrapUnder(passphrase),
    key_check: vault.keyCheck,
    created_at: now(),
    rewrapped_at: null,
  };
  return { row, vault };
}

/**
 * Unwrap the data key of a stored vault row. A wrong passphrase is detected
 * by the wrap's authentication tag and throws VaultPassphraseError; a row
 * this build cannot read, or one whose parts do not belong together, throws
 * VaultError.
 */
export function openVault(row, passphrase) {
  assertReadableRow(row);
  if (typeof passphrase !== 'string' || !passphrase) throw new VaultPassphraseError();
  const wrapped = Buffer.from(row.wrapped_key, 'base64url');
  let key;
  try {
    const wrappingKey = deriveWrappingKey(passphrase, Buffer.from(row.salt, 'base64url'), {
      N: Number(row.kdf_n),
      r: Number(row.kdf_r),
      p: Number(row.kdf_p),
    });
    const decipher = crypto.createDecipheriv(VAULT_CIPHER, wrappingKey, wrapped.subarray(0, IV_BYTES));
    decipher.setAAD(WRAP_AAD);
    decipher.setAuthTag(wrapped.subarray(wrapped.length - TAG_BYTES));
    key = Buffer.concat([decipher.update(wrapped.subarray(IV_BYTES, wrapped.length - TAG_BYTES)), decipher.final()]);
  } catch {
    throw new VaultPassphraseError();
  }
  const vault = new Vault(key);
  if (key.length !== KEY_BYTES || !sameText(vault.keyCheck, row.key_check)) {
    throw new VaultError('The vault row is inconsistent: the key it wraps is not the key it says it holds. Restore the database from a backup.');
  }
  return vault;
}

/**
 * The same data key under a new passphrase: nothing that was sealed is
 * touched. → the new row. LIMIT: the data key does not change. A copy of the
 * database made before the change still opens with the OLD passphrase, and
 * the key it yields is the key everything is sealed under today. If the old
 * passphrase may be known to someone who could also hold such a copy, turn
 * the vault off and on again instead: that makes a new key.
 */
export function rewrap(row, oldPassphrase, newPassphrase) {
  const vault = openVault(row, oldPassphrase);
  return { ...row, ...vault.wrapUnder(newPassphrase), rewrapped_at: now() };
}

function assertNewPassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_VAULT_PASSPHRASE) {
    throw new VaultPassphraseError(
      `A vault passphrase must be at least ${MIN_VAULT_PASSPHRASE} characters: a short one can be guessed by anyone who holds a copy of the database.`
    );
  }
}

// The parameters come from the row, which anyone who can write the file can
// change. Bounds keep a crafted row from asking for unbounded memory; lowering
// them gains an attacker nothing, since a different derivation yields a key
// that does not unwrap.
function assertReadableRow(row) {
  if (!row || typeof row !== 'object') throw new VaultError('This workspace has no vault row to open.');
  if (row.format !== VAULT_FORMAT || row.cipher !== VAULT_CIPHER || row.kdf !== VAULT_KDF) {
    throw new VaultError(
      `This workspace's vault is "${oneLine(row.format)}" (${oneLine(row.cipher)}, ${oneLine(row.kdf)}); this build opens ${VAULT_FORMAT} (${VAULT_CIPHER}, ${VAULT_KDF}). Use the version that made it.`
    );
  }
  const N = Number(row.kdf_n);
  const r = Number(row.kdf_r);
  const p = Number(row.kdf_p);
  const boundsOk =
    Number.isSafeInteger(N) && N >= 2 && (N & (N - 1)) === 0 && N <= SCRYPT_BOUNDS.maxN &&
    Number.isSafeInteger(r) && r >= 1 && r <= SCRYPT_BOUNDS.maxR &&
    Number.isSafeInteger(p) && p >= 1 && p <= SCRYPT_BOUNDS.maxP &&
    128 * N * r <= SCRYPT_MAXMEM;
  if (!boundsOk) throw new VaultError('The vault row declares out-of-bounds scrypt parameters; refusing to derive a key from it.');
  for (const field of ['salt', 'wrapped_key', 'key_check']) {
    if (typeof row[field] !== 'string' || !row[field]) throw new VaultError(`The vault row is missing its ${field}.`);
  }
  if (Buffer.from(row.wrapped_key, 'base64url').length !== IV_BYTES + KEY_BYTES + TAG_BYTES) {
    throw new VaultError('The vault row holds a wrapped key of the wrong size.');
  }
}

function deriveWrappingKey(passphrase, salt, { N, r, p }) {
  return crypto.scryptSync(passphrase, salt, KEY_BYTES, { N, r, p, maxmem: SCRYPT_MAXMEM });
}

// A fingerprint of the data key that says nothing about it: HKDF output under
// its own label. Stored in the row so an open vault can be matched to the
// database it belongs to without the key being compared or kept anywhere.
function keyCheckOf(key) {
  return Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(0), KEY_CHECK_INFO, 16)).toString('hex');
}

// Table and column are schema names and hold no newline, so the id, last,
// can hold anything without two cells ever sharing associated data.
function cellAad(table, column, id) {
  return Buffer.from(`${table}\n${column}\n${id}`, 'utf8');
}

function sameText(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function oneLine(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120);
}
