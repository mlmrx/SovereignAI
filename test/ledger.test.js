// The activity ledger (ADR-30): an append-only, hash-chained record of acts,
// never content. These tests pin what makes it honest: the chain breaks where
// it was touched, it never holds the words, local sends are not in it,
// recording never breaks the act, and the one thing it cannot prove (that
// nobody rebuilt it) is caught only by a checkpoint kept elsewhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { createApp } from '../src/server.js';
import { ImportValidationError, openDb } from '../src/db.js';
import { DEFAULT_CONFIG, changedConfigKeys, loadConfig, mergeConfigUpdate } from '../src/config.js';
import { buildExport, verifyExportManifest } from '../src/portability.js';
import { autoExtractMemories } from '../src/memory-extract.js';
import { importChatExport } from '../src/chat-import/index.js';
import {
  LEDGER_LIMIT,
  ZERO_HASH,
  appendLedger,
  canonicalJson,
  createCheckpoint,
  entryHash,
  ledgerHead,
  listLedger,
  memoryTrail,
  verifyCheckpoint,
  verifyImportedLedgers,
  verifyLedger,
} from '../src/ledger.js';

const repo = path.resolve(import.meta.dirname, '..');
const cli = path.join(repo, 'bin', 'sovereign.js');
const pub = (file) => fs.readFileSync(path.join(repo, 'public', file), 'utf8');

// A host that reads as remote and resolves to nothing; the stub below answers
// it in-process. No network. (Same interception as test/outgoing.test.js.)
const REMOTE_HOST = 'remote-mock.example';
const REMOTE_KEY = 'sk-test-never-in-a-ledger-0123456789';
const MEMORY_TEXT = 'The user ships on Windows 11 and tests on WSL before every release.';
const DOCUMENT_NAME = 'launch-notes.md';
const DOCUMENT_TEXT = 'The private launch codename is Aurora.';
const QUESTION = 'What is the launch codename?';
const REPLY = 'The codename is Aurora.';

const remoteConfig = {
  providers: { ollama: { enabled: false }, openai: { enabled: true, baseUrl: `https://${REMOTE_HOST}`, apiKey: REMOTE_KEY } },
  defaults: { provider: 'openai', model: 'mock-model' },
  embeddings: { model: '' },
  // The record of a send needs a note that was sent: every current note goes.
  privacy: { remoteMemory: 'all' },
};

function stubRemoteProvider(reply = REPLY) {
  const requests = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (!url.startsWith(`https://${REMOTE_HOST}/`)) return original(input, init);
    requests.push({ pathname: new URL(url).pathname, body: JSON.parse(init.body) });
    const stream =
      `data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] })}\n\n` + 'data: [DONE]\n\n';
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  return { requests, restore: () => { globalThis.fetch = original; } };
}

// node:test runs after-hooks in the order they were registered, and a hook
// that throws skips the rest. A directory must be removed after the database
// in it is closed (Windows refuses otherwise), so cleanups are kept as a stack
// and run newest first from a single hook.
const cleanups = new WeakMap();
function later(t, cleanup) {
  let stack = cleanups.get(t);
  if (!stack) {
    stack = [];
    cleanups.set(t, stack);
    t.after(async () => {
      for (const run of stack.reverse()) await run();
    });
  }
  stack.push(cleanup);
}

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sovereign-ledger-${label}-`));
  later(t, () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tempStore(t, label = 'store') {
  const dir = tempDir(t, label);
  const store = openDb(dir);
  later(t, () => {
    try {
      store.close();
    } catch {
      /* already closed by the test */
    }
  });
  return store;
}

async function startTempApp(t, config) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-ledger-app-'));
  fs.writeFileSync(path.join(home, 'sovereign.config.json'), JSON.stringify(config));
  const app = createApp(home, { env: {}, hardware: { detectGpu: async () => null } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  later(t, async () => {
    await new Promise((resolve) => app.server.close(resolve));
    app.store.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return {
    app,
    home,
    store: app.store,
    async send(method, pathname, body) {
      const res = await fetch(base + pathname, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* SSE or empty */ }
      return { status: res.status, text, body: json };
    },
  };
}

function parseSse(text) {
  return text
    .split('\n\n')
    .map((block) => {
      let event = 'message';
      const data = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      }
      return data.length ? { event, data: JSON.parse(data.join('\n')) } : null;
    })
    .filter(Boolean);
}

function seedWorkspace(store) {
  const persona = store.createPersona({ name: 'Customs', system_prompt: 'Cite sources by number.', use_memory: true, use_knowledge: true });
  const memory = store.addMemory(MEMORY_TEXT);
  const document = store.addDocument({ name: DOCUMENT_NAME, size: 40, chunks: [{ content: DOCUMENT_TEXT, embedding: null }], embedded: false });
  return { persona, memory, document };
}

const rows = (store) => store.db.prepare('SELECT * FROM ledger ORDER BY seq').all();
const kinds = (store) => rows(store).map((row) => row.kind);
const ofKind = (store, kind) => listLedger(store, { kind, limit: 500, newestFirst: false });
// Everything the ledger holds, as one string, for "the words are not in it".
const ledgerText = (store) => JSON.stringify(rows(store));

// What someone with write access to the database file can do: the triggers
// stop this program's own connection, not them.
function unlock(store) {
  store.db.exec('DROP TRIGGER ledger_no_update; DROP TRIGGER ledger_no_delete;');
}

// The documented rule, computed here without the module under test.
function documentedHash(row) {
  return crypto.createHash('sha256').update(`${row.prev_hash}\n${row.seq}\n${row.at}\n${row.kind}\n${row.data}`, 'utf8').digest('hex');
}

// Rewrite history the way an attacker with the file would: change an entry,
// then recompute every hash after it so the chain is consistent again.
function rebuildChain(store) {
  let prev = ZERO_HASH;
  for (const row of rows(store)) {
    const hash = documentedHash({ ...row, prev_hash: prev });
    store.db.prepare('UPDATE ledger SET prev_hash = ?, hash = ? WHERE seq = ?').run(prev, hash, row.seq);
    prev = hash;
  }
}

function fill(store, count = 5) {
  for (let i = 1; i <= count; i++) appendLedger(store, 'memory.edit', { id: `memory-${i}` });
}

function runCli(args, { home, cwd = repo } = {}) {
  return spawnSync(process.execPath, ['--no-warnings', cli, ...args], {
    cwd,
    env: { ...process.env, SOVEREIGN_HOME: home },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

// ---- the chain ----

test('canonical JSON is the same bytes whatever order the keys were assigned in', () => {
  const a = { host: 'h', bytes: 7, nested: { z: 1, a: [{ y: 2, x: 1 }, 'two'] }, memoryIds: ['b', 'a'] };
  const b = { memoryIds: ['b', 'a'], nested: { a: [{ x: 1, y: 2 }, 'two'], z: 1 }, bytes: 7, host: 'h' };
  assert.equal(canonicalJson(a), canonicalJson(b));
  assert.equal(canonicalJson(a), '{"bytes":7,"host":"h","memoryIds":["b","a"],"nested":{"a":[{"x":1,"y":2},"two"],"z":1}}');
  assert.deepEqual(JSON.parse(canonicalJson(a)), a, 'it is still the same value');
  assert.notEqual(canonicalJson({ ids: ['a', 'b'] }), canonicalJson({ ids: ['b', 'a'] }), 'the order of a list is part of its meaning');
  assert.equal(canonicalJson({ kept: null, dropped: undefined }), '{"kept":null}');
  assert.equal(canonicalJson({ text: 'line\nbreak' }), '{"text":"line\\nbreak"}', 'no raw newline can reach the hashed string');
  assert.throws(() => canonicalJson({ fn() {} }.fn), /JSON values/);
});

test('every entry chains to the one before it, by the documented rule, and the ledger verifies', (t) => {
  const store = tempStore(t);
  assert.deepEqual(verifyLedger(store), { ok: true, entries: 0, head: { seq: 0, hash: ZERO_HASH } }, 'an empty ledger is a valid one');

  const first = appendLedger(store, 'document.add', { id: 'doc-1', chunks: 3 });
  appendLedger(store, 'memory.edit', { id: 'memory-1' });
  appendLedger(store, 'config.change', { keys: ['name'] });
  const stored = rows(store);
  assert.deepEqual(stored.map((row) => Number(row.seq)), [1, 2, 3]);
  assert.equal(stored[0].prev_hash, '0'.repeat(64), 'the first entry follows from 64 zeros');
  assert.equal(stored[0].data, '{"chunks":3,"id":"doc-1"}', 'data is stored as canonical JSON');
  assert.equal(first.hash, stored[0].hash);
  for (const [index, row] of stored.entries()) {
    assert.equal(row.hash, documentedHash(row), `entry ${row.seq} hashes by the documented rule`);
    assert.match(row.hash, /^[a-f0-9]{64}$/);
    if (index > 0) assert.equal(row.prev_hash, stored[index - 1].hash);
    assert.equal(entryHash(row), row.hash);
  }
  assert.deepEqual(verifyLedger(store), { ok: true, entries: 3, head: { seq: 3, hash: stored[2].hash } });
  assert.deepEqual(ledgerHead(store), { seq: 3, hash: stored[2].hash });
  const warnings = [];
  const original = console.error;
  console.error = (...args) => warnings.push(args.join(' '));
  later(t, () => { console.error = original; });
  assert.equal(appendLedger(store, 'made.up', { id: 'x' }), null, 'an unknown kind is refused, not recorded');
  console.error = original;
  assert.equal(rows(store).length, 3);
  assert.match(warnings.join('\n'), /Unknown ledger event kind "made\.up"/);
});

test('the program cannot edit or delete what it recorded', (t) => {
  const store = tempStore(t);
  fill(store, 2);
  assert.throws(() => store.db.exec("UPDATE ledger SET kind = 'import' WHERE seq = 1"), /append-only/);
  assert.throws(() => store.db.exec('DELETE FROM ledger WHERE seq = 2'), /append-only/);
  assert.equal(verifyLedger(store).ok, true);
});

test('editing any field of any entry breaks verification at that entry', (t) => {
  const store = tempStore(t);
  fill(store, 5);
  unlock(store);
  const edits = {
    at: '2001-01-01T00:00:00.000Z',
    kind: 'import',
    data: '{"id":"someone-else"}',
    prev_hash: 'f'.repeat(64),
    hash: 'e'.repeat(64),
  };
  for (const seq of [1, 3, 5]) {
    for (const [field, value] of Object.entries(edits)) {
      const original = store.db.prepare(`SELECT ${field} AS value FROM ledger WHERE seq = ?`).get(seq).value;
      store.db.prepare(`UPDATE ledger SET ${field} = ? WHERE seq = ?`).run(value, seq);
      const result = verifyLedger(store);
      assert.equal(result.ok, false, `editing ${field} of entry ${seq} must not verify`);
      assert.equal(result.brokenAt, seq, `editing ${field} of entry ${seq} must break at ${seq}, not ${result.brokenAt}`);
      assert.ok(result.reason, 'a broken ledger says why');
      assert.equal(result.entries, 5);
      store.db.prepare(`UPDATE ledger SET ${field} = ? WHERE seq = ?`).run(original, seq);
      assert.equal(verifyLedger(store).ok, true, 'putting it back restores the chain');
    }
  }
  // Renumbering an entry leaves its old place empty.
  store.db.exec('UPDATE ledger SET seq = 30 WHERE seq = 3');
  assert.equal(verifyLedger(store).brokenAt, 3);
});

test('deleting an entry breaks verification where the gap is, the newest entry included', (t) => {
  for (const seq of [1, 3, 5]) {
    const store = tempStore(t, `delete-${seq}`);
    fill(store, 5);
    unlock(store);
    store.db.prepare('DELETE FROM ledger WHERE seq = ?').run(seq);
    const result = verifyLedger(store);
    assert.equal(result.ok, false, `deleting entry ${seq} must not verify`);
    assert.equal(result.brokenAt, seq);
    assert.match(result.reason, /missing/);
    assert.equal(result.entries, 4);
  }
  // A ledger cut short and then written to again keeps the gap: the next
  // entry does not take the number of the one that was removed.
  const store = tempStore(t, 'delete-then-append');
  fill(store, 3);
  unlock(store);
  store.db.exec('DELETE FROM ledger WHERE seq = 3');
  const next = appendLedger(store, 'memory.edit', { id: 'after-the-cut' });
  assert.equal(next.seq, 4);
  assert.equal(verifyLedger(store).brokenAt, 3);
});

test('reordering entries breaks verification at the first one out of place', (t) => {
  const store = tempStore(t);
  fill(store, 5);
  unlock(store);
  store.db.exec('UPDATE ledger SET seq = 99 WHERE seq = 2; UPDATE ledger SET seq = 2 WHERE seq = 4; UPDATE ledger SET seq = 4 WHERE seq = 99;');
  const result = verifyLedger(store);
  assert.equal(result.ok, false);
  assert.equal(result.brokenAt, 2);
  assert.match(result.reason, /does not follow/);
});

test('two Store handles appending to one file keep a single valid chain', (t) => {
  const dir = tempDir(t, 'handles');
  const a = openDb(dir);
  const b = openDb(dir);
  later(t, () => { a.close(); b.close(); });
  for (let i = 0; i < 30; i++) {
    assert.ok(appendLedger(i % 2 ? a : b, 'memory.edit', { id: `${i % 2 ? 'a' : 'b'}-${i}` }), 'each handle sees the other\'s last entry');
  }
  for (const store of [a, b]) {
    const result = verifyLedger(store);
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.entries, 30);
    assert.equal(result.head.seq, 30);
  }
});

test('two processes appending at the same time keep a single valid chain', async (t) => {
  const dir = tempDir(t, 'processes');
  const store = openDb(dir); // creates the schema before the writers race
  later(t, () => store.close());
  const script = `
    import { openDb } from ${JSON.stringify(pathToFileURL(path.join(repo, 'src', 'db.js')).href)};
    import { appendLedger } from ${JSON.stringify(pathToFileURL(path.join(repo, 'src', 'ledger.js')).href)};
    const store = openDb(process.argv[1]);
    let lost = 0;
    for (let i = 0; i < 40; i++) if (!appendLedger(store, 'memory.edit', { id: process.argv[2] + '-' + i })) lost++;
    store.close();
    process.exit(lost ? 1 : 0);
  `;
  const writers = ['a', 'b'].map((name) =>
    spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', script, dir, name], { stdio: ['ignore', 'ignore', 'pipe'] })
  );
  const exits = await Promise.all(
    writers.map(async (child) => {
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      const [code] = await once(child, 'exit');
      return { code, stderr };
    })
  );
  for (const exit of exits) assert.equal(exit.code, 0, `a writer lost an entry: ${exit.stderr}`);
  const result = verifyLedger(store);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.entries, 80);
  const ids = rows(store).map((row) => JSON.parse(row.data).id);
  assert.equal(new Set(ids).size, 80, 'every entry from both writers is there exactly once');
});

// ---- what is recorded, and what never is ----

test('a chat sent to a remote provider records one remote.send with ids and sizes, and none of the words', async (t) => {
  const remote = stubRemoteProvider();
  later(t, remote.restore);
  const app = await startTempApp(t, remoteConfig);
  const { persona, memory, document } = seedWorkspace(app.store);

  // The declaration is a read: looking at what would leave records nothing.
  const preview = await app.send('POST', '/api/chat/preview', { message: QUESTION, personaId: persona.id });
  assert.equal(preview.status, 200, preview.text);
  assert.deepEqual(ofKind(app.store, 'remote.send'), [], 'a preview is not a send');

  const chat = await app.send('POST', '/api/chat', { message: QUESTION, personaId: persona.id });
  assert.equal(chat.status, 200);
  const events = parseSse(chat.text);
  assert.deepEqual(events.map((e) => e.event), ['meta', 'delta', 'done'], 'the stream is unchanged by the ledger');
  const meta = events[0].data;

  const sends = ofKind(app.store, 'remote.send');
  assert.equal(sends.length, 1, 'one turn, one line');
  assert.equal(remote.requests.length, 1);
  assert.deepEqual(sends[0].data, {
    provider: 'openai',
    host: REMOTE_HOST,
    model: 'mock-model',
    bytes: Buffer.byteLength(JSON.stringify(remote.requests[0].body.messages), 'utf8'),
    conversationId: meta.conversationId,
    memoryIds: [memory.id],
    documentIds: [document.id],
  });
  assert.equal(sends[0].data.bytes, meta.outgoing.bytes, 'the ledger and the receipt agree on what left');

  const text = ledgerText(app.store);
  for (const [label, secret] of Object.entries({
    'the message': QUESTION,
    'the memory': MEMORY_TEXT,
    'the document name': DOCUMENT_NAME,
    'the document text': DOCUMENT_TEXT,
    'the reply': REPLY,
    'the API key': REMOTE_KEY,
    'the system prompt': 'Cite sources by number',
    'a URL': '://',
  })) {
    assert.ok(!text.includes(secret), `${label} must never be written to the ledger`);
  }
  assert.equal(verifyLedger(app.store).ok, true);
});

test('a chat answered by a local model records nothing', async (t) => {
  const ollama = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ models: [{ name: 'llama3', digest: 'sha256:abc123' }] }));
      }
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(JSON.stringify({ message: { content: 'Staying home.' }, done: false }) + '\n' + JSON.stringify({ done: true, done_reason: 'stop' }) + '\n');
    });
  });
  await new Promise((resolve) => ollama.listen(0, '127.0.0.1', resolve));
  later(t, () => new Promise((resolve) => ollama.close(resolve)));
  const app = await startTempApp(t, {
    providers: { ollama: { enabled: true, baseUrl: `http://127.0.0.1:${ollama.address().port}` } },
    defaults: { provider: 'ollama', model: 'llama3' },
    embeddings: { model: '' },
  });
  const { persona } = seedWorkspace(app.store);
  const before = rows(app.store).length;

  const chat = await app.send('POST', '/api/chat', { message: QUESTION, personaId: persona.id });
  assert.equal(chat.status, 200);
  assert.equal(parseSse(chat.text).at(-1).event, 'done');
  assert.equal(rows(app.store).length, before, 'a local turn adds no line of any kind');
  assert.deepEqual(ofKind(app.store, 'remote.send'), []);
});

test('memory-writing on a remote provider records remote.extract naming the memories it was shown; local memory-writing records none', async (t) => {
  const remote = stubRemoteProvider('- The user keeps bees in the garden');
  later(t, remote.restore);
  const store = tempStore(t);
  const known = store.addMemory(MEMORY_TEXT);
  const config = {
    defaults: { provider: 'openai', model: 'mock-model' },
    providers: { openai: { enabled: true, baseUrl: `https://${REMOTE_HOST}`, apiKey: REMOTE_KEY } },
    memory: { autoExtract: true, extractLocalOnly: false },
    // Every note, so that there is one to name: by default a remote writer is
    // shown only the notes that share a word with the exchange (ADR-31).
    privacy: { remoteMemory: 'all' },
  };
  await autoExtractMemories({ store, config, userMessage: 'I keep bees in the garden.', assistantReply: 'Noted.', conversationId: 'conversation-1' });

  const extracts = ofKind(store, 'remote.extract');
  assert.equal(extracts.length, 1);
  assert.deepEqual(extracts[0].data, {
    provider: 'openai',
    host: REMOTE_HOST,
    model: 'mock-model',
    bytes: Buffer.byteLength(JSON.stringify(remote.requests[0].body.messages), 'utf8'),
    conversationId: 'conversation-1',
    memoryIds: [known.id],
  });
  const written = store.listMemories().find((m) => m.content === 'The user keeps bees in the garden');
  assert.deepEqual(ofKind(store, 'memory.add').at(-1).data, { id: written.id, origin: 'extracted', authorProvider: 'openai', authorModel: 'mock-model' });
  assert.deepEqual(memoryTrail(store, known.id).sentTo.map(({ host, times }) => ({ host, times })), [{ host: REMOTE_HOST, times: 1 }], 'a memory shown to a remote memory-writer has been sent there');
  const text = ledgerText(store);
  for (const words of [MEMORY_TEXT, 'bees', 'Noted.']) assert.ok(!text.includes(words), `"${words}" must not be in the ledger`);

  // The same call against a loopback endpoint: memory is written, nothing is "sent".
  const local = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"- The user also keeps chickens"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve));
  later(t, () => new Promise((resolve) => local.close(resolve)));
  await autoExtractMemories({
    store,
    config: { ...config, providers: { openai: { enabled: true, baseUrl: `http://127.0.0.1:${local.address().port}` } } },
    userMessage: 'And chickens.',
    assistantReply: 'Noted.',
  });
  assert.ok(store.listMemories().some((m) => m.content === 'The user also keeps chickens'));
  assert.equal(ofKind(store, 'remote.extract').length, 1, 'local memory-writing is not recorded as a send');
});

test('striking a memory records where it had been sent, and the trail answers before and after', async (t) => {
  const remote = stubRemoteProvider();
  later(t, remote.restore);
  const app = await startTempApp(t, remoteConfig);
  const { persona, memory } = seedWorkspace(app.store);
  const neverSent = await app.send('POST', '/api/memories', { content: 'Added after the last send.' });

  for (const message of [QUESTION, 'And who chose the codename?']) {
    assert.equal((await app.send('POST', '/api/chat', { message, personaId: persona.id })).status, 200);
  }
  const added = await app.send('POST', '/api/memories', { content: 'A note that never rode along.' });

  const trail = await app.send('GET', `/api/memories/${memory.id}/trail`);
  assert.equal(trail.status, 200);
  assert.equal(trail.body.sentTo.length, 1);
  const [sent] = trail.body.sentTo;
  assert.deepEqual({ host: sent.host, times: sent.times }, { host: REMOTE_HOST, times: 2 });
  const sendTimes = ofKind(app.store, 'remote.send').map((entry) => entry.at);
  assert.deepEqual([sent.firstAt, sent.lastAt], [sendTimes[0], sendTimes[1]]);
  assert.deepEqual((await app.send('GET', `/api/memories/${added.body.id}/trail`)).body, { sentTo: [] });

  assert.equal((await app.send('DELETE', `/api/memories/${memory.id}`)).status, 200);
  assert.equal((await app.send('DELETE', `/api/memories/${added.body.id}`)).status, 200);
  assert.equal((await app.send('DELETE', '/api/memories/not-a-memory')).status, 200);
  const strikes = ofKind(app.store, 'memory.strike');
  assert.deepEqual(strikes.map((entry) => entry.data), [
    { id: memory.id, sentTo: [{ host: REMOTE_HOST, times: 2, lastAt: sendTimes[1] }] },
    { id: added.body.id, sentTo: [] },
  ], 'one line per memory actually struck, each saying where it had been');
  assert.ok(!ledgerText(app.store).includes(MEMORY_TEXT), 'the struck text is not kept in the record of striking it');

  // The id outlives the text: the trail still answers for a struck memory.
  assert.deepEqual((await app.send('GET', `/api/memories/${memory.id}/trail`)).body, trail.body);
  // A memory added before the sends rode along too, and its trail says so.
  assert.equal((await app.send('GET', `/api/memories/${neverSent.body.id}/trail`)).body.sentTo[0].times, 2);
});

test('memories, documents, conversations, and chat imports each leave one line, with ids and counts only', (t) => {
  const store = tempStore(t);
  const memory = store.addMemory('A fact the owner typed in.');
  store.updateMemory(memory.id, 'A fact the owner corrected.');
  assert.equal(store.updateMemory('missing', 'nothing to edit'), null);
  const document = store.addDocument({ name: 'tax-return-2026.pdf', size: 9, chunks: [{ content: 'one', embedding: null }, { content: 'two', embedding: null }], embedded: false });
  store.deleteDocument(document.id);
  store.deleteDocument('missing');
  const conversation = store.createConversation({ title: 'A private title' });
  store.deleteConversation(conversation.id);
  store.deleteConversation('missing');
  const history = Buffer.from(JSON.stringify([{ title: 'Imported talk', externalId: 'ext-1', messages: [{ role: 'user', content: 'An imported sentence.' }] }]));
  assert.equal(importChatExport(store, history, { platform: 'generic' }).imported, 1);
  assert.equal(importChatExport(store, history, { platform: 'generic' }).imported, 0, 'the second run imports nothing');

  assert.deepEqual(
    listLedger(store, { newestFirst: false }).map((entry) => [entry.kind, entry.data]),
    [
      ['memory.add', { id: memory.id, origin: 'manual', authorProvider: null, authorModel: null }],
      ['memory.edit', { id: memory.id }],
      ['document.add', { id: document.id, chunks: 2 }],
      ['document.delete', { id: document.id }],
      ['conversation.delete', { id: conversation.id }],
      ['chat.import', { platform: 'generic', conversations: 1 }],
    ],
    'acts that changed nothing leave no line'
  );
  const text = ledgerText(store);
  for (const words of ['owner typed', 'corrected', 'tax-return', 'private title', 'Imported talk', 'imported sentence']) {
    assert.ok(!text.includes(words), `"${words}" must not be in the ledger`);
  }
});

test('a ledger that cannot be written does not fail the chat, and says so once', async (t) => {
  const remote = stubRemoteProvider();
  later(t, remote.restore);
  const app = await startTempApp(t, remoteConfig);
  const { persona } = seedWorkspace(app.store);
  const before = rows(app.store).length;
  app.store.db.exec("CREATE TRIGGER ledger_blocked BEFORE INSERT ON ledger BEGIN SELECT RAISE(ABORT, 'disk says no'); END;");

  const warnings = [];
  const original = console.error;
  console.error = (...args) => warnings.push(args.join(' '));
  later(t, () => { console.error = original; });

  const chat = await app.send('POST', '/api/chat', { message: QUESTION, personaId: persona.id });
  assert.equal(chat.status, 200);
  const events = parseSse(chat.text);
  assert.deepEqual(events.map((e) => e.event), ['meta', 'delta', 'done'], 'the turn completes as if nothing were wrong');
  assert.equal(events[1].data.text, REPLY);
  const saved = await app.send('POST', '/api/memories', { content: 'Still saved while the ledger is down.' });
  assert.equal(saved.status, 200);
  assert.equal((await app.send('DELETE', `/api/memories/${saved.body.id}`)).status, 200);
  console.error = original;

  assert.equal(rows(app.store).length, before, 'nothing was recorded');
  assert.equal(warnings.length, 1, `one warning, not one per failure: ${JSON.stringify(warnings)}`);
  assert.match(warnings[0], /activity ledger could not record an event \(.*disk says no.*\)/);
  assert.match(warnings[0], /sovereign audit verify/, 'the warning says what to do');
});

test('with ledger.enabled false nothing is recorded, the route says so, and switching it is itself recorded', async (t) => {
  const remote = stubRemoteProvider();
  later(t, remote.restore);
  const app = await startTempApp(t, { ...remoteConfig, ledger: { enabled: false } });
  const { persona, memory, document } = seedWorkspace(app.store);
  assert.equal((await app.send('POST', '/api/chat', { message: QUESTION, personaId: persona.id })).status, 200);
  assert.equal((await app.send('DELETE', `/api/memories/${memory.id}`)).status, 200);
  assert.equal((await app.send('DELETE', `/api/documents/${document.id}`)).status, 200);
  assert.equal((await app.send('GET', '/api/export')).status, 200);
  assert.equal((await app.send('PUT', '/api/config', { name: 'Renamed while off' })).status, 200);
  assert.equal(remote.requests.length, 1, 'the send itself happened');

  const off = await app.send('GET', '/api/ledger');
  assert.deepEqual(off.body, { enabled: false, head: { seq: 0, hash: ZERO_HASH }, entries: [] });

  // Turning it on is the first line; turning it off again is the last.
  assert.equal((await app.send('PUT', '/api/config', { ledger: { enabled: true } })).body.ledger.enabled, true);
  assert.equal((await app.send('POST', '/api/memories', { content: 'Recorded now.' })).status, 200);
  assert.equal((await app.send('PUT', '/api/config', { ledger: { enabled: false } })).body.ledger.enabled, false);
  assert.equal((await app.send('POST', '/api/memories', { content: 'Not recorded again.' })).status, 200);
  const listing = await app.send('GET', '/api/ledger');
  assert.equal(listing.body.enabled, false);
  assert.deepEqual(
    listing.body.entries.map((entry) => [entry.kind, entry.kind === 'config.change' ? entry.data.keys : null]),
    [['config.change', ['ledger.enabled']], ['memory.add', null], ['config.change', ['ledger.enabled']]]
  );
  assert.equal(verifyLedger(app.store).ok, true);
});

test('ledger.enabled defaults to on, validates, and config changes are recorded by name, never by value', async (t) => {
  assert.deepEqual(DEFAULT_CONFIG.ledger, { enabled: true });
  const current = structuredClone(DEFAULT_CONFIG);
  assert.equal(mergeConfigUpdate(current, { ledger: { enabled: false } }).ledger.enabled, false);
  assert.throws(() => mergeConfigUpdate(current, { ledger: { enabled: 'no' } }), /ledger\.enabled must be a boolean/);
  assert.throws(() => mergeConfigUpdate(current, { ledger: { surprise: true } }), /unknown field "surprise"/);
  // A config file written before the section existed loads with the default.
  const home = tempDir(t, 'older-config');
  fs.writeFileSync(path.join(home, 'sovereign.config.json'), JSON.stringify({ name: 'Older' }));
  assert.deepEqual(loadConfig(home, { env: {} }).ledger, { enabled: true });

  const after = mergeConfigUpdate(current, { name: 'New name', providers: { openai: { apiKey: 'sk-a-secret-value' } }, privacy: { outgoingPreviewTrusted: ['openai'] } });
  assert.deepEqual(changedConfigKeys(current, after), ['name', 'privacy.outgoingPreviewTrusted', 'providers.openai.apiKey']);
  assert.deepEqual(changedConfigKeys(current, structuredClone(current)), []);

  const app = await startTempApp(t, remoteConfig);
  const secret = 'sk-rotated-key-that-must-not-be-logged';
  const saved = await app.send('PUT', '/api/config', { providers: { openai: { apiKey: secret } }, limits: { ragChunks: 3 } });
  assert.equal(saved.status, 200, saved.text);
  assert.equal((await app.send('PUT', '/api/config', { limits: { ragChunks: 3 } })).status, 200);
  assert.equal((await app.send('PUT', '/api/config', { limits: { ragChunks: 0 } })).status, 400);
  assert.deepEqual(ofKind(app.store, 'config.change').map((entry) => entry.data), [{ keys: ['limits.ragChunks', 'providers.openai.apiKey'] }], 'a save that changed nothing, or was refused, leaves no line');
  const text = ledgerText(app.store);
  assert.ok(!text.includes(secret) && !text.includes(REMOTE_KEY), 'a setting is named, its value is never written');
});

// ---- checkpoints ----

test('a checkpoint verifies against the chain it was made of, and the key stays in the home', (t) => {
  const store = tempStore(t);
  const home = tempDir(t, 'home');
  assert.throws(() => createCheckpoint(store, { home, origin: 'Mia' }), /empty/, 'there is nothing to vouch for yet');
  assert.equal(fs.existsSync(path.join(home, 'ledger-signing.key')), false, 'no key is made for a checkpoint that was refused');

  fill(store, 4);
  const checkpoint = createCheckpoint(store, { home, origin: 'Mia' });
  assert.deepEqual(Object.keys(checkpoint), ['origin', 'seq', 'hash', 'at', 'publicKey', 'signature']);
  assert.equal(checkpoint.origin, 'Mia');
  assert.equal(checkpoint.seq, 4);
  assert.equal(checkpoint.hash, rows(store)[3].hash);
  assert.deepEqual(ofKind(store, 'ledger.checkpoint').map((entry) => entry.data), [{ seq: 4, hash: checkpoint.hash }]);

  const keyFile = path.join(home, 'ledger-signing.key');
  assert.match(fs.readFileSync(keyFile, 'utf8'), /^-----BEGIN PRIVATE KEY-----/);
  assert.equal(fs.readFileSync(path.join(home, 'ledger-signing.pub'), 'utf8'), checkpoint.publicKey);
  assert.equal(crypto.createPublicKey(checkpoint.publicKey).asymmetricKeyType, 'ed25519');
  if (process.platform !== 'win32') assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600, 'the private key is readable by its owner only');

  // More entries after the checkpoint do not disturb it, and the key is reused.
  fill(store, 3);
  const verdict = verifyCheckpoint(store, checkpoint, { home });
  assert.equal(verdict.ok, true, verdict.reason);
  assert.deepEqual(
    { signatureValid: verdict.signatureValid, entryMatches: verdict.entryMatches, signedBy: verdict.signedBy },
    { signatureValid: true, entryMatches: true, signedBy: 'workspace' }
  );
  assert.equal(createCheckpoint(store, { home, origin: 'Mia' }).publicKey, checkpoint.publicKey);

  // A home without the key (the data directory restored alone) says so and does not refuse.
  const bare = verifyCheckpoint(store, checkpoint, { home: tempDir(t, 'bare-home') });
  assert.equal(bare.ok, true);
  assert.equal(bare.signedBy, 'unknown');
});

test('a forged or altered checkpoint is refused', (t) => {
  const store = tempStore(t);
  const home = tempDir(t, 'home');
  fill(store, 4);
  const checkpoint = createCheckpoint(store, { home, origin: 'Mia' });
  const refused = (forged, pattern) => {
    const verdict = verifyCheckpoint(store, forged, { home });
    assert.equal(verdict.ok, false, `must be refused: ${pattern}`);
    assert.match(verdict.reason, pattern);
    return verdict;
  };

  // Any signed field changed after signing.
  for (const change of [{ seq: 3 }, { hash: rows(store)[2].hash }, { origin: 'Someone else' }, { at: '2020-01-01T00:00:00.000Z' }]) {
    assert.equal(refused({ ...checkpoint, ...change }, /signature does not match/).signatureValid, false);
  }
  // A signature that is not one.
  refused({ ...checkpoint, signature: Buffer.alloc(64, 7).toString('base64') }, /signature does not match/);
  refused({ ...checkpoint, signature: 'AAAA' }, /signature does not match/);
  // A real signature by someone else's key over this workspace's entry, under this workspace's key name.
  const stranger = crypto.generateKeyPairSync('ed25519');
  const strangerHome = tempDir(t, 'stranger-home');
  const strangerStore = tempStore(t, 'stranger');
  fill(strangerStore, 4);
  const theirs = createCheckpoint(strangerStore, { home: strangerHome, origin: 'Mia' });
  refused({ ...checkpoint, signature: theirs.signature }, /signature does not match/);
  // A self-consistent checkpoint, correctly signed, by a key this workspace does not hold.
  const message = Buffer.from(`sovereignai-ledger-checkpoint/1\n${canonicalJson({ origin: 'Mia', seq: 4, hash: checkpoint.hash, at: checkpoint.at })}`);
  const selfSigned = {
    ...checkpoint,
    publicKey: stranger.publicKey.export({ type: 'spki', format: 'pem' }),
    signature: crypto.sign(null, message, stranger.privateKey).toString('base64'),
  };
  const other = refused(selfSigned, /not by this workspace's key/);
  assert.equal(other.signatureValid, true, 'the signature itself is fine; the signer is the wrong one');
  assert.equal(other.signedBy, 'other');
  // The right algorithm only, and the right shape only.
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  refused({ ...checkpoint, publicKey: rsa.publicKey.export({ type: 'spki', format: 'pem' }) }, /Ed25519/);
  refused({ ...checkpoint, publicKey: 'not a key' }, /readable public key/);
  refused(null, /not a checkpoint/);
  refused({ ...checkpoint, hash: 'short' }, /SHA-256/);
  const { signature: _signature, ...unsigned } = checkpoint;
  refused(unsigned, /no signature/);
});

test('a rebuilt chain verifies on its own and is caught only by the checkpoint: the limit, demonstrated', (t) => {
  const store = tempStore(t);
  const home = tempDir(t, 'home');
  appendLedger(store, 'remote.send', { provider: 'openai', host: 'api.example.com', model: 'm', bytes: 721, conversationId: 'c', memoryIds: ['memory-1'], documentIds: [] });
  fill(store, 3);
  const checkpoint = createCheckpoint(store, { home, origin: 'Mia' });
  assert.equal(verifyCheckpoint(store, checkpoint, { home }).ok, true);

  // Someone with the file erases the fact of the send and recomputes every hash.
  unlock(store);
  store.db.prepare("UPDATE ledger SET data = ? WHERE seq = 1").run(canonicalJson({ provider: 'openai', host: 'localhost', model: 'm', bytes: 1, conversationId: 'c', memoryIds: [], documentIds: [] }));
  rebuildChain(store);

  assert.equal(verifyLedger(store).ok, true, 'without an outside copy the rewritten record is indistinguishable from an honest one');
  assert.deepEqual(memoryTrail(store, 'memory-1'), { sentTo: [] }, 'and it now says the memory never left');
  const verdict = verifyCheckpoint(store, checkpoint, { home });
  assert.equal(verdict.ok, false, 'the checkpoint kept elsewhere is what catches it');
  assert.equal(verdict.signatureValid, true);
  assert.equal(verdict.entryMatches, false);
  assert.match(verdict.reason, /rewritten/);
  assert.match(LEDGER_LIMIT, /without an outside copy, anyone who can write the database file can rebuild the whole chain/);
  assert.match(LEDGER_LIMIT, /integrity, not completeness/);
});

test('a checkpoint fails against a chain edited before it, edited in place, or cut short', (t) => {
  const make = (label) => {
    const store = tempStore(t, label);
    const home = tempDir(t, `${label}-home`);
    fill(store, 5);
    const checkpoint = createCheckpoint(store, { home, origin: 'Mia' });
    fill(store, 2);
    unlock(store);
    return { store, home, checkpoint };
  };

  // An earlier entry changed, hashes left alone: the checkpointed entry still
  // has its hash, but the chain no longer leads up to it.
  const edited = make('edited');
  edited.store.db.exec("UPDATE ledger SET data = '{\"id\":\"swapped\"}' WHERE seq = 2");
  const editedVerdict = verifyCheckpoint(edited.store, edited.checkpoint, { home: edited.home });
  assert.equal(editedVerdict.ok, false);
  assert.equal(editedVerdict.entryMatches, true);
  assert.match(editedVerdict.reason, /breaks at entry 2, before the checkpoint/);

  // An entry after the checkpoint changed: the checkpoint's part holds, the whole does not.
  const later = make('later');
  later.store.db.exec("UPDATE ledger SET kind = 'import' WHERE seq = 7");
  const laterVerdict = verifyCheckpoint(later.store, later.checkpoint, { home: later.home });
  assert.equal(laterVerdict.ok, false);
  assert.equal(laterVerdict.chain.brokenAt, 7);

  // Cut short to before the checkpoint, the counter reset to hide it.
  const cut = make('cut');
  cut.store.db.exec("DELETE FROM ledger WHERE seq >= 4; UPDATE sqlite_sequence SET seq = 3 WHERE name = 'ledger';");
  assert.equal(verifyLedger(cut.store).ok, true, 'a careful truncation leaves a chain that verifies');
  const cutVerdict = verifyCheckpoint(cut.store, cut.checkpoint, { home: cut.home });
  assert.equal(cutVerdict.ok, false);
  assert.match(cutVerdict.reason, /no longer has entry 5: it was cut short/);
});

// ---- the ledger travels with the workspace ----

test('export then import files the archive\'s ledger beside the live one and records one import', (t) => {
  const source = tempStore(t, 'source');
  const memory = source.addMemory(MEMORY_TEXT);
  appendLedger(source, 'remote.send', { provider: 'openai', host: 'api.example.com', model: 'm', bytes: 721, conversationId: 'c', memoryIds: [memory.id], documentIds: [] });
  source.updateMemory(memory.id, 'Edited before the move.');
  const sourceRows = rows(source);

  const envelope = buildExport(source, '0.6.0');
  assert.deepEqual(envelope.data.ledger.map((row) => ({ ...row })), sourceRows.map((row) => ({ ...row })), 'the ledger is exported row for row, data still a string');
  assert.equal(envelope.manifest.tables.ledger.rows, 3, 'and is covered by the manifest like every table');
  assert.equal(envelope.manifest.tables.ledger_imported.rows, 0);
  const verification = verifyExportManifest(envelope);
  assert.equal(verification.status, 'verified');
  assert.equal(verification.digest, envelope.manifest.sha256);
  const tampered = structuredClone(envelope);
  tampered.data.ledger[1].data = '{"bytes":1}';
  assert.ok(verifyExportManifest(tampered).mismatches.some((m) => m.table === 'ledger'), 'an edited ledger fails the archive checksum');

  const target = tempStore(t, 'target');
  target.addMemory('Something the new workspace already knew.');
  const counts = target.importAll(envelope.data);
  assert.equal(counts.ledger, 3);
  assert.equal(counts.memories, 1);

  const parked = target.db.prepare('SELECT archive_digest, seq, at, kind, data, prev_hash, hash FROM ledger_imported ORDER BY seq').all();
  assert.deepEqual(parked.map(({ archive_digest: _digest, ...row }) => row), sourceRows.map((row) => ({ ...row })), 'the rows are filed unchanged');
  assert.ok(parked.every((row) => row.archive_digest === envelope.manifest.sha256), 'under the digest of the archive that carried them');

  assert.deepEqual(kinds(target), ['memory.add', 'import'], 'the live chain gains one import line and none of the archive\'s history');
  const imported = ofKind(target, 'import')[0].data;
  assert.equal(imported.digest, envelope.manifest.sha256);
  assert.equal(imported.tables.ledger, 3);
  assert.equal(imported.tables.memories, 1);
  assert.equal(verifyLedger(target).ok, true);
  assert.deepEqual(verifyImportedLedgers(target), [{ digest: envelope.manifest.sha256, ok: true, entries: 3, head: { seq: 3, hash: sourceRows[2].hash } }]);

  // The memory kept its id, so where it had been sent came along.
  assert.deepEqual(memoryTrail(target, memory.id).sentTo.map(({ host, times }) => ({ host, times })), [{ host: 'api.example.com', times: 1 }]);
  target.deleteMemory(memory.id);
  assert.equal(ofKind(target, 'memory.strike')[0].data.sentTo[0].host, 'api.example.com', 'a strike after the move still says where it went before');

  // The same archive again files nothing new, and a filed ledger cannot be edited.
  assert.equal(target.importAll(envelope.data, { digest: verification.digest }).ledger, 3);
  assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM ledger_imported').get().n, 3);
  assert.equal(ofKind(target, 'import').length, 2, 'the second import is an act of its own');
  assert.throws(() => target.db.exec("UPDATE ledger_imported SET kind = 'import'"), /read-only/);
  assert.throws(() => target.db.exec('DELETE FROM ledger_imported'), /read-only/);

  // Restoring an archive into the workspace that made it must not count a send twice.
  source.importAll(envelope.data);
  assert.equal(memoryTrail(source, memory.id).sentTo[0].times, 1);

  // A second move carries both histories, each under its own digest.
  const second = buildExport(target, '0.6.0');
  assert.equal(second.data.ledger_imported.length, 3);
  const third = tempStore(t, 'third');
  assert.equal(third.importAll(second.data).ledger, second.data.ledger.length + 3);
  assert.deepEqual(
    third.db.prepare('SELECT archive_digest, COUNT(*) AS n FROM ledger_imported GROUP BY archive_digest ORDER BY n').all().map((row) => ({ ...row })),
    [
      { archive_digest: envelope.manifest.sha256, n: 3 },
      { archive_digest: second.manifest.sha256, n: second.data.ledger.length },
    ].sort((a, b) => a.n - b.n)
  );
  assert.ok(verifyImportedLedgers(third).every((result) => result.ok));
});

test('an archive from before the ledger imports as it always did, and a malformed ledger section writes nothing', (t) => {
  const target = tempStore(t);
  const stamp = '2025-12-01T00:00:00.000Z';
  const counts = target.importAll({
    memories: [{ id: 'old-export-row', content: 'From an old backup', created_at: stamp }],
    conversations: [{ id: 'old-conversation', title: 'Before the ledger', created_at: stamp, updated_at: stamp }],
  });
  assert.deepEqual(counts, { conversations: 1, memories: 1 }, 'no ledger count is reported for an archive that carried none');
  assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM ledger_imported').get().n, 0);
  assert.deepEqual(kinds(target), ['import']);
  assert.match(ofKind(target, 'import')[0].data.digest, /^[a-f0-9]{64}$/);

  const good = { seq: 1, at: stamp, kind: 'memory.edit', data: '{"id":"m"}', prev_hash: ZERO_HASH, hash: 'a'.repeat(64) };
  const cases = [
    [{ ledger: 'not rows' }, /"ledger" must be an array/],
    [{ ledger: [{ ...good, hash: 'nope' }] }, /Invalid ledger\[0\]: hash must be a SHA-256/],
    [{ ledger: [{ ...good, data: '[1]' }] }, /Invalid ledger\[0\]: data must be a JSON object/],
    [{ ledger: [{ ...good, data: { id: 'm' } }] }, /Invalid ledger\[0\]: data must be a string/],
    [{ ledger: [{ ...good, seq: 0 }] }, /Invalid ledger\[0\]: seq/],
    [{ ledger: [good, good] }, /Invalid ledger\[1\]: duplicate seq 1/],
    [{ ledger_imported: [{ ...good }] }, /Invalid ledger_imported\[0\]: archive_digest/],
  ];
  for (const [section, pattern] of cases) {
    assert.throws(
      () => target.importAll({ memories: [{ id: 'must-roll-back', content: 'never written', created_at: stamp }], ...section }),
      (err) => err instanceof ImportValidationError && pattern.test(err.message),
      String(pattern)
    );
  }
  assert.equal(target.listMemories().some((m) => m.id === 'must-roll-back'), false);
  assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM ledger_imported').get().n, 0);
  assert.deepEqual(kinds(target), ['import'], 'a refused import is not recorded as one');

  // A chain that no longer hashes still imports (it is the owner's data), and verification reports it.
  assert.equal(target.importAll({ ledger: [good] }).ledger, 1);
  const [parked] = verifyImportedLedgers(target);
  assert.equal(parked.ok, false);
  assert.equal(parked.brokenAt, 1);
});

// ---- routes ----

test('the ledger routes answer in their documented shapes, and export and import are recorded through the API', async (t) => {
  const app = await startTempApp(t, { providers: { ollama: { enabled: false } }, embeddings: { model: '' } });
  const created = [];
  for (const content of ['First note.', 'Second note.', 'Third note.']) created.push((await app.send('POST', '/api/memories', { content })).body.id);
  assert.equal((await app.send('PUT', `/api/memories/${created[0]}`, { content: 'First note, edited.' })).status, 200);

  const listing = await app.send('GET', '/api/ledger');
  assert.equal(listing.status, 200);
  assert.deepEqual(Object.keys(listing.body), ['enabled', 'head', 'entries']);
  assert.equal(listing.body.enabled, true);
  assert.deepEqual(listing.body.entries.map((entry) => entry.seq), [4, 3, 2, 1], 'newest first');
  assert.deepEqual(listing.body.head, { seq: 4, hash: listing.body.entries[0].hash });
  assert.deepEqual(Object.keys(listing.body.entries[0]), ['seq', 'at', 'kind', 'data', 'prev_hash', 'hash']);
  assert.deepEqual(listing.body.entries[0].data, { id: created[0] }, 'data arrives parsed');

  const limited = await app.send('GET', '/api/ledger?limit=2&kind=memory.add');
  assert.deepEqual(limited.body.entries.map((entry) => [entry.kind, entry.data.id]), [['memory.add', created[2]], ['memory.add', created[1]]]);
  assert.equal(limited.body.head.seq, 4, 'the head is the whole ledger\'s, whatever the filter');
  assert.equal((await app.send('GET', '/api/ledger?limit=9999')).status, 200, 'an oversized limit is capped, not refused');
  for (const query of ['limit=0', 'limit=abc', 'limit=-3', 'kind=made.up']) {
    const refused = await app.send('GET', `/api/ledger?${query}`);
    assert.equal(refused.status, 400, query);
    assert.match(refused.body.error, /limit must be|Unknown ledger kind/);
  }

  const verified = await app.send('GET', '/api/ledger/verify');
  assert.deepEqual(verified.body, { ok: true, entries: 4, head: listing.body.head });
  assert.deepEqual((await app.send('GET', '/api/memories/never-existed/trail')).body, { sentTo: [] });

  const exported = await app.send('GET', '/api/export');
  assert.equal(exported.status, 200);
  assert.equal(exported.body.data.ledger.length, 4, 'the archive carries the ledger as it stood');
  const exportLine = ofKind(app.store, 'export')[0].data;
  assert.equal(exportLine.encrypted, false);
  assert.equal(exportLine.digest, exported.body.manifest.sha256);
  assert.equal(exportLine.tables.memories, 3);
  assert.equal(exportLine.tables.ledger, 4);

  const imported = await app.send('POST', '/api/import', exported.body);
  assert.equal(imported.status, 200, imported.text);
  assert.equal(imported.body.imported.ledger, 4);
  assert.equal(ofKind(app.store, 'import')[0].data.digest, exported.body.manifest.sha256);
  const broken = structuredClone(exported.body);
  broken.data.ledger[0].kind = 'import';
  assert.equal((await app.send('POST', '/api/import', broken)).status, 400, 'an archive whose ledger was edited fails its checksum');
  assert.equal(ofKind(app.store, 'import').length, 1);

  // Verification through the route reports a break.
  unlock(app.store);
  app.store.db.exec("UPDATE ledger SET at = '2001-01-01T00:00:00.000Z' WHERE seq = 2");
  const failed = await app.send('GET', '/api/ledger/verify');
  assert.equal(failed.body.ok, false);
  assert.equal(failed.body.brokenAt, 2);
});

// ---- CLI ----

test('CLI: audit shows, checkpoints, and verifies, and verify exits non-zero on a broken chain', (t) => {
  const home = tempDir(t, 'cli');
  const empty = runCli(['audit'], { home });
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /Nothing recorded yet/);
  const nothing = runCli(['audit', 'checkpoint', path.join(home, 'none.json')], { home });
  assert.equal(nothing.status, 1);
  assert.match(nothing.stderr, /ledger is empty/);

  // An archive is written before its own export is recorded, so the first
  // one carries an empty ledger and the second carries one entry.
  const archive = path.join(home, 'backup.json');
  assert.equal(runCli(['export', path.join(home, 'first.json')], { home }).status, 0);
  assert.equal(runCli(['export', archive], { home }).status, 0);
  assert.equal(runCli(['import', archive], { home }).status, 0);

  const shown = runCli(['audit'], { home });
  assert.equal(shown.status, 0, shown.stderr);
  const lines = shown.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 3, shown.stdout);
  assert.match(lines[0], /^#1 {2}\S+Z {2}export {2}\{"digest":"[a-f0-9]{64}","encrypted":false,"tables":\{.*\}\} {2}[a-f0-9]{12}$/);
  assert.match(lines[2], /^#3 {2}\S+Z {2}import {2}\{/, 'newest last, one line each');

  const asJson = runCli(['audit', 'show', '--json', '--kind', 'export', '--limit', '1'], { home });
  assert.equal(asJson.status, 0, asJson.stderr);
  const entry = JSON.parse(asJson.stdout.trim());
  assert.deepEqual([entry.seq, entry.kind, entry.data.encrypted], [2, 'export', false]);

  const checkpointFile = path.join(home, 'elsewhere', 'checkpoint.json');
  fs.mkdirSync(path.dirname(checkpointFile));
  const made = runCli(['audit', 'checkpoint', checkpointFile], { home });
  assert.equal(made.status, 0, made.stderr);
  assert.ok(made.stdout.includes(checkpointFile), 'it says where the checkpoint was written');
  assert.match(made.stdout, /somewhere that is not this machine/);
  const checkpoint = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'));
  assert.deepEqual(Object.keys(checkpoint), ['origin', 'seq', 'hash', 'at', 'publicKey', 'signature']);
  assert.equal(checkpoint.origin, 'My Sovereign AI');
  assert.equal(checkpoint.seq, 3);
  assert.ok(fs.existsSync(path.join(home, 'ledger-signing.key')) && fs.existsSync(path.join(home, 'ledger-signing.pub')));

  const plain = runCli(['audit', 'verify'], { home });
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /Activity ledger: 4 entries, head #4 sha256:[a-f0-9]{64}/);
  assert.match(plain.stdout, /imported ledger [a-f0-9]{12}: 1 entry, chain intact/);
  assert.match(plain.stdout, /No checkpoint given/);
  assert.match(plain.stdout, /Result: verified\./);
  assert.ok(plain.stdout.includes(`Limit: ${LEDGER_LIMIT}`), 'the limit is printed with every result');

  const withCheckpoint = runCli(['audit', 'verify', '--checkpoint', checkpointFile], { home });
  assert.equal(withCheckpoint.status, 0, withCheckpoint.stderr + withCheckpoint.stdout);
  assert.match(withCheckpoint.stdout, /checkpoint signature valid: key [a-f0-9]{16} \(this workspace's key\)/);
  assert.match(withCheckpoint.stdout, /entry #3 still has the hash signed on/);
  assert.match(withCheckpoint.stdout, /Result: verified\./);

  // A checkpoint whose hash was edited, then a ledger that was.
  fs.writeFileSync(checkpointFile, JSON.stringify({ ...checkpoint, hash: 'b'.repeat(64) }));
  const forged = runCli(['audit', 'verify', '--checkpoint', checkpointFile], { home });
  assert.equal(forged.status, 1);
  assert.match(forged.stdout, /✗ checkpoint: the signature does not match/);
  assert.match(forged.stdout, /Result: FAILED verification\./);
  fs.writeFileSync(checkpointFile, JSON.stringify(checkpoint));

  const db = new DatabaseSync(path.join(home, 'data', 'sovereign.db'));
  db.exec("DROP TRIGGER ledger_no_update; UPDATE ledger SET data = '{\"digest\":null,\"tables\":{}}' WHERE seq = 2;");
  db.close();
  for (const args of [['audit', 'verify'], ['audit', 'verify', '--checkpoint', checkpointFile]]) {
    const broken = runCli(args, { home });
    assert.equal(broken.status, 1, `${args.join(' ')} must exit non-zero on a broken chain`);
    assert.match(broken.stdout, /✗ chain broken at entry #2: entry 2 was changed after it was written/);
    assert.match(broken.stdout, /Result: FAILED verification\./);
    assert.ok(broken.stdout.includes(`Limit: ${LEDGER_LIMIT}`), 'the limit is printed on failure too');
  }

  const help = runCli(['help'], { home });
  assert.match(help.stdout, /audit \[show\] \[--limit N\] \[--kind k\] \[--json\]/);
  assert.match(help.stdout, /audit verify \[--checkpoint file\]/);
  assert.match(help.stdout, /audit checkpoint \[file\]/);
  for (const [args, pattern] of [
    [['audit', 'erase'], /Unknown audit action: erase/],
    [['audit', '--limit', '0'], /--limit requires a positive integer/],
    [['audit', '--kind', 'made.up'], /--kind requires one of: remote\.send/],
    [['audit', '--wat'], /Unknown audit option/],
    [['audit', 'verify', '--checkpoint'], /--checkpoint requires a file/],
    [['audit', 'verify', '--checkpoint', path.join(home, 'missing.json')], /File not found/],
    [['audit', 'checkpoint', 'a.json', 'b.json'], /Usage: sovereign audit checkpoint \[file\]/],
  ]) {
    const result = runCli(args, { home });
    assert.equal(result.status, 1, `${args.join(' ')} unexpectedly succeeded`);
    assert.match(result.stderr, pattern);
  }
});

test('CLI: with the ledger off, audit says so and the commands that would record do not', (t) => {
  const home = tempDir(t, 'cli-off');
  fs.writeFileSync(path.join(home, 'sovereign.config.json'), JSON.stringify({ ledger: { enabled: false } }));
  assert.equal(runCli(['export', path.join(home, 'backup.json')], { home }).status, 0);
  const shown = runCli(['audit', '--json'], { home });
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout, '', 'nothing was recorded, and the notice stays out of the JSON stream');
  assert.match(shown.stderr, /The ledger is off \(ledger\.enabled is false\)/);
});

// ---- web UI ----

test('the Mind view shows the ledger and the strike flow says where a memory went', () => {
  const appJs = pub('app.js');
  const html = pub('app.html');
  const css = pub('style.css');
  assert.doesNotThrow(() => new vm.Script(appJs, { filename: 'public/app.js' }));
  for (const id of ['mind-activity-title', 'mind-activity-head', 'mind-activity-verify', 'mind-activity-result', 'mind-activity-list']) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, /<h2 id="mind-activity-title">Activity ledger<\/h2>/);
  assert.match(html, /without an outside copy, anyone who can write the database file can rebuild the whole chain, so it shows integrity, not completeness/, 'the panel states the limit');
  assert.match(html, /Sends to a local model are not recorded/);
  assert.doesNotMatch(html, /\son[a-z]+="/i, 'CSP forbids inline handlers');

  assert.match(appJs, /api\.get\('\/api\/ledger\?limit=10'\)/, 'the last ten entries');
  assert.match(appJs, /\$\('#mind-activity-verify'\)\.addEventListener\('click'/);
  assert.match(appJs, /api\.get\('\/api\/ledger\/verify'\)/);
  assert.match(appJs, /The ledger is off \(ledger\.enabled is false/, 'an off ledger is said to be off');
  assert.match(appJs, /escapeHtml\(ledgerSentence\(entry\)\)/, 'entries reach the page escaped');
  assert.match(appJs, /Broken at entry #\$\{verdict\.brokenAt\}/);
  // The strike flow asks the trail first and only changes its words when there is one.
  const strike = appJs.slice(appJs.indexOf('async function deleteMemory'), appJs.indexOf("$$('[data-settings-target]')"));
  assert.match(strike, /\/api\/memories\/\$\{encodeURIComponent\(id\)\}\/trail/);
  assert.ok(strike.indexOf('/trail') < strike.indexOf("api.send('DELETE'"), 'the trail is read before the strike');
  assert.match(strike, /cannot recall what a provider already received/);
  assert.match(strike, /: 'It will no longer be included in future conversations\.'/, 'with no trail the dialog reads as it always did');
  assert.match(css, /\.mind-activity-result \{/);

  // The sentences themselves, run from the shipped source.
  const start = appJs.indexOf('function timesInWords');
  const helpers = appJs.slice(start, appJs.indexOf('async function deleteMemory')) +
    appJs.slice(appJs.indexOf('function countOf'), appJs.indexOf("$('#mind-activity-verify')"));
  const sandbox = { formatBytes: (bytes) => `${(bytes / 1024).toFixed(1)} KB` };
  vm.runInNewContext(`${helpers}; this.say = ledgerSentence;`, sandbox);
  const say = (kind, data) => sandbox.say({ kind, data });
  assert.equal(say('remote.send', { host: 'api.example.com', bytes: 721, memoryIds: ['a', 'b'], documentIds: ['d'] }), 'Sent 721 bytes to api.example.com, with 2 memories and excerpts from 1 document');
  assert.equal(say('remote.send', { host: 'api.example.com', bytes: 4096, memoryIds: [], documentIds: [] }), 'Sent 4.0 KB to api.example.com');
  assert.equal(say('memory.strike', { id: 'm', sentTo: [{ host: 'api.example.com', times: 2, lastAt: 'x' }] }), 'Struck a memory that had been sent to api.example.com twice');
  assert.equal(say('memory.strike', { id: 'm', sentTo: [] }), 'Struck a memory with no recorded send');
  assert.equal(say('config.change', { keys: ['ledger.enabled'] }), 'Changed settings: ledger.enabled');
});

test('the public demo answers the three ledger routes in the real shapes, with a chain that follows the server\'s rule', async () => {
  const demo = pub('demo-api.js');
  const sandbox = {
    location: { hostname: 'mysovereign.ai', href: 'https://mysovereign.ai/command-center' },
    addEventListener() {},
    document: {},
    fetch: async () => { throw new Error('a ledger call escaped the demo'); },
    Response, ReadableStream, TextEncoder, URL, crypto: crypto.webcrypto, setTimeout, console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(demo, sandbox, { filename: 'public/demo-api.js' });
  const get = async (pathname) => (await sandbox.fetch(pathname)).json();

  const listing = await get('/api/ledger?limit=10');
  assert.deepEqual(Object.keys(listing), ['enabled', 'head', 'entries']);
  assert.equal(listing.enabled, true);
  assert.ok(listing.entries.length >= 5 && listing.entries.length <= 10, 'a short chain');
  assert.equal(listing.entries[0].seq, listing.head.seq, 'newest first');
  assert.equal(listing.entries[0].hash, listing.head.hash);
  let prev = ZERO_HASH;
  for (const entry of [...listing.entries].reverse()) {
    assert.deepEqual(Object.keys(entry), ['seq', 'at', 'kind', 'data', 'prev_hash', 'hash']);
    assert.equal(entry.prev_hash, prev);
    assert.equal(entry.hash, entryHash({ ...entry, data: canonicalJson(entry.data) }), `demo entry ${entry.seq} must hash by the server's rule`);
    prev = entry.hash;
  }
  assert.ok(listing.entries.some((entry) => entry.kind === 'remote.send'));
  assert.deepEqual(await get('/api/ledger/verify'), { ok: true, entries: listing.head.seq, head: listing.head });
  assert.deepEqual((await get('/api/ledger?kind=memory.strike')).entries.map((entry) => entry.kind), ['memory.strike']);

  const trail = await get('/api/memories/m-4/trail');
  assert.equal(trail.sentTo.length, 1);
  assert.deepEqual(Object.keys(trail.sentTo[0]), ['host', 'times', 'firstAt', 'lastAt']);
  assert.equal(trail.sentTo[0].times, 2);
  assert.deepEqual(await get('/api/memories/m-1/trail'), { sentTo: [] }, 'a memory that never left keeps the plain strike dialog');
  assert.deepEqual((await get('/api/config')).ledger, { enabled: true });
});
