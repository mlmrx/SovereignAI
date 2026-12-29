import { SEALED_PREFIX } from './vault.js';

/**
 * Which columns the vault seals (ADR-32). Every column of every table is in
 * exactly one of the two maps below; test/vault.test.js walks the live schema
 * and fails when a column is in neither, so a column added later cannot be
 * forgotten.
 *
 * ADDING A COLUMN: after its `ensureColumn` line in src/db.js, add ONE line
 * here. Text a person wrote, or anything derived from it, goes in
 * PROTECTED_COLUMNS[table]; anything else goes in PLAIN_COLUMNS[table] with
 * the reason it may stay readable. Nothing else needs to change for a
 * protected column that is read with `SELECT *` and written through
 * `sealRow`, unless SQL filters, sorts or compares it (see below).
 *
 * The rule: a protected column is free text or a JSON document that a person
 * wrote, that was derived from what they wrote, or that a remote service sent
 * back about it. A plain column is an id, a foreign key, a timestamp, a
 * fixed-vocabulary kind, a count, a flag, a size, a hash, a model or provider
 * name, a host, or an external id.
 *
 * A protected column cannot be filtered, sorted, compared or measured in SQL:
 * the database only ever sees a different ciphertext for every write. Each
 * one is opened in JavaScript first (see `openRow` in src/db.js). A column
 * that SQL must compare stays plain, with that as its stated reason.
 *
 * A protected column must be TEXT, or listed in SEALED_NUMBERS, and its table
 * must have a TEXT `id`: the id is bound into each sealed value.
 */
export const PROTECTED_COLUMNS = {
  personas: ['name', 'description', 'system_prompt'],
  conversations: ['title'],
  // tool_calls (ADR-33) holds the model's search words and one-line summaries of what it found.
  messages: ['content', 'tool_calls'],
  memories: ['content'],
  life_records: ['merchant', 'amount', 'currency', 'subject', 'sender', 'excerpt'],
  documents: ['name'],
  // An embedding is protected because it can be turned back into much of the
  // text it was computed from (Morris et al., arXiv:2310.06816).
  chunks: ['content', 'embedding'],
  model_recipes: ['title', 'base', 'system', 'parameters', 'template', 'license', 'messages'],
  training_projects: ['title', 'goal', 'consent', 'source_conversations'],
  training_examples: ['system', 'user', 'assistant', 'provenance', 'risk_flags'],
  training_datasets: ['manifest', 'train_jsonl', 'eval_jsonl', 'consent'],
  training_runs: [
    'stage',
    'hyperparameters',
    'submission_consent',
    'metrics',
    'artifact',
    'error',
    'evaluation_notes',
  ],
};

/**
 * Protected columns that hold a number, not text. The number is sealed as its
 * decimal text and parsed back after opening; SQLite stores the sealed string
 * in the REAL column as text. Arithmetic on these happens in JavaScript.
 */
export const SEALED_NUMBERS = { life_records: ['amount'] };

const ID = 'the row id';
const FOREIGN_KEY = 'the id of another row';
const TIMESTAMP = 'a timestamp';
const FLAG = 'an on/off flag';
const COUNT = 'a count, not text';
const MODEL_NAME = 'model or provider name, also recorded in the activity ledger';
// LIMIT: a digest does not reveal the text it was computed from, but someone
// who already holds a candidate text can confirm from it that the text is here.
const HASH = 'SHA-256 digest of the content, compared when a dataset is checked';
const LEDGER =
  'the activity ledger holds no content by design, and its hash chain is over these stored bytes, which must survive export and import unchanged';
const VAULT_ROW = 'needed to open the vault before anything can be unsealed; the key is stored only wrapped';

/**
 * Every column that stays readable in a copy of the database, with the
 * reason. What these reveal is part of the stated limit: how much there is,
 * when it was written, which models were used, and the ids that tie rows
 * together.
 */
export const PLAIN_COLUMNS = {
  personas: {
    id: ID,
    provider: MODEL_NAME,
    model: MODEL_NAME,
    temperature: 'a sampling setting, not text',
    use_memory: FLAG,
    use_knowledge: FLAG,
    use_tools: FLAG,
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  },
  conversations: {
    id: ID,
    persona_id: FOREIGN_KEY,
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
    distilled_at: TIMESTAMP,
    external_id: 'the id the conversation had on the platform it was imported from; a unique index compares it in SQL so a re-import is skipped',
    source_platform: 'fixed vocabulary (chatgpt, claude, gemini, generic); SQL groups and filters by it',
  },
  messages: {
    id: ID,
    conversation_id: FOREIGN_KEY,
    role: 'fixed vocabulary (user, assistant, system)',
    provider: MODEL_NAME,
    model: MODEL_NAME,
    model_digest: 'digest of the model weights, not of anything the person wrote',
    tokens_in: COUNT,
    tokens_out: COUNT,
    created_at: TIMESTAMP,
  },
  memories: {
    id: ID,
    created_at: TIMESTAMP,
    origin: 'fixed vocabulary (manual, extracted, distilled, tool); SQL groups by it',
    source_conversation_id: FOREIGN_KEY,
    updated_at: TIMESTAMP,
    author_provider: MODEL_NAME,
    author_model: MODEL_NAME,
    valid_to: 'timestamp; SQL filters current memories by it',
    superseded_by: FOREIGN_KEY,
    importance: 'a 1 to 10 rating, not text',
  },
  life_records: {
    id: ID,
    kind: 'fixed vocabulary (receipt, subscription, renewal, booking); SQL filters by it',
    occurred_at: 'timestamp; SQL sorts by it',
    renews_at: TIMESTAMP,
    confidence: 'fixed vocabulary (high, medium)',
    source_platform: 'where the record came from (email); part of the unique index below',
    // LIMIT: for email this is the Message-ID header, which usually ends in
    // the sending mail server's domain, so a copy of the database shows which
    // domains sent mail that was recognised as a receipt or a renewal, and
    // when. It stays plain because the unique index that makes a second
    // import skip what is already there compares it in SQL.
    external_id: 'the Message-ID of the email the record came from; a unique index compares it in SQL so a re-import is skipped',
    created_at: TIMESTAMP,
  },
  documents: {
    id: ID,
    size: 'size in characters',
    chunk_count: COUNT,
    embedded: FLAG,
    created_at: TIMESTAMP,
  },
  chunks: {
    id: ID,
    document_id: FOREIGN_KEY,
    idx: 'position of the chunk in its document',
  },
  model_recipes: {
    id: ID,
    // The artifact name the model is registered under in Ollama, where it is
    // readable anyway; the case-insensitive unique index and the lookup by
    // name both compare it in SQL.
    name: 'the Ollama model name; a case-insensitive unique index and the lookup by name compare it in SQL',
    quantize: 'fixed vocabulary of quantization levels',
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
    last_built_at: TIMESTAMP,
  },
  training_projects: {
    id: ID,
    base_model: MODEL_NAME,
    target_persona_id: FOREIGN_KEY,
    method: 'fixed vocabulary (sft-lora, sft-qlora)',
    status: 'fixed vocabulary of run states',
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  },
  training_examples: {
    id: ID,
    project_id: FOREIGN_KEY,
    included: FLAG,
    reviewed: FLAG,
    content_hash: HASH,
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  },
  training_datasets: {
    id: ID,
    project_id: FOREIGN_KEY,
    format: 'name of the dataset format',
    hash: HASH,
    train_count: COUNT,
    eval_count: COUNT,
    approved_at: TIMESTAMP,
    created_at: TIMESTAMP,
  },
  training_runs: {
    id: ID,
    project_id: FOREIGN_KEY,
    dataset_id: FOREIGN_KEY,
    endpoint: 'address of the trainer the run was sent to, a host like those the activity ledger records',
    remote_job_id: 'the id the trainer gave the job',
    status: 'fixed vocabulary of run states',
    progress: 'a fraction from 0 to 1',
    evaluation_decision: 'fixed vocabulary (approved, rejected, skipped)',
    deployed_persona_id: FOREIGN_KEY,
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
    completed_at: TIMESTAMP,
    deployed_at: TIMESTAMP,
  },
  ledger: { seq: LEDGER, at: LEDGER, kind: LEDGER, data: LEDGER, prev_hash: LEDGER, hash: LEDGER },
  ledger_imported: {
    archive_digest: LEDGER,
    seq: LEDGER,
    at: LEDGER,
    kind: LEDGER,
    data: LEDGER,
    prev_hash: LEDGER,
    hash: LEDGER,
    imported_at: LEDGER,
  },
  vault: {
    id: VAULT_ROW,
    format: VAULT_ROW,
    cipher: VAULT_ROW,
    kdf: VAULT_ROW,
    kdf_n: VAULT_ROW,
    kdf_r: VAULT_ROW,
    kdf_p: VAULT_ROW,
    salt: VAULT_ROW,
    wrapped_key: VAULT_ROW,
    key_check: VAULT_ROW,
    created_at: VAULT_ROW,
    rewrapped_at: VAULT_ROW,
  },
};

/**
 * `isSealed` (src/vault.js) written for SQLite, for a column expression:
 * the prefix, then 38 or more characters, none of them outside base64url.
 * Used to count and to find values, never to read them.
 */
export function sealedSql(column) {
  return `(typeof(${column}) = 'text' AND length(${column}) >= ${SEALED_PREFIX.length + 38} AND substr(${column}, 1, ${SEALED_PREFIX.length}) = '${SEALED_PREFIX}' AND NOT substr(${column}, ${SEALED_PREFIX.length + 1}) GLOB '*[^A-Za-z0-9_-]*')`;
}

/**
 * A copy of `row` with every protected column of `table` sealed. NULL stays
 * NULL (it says "nothing here", which the row count already says); an empty
 * string is sealed like any other text. Columns the row does not carry are
 * left out, so a partial row (an UPDATE's parameters) works as long as it has
 * the id.
 */
export function sealColumns(vault, table, row) {
  const columns = PROTECTED_COLUMNS[table];
  if (!columns) return row;
  const sealed = { ...row };
  for (const column of columns) {
    const value = row[column];
    if (value === null || value === undefined) continue;
    if (row.id === null || row.id === undefined) throw new TypeError(`A ${table} row cannot be sealed without its id`);
    sealed[column] = vault.seal(table, column, row.id, textToSeal(table, column, value));
  }
  return sealed;
}

/**
 * Open every sealed protected column of `row`, in place, and return it. A
 * value that is not sealed is left as it is (see Vault.open).
 */
export function openColumns(vault, table, row) {
  const columns = PROTECTED_COLUMNS[table];
  if (!columns || !row) return row;
  for (const column of columns) {
    const stored = row[column];
    if (typeof stored !== 'string') continue;
    const opened = vault.open(table, column, row.id, stored);
    row[column] = opened === stored ? stored : valueOpened(table, column, opened);
  }
  return row;
}

function isNumberColumn(table, column) {
  return SEALED_NUMBERS[table]?.includes(column) ?? false;
}

/** The text to seal for a value of a protected column: the value itself, or a number's decimal text. */
export function textToSeal(table, column, value) {
  if (isNumberColumn(table, column) && typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') {
    throw new TypeError(`${table}.${column} holds a value that is neither text${isNumberColumn(table, column) ? ' nor a finite number' : ''} and cannot be sealed`);
  }
  return value;
}

/** The value a protected column holds once its sealed text is opened: a number again where one was sealed. */
export function valueOpened(table, column, text) {
  if (!isNumberColumn(table, column)) return text;
  const number = Number(text);
  // String(number) and back is exact for every finite double; anything else
  // was text to begin with and stays text.
  return text !== '' && Number.isFinite(number) && String(number) === text ? number : text;
}
