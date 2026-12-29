import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { newId, now, tightenPermissions } from './util.js';
import { normalizeModelRecipe } from './model-recipes.js';
import { appendLedger, memoryTrail } from './ledger.js';
import { buildManifest } from './portability.js';
import { VaultError, VaultLockedError, openVault } from './vault.js';
import { openColumns, sealColumns } from './vault-columns.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS personas (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  system_prompt TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  temperature REAL,
  use_memory INTEGER NOT NULL DEFAULT 1,
  use_knowledge INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  persona_id TEXT,
  title TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  distilled_at TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  model_digest TEXT,
  tokens_in INTEGER,
  tokens_out INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, created_at);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  origin TEXT,
  source_conversation_id TEXT,
  updated_at TEXT,
  author_provider TEXT,
  author_model TEXT,
  valid_to TEXT,
  superseded_by TEXT,
  importance INTEGER
);
CREATE TABLE IF NOT EXISTS life_records (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  merchant TEXT NOT NULL DEFAULT '',
  amount REAL,
  currency TEXT,
  occurred_at TEXT,
  renews_at TEXT,
  confidence TEXT NOT NULL DEFAULT 'medium',
  source_platform TEXT NOT NULL DEFAULT 'email',
  external_id TEXT,
  subject TEXT NOT NULL DEFAULT '',
  sender TEXT NOT NULL DEFAULT '',
  excerpt TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_life_records_external
  ON life_records(source_platform, external_id, kind) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_life_records_kind ON life_records(kind, occurred_at);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  embedded INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  content TEXT NOT NULL,
  embedding TEXT
);
CREATE INDEX IF NOT EXISTS idx_chunks_document ON chunks(document_id, idx);
CREATE TABLE IF NOT EXISTS model_recipes (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  name TEXT NOT NULL,
  base TEXT NOT NULL,
  system TEXT NOT NULL DEFAULT '',
  parameters TEXT NOT NULL DEFAULT '{}',
  template TEXT NOT NULL DEFAULT '',
  license TEXT NOT NULL DEFAULT '',
  messages TEXT NOT NULL DEFAULT '[]',
  quantize TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_built_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_model_recipes_updated ON model_recipes(updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_model_recipes_name_nocase ON model_recipes(name COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS training_projects (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  base_model TEXT NOT NULL,
  target_persona_id TEXT,
  method TEXT NOT NULL DEFAULT 'sft-lora',
  status TEXT NOT NULL DEFAULT 'draft',
  consent TEXT NOT NULL DEFAULT '{}',
  source_conversations TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (target_persona_id) REFERENCES personas(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_training_projects_updated ON training_projects(updated_at DESC);
CREATE TABLE IF NOT EXISTS training_examples (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  system TEXT NOT NULL DEFAULT '',
  user TEXT NOT NULL,
  assistant TEXT NOT NULL,
  provenance TEXT NOT NULL DEFAULT '{}',
  included INTEGER NOT NULL DEFAULT 1,
  reviewed INTEGER NOT NULL DEFAULT 0,
  risk_flags TEXT NOT NULL DEFAULT '[]',
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES training_projects(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_training_examples_project ON training_examples(project_id, created_at);
CREATE TABLE IF NOT EXISTS training_datasets (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  format TEXT NOT NULL,
  hash TEXT NOT NULL,
  manifest TEXT NOT NULL,
  train_jsonl TEXT NOT NULL,
  eval_jsonl TEXT NOT NULL,
  train_count INTEGER NOT NULL,
  eval_count INTEGER NOT NULL,
  consent TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES training_projects(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_training_datasets_project ON training_datasets(project_id, created_at DESC);
CREATE TABLE IF NOT EXISTS training_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  dataset_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  remote_job_id TEXT,
  status TEXT NOT NULL,
  progress REAL,
  stage TEXT NOT NULL DEFAULT '',
  hyperparameters TEXT NOT NULL DEFAULT '{}',
  submission_consent TEXT NOT NULL DEFAULT '{}',
  metrics TEXT NOT NULL DEFAULT '{}',
  artifact TEXT,
  error TEXT,
  evaluation_decision TEXT,
  evaluation_notes TEXT NOT NULL DEFAULT '',
  deployed_persona_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  deployed_at TEXT,
  FOREIGN KEY (project_id) REFERENCES training_projects(id) ON DELETE CASCADE,
  FOREIGN KEY (dataset_id) REFERENCES training_datasets(id) ON DELETE CASCADE,
  FOREIGN KEY (deployed_persona_id) REFERENCES personas(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_training_runs_project ON training_runs(project_id, created_at DESC);
CREATE TABLE IF NOT EXISTS ledger (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_kind ON ledger(kind, seq);
CREATE TABLE IF NOT EXISTS ledger_imported (
  archive_digest TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  PRIMARY KEY (archive_digest, seq)
);
CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger
BEGIN SELECT RAISE(ABORT, 'the activity ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger
BEGIN SELECT RAISE(ABORT, 'the activity ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_imported_no_update BEFORE UPDATE ON ledger_imported
BEGIN SELECT RAISE(ABORT, 'an imported ledger is read-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_imported_no_delete BEFORE DELETE ON ledger_imported
BEGIN SELECT RAISE(ABORT, 'an imported ledger is read-only'); END;
CREATE TABLE IF NOT EXISTS vault (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  format TEXT NOT NULL,
  cipher TEXT NOT NULL,
  kdf TEXT NOT NULL,
  kdf_n INTEGER NOT NULL,
  kdf_r INTEGER NOT NULL,
  kdf_p INTEGER NOT NULL,
  salt TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  key_check TEXT NOT NULL,
  created_at TEXT NOT NULL,
  rewrapped_at TEXT
);
`;

/**
 * Open the workspace database. `vault` is the opened vault (src/vault.js)
 * of a workspace that is encrypted at rest (ADR-32): see `unlockVault`. A
 * workspace whose `vault` table holds a row is not opened without it.
 */
export function openDb(dataDir, { vault = null } = {}) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  tightenPermissions(dataDir, 0o700);
  const dbFile = path.join(dataDir, 'sovereign.db');
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout = 5000;');
  // The vault row is the truth about whether this workspace is encrypted, not
  // a config key: a copied database cannot be "switched off" by editing a
  // file. The check comes before the schema is touched and before any other
  // statement, so a refused open has read nothing protected and written
  // nothing.
  let activeVault;
  try {
    activeVault = vaultFor(db, vault);
  } catch (err) {
    db.close();
    throw err;
  }
  // "Deletion is deletion" must hold at the byte level too: zero freed pages
  // so struck memories and purged rows don't linger as recoverable residue.
  // (WAL frames still recycle on their own schedule. Sealing what is stored
  // is the vault's job when it is on; operating-system disk encryption
  // covers what the vault leaves readable. See docs/OPERATIONS.md.)
  db.exec('PRAGMA secure_delete = ON;');
  // Keep enforcement enabled for compatible/future schemas. The current
  // tables predate FK clauses, so Store methods still own manual cascades.
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  // The ledger tables and their triggers live in SCHEMA (ADR-30). The triggers
  // make this program's own connection unable to rewrite or drop a recorded
  // act. They are not a lock: anyone who can write the database file can drop
  // a trigger first, which is why integrity rests on the hash chain and on a
  // checkpoint kept elsewhere (see src/ledger.js), not on them.
  //
  // The `vault` table is created empty for every workspace; "sovereign vault
  // on" is what puts the one row in it.
  db.exec(SCHEMA);
  ensureColumn(db, 'training_examples', 'reviewed', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'training_runs', 'submission_consent', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, 'conversations', 'external_id', 'TEXT');
  ensureColumn(db, 'conversations', 'source_platform', 'TEXT');
  // Memory provenance (v0.5). NULL is meaningful on migrated rows: origin and
  // updated_at were not tracked before this version, and claiming "manual" or
  // "never edited" for pre-existing memories would be fabricated provenance.
  ensureColumn(db, 'memories', 'origin', 'TEXT');
  ensureColumn(db, 'memories', 'source_conversation_id', 'TEXT');
  ensureColumn(db, 'memories', 'updated_at', 'TEXT');
  // Which model wrote a machine-authored memory (v0.5.x). NULL on manual
  // rows (the author is the human) and on rows that predate tracking.
  ensureColumn(db, 'memories', 'author_provider', 'TEXT');
  ensureColumn(db, 'memories', 'author_model', 'TEXT');
  // Memory that keeps time (ADR-28). A memory is current from created_at
  // until valid_to; NULL valid_to means "still current", which is what every
  // row written before these columns existed reads as. superseded_by names
  // the memory that replaced it — a pointer, not a foreign key: the successor
  // may since have been struck, and then the pointer is cleared while valid_to
  // stays. importance is 1-10 as rated by the model that wrote the memory;
  // NULL means unrated (manual notes, older rows) and is never backfilled.
  ensureColumn(db, 'memories', 'valid_to', 'TEXT');
  ensureColumn(db, 'memories', 'superseded_by', 'TEXT');
  ensureColumn(db, 'memories', 'importance', 'INTEGER');
  // Which exact weights produced an assistant reply: the Ollama model digest
  // when resolvable, NULL otherwise (remote providers expose no digest —
  // reported as unknown, not guessed).
  ensureColumn(db, 'messages', 'model_digest', 'TEXT');
  // When an imported conversation was last swept for durable memories
  // ("sovereign distill") — set even when the sweep found nothing, so
  // re-running distillation is idempotent instead of re-billing every chat.
  ensureColumn(db, 'conversations', 'distilled_at', 'TEXT');
  // Tools in chat (ADR-33), both columns here and nowhere in SCHEMA.
  // personas.use_tools: whether this persona's model may call the read-only
  // tools in src/tools/. 0 on every existing row and every seeded persona:
  // nobody gets tools they did not turn on.
  // messages.tool_calls: JSON text, `[{ name, args, ok, summary }]`, the
  // lookups an assistant reply made, so the transcript can show them after a
  // reload. NULL means none were made, or the reply predates the column. It
  // holds the model's search words and a one-line summary of each result,
  // never the result itself.
  ensureColumn(db, 'personas', 'use_tools', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'messages', 'tool_calls', 'TEXT');
  // Partial index: only imported conversations carry an external_id, and this
  // is what makes re-importing the same export idempotent instead of
  // duplicating every conversation on a second run.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_external ON conversations(source_platform, external_id) WHERE external_id IS NOT NULL');
  for (const file of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
    if (fs.existsSync(file)) tightenPermissions(file, 0o600);
  }
  return new Store(db, activeVault);
}

function vaultRowOf(db) {
  // A database made before the vault existed has no such table yet.
  const table = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'vault'").get();
  return table ? (db.prepare('SELECT * FROM vault WHERE id = 1').get() ?? null) : null;
}

function vaultFor(db, vault) {
  const row = vaultRowOf(db);
  if (!row) return null;
  if (!vault) throw new VaultLockedError();
  if (vault.keyCheck !== row.key_check) {
    throw new VaultError("The key supplied belongs to a different vault, not this workspace's. Nothing was opened.");
  }
  return vault;
}

/**
 * The stored vault row of the workspace in `dataDir`, or null when it is not
 * encrypted at rest (or does not exist yet). Reads through a read-only
 * connection and needs no passphrase: the row holds the wrapped key and how
 * to derive its wrapping key, never the key itself.
 */
export function readVaultRow(dataDir) {
  const dbFile = path.join(dataDir, 'sovereign.db');
  if (!fs.existsSync(dbFile)) return null;
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    return vaultRowOf(db);
  } finally {
    db.close();
  }
}

/**
 * The opened vault for `openDb`, or null when the workspace is not encrypted.
 * Throws VaultLockedError when it is and no passphrase was given, and
 * VaultPassphraseError when the passphrase is wrong; either way nothing has
 * been read or written.
 */
export function unlockVault(dataDir, passphrase) {
  const row = readVaultRow(dataDir);
  if (!row) return null;
  if (typeof passphrase !== 'string' || !passphrase) throw new VaultLockedError();
  return openVault(row, passphrase);
}

/**
 * How a memory entered the system. NULL (pre-v0.5 rows and imports of older
 * exports) means "recorded before provenance tracking" — deliberately not
 * backfilled to 'manual', which would be fabricated provenance.
 */
// 'tool' is a note written through the MCP server: another program asked for
// it, usually on a model's say-so, so it is not recorded as typed by the owner.
export const MEMORY_ORIGINS = new Set(['manual', 'extracted', 'distilled', 'tool']);

/** Structured facts extracted from imported life data (Life Import rails). */
export const LIFE_RECORD_KINDS = new Set(['receipt', 'subscription', 'renewal', 'booking']);
export const LIFE_RECORD_CONFIDENCES = new Set(['high', 'medium']);

function ensureColumn(db, table, column, definition) {
  const exists = db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export class Store {
  constructor(db, vault = null) {
    this.db = db;
    // The opened vault when this workspace is encrypted at rest, else null.
    // It holds the data key in a private field; nothing here can print it.
    this.vault = vault;
    this.vaultCheckedAt = null;
    this.knowledgeRevision = 0;
    // Mirrors config `ledger.enabled`; whoever opens the store with a config
    // in hand (the server, the MCP bridge, the CLI) sets it. A store opened
    // bare records, which is the config default.
    this.ledgerEnabled = true;
    this.conversationRevision = 0;
  }

  // ---- The vault (ADR-32) ----
  //
  // Every method below that writes a protected column (src/vault-columns.js)
  // passes its row through sealRow first, and every method that reads one
  // passes what SQLite returned through openRow or openRows. With the vault
  // off all three hand back what they were given.

  /** Whether this workspace is encrypted at rest. */
  get encryptedAtRest() {
    return this.vault !== null;
  }

  /** A copy of `row` with its protected columns sealed, ready to bind. The caller's row stays readable. */
  sealRow(table, row) {
    this.assertVaultUnchanged();
    return this.vault ? sealColumns(this.vault, table, row) : row;
  }

  /** `row` (or undefined) as SQLite returned it, with its protected columns opened. */
  openRow(table, row) {
    this.assertVaultUnchanged();
    return this.vault && row ? openColumns(this.vault, table, row) : row;
  }

  openRows(table, rows) {
    this.assertVaultUnchanged();
    if (this.vault) for (const row of rows) openColumns(this.vault, table, row);
    return rows;
  }

  /**
   * Refuse to go on when ANOTHER process turned the vault on or off, or
   * re-keyed it, while this one was running. Without this a server or an MCP
   * bridge left running through "sovereign vault on" would keep writing rows
   * unsealed, and one left running through "vault off" then "vault on" would
   * seal new rows under a key that no longer exists. `PRAGMA data_version`
   * moves only when another connection commits, so the row is re-read only
   * then. LIMIT: the check and the write that follows are two statements, so
   * a change committed in the instant between them is not caught until the
   * next call; "vault on" and "vault off" also refuse to run while a server
   * answers, and a build from before the vault has no such check at all.
   */
  assertVaultUnchanged() {
    this.dataVersionQuery ??= this.db.prepare('PRAGMA data_version');
    const version = Number(this.dataVersionQuery.get().data_version);
    if (version === this.vaultCheckedAt) return;
    const row = this.db.prepare('SELECT key_check FROM vault WHERE id = 1').get();
    if ((row?.key_check ?? null) !== (this.vault?.keyCheck ?? null)) {
      throw new VaultError(
        'Encryption at rest was turned on, turned off or re-keyed for this workspace by another process while this one was running. ' +
          'Nothing more is read or written here: stop this process and start it again.'
      );
    }
    this.vaultCheckedAt = version;
  }

  // `memories` counts current memories only: superseded ones are kept on
  // disk but are not part of what the AI knows now (ADR-28).
  getCounts() {
    const row = this.db
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM personas) AS personas,
          (SELECT COUNT(*) FROM conversations) AS conversations,
          (SELECT COUNT(*) FROM documents) AS documents,
          (SELECT COUNT(*) FROM memories WHERE valid_to IS NULL) AS memories,
          (SELECT COUNT(*) FROM training_projects) AS training_projects`
      )
      .get();
    return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)]));
  }

  /** Largest approved (locked) training dataset across all projects, for the model-fit/fine-tune recommendation. */
  getFineTuningReadiness() {
    const row = this.db.prepare('SELECT MAX(train_count) AS maxTrainCount FROM training_datasets').get();
    return { maxTrainCount: row.maxTrainCount === null ? 0 : Number(row.maxTrainCount) };
  }

  isEmptyExceptPersonas() {
    const row = this.db.prepare(
      `SELECT
        (SELECT COUNT(*) FROM conversations) +
        (SELECT COUNT(*) FROM messages) +
        (SELECT COUNT(*) FROM memories) +
        (SELECT COUNT(*) FROM documents) +
        (SELECT COUNT(*) FROM chunks) +
        (SELECT COUNT(*) FROM model_recipes) +
        (SELECT COUNT(*) FROM training_projects) +
        (SELECT COUNT(*) FROM training_examples) +
        (SELECT COUNT(*) FROM training_datasets) +
        (SELECT COUNT(*) FROM training_runs) AS count`
    ).get();
    return Number(row.count) === 0;
  }

  getKnowledgeVersion() {
    const external = Number(this.db.prepare('PRAGMA data_version').get().data_version);
    return `${this.knowledgeRevision}:${external}`;
  }

  /**
   * Cheap change signal for anything derived from conversations and messages
   * (the conversation search index). Two halves, because neither is enough
   * alone: the counter is bumped by every method here that writes or deletes
   * a conversation or a message, and `PRAGMA data_version` moves when ANOTHER
   * connection commits to the same file (the CLI importing while the server
   * runs) but never for this connection's own writes. data_version is
   * file-wide, so an outside write to any table also reads as a change — the
   * index is then rebuilt once more than strictly needed, never once less.
   */
  getConversationVersion() {
    const external = Number(this.db.prepare('PRAGMA data_version').get().data_version);
    return `${this.conversationRevision}:${external}`;
  }

  // ---- Personas ----
  listPersonas() {
    return this.openRows('personas', this.db.prepare('SELECT * FROM personas ORDER BY created_at').all());
  }

  getPersona(id) {
    return this.openRow('personas', this.db.prepare('SELECT * FROM personas WHERE id = ?').get(id));
  }

  createPersona(p) {
    const row = {
      id: p.id ?? newId(),
      name: p.name,
      description: p.description ?? '',
      system_prompt: p.system_prompt,
      provider: p.provider ?? null,
      model: p.model ?? null,
      temperature: p.temperature ?? null,
      use_memory: p.use_memory ? 1 : 0,
      use_knowledge: p.use_knowledge ? 1 : 0,
      use_tools: p.use_tools ? 1 : 0,
      created_at: now(),
      updated_at: now(),
    };
    this.db
      .prepare(
        `INSERT INTO personas (id, name, description, system_prompt, provider, model, temperature, use_memory, use_knowledge, use_tools, created_at, updated_at)
         VALUES (:id, :name, :description, :system_prompt, :provider, :model, :temperature, :use_memory, :use_knowledge, :use_tools, :created_at, :updated_at)`
      )
      .run(this.sealRow('personas', row));
    return this.getPersona(row.id);
  }

  updatePersona(id, p) {
    const existing = this.getPersona(id);
    if (!existing) return null;
    const row = {
      id,
      name: p.name ?? existing.name,
      description: p.description ?? existing.description,
      system_prompt: p.system_prompt ?? existing.system_prompt,
      provider: p.provider !== undefined ? p.provider : existing.provider,
      model: p.model !== undefined ? p.model : existing.model,
      temperature: p.temperature !== undefined ? p.temperature : existing.temperature,
      use_memory: p.use_memory !== undefined ? (p.use_memory ? 1 : 0) : existing.use_memory,
      use_knowledge: p.use_knowledge !== undefined ? (p.use_knowledge ? 1 : 0) : existing.use_knowledge,
      use_tools: p.use_tools !== undefined ? (p.use_tools ? 1 : 0) : existing.use_tools,
      updated_at: now(),
    };
    this.db
      .prepare(
        `UPDATE personas SET name=:name, description=:description, system_prompt=:system_prompt, provider=:provider,
         model=:model, temperature=:temperature, use_memory=:use_memory, use_knowledge=:use_knowledge, use_tools=:use_tools, updated_at=:updated_at
         WHERE id=:id`
      )
      .run(this.sealRow('personas', row));
    return this.getPersona(id);
  }

  deletePersona(id) {
    const result = atomic(this.db, () => {
      this.db.prepare('UPDATE conversations SET persona_id = NULL WHERE persona_id = ?').run(id);
      return this.db.prepare('DELETE FROM personas WHERE id = ?').run(id);
    });
    this.conversationRevision++;
    return result;
  }

  // ---- Conversations ----
  listConversations() {
    return this.openRows('conversations', this.db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC').all());
  }

  getConversation(id) {
    return this.openRow('conversations', this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id));
  }

  createConversation({ persona_id, title = '' }) {
    const row = { id: newId(), persona_id: persona_id ?? null, title, created_at: now(), updated_at: now() };
    this.db
      .prepare('INSERT INTO conversations (id, persona_id, title, created_at, updated_at) VALUES (:id, :persona_id, :title, :created_at, :updated_at)')
      .run(this.sealRow('conversations', row));
    this.conversationRevision++;
    return this.getConversation(row.id);
  }

  touchConversation(id, title) {
    if (title !== undefined) {
      const sealed = this.sealRow('conversations', { id, title });
      this.db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?').run(sealed.title, now(), id);
    } else {
      this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now(), id);
    }
    this.conversationRevision++;
  }

  renameConversation(id, title) {
    const sealed = this.sealRow('conversations', { id, title });
    const result = this.db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?').run(sealed.title, now(), id);
    this.conversationRevision++;
    return result.changes ? this.getConversation(id) : null;
  }

  deleteConversation(id) {
    const result = atomic(this.db, () => {
      this.db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id);
      return this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
    });
    if (result.changes) appendLedger(this, 'conversation.delete', { id });
    this.conversationRevision++;
    return result;
  }

  /** Idempotency check for chat-history import: has this external conversation already been imported? */
  findConversationByExternalId(sourcePlatform, externalId) {
    if (!sourcePlatform || !externalId) return null;
    const row = this.db.prepare('SELECT * FROM conversations WHERE source_platform = ? AND external_id = ?').get(sourcePlatform, externalId);
    return this.openRow('conversations', row) ?? null;
  }

  /**
   * Create a conversation from an imported chat history. Unlike
   * createConversation (used by the live chat flow), this preserves the
   * source platform's own timestamps and external id rather than stamping
   * "now" — an imported conversation should sort and read like it did on
   * the platform it came from.
   */
  importConversation({ persona_id = null, title = '', external_id, source_platform, created_at, updated_at }) {
    const row = {
      id: newId(),
      persona_id,
      title,
      created_at: created_at ?? now(),
      updated_at: updated_at ?? created_at ?? now(),
      external_id: external_id ?? null,
      source_platform: source_platform ?? null,
    };
    this.db
      .prepare(
        `INSERT INTO conversations (id, persona_id, title, created_at, updated_at, external_id, source_platform)
         VALUES (:id, :persona_id, :title, :created_at, :updated_at, :external_id, :source_platform)`
      )
      .run(this.sealRow('conversations', row));
    this.conversationRevision++;
    return this.getConversation(row.id);
  }

  /**
   * Current-memory counts by provenance origin; NULL origins report as
   * 'untracked'. `total` and the per-origin figures cover current memories
   * only; `superseded` is reported separately — kept on disk, never sent to
   * a model.
   */
  memoryOriginCounts() {
    const counts = { manual: 0, extracted: 0, distilled: 0, tool: 0, untracked: 0, total: 0, superseded: 0 };
    const rows = this.db
      .prepare(
        "SELECT COALESCE(origin, 'untracked') AS origin, COUNT(*) AS n FROM memories WHERE valid_to IS NULL GROUP BY COALESCE(origin, 'untracked')"
      )
      .all();
    for (const row of rows) {
      if (row.origin in counts) counts[row.origin] = Number(row.n);
      counts.total += Number(row.n);
    }
    counts.superseded = Number(this.db.prepare('SELECT COUNT(*) AS n FROM memories WHERE valid_to IS NOT NULL').get().n);
    return counts;
  }

  /** Per-platform imported-conversation counts and how many still await distillation. */
  importPlatformStats() {
    return this.db
      .prepare(
        `SELECT source_platform AS platform, COUNT(*) AS conversations,
                SUM(CASE WHEN distilled_at IS NULL THEN 1 ELSE 0 END) AS undistilled
         FROM conversations WHERE source_platform IS NOT NULL
         GROUP BY source_platform ORDER BY conversations DESC`
      )
      .all()
      .map((row) => ({ platform: row.platform, conversations: Number(row.conversations), undistilled: Number(row.undistilled) }));
  }

  /** Imported conversations that have not yet been swept for durable memories. */
  listDistillableConversations({ redo = false } = {}) {
    const where = redo
      ? 'WHERE source_platform IS NOT NULL'
      : 'WHERE source_platform IS NOT NULL AND distilled_at IS NULL';
    return this.openRows('conversations', this.db.prepare(`SELECT * FROM conversations ${where} ORDER BY created_at, rowid`).all());
  }

  markConversationDistilled(id) {
    this.db.prepare('UPDATE conversations SET distilled_at = ? WHERE id = ?').run(now(), id);
    this.conversationRevision++;
  }

  // ---- Messages ----
  listMessages(conversationId) {
    return this.openRows(
      'messages',
      this.db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid').all(conversationId)
    );
  }

  getMessage(id) {
    return this.openRow('messages', this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id)) ?? null;
  }

  countMessages() {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n);
  }

  /**
   * The newest `limit` messages across every conversation, with only the
   * columns the conversation search index reads. "Newest" is by each
   * message's own timestamp, and imported history keeps the dates it had on
   * the platform it came from — so when a workspace holds more than `limit`
   * messages, the ones left out are the oldest by date, not the latest to
   * arrive. The inner query sorts ids only, so the sort never carries message
   * bodies.
   */
  listRecentMessages(limit) {
    const rows = this.db
      .prepare(
        `SELECT id, conversation_id, role, content, created_at FROM messages
         WHERE rowid IN (SELECT rowid FROM messages ORDER BY created_at DESC, rowid DESC LIMIT ?)`
      )
      .all(limit);
    return this.openRows('messages', rows);
  }

  addMessage(m) {
    const row = {
      id: m.id ?? newId(),
      conversation_id: m.conversation_id,
      role: m.role,
      content: m.content,
      provider: m.provider ?? null,
      model: m.model ?? null,
      model_digest: m.model_digest ?? null,
      tokens_in: m.tokens_in ?? null,
      tokens_out: m.tokens_out ?? null,
      created_at: now(),
      // JSON text of the lookups this reply made (ADR-33), or null.
      tool_calls: m.tool_calls ?? null,
    };
    this.db
      .prepare(
        `INSERT INTO messages (id, conversation_id, role, content, provider, model, model_digest, tokens_in, tokens_out, created_at, tool_calls)
         VALUES (:id, :conversation_id, :role, :content, :provider, :model, :model_digest, :tokens_in, :tokens_out, :created_at, :tool_calls)`
      )
      .run(this.sealRow('messages', row));
    this.conversationRevision++;
    return row;
  }

  /** Same as addMessage, but preserves the source platform's original timestamp instead of stamping "now". */
  importMessage({ conversation_id, role, content, created_at }) {
    const row = {
      id: newId(),
      conversation_id,
      role,
      content,
      provider: null,
      model: null,
      model_digest: null,
      tokens_in: null,
      tokens_out: null,
      created_at: created_at ?? now(),
    };
    this.db
      .prepare(
        `INSERT INTO messages (id, conversation_id, role, content, provider, model, model_digest, tokens_in, tokens_out, created_at)
         VALUES (:id, :conversation_id, :role, :content, :provider, :model, :model_digest, :tokens_in, :tokens_out, :created_at)`
      )
      .run(this.sealRow('messages', row));
    this.conversationRevision++;
    return row;
  }

  // ---- Memories (long-term notes) ----
  /** Every memory, current and superseded — the Memory view and the export show all of it. */
  listMemories() {
    return this.openRows('memories', this.db.prepare('SELECT * FROM memories ORDER BY created_at').all());
  }

  /**
   * What the AI knows now: memories that have not been superseded, oldest
   * first. Everything that feeds a model reads this, never listMemories().
   * With `limit`, the most recent N current memories (still oldest first).
   */
  listActiveMemories({ limit } = {}) {
    if (limit === undefined) {
      return this.openRows('memories', this.db.prepare('SELECT * FROM memories WHERE valid_to IS NULL ORDER BY created_at, rowid').all());
    }
    const bounded = Math.max(1, Math.min(10_000, Number(limit) || 1000));
    const newest = this.db
      .prepare('SELECT * FROM memories WHERE valid_to IS NULL ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(bounded);
    return this.openRows('memories', newest).reverse();
  }

  getMemory(id) {
    return this.openRow('memories', this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id)) ?? null;
  }

  addMemory(
    content,
    { origin = 'manual', sourceConversationId = null, authorProvider = null, authorModel = null, importance = null } = {}
  ) {
    if (!MEMORY_ORIGINS.has(origin)) throw new Error(`Unknown memory origin "${origin}"`);
    if (importance !== null && (!Number.isInteger(importance) || importance < 1 || importance > 10)) {
      throw new Error('Memory importance must be an integer from 1 to 10, or null for unrated');
    }
    const row = {
      id: newId(),
      content,
      created_at: now(),
      origin,
      source_conversation_id: sourceConversationId,
      updated_at: null,
      author_provider: authorProvider,
      author_model: authorModel,
      valid_to: null,
      superseded_by: null,
      importance,
    };
    this.db
      .prepare(
        `INSERT INTO memories (id, content, created_at, origin, source_conversation_id, updated_at, author_provider, author_model, valid_to, superseded_by, importance)
         VALUES (:id, :content, :created_at, :origin, :source_conversation_id, :updated_at, :author_provider, :author_model, :valid_to, :superseded_by, :importance)`
      )
      .run(this.sealRow('memories', row));
    appendLedger(this, 'memory.add', { id: row.id, origin, authorProvider, authorModel });
    return row;
  }

  updateMemory(id, content) {
    const sealed = this.sealRow('memories', { id, content });
    const result = this.db.prepare('UPDATE memories SET content = ?, updated_at = ? WHERE id = ?').run(sealed.content, now(), id);
    if (!result.changes) return null;
    appendLedger(this, 'memory.edit', { id });
    return this.getMemory(id);
  }

  /**
   * Mark `oldId` as replaced by `newId`: the old memory stops being current
   * (valid_to = now) and points at its successor. It stays on disk and in the
   * export until it is struck. Refuses anything that would make the record
   * ambiguous: a memory replacing itself, a missing memory on either side, or
   * a memory that is itself no longer current on either side (which is also
   * what rules out a cycle).
   */
  supersedeMemory(oldId, newId) {
    if (oldId === newId) throw new Error('A memory cannot supersede itself');
    const old = this.getMemory(oldId);
    if (!old) throw new Error(`Cannot supersede memory "${oldId}": it does not exist`);
    const successor = this.getMemory(newId);
    if (!successor) throw new Error(`Cannot supersede with memory "${newId}": it does not exist`);
    if (old.valid_to !== null) throw new Error(`Memory "${oldId}" is already superseded; restore it first`);
    if (successor.valid_to !== null) throw new Error(`Memory "${newId}" is itself superseded and cannot replace another`);
    this.db.prepare('UPDATE memories SET valid_to = ?, superseded_by = ? WHERE id = ?').run(now(), newId, oldId);
    return this.getMemory(oldId);
  }

  /**
   * Make a superseded memory current again. The memory that replaced it is
   * left as it is, so both are current afterwards — which of the two is true
   * is the owner's call, not this method's. Returns null when the id is unknown.
   */
  restoreMemory(id) {
    const result = this.db.prepare('UPDATE memories SET valid_to = NULL, superseded_by = NULL WHERE id = ?').run(id);
    return result.changes ? this.getMemory(id) : null;
  }

  /**
   * Strike a memory. Pointers that name it are cleared, but a memory it had
   * replaced STAYS superseded (valid_to is untouched): striking the newer
   * note must not silently bring an out-of-date one back into the prompt.
   * Restoring that older note is an explicit act (restoreMemory).
   *
   * The ledger line says where it had already been sent (GDPR Art. 17(2)
   * asks the same of a controller): striking removes the text here, with
   * secure_delete zeroing the bytes, and it cannot recall what a provider
   * received. `sentTo` knows only the sends this ledger and any imported
   * ledger recorded; an empty list is "no recorded send", not proof it
   * never left.
   */
  deleteMemory(id) {
    let struck = 0;
    atomic(this.db, () => {
      this.db.prepare('UPDATE memories SET superseded_by = NULL WHERE superseded_by = ?').run(id);
      struck = Number(this.db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes);
    });
    if (!struck || !this.ledgerEnabled) return;
    let sentTo = [];
    try {
      sentTo = memoryTrail(this, id).sentTo.map(({ host, times, lastAt }) => ({ host, times, lastAt }));
    } catch {
      // A trail that cannot be read must not block the strike, or hide that it happened.
    }
    appendLedger(this, 'memory.strike', { id, sentTo });
  }

  /** Run several Store writes as one unit: all of them land, or none does. */
  atomic(action) {
    return atomic(this.db, action);
  }

  // ---- Life records (extracted from imported life data, e.g. email) ----
  findLifeRecordByExternal(sourcePlatform, externalId, kind) {
    if (!externalId) return null;
    const row = this.db
      .prepare('SELECT * FROM life_records WHERE source_platform = ? AND external_id = ? AND kind = ?')
      .get(sourcePlatform, externalId, kind);
    return this.openRow('life_records', row) ?? null;
  }

  addLifeRecord(record) {
    if (!LIFE_RECORD_KINDS.has(record.kind)) throw new Error(`Unknown life record kind "${record.kind}"`);
    if (!LIFE_RECORD_CONFIDENCES.has(record.confidence ?? 'medium')) {
      throw new Error(`Unknown life record confidence "${record.confidence}"`);
    }
    const row = {
      id: newId(),
      kind: record.kind,
      merchant: record.merchant ?? '',
      amount: record.amount ?? null,
      currency: record.currency ?? null,
      occurred_at: record.occurredAt ?? null,
      renews_at: record.renewsAt ?? null,
      confidence: record.confidence ?? 'medium',
      source_platform: record.sourcePlatform ?? 'email',
      external_id: record.externalId ?? null,
      subject: record.subject ?? '',
      sender: record.sender ?? '',
      excerpt: record.excerpt ?? '',
      created_at: now(),
    };
    this.db
      .prepare(
        `INSERT INTO life_records (id, kind, merchant, amount, currency, occurred_at, renews_at, confidence, source_platform, external_id, subject, sender, excerpt, created_at)
         VALUES (:id, :kind, :merchant, :amount, :currency, :occurred_at, :renews_at, :confidence, :source_platform, :external_id, :subject, :sender, :excerpt, :created_at)`
      )
      .run(this.sealRow('life_records', row));
    return row;
  }

  listLifeRecords({ kind } = {}) {
    const rows = kind
      ? this.db.prepare('SELECT * FROM life_records WHERE kind = ? ORDER BY occurred_at, rowid').all(kind)
      : this.db.prepare('SELECT * FROM life_records ORDER BY occurred_at, rowid').all();
    return this.openRows('life_records', rows);
  }

  deleteLifeRecord(id) {
    this.db.prepare('DELETE FROM life_records WHERE id = ?').run(id);
  }

  // ---- Documents & chunks (knowledge base) ----
  listDocuments() {
    return this.openRows('documents', this.db.prepare('SELECT * FROM documents ORDER BY created_at DESC').all());
  }

  addDocument({ name, size, chunks, embedded }) {
    const doc = { id: newId(), name, size, chunk_count: chunks.length, embedded: embedded ? 1 : 0, created_at: now() };
    const result = atomic(this.db, () => {
      this.db
        .prepare('INSERT INTO documents (id, name, size, chunk_count, embedded, created_at) VALUES (:id, :name, :size, :chunk_count, :embedded, :created_at)')
        .run(this.sealRow('documents', doc));
      const insert = this.db.prepare('INSERT INTO chunks (id, document_id, idx, content, embedding) VALUES (:id, :document_id, :idx, :content, :embedding)');
      for (let i = 0; i < chunks.length; i++) {
        insert.run(
          this.sealRow('chunks', {
            id: newId(),
            document_id: doc.id,
            idx: i,
            content: chunks[i].content,
            embedding: chunks[i].embedding ? JSON.stringify(chunks[i].embedding) : null,
          })
        );
      }
      return doc;
    });
    this.knowledgeRevision++;
    appendLedger(this, 'document.add', { id: doc.id, chunks: chunks.length });
    return result;
  }

  deleteDocument(id) {
    const result = atomic(this.db, () => {
      this.db.prepare('DELETE FROM chunks WHERE document_id = ?').run(id);
      return this.db.prepare('DELETE FROM documents WHERE id = ?').run(id);
    });
    if (result.changes) {
      this.knowledgeRevision++;
      appendLedger(this, 'document.delete', { id });
    }
    return result;
  }

  // The document name is attached here, not selected through the join: a
  // sealed name opens only as documents.name of its own row, so it is read
  // (and opened) by listDocuments and matched to each chunk by id. The join
  // stays, so a chunk whose document is gone is still left out.
  listAllChunks() {
    const names = new Map(this.listDocuments().map((document) => [document.id, document.name]));
    const rows = this.db
      .prepare(
        `SELECT chunks.id, chunks.document_id, chunks.idx, chunks.content, chunks.embedding
         FROM chunks JOIN documents ON documents.id = chunks.document_id`
      )
      .all();
    for (const row of this.openRows('chunks', rows)) row.document_name = names.get(row.document_id);
    return rows;
  }

  // ---- Model Studio recipes ----
  listModelRecipes() {
    return this.openRows('model_recipes', this.db.prepare('SELECT * FROM model_recipes ORDER BY updated_at DESC, rowid DESC').all()).map(
      modelRecipeFromRow
    );
  }

  listModelRecipeSummaries() {
    const rows = this.db.prepare(
      `SELECT id, title, name, base, quantize, created_at, updated_at, last_built_at
       FROM model_recipes
       ORDER BY updated_at DESC, rowid DESC`
    ).all();
    return this.openRows('model_recipes', rows);
  }

  getModelRecipe(id) {
    const row = this.openRow('model_recipes', this.db.prepare('SELECT * FROM model_recipes WHERE id = ?').get(id));
    return row ? modelRecipeFromRow(row) : null;
  }

  // `name` is the one piece of a recipe that stays plain when the vault is
  // on (src/vault-columns.js), which is what lets SQL find it and the unique
  // index refuse a second recipe of the same name.
  findModelRecipeByName(name) {
    const row = this.db
      .prepare('SELECT * FROM model_recipes WHERE name = ? COLLATE NOCASE LIMIT 1')
      .get(name);
    return row ? modelRecipeFromRow(this.openRow('model_recipes', row)) : null;
  }

  createModelRecipe(recipe) {
    const normalized = normalizeModelRecipe(recipe);
    if (this.findModelRecipeByName(normalized.name)) throw new ModelRecipeConflictError(normalized.name);
    const stamp = now();
    const row = modelRecipeToRow({
      ...normalized,
      id: recipe.id ?? newId(),
      created_at: stamp,
      updated_at: stamp,
      last_built_at: recipe.last_built_at ?? null,
    });
    try {
      this.db.prepare(
        `INSERT INTO model_recipes
         (id, title, name, base, system, parameters, template, license, messages, quantize, created_at, updated_at, last_built_at)
         VALUES (:id, :title, :name, :base, :system, :parameters, :template, :license, :messages, :quantize, :created_at, :updated_at, :last_built_at)`
      ).run(this.sealRow('model_recipes', row));
    } catch (err) {
      rethrowModelRecipeNameConflict(err, normalized.name);
    }
    return this.getModelRecipe(row.id);
  }

  updateModelRecipe(id, update) {
    const existing = this.getModelRecipe(id);
    if (!existing) return null;
    const normalized = normalizeModelRecipe(update, { existing });
    const conflict = this.findModelRecipeByName(normalized.name);
    if (conflict && conflict.id !== id) throw new ModelRecipeConflictError(normalized.name);
    const buildChanged = modelRecipeBuildSignature(normalized) !== modelRecipeBuildSignature(existing);
    const row = modelRecipeToRow({
      ...normalized,
      id,
      created_at: existing.created_at,
      updated_at: now(),
      last_built_at: buildChanged ? null : existing.last_built_at,
    });
    const { created_at: _createdAt, ...updateRow } = row;
    try {
      this.db.prepare(
        `UPDATE model_recipes SET
         title=:title, name=:name, base=:base, system=:system, parameters=:parameters,
         template=:template, license=:license, messages=:messages, quantize=:quantize,
         updated_at=:updated_at, last_built_at=:last_built_at
         WHERE id=:id`
      ).run(this.sealRow('model_recipes', updateRow));
    } catch (err) {
      rethrowModelRecipeNameConflict(err, normalized.name);
    }
    return this.getModelRecipe(id);
  }

  upsertModelRecipeByName(recipe) {
    const existing = this.findModelRecipeByName(recipe.name);
    if (existing) return this.updateModelRecipe(existing.id, recipe);
    try {
      return this.createModelRecipe(recipe);
    } catch (err) {
      // Another Store/process may have inserted the same artifact name after
      // the lookup. Preserve the compatibility endpoint's upsert behavior.
      if (!(err instanceof ModelRecipeConflictError)) throw err;
      const raced = this.findModelRecipeByName(recipe.name);
      if (!raced) throw err;
      return this.updateModelRecipe(raced.id, recipe);
    }
  }

  markModelRecipeBuilt(id, { expected = null } = {}) {
    const stamp = now();
    let result;
    if (expected) {
      // "Is the recipe still what was built?" used to be one UPDATE with the
      // comparison in its WHERE clause. Most of a recipe is sealed when the
      // vault is on, and SQL cannot compare sealed text, so the row is read,
      // opened and compared here, under the write lock from the read to the
      // update so that nothing can change in between.
      const snapshot = modelRecipeToRow(normalizeModelRecipe(expected));
      result = immediate(this.db, () => {
        const current = this.openRow('model_recipes', this.db.prepare('SELECT * FROM model_recipes WHERE id = ?').get(id));
        if (!current || MODEL_RECIPE_BUILD_COLUMNS.some((column) => current[column] !== snapshot[column])) return { changes: 0 };
        return this.db.prepare('UPDATE model_recipes SET last_built_at = ?, updated_at = ? WHERE id = ?').run(stamp, stamp, id);
      });
    } else {
      result = this.db
        .prepare('UPDATE model_recipes SET last_built_at = ?, updated_at = ? WHERE id = ?')
        .run(stamp, stamp, id);
    }
    return result.changes ? this.getModelRecipe(id) : null;
  }

  deleteModelRecipe(id) {
    return this.db.prepare('DELETE FROM model_recipes WHERE id = ?').run(id);
  }

  // ---- Fine-Tuning Studio ----
  listTrainingProjects() {
    const rows = this.db.prepare(
      `SELECT p.*,
        (SELECT COUNT(*) FROM training_examples e WHERE e.project_id = p.id AND e.included = 1) AS example_count,
        (SELECT COUNT(*) FROM training_datasets d WHERE d.project_id = p.id) AS dataset_count,
        (SELECT COUNT(*) FROM training_runs r WHERE r.project_id = p.id) AS run_count
       FROM training_projects p ORDER BY p.updated_at DESC, p.rowid DESC`
    ).all();
    return this.openRows('training_projects', rows).map(trainingProjectFromRow);
  }

  getTrainingProject(id) {
    const row = this.openRow('training_projects', this.db.prepare('SELECT * FROM training_projects WHERE id = ?').get(id));
    return row ? trainingProjectFromRow(row) : null;
  }

  createTrainingProject(project) {
    const stamp = now();
    const row = trainingProjectToRow({
      id: project.id ?? newId(),
      title: project.title,
      goal: project.goal ?? '',
      base_model: project.base_model,
      target_persona_id: project.target_persona_id ?? null,
      method: project.method ?? 'sft-lora',
      status: project.status ?? 'draft',
      consent: project.consent ?? {},
      source_conversations: project.source_conversations ?? [],
      created_at: project.created_at ?? stamp,
      updated_at: project.updated_at ?? stamp,
    });
    this.db.prepare(
      `INSERT INTO training_projects
       (id,title,goal,base_model,target_persona_id,method,status,consent,source_conversations,created_at,updated_at)
       VALUES (:id,:title,:goal,:base_model,:target_persona_id,:method,:status,:consent,:source_conversations,:created_at,:updated_at)`
    ).run(this.sealRow('training_projects', row));
    return this.getTrainingProject(row.id);
  }

  updateTrainingProject(id, update) {
    const existing = this.getTrainingProject(id);
    if (!existing) return null;
    const row = trainingProjectToRow({
      ...existing,
      ...update,
      id,
      created_at: existing.created_at,
      updated_at: now(),
    });
    const { created_at: _createdAt, ...updateRow } = row;
    this.db.prepare(
      `UPDATE training_projects SET title=:title,goal=:goal,base_model=:base_model,
       target_persona_id=:target_persona_id,method=:method,status=:status,consent=:consent,
       source_conversations=:source_conversations,updated_at=:updated_at WHERE id=:id`
    ).run(this.sealRow('training_projects', updateRow));
    return this.getTrainingProject(id);
  }

  deleteTrainingProject(id) {
    return this.db.prepare('DELETE FROM training_projects WHERE id = ?').run(id);
  }

  listTrainingExamples(projectId) {
    const rows = this.db.prepare('SELECT * FROM training_examples WHERE project_id = ? ORDER BY created_at, rowid').all(projectId);
    return this.openRows('training_examples', rows).map(trainingExampleFromRow);
  }

  getTrainingExample(id) {
    const row = this.openRow('training_examples', this.db.prepare('SELECT * FROM training_examples WHERE id = ?').get(id));
    return row ? trainingExampleFromRow(row) : null;
  }

  replaceTrainingExamples(projectId, examples, { sourceConversations = [], consent = {} } = {}) {
    return atomic(this.db, () => {
      this.db.prepare('DELETE FROM training_examples WHERE project_id = ?').run(projectId);
      const insert = this.db.prepare(
        `INSERT INTO training_examples
         (id,project_id,system,user,assistant,provenance,included,reviewed,risk_flags,content_hash,created_at,updated_at)
         VALUES (:id,:project_id,:system,:user,:assistant,:provenance,:included,:reviewed,:risk_flags,:content_hash,:created_at,:updated_at)`
      );
      for (const example of examples) {
        const stamp = now();
        insert.run(this.sealRow('training_examples', trainingExampleToRow({
          ...example,
          id: example.id ?? newId(),
          project_id: projectId,
          included: example.included ?? 1,
          created_at: example.created_at ?? stamp,
          updated_at: example.updated_at ?? stamp,
        })));
      }
      this.updateTrainingProject(projectId, {
        status: 'review',
        consent,
        source_conversations: sourceConversations,
      });
      return this.listTrainingExamples(projectId);
    });
  }

  updateTrainingExample(id, update) {
    const existing = this.getTrainingExample(id);
    if (!existing) return null;
    const row = trainingExampleToRow({ ...existing, ...update, id, project_id: existing.project_id, created_at: existing.created_at, updated_at: now() });
    const { project_id: _projectId, created_at: _createdAt, ...updateRow } = row;
    this.db.prepare(
      `UPDATE training_examples SET system=:system,user=:user,assistant=:assistant,provenance=:provenance,
       included=:included,reviewed=:reviewed,risk_flags=:risk_flags,content_hash=:content_hash,updated_at=:updated_at WHERE id=:id`
    ).run(this.sealRow('training_examples', updateRow));
    this.updateTrainingProject(existing.project_id, { status: 'review' });
    return this.getTrainingExample(id);
  }

  listTrainingDatasets(projectId) {
    const rows = this.db.prepare('SELECT * FROM training_datasets WHERE project_id = ? ORDER BY created_at DESC, rowid DESC').all(projectId);
    return this.openRows('training_datasets', rows).map(trainingDatasetFromRow);
  }

  getTrainingDataset(id) {
    const row = this.openRow('training_datasets', this.db.prepare('SELECT * FROM training_datasets WHERE id = ?').get(id));
    return row ? trainingDatasetFromRow(row) : null;
  }

  createTrainingDataset(dataset) {
    const stamp = now();
    const row = trainingDatasetToRow({
      ...dataset,
      id: dataset.id ?? newId(),
      created_at: dataset.created_at ?? stamp,
      approved_at: dataset.approved_at ?? stamp,
    });
    this.db.prepare(
      `INSERT INTO training_datasets
       (id,project_id,format,hash,manifest,train_jsonl,eval_jsonl,train_count,eval_count,consent,approved_at,created_at)
       VALUES (:id,:project_id,:format,:hash,:manifest,:train_jsonl,:eval_jsonl,:train_count,:eval_count,:consent,:approved_at,:created_at)`
    ).run(this.sealRow('training_datasets', row));
    this.updateTrainingProject(dataset.project_id, { status: 'approved' });
    return this.getTrainingDataset(row.id);
  }

  listTrainingRuns(projectId) {
    const rows = this.db.prepare('SELECT * FROM training_runs WHERE project_id = ? ORDER BY created_at DESC, rowid DESC').all(projectId);
    return this.openRows('training_runs', rows).map(trainingRunFromRow);
  }

  getTrainingRun(id) {
    const row = this.openRow('training_runs', this.db.prepare('SELECT * FROM training_runs WHERE id = ?').get(id));
    return row ? trainingRunFromRow(row) : null;
  }

  createTrainingRun(run) {
    const stamp = now();
    const row = trainingRunToRow({
      id: run.id ?? newId(),
      project_id: run.project_id,
      dataset_id: run.dataset_id,
      endpoint: run.endpoint,
      remote_job_id: run.remote_job_id ?? null,
      status: run.status ?? 'preparing',
      progress: run.progress ?? null,
      stage: run.stage ?? '',
      hyperparameters: run.hyperparameters ?? {},
      submission_consent: run.submission_consent ?? {},
      metrics: run.metrics ?? {},
      artifact: run.artifact ?? null,
      error: run.error ?? null,
      evaluation_decision: run.evaluation_decision ?? null,
      evaluation_notes: run.evaluation_notes ?? '',
      deployed_persona_id: run.deployed_persona_id ?? null,
      created_at: run.created_at ?? stamp,
      updated_at: run.updated_at ?? stamp,
      completed_at: run.completed_at ?? null,
      deployed_at: run.deployed_at ?? null,
    });
    this.db.prepare(
      `INSERT INTO training_runs
       (id,project_id,dataset_id,endpoint,remote_job_id,status,progress,stage,hyperparameters,submission_consent,metrics,artifact,error,
        evaluation_decision,evaluation_notes,deployed_persona_id,created_at,updated_at,completed_at,deployed_at)
       VALUES (:id,:project_id,:dataset_id,:endpoint,:remote_job_id,:status,:progress,:stage,:hyperparameters,:submission_consent,:metrics,:artifact,:error,
        :evaluation_decision,:evaluation_notes,:deployed_persona_id,:created_at,:updated_at,:completed_at,:deployed_at)`
    ).run(this.sealRow('training_runs', row));
    this.updateTrainingProject(run.project_id, { status: row.status });
    return this.getTrainingRun(row.id);
  }

  updateTrainingRun(id, update) {
    const existing = this.getTrainingRun(id);
    if (!existing) return null;
    const row = trainingRunToRow({ ...existing, ...update, id, project_id: existing.project_id, dataset_id: existing.dataset_id, created_at: existing.created_at, updated_at: now() });
    const { project_id: _projectId, dataset_id: _datasetId, created_at: _createdAt, ...updateRow } = row;
    this.db.prepare(
      `UPDATE training_runs SET endpoint=:endpoint,remote_job_id=:remote_job_id,status=:status,progress=:progress,
       stage=:stage,hyperparameters=:hyperparameters,submission_consent=:submission_consent,metrics=:metrics,artifact=:artifact,error=:error,
       evaluation_decision=:evaluation_decision,evaluation_notes=:evaluation_notes,deployed_persona_id=:deployed_persona_id,
       updated_at=:updated_at,completed_at=:completed_at,deployed_at=:deployed_at WHERE id=:id`
    ).run(this.sealRow('training_runs', updateRow));
    this.updateTrainingProject(existing.project_id, { status: row.status === 'succeeded' && row.deployed_at ? 'deployed' : row.status });
    return this.getTrainingRun(id);
  }

  // ---- Export / import (data portability) ----
  // The archive is the same whether or not the vault is on: every protected
  // value is opened here, so what leaves is plaintext exactly as before and
  // the vault row itself is never part of it. Sealing an archive is what
  // "sovereign export --encrypt" is for.
  exportAll() {
    const all = (table, order) => this.openRows(table, this.db.prepare(`SELECT * FROM ${table}${order}`).all());
    return {
      personas: this.listPersonas(),
      conversations: this.listConversations(),
      messages: all('messages', ' ORDER BY created_at, rowid'),
      memories: this.listMemories(),
      life_records: all('life_records', ' ORDER BY created_at, rowid'),
      documents: this.listDocuments(),
      chunks: all('chunks', ''),
      model_recipes: this.listModelRecipes(),
      training_projects: this.listTrainingProjects().map(({ example_count, dataset_count, run_count, ...project }) => project),
      training_examples: all('training_examples', ' ORDER BY created_at, rowid').map(trainingExampleFromRow),
      training_datasets: all('training_datasets', ' ORDER BY created_at, rowid').map(trainingDatasetFromRow),
      training_runs: all('training_runs', ' ORDER BY created_at, rowid').map(trainingRunFromRow),
      // The activity ledger travels with the workspace, row for row as stored:
      // `data` stays the canonical JSON string each hash was computed over.
      ledger: this.db.prepare('SELECT seq, at, kind, data, prev_hash, hash FROM ledger ORDER BY seq').all(),
      ledger_imported: this.db
        .prepare('SELECT archive_digest, seq, at, kind, data, prev_hash, hash, imported_at FROM ledger_imported ORDER BY archive_digest, seq')
        .all(),
    };
  }

  /**
   * `digest` is the archive digest when the caller already verified the
   * manifest; otherwise it is recomputed here from the data, by the manifest's
   * own rule, so a verified archive files under the digest it declared.
   */
  importAll(data, { replacePersonas = false, digest } = {}) {
    const tables = {
      personas: 'INSERT OR REPLACE INTO personas (id, name, description, system_prompt, provider, model, temperature, use_memory, use_knowledge, use_tools, created_at, updated_at) VALUES (:id, :name, :description, :system_prompt, :provider, :model, :temperature, :use_memory, :use_knowledge, :use_tools, :created_at, :updated_at)',
      conversations: 'INSERT OR REPLACE INTO conversations (id, persona_id, title, created_at, updated_at, external_id, source_platform, distilled_at) VALUES (:id, :persona_id, :title, :created_at, :updated_at, :external_id, :source_platform, :distilled_at)',
      messages: 'INSERT OR REPLACE INTO messages (id, conversation_id, role, content, provider, model, model_digest, tokens_in, tokens_out, created_at, tool_calls) VALUES (:id, :conversation_id, :role, :content, :provider, :model, :model_digest, :tokens_in, :tokens_out, :created_at, :tool_calls)',
      memories:
        'INSERT OR REPLACE INTO memories (id, content, created_at, origin, source_conversation_id, updated_at, author_provider, author_model, valid_to, superseded_by, importance) VALUES (:id, :content, :created_at, :origin, :source_conversation_id, :updated_at, :author_provider, :author_model, :valid_to, :superseded_by, :importance)',
      life_records:
        'INSERT OR REPLACE INTO life_records (id, kind, merchant, amount, currency, occurred_at, renews_at, confidence, source_platform, external_id, subject, sender, excerpt, created_at) VALUES (:id, :kind, :merchant, :amount, :currency, :occurred_at, :renews_at, :confidence, :source_platform, :external_id, :subject, :sender, :excerpt, :created_at)',
      documents: 'INSERT OR REPLACE INTO documents (id, name, size, chunk_count, embedded, created_at) VALUES (:id, :name, :size, :chunk_count, :embedded, :created_at)',
      chunks: 'INSERT OR REPLACE INTO chunks (id, document_id, idx, content, embedding) VALUES (:id, :document_id, :idx, :content, :embedding)',
      model_recipes: `INSERT OR REPLACE INTO model_recipes
        (id, title, name, base, system, parameters, template, license, messages, quantize, created_at, updated_at, last_built_at)
        VALUES (:id, :title, :name, :base, :system, :parameters, :template, :license, :messages, :quantize, :created_at, :updated_at, :last_built_at)`,
      training_projects: `INSERT INTO training_projects
        (id,title,goal,base_model,target_persona_id,method,status,consent,source_conversations,created_at,updated_at)
        VALUES (:id,:title,:goal,:base_model,:target_persona_id,:method,:status,:consent,:source_conversations,:created_at,:updated_at)
        ON CONFLICT(id) DO UPDATE SET title=excluded.title,goal=excluded.goal,base_model=excluded.base_model,
        target_persona_id=excluded.target_persona_id,method=excluded.method,status=excluded.status,consent=excluded.consent,
        source_conversations=excluded.source_conversations,created_at=excluded.created_at,updated_at=excluded.updated_at`,
      training_examples: `INSERT OR REPLACE INTO training_examples
        (id,project_id,system,user,assistant,provenance,included,reviewed,risk_flags,content_hash,created_at,updated_at)
        VALUES (:id,:project_id,:system,:user,:assistant,:provenance,:included,:reviewed,:risk_flags,:content_hash,:created_at,:updated_at)`,
      training_datasets: `INSERT INTO training_datasets
        (id,project_id,format,hash,manifest,train_jsonl,eval_jsonl,train_count,eval_count,consent,approved_at,created_at)
        VALUES (:id,:project_id,:format,:hash,:manifest,:train_jsonl,:eval_jsonl,:train_count,:eval_count,:consent,:approved_at,:created_at)
        ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,format=excluded.format,hash=excluded.hash,
        manifest=excluded.manifest,train_jsonl=excluded.train_jsonl,eval_jsonl=excluded.eval_jsonl,
        train_count=excluded.train_count,eval_count=excluded.eval_count,consent=excluded.consent,
        approved_at=excluded.approved_at,created_at=excluded.created_at`,
      training_runs: `INSERT OR REPLACE INTO training_runs
        (id,project_id,dataset_id,endpoint,remote_job_id,status,progress,stage,hyperparameters,submission_consent,metrics,artifact,error,
         evaluation_decision,evaluation_notes,deployed_persona_id,created_at,updated_at,completed_at,deployed_at)
        VALUES (:id,:project_id,:dataset_id,:endpoint,:remote_job_id,:status,:progress,:stage,:hyperparameters,:submission_consent,:metrics,:artifact,:error,
         :evaluation_decision,:evaluation_notes,:deployed_persona_id,:created_at,:updated_at,:completed_at,:deployed_at)`,
    };
    const archiveDigest = digest ?? computedArchiveDigest(data);
    const counts = atomic(this.db, () => {
      // createApp seeds three starter personas before a restore request can be
      // received. A verified-pristine caller may replace only those bootstrap
      // rows so a fresh restore does not duplicate every default persona.
      if (replacePersonas) this.db.prepare('DELETE FROM personas').run();
      // Validate the entire payload before the first INSERT while holding one
      // transaction snapshot, so relationship checks cannot race the writes.
      const validated = validateImport(data, this.db);
      const counts = {};
      for (const [table, sql] of Object.entries(tables)) {
        const rows = validated[table];
        if (!rows) continue;
        const stmt = this.db.prepare(sql);
        // An archive is plaintext; with the vault on each row is sealed as it lands.
        for (const row of rows) stmt.run(this.sealRow(table, row));
        counts[table] = rows.length;
      }
      const parked = parkImportedLedgers(this.db, validated, archiveDigest);
      if (parked !== null) counts.ledger = parked;
      return counts;
    });
    if ((counts.documents ?? 0) > 0 || (counts.chunks ?? 0) > 0) this.knowledgeRevision++;
    appendLedger(this, 'import', { digest: archiveDigest, tables: counts });
    if ((counts.conversations ?? 0) > 0 || (counts.messages ?? 0) > 0) this.conversationRevision++;
    return counts;
  }

  close() {
    this.db.close();
  }
}

export class ImportValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ImportValidationError';
  }
}

export class ModelRecipeConflictError extends Error {
  constructor(name) {
    super(`A model recipe for artifact "${name}" already exists`);
    this.name = 'ModelRecipeConflictError';
    this.modelName = name;
  }
}

let savepointSequence = 0;

/** A savepoint is atomic and remains safe when a caller already owns a transaction. */
function atomic(db, action) {
  const savepoint = `sovereign_store_${++savepointSequence}`;
  db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const result = action();
    db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    } catch {
      // Preserve the original failure; the connection may itself have failed.
    }
    try {
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch {
      // Preserve the original failure.
    }
    throw err;
  }
}

/**
 * As `atomic`, but takes the write lock before the first read, so that what
 * `action` reads cannot be changed by another connection before it writes.
 * Inside a transaction the caller already owns, a savepoint does the same.
 */
export function immediate(db, action) {
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (err) {
    if (!/within a transaction/i.test(err?.message ?? '')) throw err;
    return atomic(db, action);
  }
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Preserve the original failure; the connection may itself have failed.
    }
    throw err;
  }
}

const IMPORT_NORMALIZERS = {
  personas: normalizePersona,
  conversations: normalizeConversation,
  messages: normalizeMessage,
  memories: normalizeMemory,
  life_records: normalizeLifeRecord,
  documents: normalizeDocument,
  chunks: normalizeChunk,
  model_recipes: normalizeModelRecipeRow,
  training_projects: normalizeTrainingProjectRow,
  training_examples: normalizeTrainingExampleRow,
  training_datasets: normalizeTrainingDatasetRow,
  training_runs: normalizeTrainingRunRow,
};

function validateImport(data, db) {
  if (!isObject(data)) throw new ImportValidationError('Import data must be an object');
  const validated = {};
  for (const [table, normalize] of Object.entries(IMPORT_NORMALIZERS)) {
    if (data[table] === undefined) continue;
    if (!Array.isArray(data[table])) throw new ImportValidationError(`Import field "${table}" must be an array`);
    const ids = new Set();
    validated[table] = data[table].map((row, index) => {
      try {
        if (!isObject(row)) throw new Error('row must be an object');
        const normalized = normalize(row);
        if (ids.has(normalized.id)) throw new Error(`duplicate id "${normalized.id}"`);
        ids.add(normalized.id);
        return normalized;
      } catch (err) {
        throw new ImportValidationError(`Invalid ${table}[${index}]: ${err.message}`);
      }
    });
  }
  validateImportRelationships(validated, db);
  validated.ledger = validateLedgerRows(data.ledger, 'ledger', normalizeLedgerRow, (row) => row.seq);
  validated.ledger_imported = validateLedgerRows(
    data.ledger_imported,
    'ledger_imported',
    normalizeImportedLedgerRow,
    (row) => `${row.archive_digest}\0${row.seq}`
  );
  return validated;
}

/**
 * The two ledger sections have no `id`: a row is identified by its place in
 * a chain. Shapes are validated here; whether a chain still hashes is NOT
 * decided at import, because refusing a workspace over a damaged audit trail
 * would keep a person from their own data. `sovereign audit verify` reports
 * a parked chain that does not hold.
 */
function validateLedgerRows(rows, table, normalize, keyOf) {
  if (rows === undefined) return null;
  if (!Array.isArray(rows)) throw new ImportValidationError(`Import field "${table}" must be an array`);
  const seen = new Set();
  return rows.map((row, index) => {
    try {
      if (!isObject(row)) throw new Error('row must be an object');
      const normalized = normalize(row);
      const key = keyOf(normalized);
      if (seen.has(key)) throw new Error(`duplicate seq ${normalized.seq}`);
      seen.add(key);
      return normalized;
    } catch (err) {
      throw new ImportValidationError(`Invalid ${table}[${index}]: ${err.message}`);
    }
  });
}

function normalizeLedgerRow(row) {
  const data = text(row.data, 'data', 1024 * 1024);
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new Error('data must contain valid JSON');
  }
  if (!isObject(parsed)) throw new Error('data must be a JSON object');
  return {
    seq: integer(row.seq, 'seq', 1),
    at: requiredText(row.at, 'at', 128),
    kind: requiredText(row.kind, 'kind', 64),
    data,
    prev_hash: sha256Text(row.prev_hash, 'prev_hash'),
    hash: sha256Text(row.hash, 'hash'),
  };
}

function normalizeImportedLedgerRow(row) {
  return {
    archive_digest: sha256Text(row.archive_digest, 'archive_digest'),
    ...normalizeLedgerRow(row),
    imported_at: timestamp(row.imported_at, 'imported_at'),
  };
}

/**
 * An archive's ledger is another workspace's history (or this one's, at the
 * moment of export). Two histories cannot be one chain, so the rows are never
 * spliced into the live ledger: they are filed, as written, under the digest
 * of the archive that carried them. Filing the same archive twice files
 * nothing new. Returns how many rows the archive carried, or null when it
 * carried no ledger section at all (an archive from before the ledger).
 */
function parkImportedLedgers(db, validated, archiveDigest) {
  if (validated.ledger === null && validated.ledger_imported === null) return null;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO ledger_imported (archive_digest, seq, at, kind, data, prev_hash, hash, imported_at)
     VALUES (:archive_digest, :seq, :at, :kind, :data, :prev_hash, :hash, :imported_at)`
  );
  const live = validated.ledger ?? [];
  if (live.length && !archiveDigest) {
    throw new ImportValidationError(
      'This archive carries an activity ledger, but its digest cannot be computed because a field under "data" is not an array; fix or remove that field and import again'
    );
  }
  const stamp = now();
  for (const row of live) insert.run({ ...row, archive_digest: archiveDigest, imported_at: stamp });
  // Ledgers the exporting workspace had itself imported keep their own digest.
  for (const row of validated.ledger_imported ?? []) insert.run(row);
  return live.length + (validated.ledger_imported?.length ?? 0);
}

function computedArchiveDigest(data) {
  try {
    return buildManifest(data).sha256;
  } catch {
    return null; // not an object of arrays; validateImport says so in its own words
  }
}

function validateImportRelationships(data, db) {
  const importedPersonas = new Set((data.personas ?? []).map((row) => row.id));
  const importedConversations = new Set((data.conversations ?? []).map((row) => row.id));
  const importedDocuments = new Set((data.documents ?? []).map((row) => row.id));
  const importedTrainingProjects = new Set((data.training_projects ?? []).map((row) => row.id));
  const importedTrainingDatasets = new Set((data.training_datasets ?? []).map((row) => row.id));
  const personaExists = db.prepare('SELECT 1 AS found FROM personas WHERE id = ?');
  const conversationExists = db.prepare('SELECT 1 AS found FROM conversations WHERE id = ?');
  const documentExists = db.prepare('SELECT 1 AS found FROM documents WHERE id = ?');
  const trainingProjectExists = db.prepare('SELECT 1 AS found FROM training_projects WHERE id = ?');
  const trainingDatasetExists = db.prepare('SELECT 1 AS found FROM training_datasets WHERE id = ?');
  const chunkAtPosition = db.prepare('SELECT id FROM chunks WHERE document_id = ? AND idx = ? LIMIT 1');
  const modelRecipeByName = db.prepare('SELECT id FROM model_recipes WHERE name = ? COLLATE NOCASE LIMIT 1');

  // Older databases could retain conversations after their persona was
  // deleted. Preserve those exports without recreating a dangling reference.
  for (const conversation of data.conversations ?? []) {
    if (
      conversation.persona_id &&
      !importedPersonas.has(conversation.persona_id) &&
      !personaExists.get(conversation.persona_id)
    ) {
      conversation.persona_id = null;
    }
  }

  for (const [index, message] of (data.messages ?? []).entries()) {
    if (!importedConversations.has(message.conversation_id) && !conversationExists.get(message.conversation_id)) {
      throw new ImportValidationError(`Invalid messages[${index}]: conversation_id does not reference an imported or existing conversation`);
    }
  }

  const chunkPositions = new Set();
  for (const [index, chunk] of (data.chunks ?? []).entries()) {
    if (!importedDocuments.has(chunk.document_id) && !documentExists.get(chunk.document_id)) {
      throw new ImportValidationError(`Invalid chunks[${index}]: document_id does not reference an imported or existing document`);
    }
    const position = `${chunk.document_id}\0${chunk.idx}`;
    if (chunkPositions.has(position)) {
      throw new ImportValidationError(`Invalid chunks[${index}]: duplicate idx ${chunk.idx} for document ${chunk.document_id}`);
    }
    const existing = chunkAtPosition.get(chunk.document_id, chunk.idx);
    if (existing && existing.id !== chunk.id) {
      throw new ImportValidationError(`Invalid chunks[${index}]: document already has a different chunk at idx ${chunk.idx}`);
    }
    chunkPositions.add(position);
  }

  if (data.documents && data.chunks) {
    const chunksPerDocument = new Map();
    for (const chunk of data.chunks) {
      chunksPerDocument.set(chunk.document_id, (chunksPerDocument.get(chunk.document_id) ?? 0) + 1);
    }
    for (const [index, document] of data.documents.entries()) {
      const actual = chunksPerDocument.get(document.id) ?? 0;
      if (document.chunk_count !== actual) {
        throw new ImportValidationError(
          `Invalid documents[${index}]: chunk_count is ${document.chunk_count}, but import contains ${actual} chunks`
        );
      }
    }
  }

  const importedRecipeIds = new Set((data.model_recipes ?? []).map((row) => row.id));
  const importedRecipeNames = new Set();
  for (const [index, recipe] of (data.model_recipes ?? []).entries()) {
    const key = recipe.name.toLowerCase();
    if (importedRecipeNames.has(key)) {
      throw new ImportValidationError(`Invalid model_recipes[${index}]: duplicate artifact name "${recipe.name}"`);
    }
    const existing = modelRecipeByName.get(recipe.name);
    if (existing && existing.id !== recipe.id && !importedRecipeIds.has(existing.id)) {
      throw new ImportValidationError(
        `Invalid model_recipes[${index}]: artifact name "${recipe.name}" already belongs to another recipe`
      );
    }
    importedRecipeNames.add(key);
  }

  for (const project of data.training_projects ?? []) {
    if (project.target_persona_id && !importedPersonas.has(project.target_persona_id) && !personaExists.get(project.target_persona_id)) {
      project.target_persona_id = null;
    }
  }
  for (const [index, example] of (data.training_examples ?? []).entries()) {
    if (!importedTrainingProjects.has(example.project_id) && !trainingProjectExists.get(example.project_id)) {
      throw new ImportValidationError(`Invalid training_examples[${index}]: project_id does not reference an imported or existing training project`);
    }
  }
  for (const [index, dataset] of (data.training_datasets ?? []).entries()) {
    if (!importedTrainingProjects.has(dataset.project_id) && !trainingProjectExists.get(dataset.project_id)) {
      throw new ImportValidationError(`Invalid training_datasets[${index}]: project_id does not reference an imported or existing training project`);
    }
  }
  for (const [index, run] of (data.training_runs ?? []).entries()) {
    if (!importedTrainingProjects.has(run.project_id) && !trainingProjectExists.get(run.project_id)) {
      throw new ImportValidationError(`Invalid training_runs[${index}]: project_id does not reference an imported or existing training project`);
    }
    if (!importedTrainingDatasets.has(run.dataset_id) && !trainingDatasetExists.get(run.dataset_id)) {
      throw new ImportValidationError(`Invalid training_runs[${index}]: dataset_id does not reference an imported or existing training dataset`);
    }
    if (run.deployed_persona_id && !importedPersonas.has(run.deployed_persona_id) && !personaExists.get(run.deployed_persona_id)) {
      run.deployed_persona_id = null;
    }
  }
}

function normalizePersona(row) {
  return {
    id: requiredId(row.id, 'id'),
    name: requiredText(row.name, 'name', 4096),
    description: optionalNullableText(row.description, '', 'description', 1024 * 1024),
    system_prompt: requiredText(row.system_prompt, 'system_prompt', 20 * 1024 * 1024),
    provider: nullableText(row.provider, 'provider', 2048),
    model: nullableText(row.model, 'model', 2048),
    temperature: nullableNumber(row.temperature, 'temperature'),
    use_memory: binaryFlag(row.use_memory, 'use_memory', 1),
    use_knowledge: binaryFlag(row.use_knowledge, 'use_knowledge', 0),
    // Absent in archives written before tools existed (ADR-33): off.
    use_tools: binaryFlag(row.use_tools, 'use_tools', 0),
    created_at: timestamp(row.created_at, 'created_at'),
    updated_at: timestamp(row.updated_at, 'updated_at'),
  };
}

function normalizeConversation(row) {
  return {
    id: requiredId(row.id, 'id'),
    persona_id: nullableText(row.persona_id, 'persona_id', 512),
    title: optionalNullableText(row.title, '', 'title', 10000),
    created_at: timestamp(row.created_at, 'created_at'),
    updated_at: timestamp(row.updated_at, 'updated_at'),
    external_id: nullableText(row.external_id, 'external_id', 512),
    source_platform: nullableText(row.source_platform, 'source_platform', 64),
    distilled_at: nullableTimestamp(row.distilled_at, 'distilled_at'),
  };
}

function normalizeMessage(row) {
  const role = requiredText(row.role, 'role', 32);
  if (!['user', 'assistant', 'system'].includes(role)) throw new Error('role must be user, assistant, or system');
  return {
    id: requiredId(row.id, 'id'),
    conversation_id: requiredId(row.conversation_id, 'conversation_id'),
    role,
    content: text(row.content, 'content', 20 * 1024 * 1024),
    provider: nullableText(row.provider, 'provider', 2048),
    model: nullableText(row.model, 'model', 2048),
    model_digest: nullableText(row.model_digest, 'model_digest', 128),
    tokens_in: nullableInteger(row.tokens_in, 'tokens_in', 0),
    tokens_out: nullableInteger(row.tokens_out, 'tokens_out', 0),
    created_at: timestamp(row.created_at, 'created_at'),
    tool_calls: nullableToolCalls(row.tool_calls),
  };
}

/**
 * messages.tool_calls on import (ADR-33): absent or null in archives written
 * before tools existed, otherwise JSON text of `[{ name, args, ok, summary }]`.
 * The text is kept exactly as it came when it is valid, so an archive
 * re-exports with the same bytes. It is shown in the transcript, so the shape
 * is checked: an archive is a file anyone can write.
 */
function nullableToolCalls(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 64 * 1024) throw new Error('tool_calls must be a JSON string of at most 64 KiB, or null');
  let calls;
  try {
    calls = JSON.parse(value);
  } catch {
    throw new Error('tool_calls must be valid JSON');
  }
  if (!Array.isArray(calls) || calls.length > 64) throw new Error('tool_calls must be a JSON array of at most 64 calls');
  for (const call of calls) {
    const plain = call !== null && typeof call === 'object' && !Array.isArray(call);
    const args = plain ? call.args : null;
    if (
      !plain ||
      typeof call.name !== 'string' || call.name.length > 64 ||
      args === null || typeof args !== 'object' || Array.isArray(args) ||
      typeof call.ok !== 'boolean' ||
      typeof call.summary !== 'string' || call.summary.length > 512
    ) {
      throw new Error('each tool_calls entry must be { name (text), args (object), ok (true|false), summary (text) }');
    }
  }
  return value;
}

function normalizeMemory(row) {
  const origin = nullableText(row.origin, 'origin', 32);
  if (origin !== null && !MEMORY_ORIGINS.has(origin)) {
    throw new Error(`origin must be one of ${[...MEMORY_ORIGINS].join(', ')}, or null`);
  }
  // Archives written before memory kept time (ADR-28) carry none of these
  // three fields: every such memory imports as current and unrated.
  const validTo = nullableTimestamp(row.valid_to, 'valid_to');
  const supersededBy = nullableText(row.superseded_by, 'superseded_by', 512);
  if (supersededBy !== null && validTo === null) {
    throw new Error('superseded_by requires valid_to: a memory that is still current has not been replaced');
  }
  if (supersededBy !== null && supersededBy === row.id) throw new Error('superseded_by must not name the memory itself');
  const importance = nullableInteger(row.importance, 'importance', 1);
  if (importance !== null && importance > 10) throw new Error('importance must be an integer from 1 to 10, or null');
  return {
    id: requiredId(row.id, 'id'),
    content: requiredText(row.content, 'content', 20 * 1024 * 1024),
    created_at: timestamp(row.created_at, 'created_at'),
    origin,
    // Provenance metadata, not a live foreign key: the referenced conversation
    // may have been deleted since — the historical pointer is still true.
    source_conversation_id: nullableText(row.source_conversation_id, 'source_conversation_id', 512),
    updated_at: nullableTimestamp(row.updated_at, 'updated_at'),
    author_provider: nullableText(row.author_provider, 'author_provider', 64),
    author_model: nullableText(row.author_model, 'author_model', 2048),
    valid_to: validTo,
    // A pointer to the memory that replaced this one, not a live foreign key:
    // the successor may have been struck since, or left out of this archive.
    superseded_by: supersededBy,
    importance,
  };
}

function normalizeLifeRecord(row) {
  const kind = requiredText(row.kind, 'kind', 32);
  if (!LIFE_RECORD_KINDS.has(kind)) throw new Error(`kind must be one of ${[...LIFE_RECORD_KINDS].join(', ')}`);
  const confidence = row.confidence === undefined ? 'medium' : requiredText(row.confidence, 'confidence', 16);
  if (!LIFE_RECORD_CONFIDENCES.has(confidence)) {
    throw new Error(`confidence must be one of ${[...LIFE_RECORD_CONFIDENCES].join(', ')}`);
  }
  return {
    id: requiredId(row.id, 'id'),
    kind,
    merchant: optionalNullableText(row.merchant, '', 'merchant', 512) ?? '',
    amount: nullableNumber(row.amount, 'amount'),
    currency: nullableText(row.currency, 'currency', 16),
    occurred_at: nullableTimestamp(row.occurred_at, 'occurred_at'),
    renews_at: nullableTimestamp(row.renews_at, 'renews_at'),
    confidence,
    source_platform: optionalNullableText(row.source_platform, 'email', 'source_platform', 64) ?? 'email',
    external_id: nullableText(row.external_id, 'external_id', 998),
    subject: optionalNullableText(row.subject, '', 'subject', 2048) ?? '',
    sender: optionalNullableText(row.sender, '', 'sender', 1024) ?? '',
    excerpt: optionalNullableText(row.excerpt, '', 'excerpt', 4096) ?? '',
    created_at: timestamp(row.created_at, 'created_at'),
  };
}

function normalizeDocument(row) {
  return {
    id: requiredId(row.id, 'id'),
    name: requiredText(row.name, 'name', 4096),
    size: integer(row.size, 'size', 0),
    chunk_count: integer(row.chunk_count, 'chunk_count', 0),
    embedded: binaryFlag(row.embedded, 'embedded', 0),
    created_at: timestamp(row.created_at, 'created_at'),
  };
}

function normalizeChunk(row) {
  return {
    id: requiredId(row.id, 'id'),
    document_id: requiredId(row.document_id, 'document_id'),
    idx: integer(row.idx, 'idx', 0),
    content: text(row.content, 'content', 20 * 1024 * 1024),
    embedding: normalizeEmbedding(row.embedding),
  };
}

const TRAINING_PROJECT_STATUSES = new Set([
  'draft', 'review', 'approved', 'preparing', 'uploading', 'queued', 'running',
  'evaluating', 'exporting', 'succeeded', 'failed', 'cancel_requested', 'cancelled',
  'unreachable', 'deployed',
]);
const TRAINING_RUN_STATUSES = new Set([
  'preparing', 'uploading', 'queued', 'running', 'evaluating', 'exporting',
  'succeeded', 'failed', 'cancel_requested', 'cancelled', 'unreachable',
]);

function normalizeTrainingProjectRow(row) {
  const method = requiredText(row.method ?? 'sft-lora', 'method', 64);
  if (!['sft-lora', 'sft-qlora'].includes(method)) throw new Error('method must be sft-lora or sft-qlora');
  const status = requiredText(row.status ?? 'draft', 'status', 64);
  if (!TRAINING_PROJECT_STATUSES.has(status)) throw new Error(`unsupported training project status "${status}"`);
  return trainingProjectToRow({
    id: requiredId(row.id, 'id'),
    title: requiredText(row.title, 'title', 200),
    goal: text(row.goal ?? '', 'goal', 20 * 1024),
    base_model: requiredText(row.base_model, 'base_model', 2048),
    target_persona_id: nullableText(row.target_persona_id, 'target_persona_id', 512),
    method,
    status,
    consent: jsonObject(row.consent, 'consent'),
    source_conversations: jsonStringArray(row.source_conversations, 'source_conversations', 10_000),
    created_at: timestamp(row.created_at, 'created_at'),
    updated_at: timestamp(row.updated_at, 'updated_at'),
  });
}

function trainingProjectToRow(project) {
  return {
    id: project.id,
    title: project.title,
    goal: project.goal,
    base_model: project.base_model,
    target_persona_id: project.target_persona_id ?? null,
    method: project.method,
    status: project.status,
    consent: JSON.stringify(project.consent ?? {}),
    source_conversations: JSON.stringify(project.source_conversations ?? []),
    created_at: project.created_at,
    updated_at: project.updated_at,
  };
}

function trainingProjectFromRow(row) {
  return {
    ...row,
    example_count: row.example_count === undefined ? undefined : Number(row.example_count),
    dataset_count: row.dataset_count === undefined ? undefined : Number(row.dataset_count),
    run_count: row.run_count === undefined ? undefined : Number(row.run_count),
    consent: jsonObject(row.consent, 'consent'),
    source_conversations: jsonStringArray(row.source_conversations, 'source_conversations', 10_000),
  };
}

function normalizeTrainingExampleRow(row) {
  return trainingExampleToRow({
    id: requiredId(row.id, 'id'),
    project_id: requiredId(row.project_id, 'project_id'),
    system: text(row.system ?? '', 'system', 128 * 1024),
    user: requiredText(row.user, 'user', 256 * 1024),
    assistant: requiredText(row.assistant, 'assistant', 256 * 1024),
    provenance: jsonObject(row.provenance, 'provenance'),
    included: binaryFlag(row.included, 'included', 1),
    reviewed: binaryFlag(row.reviewed, 'reviewed', 0),
    risk_flags: jsonStringArray(row.risk_flags, 'risk_flags', 64),
    content_hash: sha256Text(row.content_hash, 'content_hash'),
    created_at: timestamp(row.created_at, 'created_at'),
    updated_at: timestamp(row.updated_at, 'updated_at'),
  });
}

function trainingExampleToRow(example) {
  return {
    id: example.id,
    project_id: example.project_id,
    system: example.system ?? '',
    user: example.user,
    assistant: example.assistant,
    provenance: JSON.stringify(example.provenance ?? {}),
    included: example.included ? 1 : 0,
    reviewed: example.reviewed ? 1 : 0,
    risk_flags: JSON.stringify(example.risk_flags ?? []),
    content_hash: example.content_hash,
    created_at: example.created_at,
    updated_at: example.updated_at,
  };
}

function trainingExampleFromRow(row) {
  return {
    ...row,
    included: Boolean(row.included),
    reviewed: Boolean(row.reviewed),
    provenance: jsonObject(row.provenance, 'provenance'),
    risk_flags: jsonStringArray(row.risk_flags, 'risk_flags', 64),
  };
}

function normalizeTrainingDatasetRow(row) {
  return trainingDatasetToRow({
    id: requiredId(row.id, 'id'),
    project_id: requiredId(row.project_id, 'project_id'),
    format: requiredText(row.format, 'format', 128),
    hash: sha256Text(row.hash, 'hash'),
    manifest: jsonObject(row.manifest, 'manifest'),
    train_jsonl: text(row.train_jsonl, 'train_jsonl', 20 * 1024 * 1024),
    eval_jsonl: text(row.eval_jsonl ?? '', 'eval_jsonl', 20 * 1024 * 1024),
    train_count: integer(row.train_count, 'train_count', 0),
    eval_count: integer(row.eval_count, 'eval_count', 0),
    consent: jsonObject(row.consent, 'consent'),
    approved_at: timestamp(row.approved_at, 'approved_at'),
    created_at: timestamp(row.created_at, 'created_at'),
  });
}

function trainingDatasetToRow(dataset) {
  return {
    id: dataset.id,
    project_id: dataset.project_id,
    format: dataset.format,
    hash: dataset.hash,
    manifest: JSON.stringify(dataset.manifest ?? {}),
    train_jsonl: dataset.train_jsonl,
    eval_jsonl: dataset.eval_jsonl ?? '',
    train_count: dataset.train_count,
    eval_count: dataset.eval_count,
    consent: JSON.stringify(dataset.consent ?? {}),
    approved_at: dataset.approved_at,
    created_at: dataset.created_at,
  };
}

function trainingDatasetFromRow(row) {
  return {
    ...row,
    train_count: Number(row.train_count),
    eval_count: Number(row.eval_count),
    manifest: jsonObject(row.manifest, 'manifest'),
    consent: jsonObject(row.consent, 'consent'),
  };
}

function normalizeTrainingRunRow(row) {
  const status = requiredText(row.status, 'status', 64);
  if (!TRAINING_RUN_STATUSES.has(status)) throw new Error(`unsupported training run status "${status}"`);
  const decision = row.evaluation_decision === undefined || row.evaluation_decision === null
    ? null
    : requiredText(row.evaluation_decision, 'evaluation_decision', 32);
  if (decision && !['approved', 'rejected', 'skipped'].includes(decision)) {
    throw new Error('evaluation_decision must be approved, rejected, skipped, or null');
  }
  const progress = nullableNumber(row.progress, 'progress');
  if (progress !== null && (progress < 0 || progress > 1)) throw new Error('progress must be between 0 and 1');
  return trainingRunToRow({
    id: requiredId(row.id, 'id'),
    project_id: requiredId(row.project_id, 'project_id'),
    dataset_id: requiredId(row.dataset_id, 'dataset_id'),
    endpoint: requiredText(row.endpoint, 'endpoint', 2048),
    remote_job_id: nullableText(row.remote_job_id, 'remote_job_id', 512),
    status,
    progress,
    stage: text(row.stage ?? '', 'stage', 1024),
    hyperparameters: jsonObject(row.hyperparameters, 'hyperparameters'),
    submission_consent: jsonObject(row.submission_consent ?? {}, 'submission_consent'),
    metrics: jsonObject(row.metrics, 'metrics'),
    artifact: jsonNullableObject(row.artifact, 'artifact'),
    error: nullableText(row.error, 'error', 64 * 1024),
    evaluation_decision: decision,
    evaluation_notes: text(row.evaluation_notes ?? '', 'evaluation_notes', 64 * 1024),
    deployed_persona_id: nullableText(row.deployed_persona_id, 'deployed_persona_id', 512),
    created_at: timestamp(row.created_at, 'created_at'),
    updated_at: timestamp(row.updated_at, 'updated_at'),
    completed_at: nullableTimestamp(row.completed_at, 'completed_at'),
    deployed_at: nullableTimestamp(row.deployed_at, 'deployed_at'),
  });
}

function trainingRunToRow(run) {
  return {
    id: run.id,
    project_id: run.project_id,
    dataset_id: run.dataset_id,
    endpoint: run.endpoint,
    remote_job_id: run.remote_job_id ?? null,
    status: run.status,
    progress: run.progress ?? null,
    stage: run.stage ?? '',
    hyperparameters: JSON.stringify(run.hyperparameters ?? {}),
    submission_consent: JSON.stringify(run.submission_consent ?? {}),
    metrics: JSON.stringify(run.metrics ?? {}),
    artifact: run.artifact === null || run.artifact === undefined ? null : JSON.stringify(run.artifact),
    error: run.error ?? null,
    evaluation_decision: run.evaluation_decision ?? null,
    evaluation_notes: run.evaluation_notes ?? '',
    deployed_persona_id: run.deployed_persona_id ?? null,
    created_at: run.created_at,
    updated_at: run.updated_at,
    completed_at: run.completed_at ?? null,
    deployed_at: run.deployed_at ?? null,
  };
}

function trainingRunFromRow(row) {
  return {
    ...row,
    progress: row.progress === null ? null : Number(row.progress),
    hyperparameters: jsonObject(row.hyperparameters, 'hyperparameters'),
    submission_consent: jsonObject(row.submission_consent ?? {}, 'submission_consent'),
    metrics: jsonObject(row.metrics, 'metrics'),
    artifact: jsonNullableObject(row.artifact, 'artifact'),
  };
}

function normalizeModelRecipeRow(row) {
  let parameters = row.parameters;
  let messages = row.messages;
  try {
    if (typeof parameters === 'string') parameters = JSON.parse(parameters);
  } catch {
    throw new Error('parameters must contain valid JSON');
  }
  try {
    if (typeof messages === 'string') messages = JSON.parse(messages);
  } catch {
    throw new Error('messages must contain valid JSON');
  }

  let normalized;
  try {
    normalized = normalizeModelRecipe({ ...row, parameters, messages });
  } catch (err) {
    throw new Error(err.message);
  }
  return modelRecipeToRow({
    ...normalized,
    id: requiredId(row.id, 'id'),
    created_at: timestamp(row.created_at, 'created_at'),
    updated_at: timestamp(row.updated_at, 'updated_at'),
    last_built_at: nullableTimestamp(row.last_built_at, 'last_built_at'),
  });
}

function modelRecipeToRow(recipe) {
  return {
    id: recipe.id,
    title: recipe.title,
    name: recipe.name,
    base: recipe.base,
    system: recipe.system,
    parameters: JSON.stringify(recipe.parameters),
    template: recipe.template,
    license: recipe.license,
    messages: JSON.stringify(recipe.messages),
    quantize: recipe.quantize,
    created_at: recipe.created_at,
    updated_at: recipe.updated_at,
    last_built_at: recipe.last_built_at ?? null,
  };
}

function modelRecipeFromRow(row) {
  return {
    ...row,
    parameters: JSON.parse(row.parameters),
    messages: JSON.parse(row.messages),
  };
}

// What a build is made from: a recipe counts as built only while none of these has changed.
const MODEL_RECIPE_BUILD_COLUMNS = ['name', 'base', 'system', 'parameters', 'template', 'license', 'messages', 'quantize'];

function modelRecipeBuildSignature(recipe) {
  return JSON.stringify({
    name: recipe.name,
    base: recipe.base,
    system: recipe.system,
    parameters: recipe.parameters,
    template: recipe.template,
    license: recipe.license,
    messages: recipe.messages,
    quantize: recipe.quantize,
  });
}

function rethrowModelRecipeNameConflict(err, name) {
  if (/UNIQUE constraint failed/i.test(err?.message ?? '') && /model_recipes|idx_model_recipes_name_nocase/i.test(err.message)) {
    throw new ModelRecipeConflictError(name);
  }
  throw err;
}

function requiredId(value, label) {
  return requiredText(value, label, 512);
}

function requiredText(value, label, max) {
  const valueAsText = text(value, label, max);
  if (!valueAsText.trim()) throw new Error(`${label} must not be empty`);
  return valueAsText;
}

function text(value, label, max) {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  if (value.length > max) throw new Error(`${label} exceeds ${max} characters`);
  return value;
}

function optionalNullableText(value, fallback, label, max) {
  if (value === undefined) return fallback;
  return value === null ? null : text(value, label, max);
}

function nullableText(value, label, max) {
  return value === undefined || value === null ? null : text(value, label, max);
}

function timestamp(value, label) {
  return value === undefined ? now() : requiredText(value, label, 128);
}

function nullableTimestamp(value, label) {
  return value === undefined || value === null ? null : requiredText(value, label, 128);
}

function integer(value, label, min) {
  if (!Number.isSafeInteger(value) || value < min) throw new Error(`${label} must be a safe integer of at least ${min}`);
  return value;
}

function nullableInteger(value, label, min) {
  return value === undefined || value === null ? null : integer(value, label, min);
}

function nullableNumber(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} must be a finite number or null`);
  return value;
}

function binaryFlag(value, label, fallback) {
  if (value === undefined) return fallback;
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  throw new Error(`${label} must be true, false, 0, or 1`);
}

function jsonParsed(value, label, maxBytes = 20 * 1024 * 1024) {
  let parsed = value;
  if (typeof value === 'string') {
    if (Buffer.byteLength(value, 'utf8') > maxBytes) throw new Error(`${label} JSON exceeds ${maxBytes} bytes`);
    try { parsed = JSON.parse(value); }
    catch { throw new Error(`${label} must contain valid JSON`); }
  }
  return parsed;
}

function jsonObject(value, label) {
  const parsed = jsonParsed(value ?? {}, label);
  if (!isObject(parsed)) throw new Error(`${label} must be a JSON object`);
  return structuredClone(parsed);
}

function jsonNullableObject(value, label) {
  if (value === undefined || value === null) return null;
  return jsonObject(value, label);
}

function jsonStringArray(value, label, maxItems) {
  const parsed = jsonParsed(value ?? [], label);
  if (!Array.isArray(parsed) || parsed.length > maxItems || !parsed.every((item) => typeof item === 'string')) {
    throw new Error(`${label} must be an array of at most ${maxItems} strings`);
  }
  return [...parsed];
}

function sha256Text(value, label) {
  const normalized = requiredText(value, label, 64).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) throw new Error(`${label} must be a SHA-256 hex digest`);
  return normalized;
}

function normalizeEmbedding(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error('embedding must be a JSON string or null');
  let vector;
  try {
    vector = JSON.parse(value);
  } catch {
    throw new Error('embedding must contain valid JSON');
  }
  if (!Array.isArray(vector) || vector.length > 65536 || !vector.every((item) => typeof item === 'number' && Number.isFinite(item))) {
    throw new Error('embedding must be an array of finite numbers with at most 65536 dimensions');
  }
  return JSON.stringify(vector);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
