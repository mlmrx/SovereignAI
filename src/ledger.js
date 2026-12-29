import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { now, tightenPermissions } from './util.js';

/**
 * The activity ledger (ADR-30): an append-only, hash-chained record of ACTS.
 *
 * The product tells a person, at the moment, when something leaves their
 * machine. This is the record of those moments afterwards: which host, how
 * many bytes, which memory and document ids went along, what was struck,
 * exported, imported or reconfigured. It never holds content. No message
 * text, memory text, document name, file path, search term or key is ever
 * written here; an entry carries ids, hosts, sizes, model names and counts.
 *
 * THE LIMIT, stated wherever a result is shown: a hash chain proves the
 * record was not edited AFTER a checkpoint the person holds somewhere else.
 * Without an outside copy, anyone who can write the database file can rebuild
 * the whole chain, hash by hash, and it will verify. So this proves
 * integrity, not completeness: it cannot show that every act was recorded,
 * only that what was recorded has not been altered since a checkpoint.
 *
 * What is deliberately NOT recorded: calls to a local model. The product's
 * rule is that a local send is nobody's business, and a ledger of every
 * question asked of a local model would itself be a privacy liability.
 *
 * What is not recorded because nothing here records it yet: embedding calls
 * (document text and search queries go to the embeddings endpoint, which is
 * remote when the Ollama URL is), fine-tuning submissions to a trainer,
 * Hugging Face catalog lookups, portfolio downloads, and changes made by
 * editing sovereign.config.json by hand. A remote send made before the ledger
 * existed, or while `ledger.enabled` was false, is not in it either.
 */

export const ZERO_HASH = '0'.repeat(64);

export const LEDGER_KINDS = new Set([
  'remote.send',
  'remote.extract',
  'memory.add',
  'memory.edit',
  'memory.strike',
  'document.add',
  'document.delete',
  'conversation.delete',
  'chat.import',
  'export',
  'import',
  'config.change',
  'ledger.checkpoint',
]);

/** The sentence every verification result carries, in the CLI and in the UI. */
export const LEDGER_LIMIT =
  'A hash chain proves this record was not edited after a checkpoint you keep somewhere else; ' +
  'without an outside copy, anyone who can write the database file can rebuild the whole chain. ' +
  'It shows integrity, not completeness.';

const CHECKPOINT_CONTEXT = 'sovereignai-ledger-checkpoint/1';
const SIGNING_KEY_FILE = 'ledger-signing.key';
const SIGNING_PUB_FILE = 'ledger-signing.pub';
const VERIFY_PAGE = 1000;

/**
 * JSON with object keys sorted at every depth and no insignificant
 * whitespace, so the same value always serializes to the same bytes whatever
 * order its keys were assigned in. Keys holding `undefined` are dropped, as
 * JSON.stringify drops them.
 */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError('A ledger entry can only hold JSON values');
  return text;
}

/**
 * hash = SHA-256(prev_hash "\n" seq "\n" at "\n" kind "\n" data), lowercase
 * hex. `data` is the canonical JSON string exactly as stored. The fields
 * cannot run into each other: a kind and a timestamp hold no newline, and
 * JSON escapes any newline inside `data`.
 */
export function entryHash({ prev_hash, seq, at, kind, data }) {
  return sha256Hex(`${prev_hash}\n${seq}\n${at}\n${kind}\n${data}`);
}

/**
 * Record one act. Never throws: recording must not break the action it
 * records, so a failed write is reported once on stderr and the caller
 * carries on. Returns the entry, or null when the ledger is off or the write
 * failed.
 */
export function appendLedger(store, kind, data) {
  if (store.ledgerEnabled === false) return null;
  try {
    return appendEntry(store.db, kind, data);
  } catch (err) {
    if (!store.ledgerWarned) {
      store.ledgerWarned = true;
      console.error(
        `Warning: the activity ledger could not record an event (${oneLine(err?.message)}). ` +
          'What you were doing was not affected, but the ledger is now missing entries; run "sovereign audit verify". ' +
          'Further failures in this session are not reported again.'
      );
    }
    return null;
  }
}

function appendEntry(db, kind, data) {
  if (!LEDGER_KINDS.has(kind)) throw new Error(`Unknown ledger event kind "${kind}"`);
  const payload = canonicalJson(data);
  if (payload[0] !== '{') throw new TypeError('A ledger entry holds a JSON object');
  return immediate(db, () => {
    const last = db.prepare('SELECT seq, hash FROM ledger ORDER BY seq DESC LIMIT 1').get();
    // sqlite_sequence remembers the highest seq ever issued. Numbering from
    // it, not only from the last surviving row, means rows cut off the end
    // leave a gap that verification reports instead of being overwritten.
    const issued = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'ledger'").get();
    const entry = {
      seq: Math.max(Number(last?.seq ?? 0), Number(issued?.seq ?? 0)) + 1,
      at: now(),
      kind,
      data: payload,
      prev_hash: last?.hash ?? ZERO_HASH,
    };
    entry.hash = entryHash(entry);
    db.prepare('INSERT INTO ledger (seq, at, kind, data, prev_hash, hash) VALUES (:seq, :at, :kind, :data, :prev_hash, :hash)').run(entry);
    return entry;
  });
}

/**
 * Read the last hash and insert the next row as one step. BEGIN IMMEDIATE
 * takes the write lock before the read, so two processes sharing one
 * database file (the server and the MCP bridge, say) cannot both chain onto
 * the same entry; the second waits out busy_timeout. Inside a transaction
 * the caller already owns, a savepoint keeps the step atomic within it.
 */
function immediate(db, action) {
  let nested = false;
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (err) {
    if (!/within a transaction/i.test(err?.message ?? '')) throw err;
    nested = true;
    db.exec('SAVEPOINT sovereign_ledger');
  }
  try {
    const result = action();
    db.exec(nested ? 'RELEASE SAVEPOINT sovereign_ledger' : 'COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec(nested ? 'ROLLBACK TO SAVEPOINT sovereign_ledger; RELEASE SAVEPOINT sovereign_ledger' : 'ROLLBACK');
    } catch {
      // Preserve the original failure; the connection may itself have failed.
    }
    throw err;
  }
}

/** The newest entry's position and hash; seq 0 and 64 zeros when nothing is recorded. */
export function ledgerHead(store) {
  const last = store.db.prepare('SELECT seq, hash FROM ledger ORDER BY seq DESC LIMIT 1').get();
  return last ? { seq: Number(last.seq), hash: last.hash } : { seq: 0, hash: ZERO_HASH };
}

/** Recent entries with `data` parsed. Newest first unless asked otherwise. */
export function listLedger(store, { limit = 50, kind, newestFirst = true } = {}) {
  const rows = kind
    ? store.db.prepare('SELECT * FROM ledger WHERE kind = ? ORDER BY seq DESC LIMIT ?').all(kind, limit)
    : store.db.prepare('SELECT * FROM ledger ORDER BY seq DESC LIMIT ?').all(limit);
  const entries = rows.map((row) => ({ ...row, seq: Number(row.seq), data: parseData(row.data) }));
  return newestFirst ? entries : entries.reverse();
}

/**
 * Recompute the whole chain from the first entry.
 * → { ok, entries, head: { seq, hash }, brokenAt?, reason? }
 * `brokenAt` is the first seq at which the record stops holding together: an
 * entry whose contents no longer match its hash, an entry that does not
 * follow from the one before it, or a seq that is missing.
 *
 * `ok` means the rows are consistent with each other. It does not mean
 * nobody rebuilt them: see the limit at the top of this file.
 */
export function verifyLedger(store) {
  const pages = (after) => store.db.prepare('SELECT * FROM ledger WHERE seq > ? ORDER BY seq LIMIT ?').all(after, VERIFY_PAGE);
  const result = verifyChain(pages);
  if (!result.ok) return result;
  // Entries cut off the END leave a chain that still hashes. The database
  // remembers the highest seq it ever issued, so a plain deletion shows up
  // here. Someone who also resets that counter is not caught by this, only
  // by a checkpoint.
  const issued = Number(store.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'ledger'").get()?.seq ?? 0);
  if (issued <= result.head.seq) return result;
  const missing = result.head.seq + 1;
  return { ...result, ok: false, brokenAt: missing, reason: `entry ${missing} is missing: the ledger was cut short` };
}

/**
 * The same check for each ledger an import filed away, one result per
 * archive digest: { digest, ok, entries, head, brokenAt?, reason? }.
 */
export function verifyImportedLedgers(store) {
  const digests = store.db.prepare('SELECT DISTINCT archive_digest FROM ledger_imported ORDER BY archive_digest').all();
  return digests.map(({ archive_digest: digest }) => {
    const pages = (after) =>
      store.db
        .prepare('SELECT * FROM ledger_imported WHERE archive_digest = ? AND seq > ? ORDER BY seq LIMIT ?')
        .all(digest, after, VERIFY_PAGE);
    return { digest, ...verifyChain(pages) };
  });
}

function verifyChain(pageAfter) {
  let entries = 0;
  let head = { seq: 0, hash: ZERO_HASH };
  let broken = null;
  for (let page = pageAfter(0); page.length; page = pageAfter(head.seq)) {
    for (const row of page) {
      const seq = Number(row.seq);
      if (!broken) {
        const expected = head.seq + 1;
        if (seq !== expected) broken = { brokenAt: expected, reason: `entry ${expected} is missing` };
        else if (row.prev_hash !== head.hash) broken = { brokenAt: seq, reason: `entry ${seq} does not follow from entry ${seq - 1}` };
        else if (entryHash({ ...row, seq }) !== row.hash) broken = { brokenAt: seq, reason: `entry ${seq} was changed after it was written` };
      }
      entries++;
      head = { seq, hash: row.hash };
    }
  }
  return { ok: !broken, entries, head, ...broken };
}

/**
 * Where a memory has been: every host a recorded remote send carried it to.
 * → { sentTo: [ { host, times, firstAt, lastAt } ] }
 *
 * Reads the live ledger and every imported one, since a memory keeps its id
 * when a workspace moves and its earlier sends moved with it. An entry that
 * appears in more than one of them (a workspace re-importing its own export)
 * is counted once, by its hash.
 *
 * It knows what was recorded, no more: a memory placed in a prompt as a note
 * (`remote.send`) or shown to a remote memory-writing model as already known
 * (`remote.extract`). Text the person typed themselves, or that an earlier
 * reply repeated and a later turn carried in its history, is not traced. An
 * empty trail is "no recorded send", not proof the memory never left.
 */
export function memoryTrail(store, memoryId) {
  const id = String(memoryId);
  const rows = store.db
    .prepare(
      `SELECT at, data, hash FROM ledger WHERE kind IN ('remote.send', 'remote.extract') AND instr(data, :needle) > 0
       UNION ALL
       SELECT at, data, hash FROM ledger_imported WHERE kind IN ('remote.send', 'remote.extract') AND instr(data, :needle) > 0
       ORDER BY at`
    )
    .all({ needle: JSON.stringify(id) });
  const counted = new Set();
  const hosts = new Map();
  for (const row of rows) {
    if (counted.has(row.hash)) continue;
    const data = parseData(row.data);
    if (!Array.isArray(data.memoryIds) || !data.memoryIds.includes(id)) continue;
    counted.add(row.hash);
    const host = typeof data.host === 'string' && data.host ? data.host : 'an unnamed host';
    const seen = hosts.get(host);
    if (seen) {
      seen.times++;
      seen.lastAt = row.at;
    } else {
      hosts.set(host, { host, times: 1, firstAt: row.at, lastAt: row.at });
    }
  }
  return { sentTo: [...hosts.values()] };
}

// ---- Checkpoints: the outside copy the limit above depends on ----
//
// A checkpoint is a signed statement "entry <seq> of <origin>'s ledger has
// hash <hash>", in the spirit of a transparency log's signed tree head. Kept
// somewhere that is not this machine, it is the one thing a later
// verification can be checked against that this machine cannot rewrite.
//
// What the signature does and does not add: the signing key sits unencrypted
// in the SovereignAI home, beside the database it vouches for. Someone who
// controls this machine holds the key too and can sign anything. The
// signature shows a checkpoint file was made with this workspace's key and
// has not been altered since; the protection against a rewritten ledger is
// the copy kept elsewhere, not the signature.

/**
 * Sign the current head. Creates the Ed25519 key pair on first use.
 * → { origin, seq, hash, at, publicKey, signature }
 */
export function createCheckpoint(store, { home, origin }) {
  const chain = verifyLedger(store);
  if (!chain.entries) throw new Error('The ledger is empty: there is nothing to checkpoint yet.');
  if (!chain.ok) {
    throw new Error(`The ledger does not verify (${chain.reason}), and a checkpoint of a broken record would vouch for nothing. Run "sovereign audit verify".`);
  }
  const { privateKey, publicKey } = loadOrCreateSigningKey(home);
  const statement = { origin: String(origin ?? ''), seq: chain.head.seq, hash: chain.head.hash, at: now() };
  const signature = crypto.sign(null, checkpointMessage(statement), privateKey).toString('base64');
  appendLedger(store, 'ledger.checkpoint', { seq: statement.seq, hash: statement.hash });
  return { ...statement, publicKey, signature };
}

/**
 * Check a checkpoint against the ledger as it is now.
 * → { ok, chain, signatureValid, entryMatches, signedBy, reason? }
 * `signedBy` is 'workspace' (the key in this home), 'other' (a different
 * key: refused), or 'unknown' (this home holds no key to compare against,
 * as after a restore of the data directory alone; not refused, but said).
 */
export function verifyCheckpoint(store, checkpoint, { home }) {
  const chain = verifyLedger(store);
  const result = { ok: false, chain, signatureValid: false, entryMatches: false, signedBy: 'unknown' };
  const shape = checkpointShapeError(checkpoint);
  if (shape) return { ...result, reason: shape };

  let key;
  try {
    key = crypto.createPublicKey(checkpoint.publicKey);
  } catch {
    return { ...result, reason: 'the checkpoint does not carry a readable public key' };
  }
  if (key.asymmetricKeyType !== 'ed25519') return { ...result, reason: 'the checkpoint is not signed with an Ed25519 key' };
  const { origin, seq, hash, at } = checkpoint;
  try {
    result.signatureValid = crypto.verify(null, checkpointMessage({ origin, seq, hash, at }), key, Buffer.from(checkpoint.signature, 'base64'));
  } catch {
    result.signatureValid = false; // a signature of the wrong shape is a signature that does not match
  }
  if (!result.signatureValid) return { ...result, reason: 'the signature does not match the checkpoint: it was altered, or signed by a different key than it names' };

  const own = workspacePublicKey(home);
  if (own) result.signedBy = spki(own).equals(spki(key)) ? 'workspace' : 'other';
  if (result.signedBy === 'other') {
    return { ...result, reason: `the checkpoint was signed by key ${keyFingerprint(key)}, not by this workspace's key ${keyFingerprint(own)}` };
  }

  const row = store.db.prepare('SELECT hash FROM ledger WHERE seq = ?').get(seq);
  if (!row) return { ...result, reason: `the ledger no longer has entry ${seq}: it was cut short after this checkpoint` };
  result.entryMatches = row.hash === hash;
  if (!result.entryMatches) return { ...result, reason: `entry ${seq} no longer has the hash this checkpoint signed: the record was rewritten` };
  // A matching hash on a chain that breaks earlier proves nothing about the
  // entries before it; the chain has to hold all the way up to the checkpoint.
  if (!chain.ok && chain.brokenAt <= seq) return { ...result, reason: `the chain breaks at entry ${chain.brokenAt}, before the checkpoint: ${chain.reason}` };
  return { ...result, ok: chain.ok, ...(chain.ok ? {} : { reason: chain.reason }) };
}

/** Short, stable name for a public key: the first 16 hex of SHA-256 over its DER encoding. */
export function keyFingerprint(key) {
  const object = typeof key === 'string' ? crypto.createPublicKey(key) : key;
  return crypto.createHash('sha256').update(spki(object)).digest('hex').slice(0, 16);
}

// The signed bytes: a context line, so a signature made here can never be
// replayed as a signature over anything else, then the four fields as
// canonical JSON, so an origin holding any character stays unambiguous.
function checkpointMessage({ origin, seq, hash, at }) {
  return Buffer.from(`${CHECKPOINT_CONTEXT}\n${canonicalJson({ origin, seq, hash, at })}`, 'utf8');
}

function checkpointShapeError(checkpoint) {
  if (checkpoint === null || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) return 'the file is not a checkpoint';
  if (typeof checkpoint.origin !== 'string') return 'the checkpoint has no origin';
  if (!Number.isSafeInteger(checkpoint.seq) || checkpoint.seq < 1) return 'the checkpoint has no entry number';
  if (typeof checkpoint.hash !== 'string' || !/^[a-f0-9]{64}$/.test(checkpoint.hash)) return 'the checkpoint has no SHA-256 hash';
  if (typeof checkpoint.at !== 'string' || !checkpoint.at) return 'the checkpoint has no timestamp';
  if (typeof checkpoint.publicKey !== 'string' || !checkpoint.publicKey) return 'the checkpoint has no public key';
  if (typeof checkpoint.signature !== 'string' || !checkpoint.signature) return 'the checkpoint has no signature';
  return null;
}

function loadOrCreateSigningKey(home) {
  const keyFile = path.join(home, SIGNING_KEY_FILE);
  const pubFile = path.join(home, SIGNING_PUB_FILE);
  if (!fs.existsSync(keyFile)) {
    const pair = crypto.generateKeyPairSync('ed25519');
    fs.mkdirSync(home, { recursive: true });
    try {
      // 'wx': if another process created the key in the meantime, keep theirs.
      fs.writeFileSync(keyFile, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
      tightenPermissions(keyFile, 0o600);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  let privateKey;
  try {
    privateKey = crypto.createPrivateKey(fs.readFileSync(keyFile, 'utf8'));
  } catch (err) {
    throw new Error(`The ledger signing key at ${keyFile} cannot be read (${oneLine(err.message)}). Move it aside to have a new one made; checkpoints signed with the old key will then be refused.`);
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error(`The ledger signing key at ${keyFile} is not an Ed25519 key.`);
  const publicKey = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
  // The .pub file is a convenience copy of what the private key already determines.
  if (!fs.existsSync(pubFile) || fs.readFileSync(pubFile, 'utf8') !== publicKey) fs.writeFileSync(pubFile, publicKey);
  return { privateKey, publicKey };
}

function workspacePublicKey(home) {
  for (const [file, read] of [
    [SIGNING_PUB_FILE, crypto.createPublicKey],
    [SIGNING_KEY_FILE, (pem) => crypto.createPublicKey(crypto.createPrivateKey(pem))],
  ]) {
    try {
      return read(fs.readFileSync(path.join(home, file), 'utf8'));
    } catch {
      // absent or unreadable: try the other file, then report "unknown"
    }
  }
  return null;
}

function spki(key) {
  return key.export({ type: 'spki', format: 'der' });
}

function parseData(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {}; // a damaged row still lists; verification is what reports it
  }
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function oneLine(value) {
  return String(value ?? 'unknown error').replace(/\s+/g, ' ').trim().slice(0, 240);
}
