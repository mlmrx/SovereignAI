// Encryption at rest (ADR-32): the vault seals what a person wrote, inside the
// database, under a passphrase. These tests hold it to what it says: nothing
// protected is left readable in the file, every reader still gets plaintext,
// a refused open reads and writes nothing, a change either happens whole or
// not at all, and no passphrase or key reaches a terminal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { loadConfig, VERSION } from '../src/config.js';
import { openDb, readVaultRow, unlockVault } from '../src/db.js';
import { previewChatRequest } from '../src/chat.js';
import { searchConversations } from '../src/conversation-search.js';
import { LEDGER_KINDS, appendLedger, listLedger, memoryTrail, verifyLedger } from '../src/ledger.js';
import { subscriptionAudit } from '../src/life/insights.js';
import { buildExport, verifyExportManifest } from '../src/portability.js';
import { retrieve } from '../src/rag/retriever.js';
import { createApp, startServer } from '../src/server.js';
import { sealRemaining, storeRewrappedVault, turnVaultOff, turnVaultOn, vaultStatus } from '../src/vault-admin.js';
import { PLAIN_COLUMNS, PROTECTED_COLUMNS, SEALED_NUMBERS, sealedSql } from '../src/vault-columns.js';
import {
  PASSPHRASE_ENV,
  SEALED_PREFIX,
  VAULT_CIPHER,
  VAULT_FORMAT,
  VAULT_LIMITS,
  VaultError,
  VaultLockedError,
  VaultPassphraseError,
  createVault,
  isSealed,
  openVault,
  rewrap,
} from '../src/vault.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(repo, 'bin', 'sovereign.js');

const PASSPHRASE = 'correct horse battery staple';
const OTHER_PASSPHRASE = 'a second, different passphrase';
// Deriving a key costs most of a second by design, so one vault is made here
// and its row and key are reused by every test that does not test derivation.
const shared = createVault(PASSPHRASE);

const AMOUNT = 4242.4242;
const EMBEDDING = [0.123456789, -0.987654321];
const SHORT_CANARIES = { 'life_records.currency': 'CNRY-CUR' };

/** A distinctive plaintext for one protected column: findable in a file, and in what a reader returns. */
function canary(table, column) {
  return SHORT_CANARIES[`${table}.${column}`] ?? `CANARY_${table}_${column}`;
}

// Cleanups run newest first, so a store is closed before its directory is
// removed (Windows refuses to delete a database that is still open).
const cleanups = new WeakMap();
function cleanup(t, action) {
  if (!cleanups.has(t)) {
    const actions = [];
    cleanups.set(t, actions);
    t.after(async () => {
      for (const run of actions.reverse()) await run();
    });
  }
  cleanups.get(t).push(action);
}

function makeTemp(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sovereign-vault-${label}-`));
  cleanup(t, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function openStore(t, dir, options) {
  const store = openDb(dir, options);
  cleanup(t, () => {
    try {
      store.close();
    } catch {
      // already closed by the test
    }
  });
  return store;
}

/** Write through every Store method that writes a protected column, a canary in each. */
function populate(store) {
  const c = canary;
  const persona = store.createPersona({ name: 'draft name', description: 'draft description', system_prompt: 'draft prompt', use_memory: true });
  store.updatePersona(persona.id, {
    name: c('personas', 'name'),
    description: c('personas', 'description'),
    system_prompt: c('personas', 'system_prompt'),
  });

  const conversation = store.createConversation({ persona_id: persona.id, title: 'draft title' });
  store.touchConversation(conversation.id, 'touched title');
  store.renameConversation(conversation.id, `${c('conversations', 'title')} about herons`);
  const imported = store.importConversation({
    title: 'Imported planning notes',
    external_id: 'external-1',
    source_platform: 'chatgpt',
    created_at: '2026-01-01T00:00:00.000Z',
  });
  const message = store.addMessage({
    conversation_id: conversation.id,
    role: 'user',
    content: `${c('messages', 'content')} the heron nests by the reservoir`,
    // What a tool turn stores beside the reply (ADR-33): the model's own search words.
    tool_calls: JSON.stringify([{ name: 'search_documents', args: { query: c('messages', 'tool_calls') }, ok: true, summary: '1 excerpt' }]),
  });
  store.importMessage({
    conversation_id: imported.id,
    role: 'assistant',
    content: 'An imported reply about walrus migration',
    created_at: '2026-01-01T00:00:01.000Z',
  });

  const memory = store.addMemory('draft memory');
  store.updateMemory(memory.id, `${c('memories', 'content')} prefers oolong tea`);

  const lifeRecord = store.addLifeRecord({
    kind: 'subscription',
    merchant: c('life_records', 'merchant'),
    amount: AMOUNT,
    currency: c('life_records', 'currency'),
    occurredAt: '2026-03-01T00:00:00.000Z',
    externalId: '<message-1@mail.example>',
    subject: c('life_records', 'subject'),
    sender: c('life_records', 'sender'),
    excerpt: c('life_records', 'excerpt'),
  });

  const document = store.addDocument({
    name: c('documents', 'name'),
    size: 120,
    chunks: [
      { content: `${c('chunks', 'content')} the lighthouse keeper logs the tide`, embedding: EMBEDDING },
      { content: 'A second passage about quarterly invoices', embedding: null },
    ],
    embedded: true,
  });

  const recipe = store.createModelRecipe({
    title: 'draft recipe',
    name: 'canary/analyst:v1',
    base: c('model_recipes', 'base'),
    system: c('model_recipes', 'system'),
    parameters: { temperature: 0.2, stop: [c('model_recipes', 'parameters')] },
    template: c('model_recipes', 'template'),
    license: c('model_recipes', 'license'),
    messages: [{ role: 'user', content: c('model_recipes', 'messages') }],
  });
  store.updateModelRecipe(recipe.id, { title: 'second draft' });
  store.upsertModelRecipeByName({ name: 'canary/analyst:v1', title: c('model_recipes', 'title') });

  const project = store.createTrainingProject({ title: 'draft project', goal: c('training_projects', 'goal'), base_model: 'llama3.2:3b' });
  store.updateTrainingProject(project.id, { title: c('training_projects', 'title') });
  store.replaceTrainingExamples(
    project.id,
    [
      {
        id: 'example-1',
        system: c('training_examples', 'system'),
        user: 'draft question',
        assistant: c('training_examples', 'assistant'),
        provenance: { sourceType: 'conversation', conversationId: c('training_examples', 'provenance'), messageIds: [] },
        risk_flags: [c('training_examples', 'risk_flags')],
        content_hash: 'a'.repeat(64),
        included: true,
      },
    ],
    { sourceConversations: [c('training_projects', 'source_conversations')], consent: { note: c('training_projects', 'consent') } }
  );
  store.updateTrainingExample('example-1', { user: c('training_examples', 'user') });
  const dataset = store.createTrainingDataset({
    project_id: project.id,
    format: 'sovereignai.training-dataset/v1',
    hash: 'c'.repeat(64),
    manifest: { note: c('training_datasets', 'manifest') },
    train_jsonl: `{"text":"${c('training_datasets', 'train_jsonl')}"}\n`,
    eval_jsonl: `{"text":"${c('training_datasets', 'eval_jsonl')}"}\n`,
    train_count: 1,
    eval_count: 1,
    consent: { note: c('training_datasets', 'consent') },
  });
  const run = store.createTrainingRun({
    project_id: project.id,
    dataset_id: dataset.id,
    endpoint: 'http://127.0.0.1:7331',
    status: 'queued',
    hyperparameters: { note: c('training_runs', 'hyperparameters') },
    submission_consent: { note: c('training_runs', 'submission_consent') },
  });
  store.updateTrainingRun(run.id, {
    status: 'failed',
    stage: c('training_runs', 'stage'),
    metrics: { note: c('training_runs', 'metrics') },
    artifact: { note: c('training_runs', 'artifact') },
    error: c('training_runs', 'error'),
    evaluation_notes: c('training_runs', 'evaluation_notes'),
  });

  return { persona, conversation, imported, message, memory, lifeRecord, document, recipe, project, dataset, run };
}

/** What every Store method that reads a protected column returns. */
function readEverything(store, ids) {
  return {
    listPersonas: store.listPersonas(),
    getPersona: store.getPersona(ids.persona.id),
    listConversations: store.listConversations(),
    getConversation: store.getConversation(ids.conversation.id),
    findConversationByExternalId: store.findConversationByExternalId('chatgpt', 'external-1'),
    listDistillableConversations: store.listDistillableConversations(),
    listMessages: [store.listMessages(ids.conversation.id), store.listMessages(ids.imported.id)],
    getMessage: store.getMessage(ids.message.id),
    listRecentMessages: store.listRecentMessages(100),
    listMemories: store.listMemories(),
    listActiveMemories: [store.listActiveMemories(), store.listActiveMemories({ limit: 5 })],
    getMemory: store.getMemory(ids.memory.id),
    findLifeRecordByExternal: store.findLifeRecordByExternal('email', '<message-1@mail.example>', 'subscription'),
    listLifeRecords: [store.listLifeRecords(), store.listLifeRecords({ kind: 'subscription' })],
    listDocuments: store.listDocuments(),
    listAllChunks: store.listAllChunks(),
    listModelRecipes: store.listModelRecipes(),
    listModelRecipeSummaries: store.listModelRecipeSummaries(),
    getModelRecipe: store.getModelRecipe(ids.recipe.id),
    findModelRecipeByName: store.findModelRecipeByName('CANARY/analyst:V1'),
    listTrainingProjects: store.listTrainingProjects(),
    getTrainingProject: store.getTrainingProject(ids.project.id),
    listTrainingExamples: store.listTrainingExamples(ids.project.id),
    getTrainingExample: store.getTrainingExample('example-1'),
    listTrainingDatasets: store.listTrainingDatasets(ids.project.id),
    getTrainingDataset: store.getTrainingDataset(ids.dataset.id),
    listTrainingRuns: store.listTrainingRuns(ids.project.id),
    getTrainingRun: store.getTrainingRun(ids.run.id),
    exportAll: withoutLedgers(store.exportAll()),
  };
}

function withoutLedgers({ ledger, ledger_imported, ...tables }) {
  return tables;
}

/** Random ids and wall-clock timestamps differ between two workspaces; everything else must not. */
function comparable(value) {
  return JSON.stringify(value)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'ID')
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, 'TIME');
}

/** Every row of every table that holds protected columns, as stored, with each value's storage type. */
function storedRows(dir) {
  const db = new DatabaseSync(path.join(dir, 'sovereign.db'), { readOnly: true });
  try {
    const rows = {};
    for (const table of Object.keys(PROTECTED_COLUMNS)) {
      const columns = db.prepare(`PRAGMA table_info("${table}")`).all().map((column) => column.name);
      rows[table] = db
        .prepare(`SELECT ${columns.map((column) => `"${column}", typeof("${column}") AS "typeof_${column}"`).join(', ')} FROM "${table}" ORDER BY id`)
        .all()
        .map((row) => ({ ...row }));
    }
    return rows;
  } finally {
    db.close();
  }
}

/** The bytes of the database and whatever sits beside it (the -wal and -shm files, when present). */
function fileBytes(dir) {
  return Buffer.concat(fs.readdirSync(dir).filter((name) => name.startsWith('sovereign.db')).map((name) => fs.readFileSync(path.join(dir, name))));
}

function byteCanaries() {
  const amount = Buffer.alloc(8);
  amount.writeDoubleBE(AMOUNT);
  const canaries = [
    ['life_records.amount as a stored number', amount],
    ['chunks.embedding', Buffer.from(JSON.stringify(EMBEDDING))],
  ];
  for (const [table, columns] of Object.entries(PROTECTED_COLUMNS)) {
    for (const column of columns) {
      if (SEALED_NUMBERS[table]?.includes(column) || `${table}.${column}` === 'chunks.embedding') continue;
      canaries.push([`${table}.${column}`, Buffer.from(canary(table, column))]);
    }
  }
  return canaries;
}

/** A populated workspace with the vault on, opened and ready. */
function sealedWorkspace(t, label) {
  const dir = makeTemp(t, label);
  const store = openStore(t, dir);
  const ids = populate(store);
  turnVaultOn(store, shared);
  return { dir, store, ids };
}

// ---- the schema ----

test('every column of every table is classified as protected or plain, exactly once', (t) => {
  const store = openStore(t, makeTemp(t, 'schema'));
  const tables = store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name);
  assert.ok(tables.length >= 15, 'the schema walk found the tables');

  const unclassified = [];
  const twice = [];
  for (const table of tables) {
    for (const column of store.db.prepare(`PRAGMA table_info("${table}")`).all()) {
      const isProtected = (PROTECTED_COLUMNS[table] ?? []).includes(column.name);
      const isPlain = Object.hasOwn(PLAIN_COLUMNS[table] ?? {}, column.name);
      if (!isProtected && !isPlain) unclassified.push(`${table}.${column.name}`);
      if (isProtected && isPlain) twice.push(`${table}.${column.name}`);
      if (isProtected) {
        // A sealed value is text, and its row id is bound into it.
        const numeric = (SEALED_NUMBERS[table] ?? []).includes(column.name);
        assert.ok(numeric || column.type === 'TEXT', `${table}.${column.name} is protected, so it must be TEXT or listed in SEALED_NUMBERS`);
      }
    }
    if (PROTECTED_COLUMNS[table]) {
      const id = store.db.prepare(`PRAGMA table_info("${table}")`).all().find((column) => column.name === 'id');
      assert.equal(id?.type, 'TEXT', `${table} holds protected columns, so it needs a TEXT id`);
    }
  }
  assert.deepEqual(
    unclassified,
    [],
    `add each of these to PROTECTED_COLUMNS or PLAIN_COLUMNS in src/vault-columns.js: ${unclassified.join(', ')}`
  );
  assert.deepEqual(twice, [], 'a column is protected or plain, never both');

  // The maps name nothing the schema does not have: a renamed column cannot linger as a claim.
  const live = new Set(tables.flatMap((table) => store.db.prepare(`PRAGMA table_info("${table}")`).all().map((column) => `${table}.${column.name}`)));
  const claimed = [
    ...Object.entries(PROTECTED_COLUMNS).flatMap(([table, columns]) => columns.map((column) => `${table}.${column}`)),
    ...Object.entries(PLAIN_COLUMNS).flatMap(([table, columns]) => Object.keys(columns).map((column) => `${table}.${column}`)),
  ];
  assert.deepEqual(claimed.filter((name) => !live.has(name)), []);
  for (const [table, columns] of Object.entries(PLAIN_COLUMNS)) {
    for (const [column, reason] of Object.entries(columns)) {
      assert.ok(typeof reason === 'string' && reason.length > 5, `${table}.${column} stays plain and says why`);
    }
  }
  // The ledger stays plain on purpose, whole.
  assert.equal(PROTECTED_COLUMNS.ledger, undefined);
  assert.equal(PROTECTED_COLUMNS.ledger_imported, undefined);
});

// ---- the cryptography ----

test('a sealed value opens only in the cell it was sealed for, and never repeats', () => {
  const { vault } = shared;
  for (const text of ['', 'plain words', 'unicode: naïve café 東京 🜁', 'x'.repeat(100_000)]) {
    const sealed = vault.seal('memories', 'content', 'row-1', text);
    assert.ok(sealed.startsWith(SEALED_PREFIX));
    assert.match(sealed.slice(SEALED_PREFIX.length), /^[A-Za-z0-9_-]+$/);
    assert.ok(isSealed(sealed));
    assert.equal(vault.open('memories', 'content', 'row-1', sealed), text);
  }
  const first = vault.seal('memories', 'content', 'row-1', 'the same words');
  const second = vault.seal('memories', 'content', 'row-1', 'the same words');
  assert.notEqual(first, second, 'a new IV for every value: equal text does not seal to equal bytes');

  const secret = 'CANARY the words that must not appear in an error';
  const sealed = vault.seal('memories', 'content', 'row-1', secret);
  for (const [table, column, id] of [
    ['memories', 'content', 'row-2'],
    ['messages', 'content', 'row-1'],
    ['memories', 'title', 'row-1'],
  ]) {
    assert.throws(
      () => vault.open(table, column, id, sealed),
      (err) => err instanceof VaultError && err.message.includes(`${table}.${column}`) && err.message.includes(id) && !err.message.includes('CANARY')
    );
  }
  const flipped = sealed.slice(0, -2) + (sealed.endsWith('A') ? 'B' : 'A') + sealed.slice(-1);
  assert.throws(() => vault.open('memories', 'content', 'row-1', flipped), VaultError, 'an altered value does not open');
  assert.throws(() => createVault(OTHER_PASSPHRASE).vault.open('memories', 'content', 'row-1', sealed), VaultError, 'another key does not open it');
  assert.throws(() => vault.seal('memories', 'content', 'row-1', 42), TypeError);
});

test('a value without the sealed shape is returned as it is, and SQL applies the same test', (t) => {
  const { vault } = shared;
  const sealed = vault.seal('memories', 'content', 'row-1', '');
  const samples = [
    'ordinary text',
    '',
    'sv1: a note that only begins like a sealed value',
    'sv1:short',
    `${SEALED_PREFIX}${'A'.repeat(37)}`,
    `${SEALED_PREFIX}${'A'.repeat(38)}`,
    `${SEALED_PREFIX}${'A'.repeat(40)} with a space`,
    `${SEALED_PREFIX}${'A'.repeat(40)}+/=`,
    sealed,
    vault.seal('memories', 'content', 'row-1', 'longer text than nothing'),
  ];
  const db = new DatabaseSync(':memory:');
  cleanup(t, () => db.close());
  db.exec('CREATE TABLE sample (value TEXT, number REAL)');
  const insert = db.prepare('INSERT INTO sample (value) VALUES (?)');
  for (const sample of samples) insert.run(sample);
  const inSql = db.prepare(`SELECT value, ${sealedSql('value')} AS sealed FROM sample`).all();
  assert.deepEqual(
    inSql.map((row) => [row.value, Boolean(row.sealed)]),
    samples.map((sample) => [sample, isSealed(sample)])
  );
  assert.deepEqual(samples.map(isSealed), [false, false, false, false, false, true, false, false, true, true]);
  for (const sample of samples.filter((value) => !isSealed(value))) {
    assert.equal(vault.open('memories', 'content', 'row-1', sample), sample);
  }
  db.exec('INSERT INTO sample (number) VALUES (9.99)');
  assert.equal(db.prepare(`SELECT ${sealedSql('number')} AS sealed FROM sample WHERE number IS NOT NULL`).get().sealed, 0, 'a stored number is not a sealed value');
  assert.equal(isSealed(9.99), false);
  assert.equal(isSealed(null), false);
});

test('the vault row holds a wrapped key and never the key or the passphrase', () => {
  const { row, vault } = shared;
  assert.deepEqual(Object.keys(row).sort(), Object.keys(PLAIN_COLUMNS.vault).sort());
  assert.equal(row.format, VAULT_FORMAT);
  assert.equal(row.cipher, VAULT_CIPHER);
  assert.equal(row.kdf, 'scrypt');
  assert.deepEqual([row.kdf_n, row.kdf_r, row.kdf_p], [131072, 8, 1], 'the parameters the encrypted export uses');
  assert.ok(!JSON.stringify(row).includes(PASSPHRASE));
  assert.equal(Buffer.from(row.wrapped_key, 'base64url').length, 12 + 32 + 16, 'an IV, the wrapped 32-byte key, and a tag');
  assert.notEqual(createVault(PASSPHRASE).row.key_check, row.key_check, 'every vault has its own random key');

  // The open vault shows one fingerprint and nothing a key could be read from.
  assert.deepEqual(Object.keys(vault), ['keyCheck']);
  assert.equal(JSON.stringify(vault), JSON.stringify({ keyCheck: row.key_check }));
  assert.ok(!util.inspect(vault, { showHidden: true, depth: 5 }).includes('Buffer'));

  assert.throws(() => createVault('too short'), VaultPassphraseError);
  assert.throws(() => createVault(undefined), VaultPassphraseError);
});

test('a wrong passphrase is refused by the wrapped key itself, and a changed one replaces the old', () => {
  const { row, vault } = shared;
  assert.throws(() => openVault(row, 'not the passphrase at all'), VaultPassphraseError);
  assert.throws(() => openVault(row, ''), VaultPassphraseError);
  assert.throws(() => openVault(row, `${PASSPHRASE} `), VaultPassphraseError);
  const reopened = openVault(row, PASSPHRASE);
  assert.equal(reopened.keyCheck, vault.keyCheck);
  assert.equal(reopened.open('memories', 'content', 'm1', vault.seal('memories', 'content', 'm1', 'kept')), 'kept');

  assert.throws(() => rewrap(row, 'not the passphrase at all', OTHER_PASSPHRASE), VaultPassphraseError);
  assert.throws(() => rewrap(row, PASSPHRASE, 'short'), VaultPassphraseError);
  const rewrapped = rewrap(row, PASSPHRASE, OTHER_PASSPHRASE);
  assert.equal(rewrapped.key_check, row.key_check, 'the same key, wrapped again');
  assert.notEqual(rewrapped.wrapped_key, row.wrapped_key);
  assert.notEqual(rewrapped.salt, row.salt);
  assert.ok(rewrapped.rewrapped_at);
  assert.throws(() => openVault(rewrapped, PASSPHRASE), VaultPassphraseError, 'the old passphrase no longer opens the new row');
  assert.equal(openVault(rewrapped, OTHER_PASSPHRASE).keyCheck, vault.keyCheck);

  // A row that was tampered with is refused before a key is derived from it, or because its parts disagree.
  assert.throws(() => openVault({ ...row, kdf_n: 2 ** 30 }, PASSPHRASE), VaultError);
  assert.throws(() => openVault({ ...row, format: 'sovereignai-vault/9' }, PASSPHRASE), VaultError);
  assert.throws(() => openVault({ ...row, key_check: '0'.repeat(32) }, PASSPHRASE), VaultError);
  assert.throws(() => openVault(null, PASSPHRASE), VaultError);
});

// ---- the store ----

test('with the vault on, every reader returns what it returns with the vault off, and every protected value is sealed on disk', (t) => {
  const plainDir = makeTemp(t, 'plain');
  const plain = openStore(t, plainDir);
  const plainIds = populate(plain);

  // The vault is turned on FIRST here, so everything below is written through the sealing store.
  const sealedDir = makeTemp(t, 'sealed');
  const sealed = openStore(t, sealedDir);
  turnVaultOn(sealed, shared);
  assert.equal(sealed.encryptedAtRest, true);
  assert.equal(plain.encryptedAtRest, false);
  const sealedIds = populate(sealed);

  const fromPlain = readEverything(plain, plainIds);
  const fromSealed = readEverything(sealed, sealedIds);
  assert.equal(comparable(fromSealed), comparable(fromPlain));
  assert.ok(!JSON.stringify(fromSealed).includes(SEALED_PREFIX), 'no reader hands back a sealed value');

  // Every protected column carried a canary through a writer and back out of a reader.
  const read = JSON.stringify(fromSealed);
  for (const [table, columns] of Object.entries(PROTECTED_COLUMNS)) {
    for (const column of columns) {
      const expected = SEALED_NUMBERS[table]?.includes(column) ? String(AMOUNT) : `${table}.${column}` === 'chunks.embedding' ? '0.123456789' : canary(table, column);
      assert.ok(read.includes(expected), `${table}.${column} round-trips`);
    }
  }
  assert.equal(sealed.listLifeRecords()[0].amount, AMOUNT, 'a sealed amount comes back as the number it was');

  // On disk: every protected value that is not NULL is sealed, in every protected column, and plain columns are untouched.
  const stored = storedRows(sealedDir);
  for (const [table, columns] of Object.entries(PROTECTED_COLUMNS)) {
    assert.ok(stored[table].length > 0, `${table} has rows`);
    for (const column of columns) {
      const values = stored[table].map((row) => row[column]).filter((value) => value !== null);
      assert.ok(values.length > 0, `${table}.${column} holds a value`);
      assert.ok(values.every(isSealed), `${table}.${column} is sealed in every row`);
    }
    for (const column of Object.keys(PLAIN_COLUMNS[table])) {
      assert.ok(stored[table].every((row) => !isSealed(row[column])), `${table}.${column} stays plain`);
    }
  }
  const status = vaultStatus(sealedDir);
  assert.equal(status.unsealed, 0);
  assert.ok(status.sealed > 40);
  assert.deepEqual(vaultStatus(plainDir), { on: false });
});

test('the database files hold the plaintext before the vault is turned on and none of it after', (t) => {
  const dir = makeTemp(t, 'bytes');
  let store = openDb(dir);
  populate(store);
  store.close();
  const before = fileBytes(dir);
  for (const [name, bytes] of byteCanaries()) assert.ok(before.includes(bytes), `before: ${name} is readable in the file`);

  store = openDb(dir);
  const result = turnVaultOn(store, shared);
  assert.equal(result.cleared, true, 'the WAL was truncated and the file rebuilt');
  assert.ok(result.sealed > 40);
  // While the connection is still open the -wal file exists: it must be clean too.
  const whileOpen = fileBytes(dir);
  store.close();
  const after = fileBytes(dir);
  for (const bytes of [whileOpen, after]) {
    for (const [name, needle] of byteCanaries()) assert.ok(!bytes.includes(needle), `after: ${name} is not in the database files`);
    assert.ok(bytes.includes(Buffer.from(SEALED_PREFIX)));
  }

  // New writes through the sealing store do not put plaintext back, WAL included.
  store = openDb(dir, { vault: shared.vault });
  store.addMemory('CANARY_written_after the vault was on');
  const withWal = fileBytes(dir);
  store.close();
  assert.ok(!withWal.includes(Buffer.from('CANARY_written_after')));
  assert.ok(!fileBytes(dir).includes(Buffer.from('CANARY_written_after')));
});

test('a sealed value copied to another row does not open there, and the error names the cell, not the content', (t) => {
  const { store, ids } = sealedWorkspace(t, 'aad');
  const other = store.addMemory('a second note');
  const sealed = store.db.prepare('SELECT content FROM memories WHERE id = ?').get(ids.memory.id).content;
  store.db.prepare('UPDATE memories SET content = ? WHERE id = ?').run(sealed, other.id);
  assert.throws(
    () => store.getMemory(other.id),
    (err) =>
      err instanceof VaultError &&
      err.message.includes('memories.content') &&
      err.message.includes(other.id) &&
      !err.message.includes('CANARY') &&
      !err.message.includes('oolong')
  );
  assert.throws(() => store.listMemories(), VaultError);
  assert.match(store.getMemory(ids.memory.id).content, /prefers oolong tea/, 'the row it was sealed for still opens');

  // Moved between columns of the same row: refused the same way.
  const run = store.db.prepare('SELECT stage, error FROM training_runs WHERE id = ?').get(ids.run.id);
  store.db.prepare('UPDATE training_runs SET stage = ?, error = ? WHERE id = ?').run(run.error, run.stage, ids.run.id);
  assert.throws(() => store.getTrainingRun(ids.run.id), /training_runs\.(stage|error)/);
});

test('a workspace with the vault on is not opened without the right key, and a refused open changes nothing', (t) => {
  const dir = makeTemp(t, 'locked');
  const store = openDb(dir);
  populate(store);
  turnVaultOn(store, shared);
  store.close();
  const digest = () => crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'sovereign.db'))).digest('hex');
  const before = digest();

  assert.throws(() => openDb(dir), (err) => err instanceof VaultLockedError && err.message.includes(PASSPHRASE_ENV));
  assert.throws(() => unlockVault(dir, undefined), VaultLockedError);
  assert.throws(() => unlockVault(dir, ''), VaultLockedError);
  assert.throws(() => unlockVault(dir, 'not the passphrase at all'), VaultPassphraseError);
  assert.throws(() => openDb(dir, { vault: createVault(OTHER_PASSPHRASE).vault }), VaultError, 'a key from another vault is refused');
  assert.equal(digest(), before, 'nothing was written by any refused attempt');

  const reopened = openStore(t, dir, { vault: unlockVault(dir, PASSPHRASE) });
  assert.match(reopened.listMemories()[0].content, /prefers oolong tea/);
});

test('changing the passphrase keeps every value readable and stops the old passphrase', (t) => {
  const { dir, store, ids } = sealedWorkspace(t, 'rewrap');
  const sealedBefore = store.db.prepare('SELECT content FROM memories WHERE id = ?').get(ids.memory.id).content;
  const result = storeRewrappedVault(store, rewrap(readVaultRow(dir), PASSPHRASE, OTHER_PASSPHRASE));
  assert.equal(result.cleared, true);
  assert.equal(store.db.prepare('SELECT content FROM memories WHERE id = ?').get(ids.memory.id).content, sealedBefore, 'the data was not rewritten');
  assert.match(store.getMemory(ids.memory.id).content, /prefers oolong tea/, 'the open store goes on working');
  store.close();

  assert.throws(() => unlockVault(dir, PASSPHRASE), VaultPassphraseError);
  const reopened = openStore(t, dir, { vault: unlockVault(dir, OTHER_PASSPHRASE) });
  assert.match(reopened.getMemory(ids.memory.id).content, /prefers oolong tea/);
  assert.ok(vaultStatus(dir).rewrappedAt);
  assert.deepEqual(listLedger(reopened, { kind: 'config.change' }).map((entry) => entry.data), [{ keys: ['vault.passphrase'] }, { keys: ['vault.on'] }]);
});

test('turning the vault on and off again leaves every row exactly as it was', (t) => {
  const dir = makeTemp(t, 'roundtrip');
  const store = openStore(t, dir);
  const ids = populate(store);
  const before = storedRows(dir);
  assert.equal(before.life_records[0].typeof_amount, 'real');

  const on = turnVaultOn(store, shared);
  assert.equal(storedRows(dir).life_records[0].typeof_amount, 'text', 'a sealed amount is stored as text in its REAL column');
  assert.notDeepEqual(storedRows(dir), before);
  const off = turnVaultOff(store);
  assert.equal(off.opened, on.sealed);
  assert.equal(off.cleared, true);
  assert.deepEqual(storedRows(dir), before);
  assert.equal(readVaultRow(dir), null);
  assert.equal(store.encryptedAtRest, false);
  assert.deepEqual(vaultStatus(dir), { on: false });
  assert.match(store.getMemory(ids.memory.id).content, /prefers oolong tea/);
  for (const [name, bytes] of byteCanaries()) assert.ok(fileBytes(dir).includes(bytes), `${name} is plaintext again`);
  assert.throws(() => turnVaultOff(store), VaultError, 'there is no vault to turn off twice');

  // Off and on again makes a new key: the old one opens nothing afterwards.
  const again = createVault(OTHER_PASSPHRASE);
  turnVaultOn(store, again);
  assert.notEqual(readVaultRow(dir).key_check, shared.row.key_check);
  assert.throws(() => turnVaultOn(store, shared), VaultError, 'already on');
});

test('a failure part-way through turning the vault on or off leaves the database as it was', (t) => {
  const dir = makeTemp(t, 'interrupted');
  const store = openStore(t, dir);
  const ids = populate(store);
  const before = storedRows(dir);

  // training_runs is the last table sealed, so by the time this trigger fires every other table has been rewritten.
  assert.equal(Object.keys(PROTECTED_COLUMNS).at(-1), 'training_runs');
  store.db.exec("CREATE TRIGGER injected_failure BEFORE UPDATE ON training_runs BEGIN SELECT RAISE(ABORT, 'injected failure'); END;");
  assert.throws(() => turnVaultOn(store, shared), /injected failure/);
  assert.deepEqual(storedRows(dir), before, 'no value was left sealed');
  assert.equal(readVaultRow(dir), null, 'no vault row was left behind');
  assert.equal(store.encryptedAtRest, false);
  assert.match(store.getMemory(ids.memory.id).content, /prefers oolong tea/, 'the workspace still opens and reads');
  assert.equal(listLedger(store, { kind: 'config.change' }).length, 0, 'nothing is recorded for a change that did not happen');

  store.db.exec('DROP TRIGGER injected_failure');
  turnVaultOn(store, shared);
  const sealed = storedRows(dir);

  // Turning it off stops at a value that will not open, with everything before it rolled back.
  const run = store.db.prepare('SELECT stage, error FROM training_runs WHERE id = ?').get(ids.run.id);
  store.db.prepare('UPDATE training_runs SET stage = ?, error = ? WHERE id = ?').run(run.error, run.stage, ids.run.id);
  const damaged = storedRows(dir);
  assert.notDeepEqual(damaged, sealed);
  assert.throws(() => turnVaultOff(store), (err) => err instanceof VaultError && /training_runs\.(stage|error)/.test(err.message) && !err.message.includes('CANARY'));
  assert.deepEqual(storedRows(dir), damaged, 'no value was left decrypted');
  assert.equal(readVaultRow(dir).key_check, shared.row.key_check, 'the vault row is still there');
  assert.equal(store.encryptedAtRest, true);
  assert.equal(vaultStatus(dir).unsealed, 0);

  store.db.prepare('UPDATE training_runs SET stage = ?, error = ? WHERE id = ?').run(run.stage, run.error, ids.run.id);
  turnVaultOff(store);
  assert.deepEqual(storedRows(dir), before);
});

test('rows left unsealed beside sealed ones stay readable, are counted, and "vault seal" seals them once', (t) => {
  const { dir, store, ids } = sealedWorkspace(t, 'mixed');
  // What an interrupted migration or a build from before the vault leaves behind: plaintext beside ciphertext.
  store.db.prepare("INSERT INTO memories (id, content, created_at) VALUES ('older-build', 'CANARY_unsealed written by an older build', '2026-02-02T00:00:00.000Z')").run();
  store.db
    .prepare("INSERT INTO life_records (id, kind, merchant, amount, created_at) VALUES ('older-record', 'receipt', 'CANARY_unsealed merchant', 12.5, '2026-02-02T00:00:00.000Z')")
    .run();
  store.db.prepare("INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('typed', ?, 'user', 'sv1: a note that only begins like a sealed value', '2026-02-02T00:00:00.000Z')").run(ids.conversation.id);

  assert.equal(store.getMemory('older-build').content, 'CANARY_unsealed written by an older build');
  assert.equal(store.getMessage('typed').content, 'sv1: a note that only begins like a sealed value');
  const older = store.listLifeRecords().find((record) => record.id === 'older-record');
  assert.equal(older.merchant, 'CANARY_unsealed merchant');
  assert.equal(older.amount, 12.5);
  assert.match(store.getMemory(ids.memory.id).content, /prefers oolong tea/);
  // merchant and amount in the raw record, content in the memory and the message; the record's other columns are '' defaults.
  const unsealedBefore = vaultStatus(dir).unsealed;
  assert.ok(unsealedBefore >= 4, `status counts what is not sealed (${unsealedBefore})`);
  assert.ok(fileBytes(dir).includes(Buffer.from('CANARY_unsealed')));

  const first = sealRemaining(store);
  assert.equal(first.sealed, unsealedBefore);
  assert.equal(first.cleared, true);
  assert.equal(vaultStatus(dir).unsealed, 0);
  assert.ok(!fileBytes(dir).includes(Buffer.from('CANARY_unsealed')), 'the plaintext is gone from the file, not only from the row');
  assert.equal(store.getMemory('older-build').content, 'CANARY_unsealed written by an older build');
  assert.equal(store.getMessage('typed').content, 'sv1: a note that only begins like a sealed value');
  assert.equal(store.listLifeRecords().find((record) => record.id === 'older-record').amount, 12.5);
  assert.deepEqual(sealRemaining(store), { sealed: 0, cleared: true }, 'running it again changes nothing');

  const plain = openStore(t, makeTemp(t, 'mixed-off'));
  assert.throws(() => sealRemaining(plain), VaultError, 'there is nothing to seal into when the vault is off');
});

test('a store left running while another process turns the vault on or off refuses to read or write', (t) => {
  const dir = makeTemp(t, 'stale');
  const running = openStore(t, dir);
  populate(running);
  assert.equal(running.listMemories().length, 1);

  const admin = openStore(t, dir);
  turnVaultOn(admin, shared);
  assert.throws(() => running.addMemory('CANARY_stale would have been written unsealed'), /turned on, turned off or re-keyed.*by another process/);
  assert.throws(() => running.listMemories(), VaultError);
  assert.equal(admin.listMemories().length, 1, 'nothing was written by the stale process');
  assert.ok(!fileBytes(dir).includes(Buffer.from('CANARY_stale')));

  // The other direction: a process holding the key after the vault was turned off.
  const holder = openStore(t, dir, { vault: shared.vault });
  assert.equal(holder.listMemories().length, 1);
  turnVaultOff(admin);
  assert.throws(() => holder.addMemory('sealed under a key that is gone'), VaultError);
  assert.throws(() => holder.listPersonas(), VaultError);
  assert.equal(admin.listMemories().length, 1);

  // A passphrase change keeps the key, so a running process carries on.
  turnVaultOn(admin, shared);
  const steady = openStore(t, dir, { vault: shared.vault });
  storeRewrappedVault(admin, rewrap(readVaultRow(dir), PASSPHRASE, OTHER_PASSPHRASE));
  assert.equal(steady.listMemories().length, 1);
  steady.addMemory('still sealed under the same key');
  assert.equal(admin.listMemories().length, 2);
});

test('a database from before the vault existed opens as it always did', (t) => {
  const dir = makeTemp(t, 'preexisting');
  const first = openDb(dir);
  const ids = populate(first);
  first.close();
  const raw = new DatabaseSync(path.join(dir, 'sovereign.db'));
  raw.exec('DROP TABLE vault');
  raw.close();
  const before = storedRows(dir);
  assert.equal(readVaultRow(dir), null);
  assert.deepEqual(vaultStatus(dir), { on: false });

  const store = openStore(t, dir);
  assert.equal(store.encryptedAtRest, false);
  assert.deepEqual(storedRows(dir), before, 'no existing row was rewritten');
  assert.match(store.getMemory(ids.memory.id).content, /prefers oolong tea/);
  store.addMemory('written after the upgrade');
  assert.equal(store.db.prepare("SELECT content FROM memories WHERE content = 'written after the upgrade'").all().length, 1, 'and new rows are stored as before');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM vault').get().n, 0, 'the vault table is created empty');
});

// ---- export and import ----

test('an archive is the same plaintext whichever side has the vault on, and verifies both ways', (t) => {
  const sealed = sealedWorkspace(t, 'export-sealed');
  const envelope = JSON.parse(JSON.stringify(buildExport(sealed.store, VERSION)));
  assert.ok(!JSON.stringify(envelope).includes(SEALED_PREFIX), 'nothing sealed leaves in an archive');
  assert.equal(envelope.data.vault, undefined, 'the vault row is not part of an archive');
  assert.ok(!JSON.stringify(envelope).includes(shared.row.wrapped_key));
  const verified = verifyExportManifest(envelope);
  assert.equal(verified.status, 'verified');

  // sealed → unsealed
  const plainDir = makeTemp(t, 'import-plain');
  const plain = openStore(t, plainDir);
  plain.importAll(envelope.data, { digest: verified.digest });
  assert.deepEqual(withoutLedgers(plain.exportAll()), withoutLedgers(sealed.store.exportAll()));
  assert.deepEqual(vaultStatus(plainDir), { on: false });
  assert.match(plain.db.prepare('SELECT content FROM memories').get().content, /prefers oolong tea/, 'stored as plaintext where the vault is off');

  // unsealed → sealed
  const back = JSON.parse(JSON.stringify(buildExport(plain, VERSION)));
  const backVerified = verifyExportManifest(back);
  assert.equal(backVerified.status, 'verified');
  const targetDir = makeTemp(t, 'import-sealed');
  const target = openStore(t, targetDir);
  turnVaultOn(target, shared);
  target.importAll(back.data, { digest: backVerified.digest });
  assert.deepEqual(withoutLedgers(target.exportAll()), withoutLedgers(plain.exportAll()));
  const status = vaultStatus(targetDir);
  assert.equal(status.unsealed, 0, 'an import into a sealed workspace seals as it writes');
  assert.ok(status.sealed > 40);
  for (const [name, bytes] of byteCanaries()) assert.ok(!fileBytes(targetDir).includes(bytes), `${name} did not land as plaintext`);
  assert.equal(verifyExportManifest(JSON.parse(JSON.stringify(buildExport(target, VERSION)))).status, 'verified');

  // A tampered archive is still caught.
  back.data.memories[0].content = 'edited after export';
  assert.equal(verifyExportManifest(back).status, 'mismatch');
});

// ---- what is built on the store ----

function hermeticConfig(t) {
  const root = makeTemp(t, 'config');
  // No embedding model: retrieval stays keyword-only. The engine address is a
  // closed loopback port, and a preview assembles a request without sending it.
  fs.writeFileSync(
    path.join(root, 'sovereign.config.json'),
    JSON.stringify({
      embeddings: { provider: 'ollama', model: '' },
      defaults: { provider: 'ollama', model: 'test-model' },
      providers: { ollama: { enabled: true, baseUrl: 'http://127.0.0.1:9' } },
    })
  );
  return loadConfig(root, { env: {} });
}

test('document search, conversation search, memory for chat and life insights read through the vault', async (t) => {
  const { store, ids } = sealedWorkspace(t, 'features');
  const config = hermeticConfig(t);

  const found = await retrieve({ store, config, query: 'lighthouse tide', limit: 3 });
  assert.equal(found[0].document, canary('documents', 'name'));
  assert.match(found[0].content, /lighthouse keeper logs the tide/);
  assert.equal(found[0].method, 'keyword');

  const search = searchConversations({ store, query: 'heron reservoir' });
  assert.equal(search.results.length, 1);
  assert.match(search.results[0].title, /about herons/);
  assert.match(search.results[0].hits[0].focus, /heron nests by the reservoir/);
  assert.equal(searchConversations({ store, query: 'walrus' }).results[0].sourcePlatform, 'chatgpt');

  const preview = await previewChatRequest({ store, config, body: { personaId: ids.persona.id, message: 'What tea do I like?' } });
  assert.ok(JSON.stringify(preview.parts.memories).includes('prefers oolong tea'), 'the memory is chosen for the prompt as text');
  assert.ok(JSON.stringify(preview.parts.system).includes(canary('personas', 'system_prompt')));
  assert.ok(!JSON.stringify(preview).includes(SEALED_PREFIX));

  for (const month of ['04', '05']) {
    store.addLifeRecord({
      kind: 'subscription',
      merchant: canary('life_records', 'merchant'),
      amount: AMOUNT,
      currency: 'USD',
      occurredAt: `2026-${month}-01T00:00:00.000Z`,
      externalId: `<message-${month}@mail.example>`,
    });
  }
  const audit = subscriptionAudit(store.listLifeRecords(), { now: new Date('2026-05-15T00:00:00.000Z') });
  assert.equal(audit.recurring.length, 1);
  assert.equal(audit.recurring[0].amount, AMOUNT, 'arithmetic on a sealed amount happens after it is opened');
  assert.equal(audit.recurring[0].cadence, 'monthly');
});

test('model recipes are still found by name, refused as duplicates and marked built, with the vault on', (t) => {
  const { store, ids } = sealedWorkspace(t, 'recipes');
  const recipe = store.findModelRecipeByName('Canary/Analyst:V1');
  assert.equal(recipe.id, ids.recipe.id);
  assert.equal(recipe.title, canary('model_recipes', 'title'));
  assert.deepEqual(recipe.parameters, { temperature: 0.2, stop: [canary('model_recipes', 'parameters')] });
  assert.throws(() => store.createModelRecipe({ title: 'A second', name: 'CANARY/ANALYST:V1', base: 'llama3.2:3b' }), /already exists/);
  assert.equal(store.db.prepare('SELECT name FROM model_recipes').get().name, 'canary/analyst:v1', 'the name is the one part that stays plain');

  // "Still what was built?" is answered by opening the row, not by SQL comparing sealed text.
  assert.equal(store.markModelRecipeBuilt(ids.recipe.id, { expected: { ...recipe, system: 'something else was built' } }), null);
  assert.equal(store.getModelRecipe(ids.recipe.id).last_built_at, null);
  const built = store.markModelRecipeBuilt(ids.recipe.id, { expected: recipe });
  assert.ok(built.last_built_at);
  assert.equal(store.markModelRecipeBuilt('no-such-recipe', { expected: recipe }), null);
  store.updateModelRecipe(ids.recipe.id, { system: 'edited after the build' });
  assert.equal(store.getModelRecipe(ids.recipe.id).last_built_at, null, 'an edit to what a build is made from clears the mark');
  assert.ok(isSealed(store.db.prepare('SELECT system FROM model_recipes').get().system));
});

test('the same recipe checks hold with the vault off', (t) => {
  const store = openStore(t, makeTemp(t, 'recipes-plain'));
  const ids = populate(store);
  const recipe = store.getModelRecipe(ids.recipe.id);
  assert.equal(store.markModelRecipeBuilt(ids.recipe.id, { expected: { ...recipe, quantize: 'q4_K_M' } }), null);
  assert.ok(store.markModelRecipeBuilt(ids.recipe.id, { expected: recipe }).last_built_at);
});

test('distillation bookkeeping and the activity ledger work with the vault on, and the ledger stays plain', (t) => {
  const { dir, store, ids } = sealedWorkspace(t, 'ledger');
  assert.deepEqual(store.listDistillableConversations().map((conversation) => conversation.title), ['Imported planning notes']);
  assert.deepEqual(store.importPlatformStats(), [{ platform: 'chatgpt', conversations: 1, undistilled: 1 }]);
  store.markConversationDistilled(ids.imported.id);
  assert.deepEqual(store.listDistillableConversations(), []);
  assert.equal(store.listDistillableConversations({ redo: true }).length, 1);
  assert.deepEqual(store.importPlatformStats(), [{ platform: 'chatgpt', conversations: 1, undistilled: 0 }]);
  assert.equal(store.getCounts().memories, 1);
  assert.equal(store.memoryOriginCounts().manual, 1);

  appendLedger(store, 'remote.send', { host: 'api.example', bytes: 120, memoryIds: [ids.memory.id] });
  store.deleteMemory(ids.memory.id);
  const chain = verifyLedger(store);
  assert.equal(chain.ok, true);
  const kinds = listLedger(store, { limit: 100, newestFirst: false }).map((entry) => entry.kind);
  assert.deepEqual(kinds, ['memory.add', 'memory.edit', 'document.add', 'config.change', 'remote.send', 'memory.strike']);
  assert.deepEqual(listLedger(store, { kind: 'config.change' })[0].data, { keys: ['vault.on'] });
  assert.deepEqual(listLedger(store, { kind: 'memory.strike' })[0].data.sentTo.map((sent) => sent.host), ['api.example']);
  assert.deepEqual(memoryTrail(store, ids.memory.id).sentTo.map((sent) => sent.host), ['api.example']);
  assert.ok(LEDGER_KINDS.has('config.change'));

  // The ledger rows are stored as they were written: readable, and hashing to the same chain from a raw read.
  const raw = new DatabaseSync(path.join(dir, 'sovereign.db'), { readOnly: true });
  cleanup(t, () => raw.close());
  const rows = raw.prepare('SELECT * FROM ledger ORDER BY seq').all();
  assert.ok(rows.every((row) => !isSealed(row.data) && JSON.parse(row.data)));
  assert.ok(!JSON.stringify(rows).includes(PASSPHRASE));
  assert.ok(!JSON.stringify(rows).includes(shared.row.wrapped_key));
});

// ---- the server ----

test('the server does not start a workspace with the vault on unless it is given the passphrase', async (t) => {
  const home = makeTemp(t, 'server');
  fs.writeFileSync(path.join(home, 'sovereign.config.json'), JSON.stringify({ embeddings: { provider: 'ollama', model: '' } }));
  const hardware = { detectGpu: async () => null };
  const first = createApp(home, { env: {}, hardware });
  const memory = first.store.addMemory('CANARY_server memory');
  turnVaultOn(first.store, shared);
  first.store.close();

  assert.throws(() => createApp(home, { env: {}, hardware }), VaultLockedError);
  assert.throws(() => createApp(home, { env: { [PASSPHRASE_ENV]: 'not the passphrase at all' }, hardware }), VaultPassphraseError);
  assert.throws(() => startServer(home, { port: 0, env: {} }), VaultLockedError, 'nothing listens for a workspace that was not opened');

  const app = createApp(home, { env: { [PASSPHRASE_ENV]: PASSPHRASE }, hardware });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  cleanup(t, () => app.store.close());
  cleanup(t, () => new Promise((resolve) => app.server.close(resolve)));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.encryptedAtRest, true);
  const memories = await (await fetch(`${base}/api/memories`)).json();
  assert.equal(memories.find((row) => row.id === memory.id).content, 'CANARY_server memory');

  // The one fact above is all the API says about the vault, and nothing in it accepts a passphrase.
  const config = await (await fetch(`${base}/api/config`)).json();
  const everything = JSON.stringify([status, config]);
  for (const secret of [PASSPHRASE, shared.row.wrapped_key, shared.row.salt, shared.row.key_check]) assert.ok(!everything.includes(secret));
  for (const [method, route] of [['POST', '/api/vault'], ['PUT', '/api/vault'], ['POST', '/api/vault/on'], ['POST', '/api/vault/off'], ['POST', '/api/vault/passphrase']]) {
    const response = await fetch(`${base}${route}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ passphrase: PASSPHRASE }) });
    assert.equal(response.status, 404, `${method} ${route} does not exist`);
  }
  const saved = await fetch(`${base}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ vault: { enabled: false }, encryptedAtRest: false }) });
  assert.ok(saved.status === 200 || saved.status === 400);
  assert.equal((await (await fetch(`${base}/api/status`)).json()).encryptedAtRest, true, 'no setting switches it off');

  const plainHome = makeTemp(t, 'server-plain');
  const plain = createApp(plainHome, { env: { [PASSPHRASE_ENV]: PASSPHRASE }, hardware });
  cleanup(t, () => plain.store.close());
  await new Promise((resolve) => plain.server.listen(0, '127.0.0.1', resolve));
  cleanup(t, () => new Promise((resolve) => plain.server.close(resolve)));
  assert.equal((await (await fetch(`http://127.0.0.1:${plain.server.address().port}/api/status`)).json()).encryptedAtRest, false);
});

// ---- the command line ----

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Run the CLI with no terminal. Passphrases are removed from the inherited environment unless a test sets them. */
function runCli(args, { home, port, env = {}, input } = {}) {
  const childEnv = { ...process.env, SOVEREIGN_HOME: home, SOVEREIGN_PORT: String(port), ...env };
  for (const name of [PASSPHRASE_ENV, 'SOVEREIGN_NEW_PASSPHRASE']) if (!(name in env)) delete childEnv[name];
  const result = spawnSync(process.execPath, ['--no-warnings', cli, ...args], { cwd: repo, env: childEnv, encoding: 'utf8', timeout: 60_000, input: input ?? '' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: `${result.stdout}\n${result.stderr}` };
}

function runCliAsync(args, { home, port, env = {} }) {
  const childEnv = { ...process.env, SOVEREIGN_HOME: home, SOVEREIGN_PORT: String(port), ...env };
  for (const name of [PASSPHRASE_ENV, 'SOVEREIGN_NEW_PASSPHRASE']) if (!(name in env)) delete childEnv[name];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', cli, ...args], { cwd: repo, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on('error', reject);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, output: `${stdout}\n${stderr}` });
    });
  });
}

/** One line, exit code 1, no stack trace. */
function assertRefused(result, pattern) {
  assert.equal(result.status, 1, result.output);
  assert.match(result.stderr, pattern);
  assert.equal(result.stderr.trim().split('\n').length, 1, `one line, not a stack trace: ${result.stderr}`);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
}

test('the vault commands turn it on, report it, change its passphrase, seal leftovers and turn it off', async (t) => {
  const home = makeTemp(t, 'cli');
  const port = await freePort();
  const run = (args, env) => runCli(args, { home, port, env });
  const outputs = [];
  const record = (result) => {
    outputs.push(result.output);
    return result;
  };

  // A workspace with something in it, written before the vault exists.
  const seed = openDb(path.join(home, 'data'));
  populate(seed);
  seed.close();

  const off = record(run(['vault', 'status']));
  assert.equal(off.status, 0, off.output);
  assert.match(off.stdout, /Encryption at rest: off/);
  assert.match(off.stdout, /sovereign vault on/);

  assertRefused(record(run(['vault', 'on'])), /no terminal to ask for a new passphrase.*Set SOVEREIGN_PASSPHRASE/);
  assertRefused(record(run(['vault', 'on'], { [PASSPHRASE_ENV]: 'short' })), /at least 12 characters/);
  assert.match(record(run(['vault', 'status'])).stdout, /Encryption at rest: off/, 'a refused "vault on" changed nothing');
  for (const action of ['seal', 'passphrase']) {
    assertRefused(record(run(['vault', action], { [PASSPHRASE_ENV]: PASSPHRASE })), /Encryption at rest is off/);
  }
  const unknown = record(run(['vault', 'explode']));
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown vault action: explode/);
  assert.equal(record(run(['vault', 'on', '--now'])).status, 1);

  const on = record(run(['vault', 'on'], { [PASSPHRASE_ENV]: PASSPHRASE }));
  assert.equal(on.status, 0, on.output);
  assert.match(on.stdout, /Encryption at rest is on: \d+ values sealed with aes-256-gcm/);
  for (const limit of VAULT_LIMITS) assert.ok(on.stdout.includes(limit), `"vault on" states: ${limit}`);
  assert.match(on.stdout, /There is no recovery/);
  assert.match(on.stdout, /API keys/);
  assert.match(on.stdout, /signing key/);
  assert.match(on.stdout, /every backup, export and synced copy made before/);
  for (const [name, bytes] of byteCanaries()) assert.ok(!fileBytes(path.join(home, 'data')).includes(bytes), `${name} is no longer in the file`);
  assert.match(record(run(['vault', 'on'], { [PASSPHRASE_ENV]: PASSPHRASE })).stdout, /already on .* Nothing was changed/);
  const firstRow = readVaultRow(path.join(home, 'data'));

  const status = record(run(['vault', 'status']));
  assert.equal(status.status, 0, status.output);
  assert.match(status.stdout, /Encryption at rest: on/);
  assert.match(status.stdout, /aes-256-gcm/);
  assert.match(status.stdout, /scrypt \(N=131072, r=8, p=1\)/);
  assert.match(status.stdout, /Turned on\s+\d{4}-\d\d-\d\dT/);
  assert.match(status.stdout, /Sealed\s+\d+ protected values/);
  assert.match(status.stdout, /Not sealed\s+0\n/);

  // Every command that opens the workspace needs the passphrase, and says how to give it.
  const exportFile = path.join(home, 'out.json');
  for (const args of [
    ['export', exportFile],
    ['portfolio', path.join(home, 'portfolio.md')],
    ['search', 'heron'],
    ['audit'],
    ['distill'],
    ['vault', 'seal'],
    ['vault', 'off'],
    ['vault', 'passphrase'],
  ]) {
    assertRefused(record(run(args)), /encrypted at rest and there is no terminal to ask for its passphrase at\. Set SOVEREIGN_PASSPHRASE/);
    assertRefused(record(run(args, { [PASSPHRASE_ENV]: 'not the passphrase at all' })), /Wrong passphrase/);
  }
  assert.equal(fs.existsSync(exportFile), false, 'a refused export wrote nothing');

  const exported = record(run(['export', exportFile], { [PASSPHRASE_ENV]: PASSPHRASE }));
  assert.equal(exported.status, 0, exported.output);
  const archive = fs.readFileSync(exportFile, 'utf8');
  assert.ok(archive.includes(canary('memories', 'content')), 'an export is plaintext, as before');
  assert.ok(!archive.includes(SEALED_PREFIX));
  const verified = record(run(['verify', exportFile]));
  assert.equal(verified.status, 0, verified.output);
  assert.match(verified.stdout, /Result: verified/);

  const searched = record(run(['search', 'heron', 'reservoir'], { [PASSPHRASE_ENV]: PASSPHRASE }));
  assert.equal(searched.status, 0, searched.output);
  assert.match(searched.stdout, /heron nests by the reservoir/);

  // A row an older build would have written, then "vault seal".
  const raw = new DatabaseSync(path.join(home, 'data', 'sovereign.db'));
  raw.prepare("INSERT INTO memories (id, content, created_at) VALUES ('older-build', 'CANARY_unsealed by an older build', '2026-02-02T00:00:00.000Z')").run();
  raw.close();
  const warned = record(run(['vault', 'status']));
  assert.match(warned.stdout, /Not sealed\s+1\n/);
  assert.match(warned.stdout, /1 protected value is stored unsealed.*Run "sovereign vault seal"/);
  const doctorWarned = record(run(['doctor', '--no-network']));
  assert.match(doctorWarned.stdout, /\[warn\] Encryption at rest — on .* 1 protected value\(s\) are stored unsealed/);
  const sealedNow = record(run(['vault', 'seal'], { [PASSPHRASE_ENV]: PASSPHRASE }));
  assert.equal(sealedNow.status, 0, sealedNow.output);
  assert.match(sealedNow.stdout, /Sealed 1 value that was stored unsealed/);
  assert.match(record(run(['vault', 'seal'], { [PASSPHRASE_ENV]: PASSPHRASE })).stdout, /Nothing was stored unsealed/);
  assert.ok(!fileBytes(path.join(home, 'data')).includes(Buffer.from('CANARY_unsealed')));

  // doctor: one line, and a check of the passphrase a service would start with.
  const doctor = record(run(['doctor', '--no-network']));
  assert.match(doctor.stdout, /\[ok\] Encryption at rest — on \(aes-256-gcm, key wrapped with scrypt N=131072 r=8 p=1\); SOVEREIGN_PASSPHRASE is not set/);
  assert.equal(doctor.stdout.match(/Encryption at rest/g).length, 1);
  assert.match(record(run(['doctor', '--no-network'], { [PASSPHRASE_ENV]: PASSPHRASE })).stdout, /\[ok\] Encryption at rest — on .*SOVEREIGN_PASSPHRASE is set and opens it/);
  const doctorWrong = record(run(['doctor', '--no-network'], { [PASSPHRASE_ENV]: 'not the passphrase at all' }));
  assert.match(doctorWrong.stdout, /\[fail\] Encryption at rest — on .*SOVEREIGN_PASSPHRASE is set and does not open it/);
  assert.equal(doctorWrong.status, 1);

  // Changing the passphrase.
  assertRefused(record(run(['vault', 'passphrase'], { [PASSPHRASE_ENV]: PASSPHRASE })), /no terminal to ask for a new passphrase.*SOVEREIGN_NEW_PASSPHRASE/);
  assertRefused(record(run(['vault', 'passphrase'], { [PASSPHRASE_ENV]: PASSPHRASE, SOVEREIGN_NEW_PASSPHRASE: 'short' })), /at least 12 characters/);
  const changed = record(run(['vault', 'passphrase'], { [PASSPHRASE_ENV]: PASSPHRASE, SOVEREIGN_NEW_PASSPHRASE: OTHER_PASSPHRASE }));
  assert.equal(changed.status, 0, changed.output);
  assert.match(changed.stdout, /The passphrase was changed\. The data was not rewritten/);
  assert.match(changed.stdout, /old passphrase still opens any copy of the database made before now/);
  assertRefused(record(run(['search', 'heron'], { [PASSPHRASE_ENV]: PASSPHRASE })), /Wrong passphrase/);
  assert.match(record(run(['vault', 'status'])).stdout, /Passphrase\s+last changed \d{4}-/);
  const secondRow = readVaultRow(path.join(home, 'data'));
  assert.notEqual(secondRow.wrapped_key, firstRow.wrapped_key);

  // The ledger recorded each change, by name and with nothing secret in it.
  const audit = record(run(['audit', 'show', '--kind', 'config.change', '--json'], { [PASSPHRASE_ENV]: OTHER_PASSPHRASE }));
  assert.equal(audit.status, 0, audit.output);
  assert.deepEqual(audit.stdout.trim().split('\n').map((line) => JSON.parse(line).data), [{ keys: ['vault.on'] }, { keys: ['vault.passphrase'] }]);

  // Off again.
  const turnedOff = record(run(['vault', 'off'], { [PASSPHRASE_ENV]: OTHER_PASSPHRASE }));
  assert.equal(turnedOff.status, 0, turnedOff.output);
  assert.match(turnedOff.stdout, /Encryption at rest is off: \d+ values decrypted in place and the vault removed/);
  assert.match(record(run(['vault', 'status'])).stdout, /Encryption at rest: off/);
  assert.match(record(run(['vault', 'off'])).stdout, /already off/);
  assert.match(record(run(['doctor', '--no-network'])).stdout, /\[skip\] Encryption at rest — off; a copy of the data folder is readable by whoever holds it/);
  const afterOff = record(run(['search', 'heron']));
  assert.equal(afterOff.status, 0, afterOff.output);
  assert.match(afterOff.stdout, /heron nests by the reservoir/, 'and the workspace opens without a passphrase again');
  const plainAgain = openStore(t, path.join(home, 'data'));
  assert.equal(plainAgain.getMemory('older-build').content, 'CANARY_unsealed by an older build');
  assert.deepEqual(listLedger(plainAgain, { kind: 'config.change' }).map((entry) => entry.data.keys[0]), ['vault.off', 'vault.passphrase', 'vault.on']);

  // Nothing printed anywhere above was a passphrase or a piece of the vault row.
  const printed = outputs.join('\n');
  for (const secret of [PASSPHRASE, OTHER_PASSPHRASE, 'not the passphrase at all']) {
    assert.ok(!printed.includes(secret), 'no passphrase reaches stdout or stderr');
  }
  for (const row of [firstRow, secondRow]) {
    for (const field of ['wrapped_key', 'salt', 'key_check']) assert.ok(!printed.includes(row[field]), `the vault row's ${field} is never printed`);
  }
  assert.doesNotMatch(printed, /\n\s+at .*\(/, 'and no stack trace');
});

test('the MCP server takes the passphrase from its environment only, and says so on stderr', async (t) => {
  const home = makeTemp(t, 'mcp');
  const port = await freePort();
  const store = openDb(path.join(home, 'data'));
  store.addMemory('CANARY_mcp prefers window seats');
  turnVaultOn(store, shared);
  store.close();

  const ping = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_memories","arguments":{}}}\n';
  const refused = runCli(['mcp'], { home, port, input: ping });
  assertRefused(refused, /MCP server speaks its protocol on stdin and stdout, so it cannot ask for the passphrase\. Set SOVEREIGN_PASSPHRASE in the "env" block/);
  assert.equal(refused.stdout, '', 'nothing but the protocol is ever written to stdout');

  const wrong = runCli(['mcp'], { home, port, input: ping, env: { [PASSPHRASE_ENV]: 'not the passphrase at all' } });
  assertRefused(wrong, /Wrong passphrase/);
  assert.equal(wrong.stdout, '');

  const answered = runCli(['mcp'], { home, port, input: ping, env: { [PASSPHRASE_ENV]: PASSPHRASE } });
  assert.equal(answered.status, 0, answered.output);
  const reply = JSON.parse(answered.stdout.trim());
  assert.match(reply.result.content[0].text, /CANARY_mcp prefers window seats/);
  assert.ok(!answered.output.includes(PASSPHRASE));
});

test('"vault on" and "vault off" refuse while a server for this home answers', async (t) => {
  const home = makeTemp(t, 'cli-server');
  const store = openDb(path.join(home, 'data'));
  populate(store);
  store.close();

  // Stands in for a running SovereignAI: what its /api/status answers.
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ name: 'Running', version: VERSION, counts: { personas: 1 } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup(t, () => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const refusedOn = await runCliAsync(['vault', 'on'], { home, port, env: { [PASSPHRASE_ENV]: PASSPHRASE } });
  assertRefused(refusedOn, /A SovereignAI server is answering at http:\/\/127\.0\.0\.1:\d+\. Stop it first: .*unsealed rows\. Nothing was changed/);
  assert.deepEqual(vaultStatus(path.join(home, 'data')), { on: false });

  const quiet = await freePort();
  assert.equal(runCli(['vault', 'on'], { home, port: quiet, env: { [PASSPHRASE_ENV]: PASSPHRASE } }).status, 0);
  const refusedOff = await runCliAsync(['vault', 'off'], { home, port, env: { [PASSPHRASE_ENV]: PASSPHRASE } });
  assertRefused(refusedOff, /A SovereignAI server is answering.*key that no longer exists\. Nothing was changed/);
  assert.equal(vaultStatus(path.join(home, 'data')).on, true);
});

test('"sovereign start" refuses a workspace with the vault on when it has no passphrase, and starts when it does', async (t) => {
  const home = makeTemp(t, 'start');
  const port = await freePort();
  const store = openDb(path.join(home, 'data'));
  store.addMemory('CANARY_start memory');
  turnVaultOn(store, shared);
  store.close();

  assertRefused(runCli(['start'], { home, port }), /encrypted at rest and there is no terminal to ask for its passphrase at\. Set SOVEREIGN_PASSPHRASE/);
  assertRefused(runCli(['start'], { home, port, env: { [PASSPHRASE_ENV]: 'not the passphrase at all' } }), /Wrong passphrase/);

  const childEnv = { ...process.env, SOVEREIGN_HOME: home, SOVEREIGN_PORT: String(port), [PASSPHRASE_ENV]: PASSPHRASE };
  const child = spawn(process.execPath, ['--no-warnings', cli, 'start'], { cwd: repo, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('close', resolve));
  cleanup(t, async () => {
    child.kill();
    await exited;
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => (output += chunk));
  const deadline = Date.now() + 30_000;
  let status = null;
  while (status === null && Date.now() < deadline) {
    try {
      status = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  assert.ok(status, `the server came up: ${output}`);
  assert.equal(status.encryptedAtRest, true);
  assert.match(output, /\(encrypted at rest\)/);
  assert.ok(!output.includes(PASSPHRASE));
});
