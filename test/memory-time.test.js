// Memory that keeps time (ADR-28). A fact that is no longer true must stop
// reaching the model without being erased from the owner's record, and no
// model's doubtful answer may retire a memory. These tests pin the promises:
// what is dropped, what is superseded, what is refused, what the prompt
// carries, and that nothing an older workspace or archive holds is disturbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { ImportValidationError, openDb } from '../src/db.js';
import { assembleChatRequest, selectMemories } from '../src/chat.js';
import { autoExtractMemories, distillConversationMemories } from '../src/memory-extract.js';
import { buildPortfolio } from '../src/portfolio.js';
import { DEFAULT_CONFIG, mergeConfigUpdate, normalizeConfig, saveConfig } from '../src/config.js';
import { createApp } from '../src/server.js';
import { openai } from '../src/providers/openai.js';
import { anthropic } from '../src/providers/anthropic.js';

const repo = path.resolve(import.meta.dirname, '..');
const pub = (file) => fs.readFileSync(path.join(repo, 'public', file), 'utf8');

function tempStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-memory-time-'));
  const store = openDb(dir);
  t.after(() => {
    try { store.close(); } catch { /* already closed by the test */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

/**
 * A local stand-in for the engine. `replies` are the texts it answers with,
 * in order (the last one repeats); every request body is recorded so a test
 * can count model calls and read exactly what was sent.
 */
async function mockEngine(t, kind, replies) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const text = replies[Math.min(requests.length, replies.length - 1)];
      requests.push({ url: req.url, body });
      if (kind === 'ollama') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end(`${JSON.stringify({ message: { content: text }, done: false })}\n${JSON.stringify({ done: true, done_reason: 'stop' })}\n`);
      } else if (kind === 'anthropic') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text } })}\n\n` +
            `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })}\n\n`
        );
      } else {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function configFor(kind, baseUrl, memory = {}) {
  const provider = kind === 'anthropic' ? { enabled: true, baseUrl, apiKey: 'sk-ant-test' } : { enabled: true, baseUrl };
  return {
    defaults: { provider: kind, model: 'mock-model' },
    providers: { [kind]: provider },
    limits: { historyChars: 24000 },
    memory,
  };
}

// Rows with chosen dates and origins, through the same door an archive uses.
function seed(store, rows) {
  store.importAll({
    memories: rows.map((row) => ({ origin: 'extracted', ...row })),
  });
}

const learn = (store, config, userMessage = 'Something about me.') =>
  autoExtractMemories({ store, config, userMessage, assistantReply: 'Noted.', conversationId: null });

const RENT_OLD = "The user's studio rent is 1200 euros a month.";
const RENT_NEW = "The user's studio rent is 1400 euros a month.";

// ---- write path: dedupe ----

test('a fact already held is dropped by Node, with no second model call', async (t) => {
  const store = tempStore(t);
  store.addMemory('The user prefers concise answers with the trade-offs first.');
  const engine = await mockEngine(t, 'openai', [
    '- The user prefers concise answers with the trade-offs first. (importance 6)\n' +
      '- User prefers concise answers with trade-offs first (importance 6)',
  ]);

  await learn(store, configFor('openai', engine.baseUrl));

  assert.equal(engine.requests.length, 1, 'the extraction call is the only call: duplicates never reach a reconcile call');
  assert.deepEqual(store.listMemories().map((m) => m.content), ['The user prefers concise answers with the trade-offs first.']);
});

test('two proposals that say the same thing are stored once', async (t) => {
  const store = tempStore(t);
  const engine = await mockEngine(t, 'openai', [
    '- The user keeps bees on the allotment. (importance 5)\n- The user keeps bees on the allotment (importance 5)',
  ]);
  await learn(store, configFor('openai', engine.baseUrl));
  assert.equal(engine.requests.length, 1);
  assert.deepEqual(store.listMemories().map((m) => m.content), ['The user keeps bees on the allotment.']);
});

test('a changed value is never mistaken for a duplicate, however alike the sentences are', async (t) => {
  const store = tempStore(t);
  const before = 'The favourite programming language of the user for backend services at work is Rust.';
  const after = 'The favourite programming language of the user for backend services at work is Zig.';
  seed(store, [
    { id: 'lang', content: before, created_at: '2026-02-01T10:00:00.000Z' },
    { id: 'os', content: 'The user develops on Windows 10 with WSL Ubuntu for testing every release.', created_at: '2026-02-02T10:00:00.000Z' },
  ]);
  const engine = await mockEngine(t, 'openai', [
    `- ${after} (importance 6)\n- The user develops on Windows 11 with WSL Ubuntu for testing every release. (importance 6)`,
    '1: replace 1\n2: replace 1',
  ]);

  await learn(store, configFor('openai', engine.baseUrl));

  assert.equal(engine.requests.length, 2, 'both candidates went to the reconcile call instead of being discarded');
  const active = store.listActiveMemories().map((m) => m.content);
  assert.ok(active.includes(after));
  assert.ok(active.includes('The user develops on Windows 11 with WSL Ubuntu for testing every release.'), 'a number that differs by one digit is a different fact');
  assert.equal(active.length, 2);
  assert.equal(store.listMemories().filter((m) => m.valid_to !== null).length, 2);
});

// ---- write path: reconcile ----

test('a contradicting fact supersedes the old one, which stays on record and stops reaching the prompt', async (t) => {
  const store = tempStore(t);
  seed(store, [
    { id: 'rent-old', content: RENT_OLD, created_at: '2026-03-12T09:00:00.000Z' },
    { id: 'tea', content: 'The user drinks green tea in the morning.', created_at: '2026-04-01T09:00:00.000Z' },
  ]);
  const engine = await mockEngine(t, 'openai', [`- ${RENT_NEW} (importance 7)`, '1: replace 1']);
  const config = configFor('openai', engine.baseUrl);

  await learn(store, config, 'My rent went up to 1400.');

  assert.equal(engine.requests.length, 2, 'one extraction call, one reconcile call for the whole batch');
  const reconcile = engine.requests[1].body.messages.at(-1).content;
  assert.match(reconcile, /New fact 1: The user's studio rent is 1400 euros a month\./);
  assert.match(reconcile, /Existing memories for new fact 1:\n1\. The user's studio rent is 1200 euros a month\./);
  assert.doesNotMatch(reconcile, /green tea/, 'only memories that overlap the new fact are shown to the model');

  const old = store.getMemory('rent-old');
  const fresh = store.listMemories().find((m) => m.content === RENT_NEW);
  assert.ok(old, 'the replaced memory is kept');
  assert.ok(old.valid_to, 'and dated as no longer current');
  assert.equal(old.superseded_by, fresh.id);
  assert.equal(fresh.valid_to, null);
  assert.equal(fresh.importance, 7);
  assert.equal(fresh.origin, 'extracted');
  assert.deepEqual(store.listActiveMemories().map((m) => m.id), ['tea', fresh.id]);

  const persona = store.createPersona({ name: 'Reader', system_prompt: 'Be exact.', use_memory: true, use_knowledge: false });
  const request = await assembleChatRequest({ store, config, personaId: persona.id, message: 'What is my rent?' });
  assert.match(request.outgoing.system, /1400 euros/);
  assert.doesNotMatch(request.outgoing.system, /1200 euros/, 'the stale value must not sit in context beside the current one');
  assert.ok(!request.memories.some((m) => m.id === 'rent-old'));
});

test('an answer the code cannot read adds the fact and supersedes nothing', async (t) => {
  const doubtful = [
    'I think the second one is probably outdated, but it is hard to say.',
    '1: delete 1',
    '1: replace',
    '1: replace 7',
    '1: replace 0',
    '2: replace 1',
    '1: replace 1\n1: none',
    "1: The user's studio rent is 1200 euros a month.",
    '<new fact number>: replace 1',
    '',
  ];
  for (const answer of doubtful) {
    const store = tempStore(t);
    seed(store, [{ id: 'rent-old', content: RENT_OLD, created_at: '2026-03-12T09:00:00.000Z' }]);
    const engine = await mockEngine(t, 'openai', [`- ${RENT_NEW} (importance 7)`, answer]);

    await learn(store, configFor('openai', engine.baseUrl));

    assert.equal(engine.requests.length, 2);
    assert.deepEqual(
      store.listActiveMemories().map((m) => m.content),
      [RENT_OLD, RENT_NEW],
      `"${answer}" must mean add: doubt never destroys`
    );
    assert.equal(store.getMemory('rent-old').superseded_by, null);
  }
});

test('"none" from the reconcile call stores nothing', async (t) => {
  const store = tempStore(t);
  seed(store, [{ id: 'rent-old', content: RENT_OLD, created_at: '2026-03-12T09:00:00.000Z' }]);
  const engine = await mockEngine(t, 'openai', ['- The studio rent of the user comes to 1200 euros each month. (importance 5)', '1: none']);
  await learn(store, configFor('openai', engine.baseUrl));
  assert.equal(engine.requests.length, 2);
  assert.deepEqual(store.listMemories().map((m) => m.id), ['rent-old']);
});

test('a machine-written fact never replaces what the person typed, nor a note older than provenance', async (t) => {
  for (const origin of ['manual', null]) {
    const store = tempStore(t);
    seed(store, [{ id: 'rent-old', content: RENT_OLD, created_at: '2026-03-12T09:00:00.000Z', origin }]);
    const engine = await mockEngine(t, 'openai', [`- ${RENT_NEW} (importance 9)`, '1: replace 1']);

    await learn(store, configFor('openai', engine.baseUrl));

    const kept = store.getMemory('rent-old');
    assert.equal(kept.valid_to, null, `a ${origin ?? 'pre-provenance'} memory stays current`);
    assert.equal(kept.superseded_by, null);
    assert.deepEqual(store.listActiveMemories().map((m) => m.content), [RENT_OLD, RENT_NEW], 'the new fact is added beside it');
  }
});

test('with keepSuperseded off, a replaced memory is deleted instead of kept', async (t) => {
  const store = tempStore(t);
  seed(store, [{ id: 'rent-old', content: RENT_OLD, created_at: '2026-03-12T09:00:00.000Z' }]);
  const engine = await mockEngine(t, 'openai', [`- ${RENT_NEW} (importance 7)`, '1: replace 1']);

  await learn(store, configFor('openai', engine.baseUrl, { keepSuperseded: false }));

  assert.equal(store.getMemory('rent-old'), null);
  assert.deepEqual(store.listMemories().map((m) => m.content), [RENT_NEW]);
  assert.equal(store.memoryOriginCounts().superseded, 0);
});

test('distillation keeps its contract and never lets an older conversation retire a newer memory', async (t) => {
  const store = tempStore(t);
  seed(store, [{ id: 'rent-now', content: RENT_NEW, created_at: '2026-11-02T09:00:00.000Z' }]);
  const stale = store.importConversation({
    title: 'Flat hunting', external_id: 'ext-old', source_platform: 'chatgpt',
    created_at: '2024-01-10T00:00:00.000Z', updated_at: '2024-01-10T00:00:00.000Z',
  });
  store.importMessage({ conversation_id: stale.id, role: 'user', content: 'My studio costs 1200 a month and I keep a cat called Miso.' });
  const engine = await mockEngine(t, 'openai', [
    `- ${RENT_OLD} (importance 7)\n- The user has a cat called Miso. (importance 5)`,
    '1: replace 1',
  ]);
  const config = configFor('openai', engine.baseUrl);

  const added = await distillConversationMemories({ store, config, conversation: stale, messages: store.listMessages(stale.id) });

  assert.deepEqual(added, ['The user has a cat called Miso.'], 'the return value is the facts actually added');
  assert.equal(store.getMemory('rent-now').valid_to, null, 'what was said in 2024 cannot outdate what was recorded in 2026');
  assert.ok(!store.listMemories().some((m) => m.content === RENT_OLD), 'and the older value is not stored as if it were news');
  const cat = store.listMemories().find((m) => m.content === 'The user has a cat called Miso.');
  assert.equal(cat.origin, 'distilled');
  assert.equal(cat.source_conversation_id, stale.id);

  // A later conversation may retire what an earlier one taught.
  const later = store.importConversation({
    title: 'New pet', external_id: 'ext-new', source_platform: 'chatgpt',
    created_at: '2025-06-01T00:00:00.000Z', updated_at: '2025-06-01T00:00:00.000Z',
  });
  store.importMessage({ conversation_id: later.id, role: 'user', content: 'Miso went to my sister; I now have a cat called Nori.' });
  const second = await mockEngine(t, 'openai', ['- The user has a cat called Nori. (importance 5)', '1: replace 1']);
  const addedLater = await distillConversationMemories({
    store, config: configFor('openai', second.baseUrl), conversation: later, messages: store.listMessages(later.id),
  });
  assert.deepEqual(addedLater, ['The user has a cat called Nori.']);
  assert.ok(store.getMemory(cat.id).valid_to, 'the 2024 fact is superseded by the 2025 one');
});

// ---- write path: structured output, fallback, importance ----

test('Ollama is handed a JSON schema; its answer is validated and stored with importance', async (t) => {
  const store = tempStore(t);
  seed(store, [{ id: 'rent-old', content: RENT_OLD, created_at: '2026-03-12T09:00:00.000Z' }]);
  const engine = await mockEngine(t, 'ollama', [
    JSON.stringify({ facts: [
      { fact: RENT_NEW, importance: 42 },
      { fact: 'short', importance: 9 },
      { fact: 'Studio Rent', importance: 8 },
      { fact: 'The user is training for the Lisbon half marathon.', importance: 'high' },
    ] }),
    JSON.stringify({ decisions: [{ fact: 1, action: 'replace', target: 1 }] }),
  ]);

  await learn(store, configFor('ollama', engine.baseUrl));

  assert.equal(engine.requests.length, 2);
  const [extraction, reconcile] = engine.requests.map((r) => r.body);
  assert.equal(extraction.format.type, 'object');
  assert.deepEqual(extraction.format.properties.facts.items.required, ['fact', 'importance']);
  assert.equal(extraction.format.properties.facts.items.properties.importance.type, 'integer');
  assert.deepEqual(reconcile.format.properties.decisions.items.properties.action.enum, ['add', 'none', 'replace']);
  assert.match(extraction.messages[0].content, /Answer with JSON only/);

  const fresh = store.listMemories().find((m) => m.content === RENT_NEW);
  assert.equal(fresh.importance, 10, 'importance is clamped to 1-10');
  assert.equal(store.getMemory('rent-old').superseded_by, fresh.id, 'the JSON verdict is honoured');
  const unrated = store.listMemories().find((m) => m.content === 'The user is training for the Lisbon half marathon.');
  assert.equal(unrated.importance, null, 'a rating that is not a number is stored as unrated, not guessed');
  assert.ok(!store.listMemories().some((m) => m.content === 'short'), 'length is checked in Node whatever the schema allowed');
  assert.ok(!store.listMemories().some((m) => m.content === 'Studio Rent'), 'a label is not a fact: fewer than three words is not stored');
});

test('providers other than Ollama are sent nothing new', async (t) => {
  for (const kind of ['openai', 'anthropic']) {
    const store = tempStore(t);
    seed(store, [{ id: 'rent-old', content: RENT_OLD, created_at: '2026-03-12T09:00:00.000Z' }]);
    const engine = await mockEngine(t, kind, [`- ${RENT_NEW} (importance 7)`, '1: replace 1']);

    await learn(store, configFor(kind, engine.baseUrl));

    assert.equal(engine.requests.length, 2);
    const expected = kind === 'openai'
      ? ['max_tokens', 'messages', 'model', 'stream', 'stream_options', 'temperature']
      : ['max_tokens', 'messages', 'model', 'stream', 'system'];
    for (const { body } of engine.requests) assert.deepEqual(Object.keys(body).sort(), expected, `${kind} request fields`);
    // Memory is written at temperature 0 where the provider takes one; Anthropic is left at its default.
    if (kind === 'openai') assert.ok(engine.requests.every(({ body }) => body.temperature === 0));
    assert.ok(store.getMemory('rent-old').valid_to, `the line protocol works on ${kind}`);
  }

  // Even a caller that passes a schema: these providers accept it and send nothing.
  const direct = await mockEngine(t, 'openai', ['ok']);
  for await (const _part of openai.chatStream({ cfg: { enabled: true, baseUrl: direct.baseUrl }, model: 'm', messages: [{ role: 'user', content: 'hi' }], format: { type: 'object' } })) { /* drain */ }
  assert.ok(!('format' in direct.requests[0].body) && !('response_format' in direct.requests[0].body));
  const claude = await mockEngine(t, 'anthropic', ['ok']);
  for await (const _part of anthropic.chatStream({ cfg: { enabled: true, baseUrl: claude.baseUrl, apiKey: 'k' }, model: 'm', messages: [{ role: 'user', content: 'hi' }], format: { type: 'object' } })) { /* drain */ }
  assert.deepEqual(Object.keys(claude.requests[0].body).sort(), ['max_tokens', 'messages', 'model', 'stream']);
});

test('when the JSON is missing or malformed, the "- fact" lines are read instead', async (t) => {
  const replies = [
    '- The user plays the cello in a community orchestra. (importance 8)',
    '{"facts": [{"fact": 12, "importance": 5}]}\n- The user plays the cello in a community orchestra. (importance 8)',
    'Here you go:\n* The user plays the cello in a community orchestra. (Importance: 8/10)',
    '- The user plays the cello in a community orchestra. - (importance: 8)',
  ];
  for (const reply of replies) {
    const store = tempStore(t);
    const engine = await mockEngine(t, 'ollama', [reply]);
    await learn(store, configFor('ollama', engine.baseUrl));
    const [memory] = store.listMemories();
    assert.equal(memory?.content, 'The user plays the cello in a community orchestra.', `fallback failed for: ${reply.slice(0, 40)}`);
    assert.equal(memory.importance, 8, 'the trailing "(importance N)" is parsed and stripped');
  }
});

test('facts rated below minImportance are not stored; unrated facts are stored as unrated', async (t) => {
  const reply =
    '- The user had toast for breakfast today. (importance 1)\n' +
    '- The user sometimes hums while working at home. (importance 2)\n' +
    '- The user is allergic to penicillin. (importance 10)\n' +
    '- The user works from a studio in Porto.';

  const store = tempStore(t);
  const engine = await mockEngine(t, 'openai', [reply]);
  await learn(store, configFor('openai', engine.baseUrl));
  assert.deepEqual(
    store.listMemories().map((m) => [m.content, m.importance]),
    [['The user is allergic to penicillin.', 10], ['The user works from a studio in Porto.', null]],
    'the default threshold is 3'
  );

  const strict = tempStore(t);
  const second = await mockEngine(t, 'openai', ['- The user is learning Portuguese on weekday evenings. (importance 7)\n- The user is allergic to penicillin. (importance 10)']);
  await learn(strict, configFor('openai', second.baseUrl, { minImportance: 8 }));
  assert.deepEqual(strict.listMemories().map((m) => m.content), ['The user is allergic to penicillin.']);
});

test('the caps hold, and a fact that opens with a pronoun is not stored', async (t) => {
  const store = tempStore(t);
  const engine = await mockEngine(t, 'openai', [
    '- He is interested in model trains. (importance 5)\n' +
      '- The nephew of the user is interested in model trains. (importance 5)\n' +
      '- The user cycles to the workshop every Tuesday. (importance 4)\n' +
      '- The user keeps a sourdough starter named Clint. (importance 4)\n' +
      '- The user collects fountain pens from the 1950s. (importance 4)',
  ]);
  await learn(store, configFor('openai', engine.baseUrl));
  const stored = store.listMemories().map((m) => m.content);
  assert.equal(stored.length, 3, 'at most 3 per exchange');
  assert.ok(!stored.some((fact) => fact.startsWith('He ')), 'a fact that cannot stand alone is dropped');
  assert.equal(stored[0], 'The nephew of the user is interested in model trains.');

  const system = engine.requests[0].body.messages[0].content;
  assert.match(system, /at most 3 NEW durable facts/);
  assert.match(system, /Record only what the USER said about themselves/);
  assert.match(system, /Keep the specifics the user gave/);
  assert.match(system, /Do not guess, infer, or generalise/);
  assert.match(system, /9-10 for health, safety, or identity/);
  assert.match(system, /Each fact must stand alone/);
  assert.match(system, /1-2 for a passing detail/);
});

// ---- the store ----

test('supersede refuses anything ambiguous; restore brings a memory back', (t) => {
  const store = tempStore(t);
  const a = store.addMemory('The user lives in Berlin.');
  const b = store.addMemory('The user lives in Lisbon.', { origin: 'extracted', importance: 8 });
  assert.equal(b.importance, 8);
  assert.throws(() => store.addMemory('Rated out of range', { importance: 11 }), /integer from 1 to 10/);
  assert.throws(() => store.supersedeMemory(a.id, a.id), /cannot supersede itself/);
  assert.throws(() => store.supersedeMemory('missing', b.id), /does not exist/);
  assert.throws(() => store.supersedeMemory(a.id, 'missing'), /does not exist/);

  const retired = store.supersedeMemory(a.id, b.id);
  assert.ok(retired.valid_to);
  assert.equal(retired.superseded_by, b.id);
  assert.throws(() => store.supersedeMemory(a.id, b.id), /already superseded/);
  assert.throws(() => store.supersedeMemory(b.id, a.id), /itself superseded/, 'no cycle can be written');
  assert.deepEqual(store.listActiveMemories().map((m) => m.id), [b.id]);
  assert.equal(store.listMemories().length, 2, 'listMemories keeps returning everything');
  assert.equal(store.getCounts().memories, 1, 'the count is of what it knows now');
  assert.deepEqual(store.memoryOriginCounts(), { manual: 0, extracted: 1, distilled: 0, tool: 0, untracked: 0, total: 1, superseded: 1 });

  const restored = store.restoreMemory(a.id);
  assert.equal(restored.valid_to, null);
  assert.equal(restored.superseded_by, null);
  assert.deepEqual(store.listActiveMemories().map((m) => m.id), [a.id, b.id]);
  assert.equal(store.restoreMemory('missing'), null);
});

test('striking the newer note does not bring the older one back', (t) => {
  const store = tempStore(t);
  const a = store.addMemory('The user lives in Berlin.', { origin: 'extracted' });
  const b = store.addMemory('The user lives in Lisbon.', { origin: 'extracted' });
  store.supersedeMemory(a.id, b.id);

  store.deleteMemory(b.id);

  const left = store.getMemory(a.id);
  assert.ok(left.valid_to, 'the predecessor stays superseded');
  assert.equal(left.superseded_by, null, 'the pointer to the struck note is cleared');
  assert.deepEqual(store.listActiveMemories(), [], 'nothing is resurrected into the prompt');
  assert.equal(store.restoreMemory(a.id).valid_to, null, 'restoring it is an explicit act');
});

test('a workspace database from before these columns opens, and every memory in it is current', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-memory-old-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = new DatabaseSync(path.join(dir, 'sovereign.db'));
  old.exec(`CREATE TABLE memories (
    id TEXT PRIMARY KEY, content TEXT NOT NULL, created_at TEXT NOT NULL,
    origin TEXT, source_conversation_id TEXT, updated_at TEXT, author_provider TEXT, author_model TEXT
  )`);
  old.prepare("INSERT INTO memories (id, content, created_at, origin) VALUES ('m1', 'The user keeps bees.', '2026-01-05T00:00:00.000Z', 'manual')").run();
  old.close();

  const store = openDb(dir);
  try {
    const [memory] = store.listMemories();
    assert.deepEqual(
      { content: memory.content, origin: memory.origin, valid_to: memory.valid_to, superseded_by: memory.superseded_by, importance: memory.importance },
      { content: 'The user keeps bees.', origin: 'manual', valid_to: null, superseded_by: null, importance: null },
      'the row is untouched and reads as current and unrated'
    );
    assert.deepEqual(store.listActiveMemories().map((m) => m.id), ['m1']);
    assert.equal(selectMemories(store.listActiveMemories(), 'bees')[0].id, 'm1');
  } finally {
    store.close();
  }
});

// ---- export / import ----

test('the three columns round-trip through export and import; an older archive still imports', (t) => {
  const source = tempStore(t);
  const a = source.addMemory('The user lives in Berlin.', { origin: 'extracted', importance: 6 });
  const b = source.addMemory('The user lives in Lisbon.', { origin: 'extracted', importance: 8 });
  source.supersedeMemory(a.id, b.id);
  const exported = JSON.parse(JSON.stringify(source.exportAll()));
  for (const row of exported.memories) {
    for (const field of ['valid_to', 'superseded_by', 'importance']) assert.ok(field in row, `export carries ${field}`);
  }

  const target = tempStore(t);
  target.importAll(exported);
  assert.deepEqual(target.listMemories(), source.listMemories());
  assert.deepEqual(target.listActiveMemories().map((m) => m.id), [b.id]);

  // An archive written before the fields existed: current, unrated.
  target.importAll({ memories: [{ id: 'old-row', content: 'From an old backup', created_at: '2025-12-01T00:00:00.000Z' }] });
  const old = target.getMemory('old-row');
  assert.deepEqual([old.valid_to, old.superseded_by, old.importance], [null, null, null]);

  const row = { id: 'bad', content: 'Nice long content here', created_at: '2025-12-01T00:00:00.000Z' };
  for (const [extra, pattern] of [
    [{ importance: 11 }, /importance must be an integer from 1 to 10/],
    [{ importance: 0 }, /importance/],
    [{ importance: 'high' }, /importance/],
    [{ superseded_by: 'old-row' }, /superseded_by requires valid_to/],
    [{ superseded_by: 'bad', valid_to: '2026-01-01T00:00:00.000Z' }, /must not name the memory itself/],
    [{ valid_to: 7 }, /valid_to/],
  ]) {
    assert.throws(() => target.importAll({ memories: [{ ...row, ...extra }] }), (err) => err instanceof ImportValidationError && pattern.test(err.message));
  }
  assert.equal(target.getMemory('bad'), null, 'a refused row writes nothing');
});

// ---- read path ----

test('a small store is sent whole, oldest first, each note with its date', async (t) => {
  const store = tempStore(t);
  seed(store, [
    { id: 'c', content: 'The user moved to Lisbon.', created_at: '2026-06-30T22:15:00.000Z', importance: 9 },
    { id: 'a', content: 'The user lives in Berlin.', created_at: '2026-01-05T08:00:00.000Z' },
    { id: 'b', content: 'The user keeps bees on the allotment.', created_at: '2026-03-12T12:00:00.000Z' },
    { id: 'gone', content: 'The user lives in Hamburg.', created_at: '2025-11-01T00:00:00.000Z', valid_to: '2026-01-05T08:00:00.000Z', superseded_by: 'a' },
  ]);
  const persona = store.createPersona({ name: 'Reader', system_prompt: 'Be exact.', use_memory: true, use_knowledge: false });
  const request = await assembleChatRequest({ store, config: configFor('openai', 'http://127.0.0.1:9'), personaId: persona.id, message: 'Tell me about bees.' });

  assert.ok(
    request.outgoing.system.endsWith(
      'Relevant long-term notes the user asked you to remember. They are listed oldest first, each with the date it was recorded; ' +
        'a later note is newer and wins when two disagree:\n' +
        '- [2026-01-05] The user lives in Berlin.\n' +
        '- [2026-03-12] The user keeps bees on the allotment.\n' +
        '- [2026-06-30] The user moved to Lisbon.'
    ),
    request.outgoing.system
  );
  assert.deepEqual(request.memories.map((m) => [m.id, m.date]), [['a', '2026-01-05'], ['b', '2026-03-12'], ['c', '2026-06-30']], 'no ranking: the query matched only the middle note');
  assert.doesNotMatch(request.outgoing.system, /Hamburg/, 'a superseded note is never sent');
});

test('over the budget, notes are ranked by relevance, importance and recency — then read in time order', () => {
  const note = (id, content, extra = {}) => ({ id, content: content.padEnd(40, '.'), created_at: `2026-0${id[1]}-01T00:00:00.000Z`, valid_to: null, ...extra });
  const memories = [
    note('m1', 'Standing commitment: school run', { importance: 9 }),
    note('m2', 'The orchard has plum trees'),
    note('m3', 'Wears odd socks on Fridays'),
    note('m4', 'Likes rainy mornings'),
    note('m5', 'The orchard needs pruning'),
    note('m6', 'Recent trivia about biscuits', { importance: 2 }),
    note('m7', 'The orchard was sold', { valid_to: '2026-08-01T00:00:00.000Z', superseded_by: 'm5' }),
  ];
  // Each note costs 40 characters plus 16 for "- [date] " and the newline.
  const selected = selectMemories(memories, 'orchard', { maxChars: 3 * 56 });

  assert.deepEqual(selected.map((m) => m.id), ['m1', 'm2', 'm5'], 'two by query overlap, one by importance, in chronological order');
  assert.ok(!selected.some((m) => m.id === 'm7'), 'a superseded note is not eligible however well it matches');

  const byRecency = selectMemories(memories.filter((m) => m.id !== 'm1'), 'nothing matches', { maxChars: 2 * 56 });
  assert.deepEqual(byRecency.map((m) => m.id), ['m4', 'm5'], 'unrated counts as 5, so the newest note loses to them on its rating of 2; ties go to the most recent');

  const everything = selectMemories(memories, 'orchard', { maxChars: 6 * 56 });
  assert.deepEqual(everything.map((m) => m.id), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'], 'when all of it fits, all of it goes');

  const many = Array.from({ length: 60 }, (_, i) => ({ id: `n${i}`, content: `note ${i}`, created_at: '2026-01-01T00:00:00.000Z' }));
  assert.equal(selectMemories(many, 'note').length, 60, 'the item cap no longer stops a small store at 24 notes');
});

// ---- API, MCP, portfolio, config, UI ----

test('the API returns the new fields, restores a superseded memory, and refuses the rest', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-memory-api-'));
  fs.writeFileSync(path.join(dir, 'sovereign.config.json'), JSON.stringify({ providers: { ollama: { enabled: false } }, embeddings: { model: '' } }));
  const app = createApp(dir, { env: {}, hardware: { detectGpu: async () => null } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    app.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, route) => {
    const res = await fetch(base + route, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
    return { status: res.status, body: await res.json() };
  };

  const a = app.store.addMemory('The user lives in Berlin.', { origin: 'extracted', importance: 6 });
  const b = app.store.addMemory('The user lives in Lisbon.', { origin: 'extracted', importance: 8 });
  app.store.supersedeMemory(a.id, b.id);

  const list = await call('GET', '/api/memories');
  assert.equal(list.body.length, 2, 'nothing is hidden: superseded memories are listed too');
  const listed = list.body.find((m) => m.id === a.id);
  assert.ok(listed.valid_to);
  assert.equal(listed.superseded_by, b.id);
  assert.equal(listed.importance, 6);

  const mind = await call('GET', '/api/mind');
  assert.equal(mind.body.memories.total, 1, 'the Mind view counts what it knows now');
  assert.equal(mind.body.memories.superseded, 1, 'and reports what is kept superseded separately');
  assert.deepEqual(mind.body.memories.recent.map((m) => m.id), [b.id]);
  assert.equal((await call('GET', '/api/status')).body.counts.memories, 1);

  assert.equal((await call('POST', '/api/memories/missing/restore')).status, 404);
  const notSuperseded = await call('POST', `/api/memories/${b.id}/restore`);
  assert.equal(notSuperseded.status, 409);
  assert.match(notSuperseded.body.error, /only a superseded memory can be restored/);
  const restored = await call('POST', `/api/memories/${a.id}/restore`);
  assert.equal(restored.status, 200);
  assert.deepEqual([restored.body.id, restored.body.valid_to, restored.body.superseded_by], [a.id, null, null]);
  assert.equal((await call('GET', '/api/mind')).body.memories.total, 2);

  // The portfolio is what another tool should believe today.
  app.store.supersedeMemory(a.id, b.id);
  const { markdown, counts } = buildPortfolio(app.store, { name: 'Mia' }, '0.0.0');
  assert.match(markdown, /lives in Lisbon/);
  assert.doesNotMatch(markdown, /lives in Berlin/);
  assert.equal(counts.memories, 1);
});

test('the MCP memory tool lists current memories only, and says so', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-memory-mcp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = structuredClone(DEFAULT_CONFIG);
  config.providers.ollama.enabled = false;
  config.embeddings.model = '';
  saveConfig(root, config);
  const store = openDb(path.join(root, 'data'));
  const a = store.addMemory('The user lives in Berlin.', { origin: 'extracted' });
  const b = store.addMemory('The user lives in Lisbon.', { origin: 'extracted' });
  store.supersedeMemory(a.id, b.id);
  store.close();

  const responses = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', path.join(repo, 'bin', 'sovereign.js'), 'mcp'], {
      cwd: repo, env: { ...process.env, SOVEREIGN_HOME: root }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`MCP exited ${code}: ${stderr}`));
      resolve(new Map(stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)).map((r) => [r.id, r])));
    });
    child.stdin.end(
      [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_memories', arguments: {} } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      ].map((request) => JSON.stringify(request)).join('\n') + '\n'
    );
  });

  assert.equal(responses.get(1).result.content[0].text, '- The user lives in Lisbon.');
  const tool = responses.get(2).result.tools.find((entry) => entry.name === 'list_memories');
  assert.match(tool.description, /current/);
  assert.match(tool.description, /superseded.*not returned/);
});

test('the two config keys default, validate, and survive a config written before them', () => {
  assert.equal(DEFAULT_CONFIG.memory.minImportance, 3);
  assert.equal(DEFAULT_CONFIG.memory.keepSuperseded, true);
  const current = structuredClone(DEFAULT_CONFIG);
  const updated = mergeConfigUpdate(current, { memory: { minImportance: 5, keepSuperseded: false } });
  assert.equal(updated.memory.minImportance, 5);
  assert.equal(updated.memory.keepSuperseded, false);
  assert.equal(updated.memory.autoExtract, false, 'a partial update leaves the other memory keys alone');
  assert.throws(() => mergeConfigUpdate(current, { memory: { minImportance: 0 } }), /minImportance must be an integer from 1 to 10/);
  assert.throws(() => mergeConfigUpdate(current, { memory: { minImportance: 11 } }), /minImportance/);
  assert.throws(() => mergeConfigUpdate(current, { memory: { minImportance: '3' } }), /minImportance/);
  assert.throws(() => mergeConfigUpdate(current, { memory: { keepSuperseded: 'yes' } }), /keepSuperseded must be a boolean/);

  const older = structuredClone(DEFAULT_CONFIG);
  delete older.memory.minImportance;
  delete older.memory.keepSuperseded;
  const normalized = normalizeConfig(older);
  assert.equal(normalized.memory.minImportance, 3);
  assert.equal(normalized.memory.keepSuperseded, true);
});

test('the Memory view shows superseded notes, marked, with Restore and Strike; the demo answers the same calls', () => {
  const appJs = pub('app.js');
  const html = pub('app.html');
  const css = pub('style.css');
  const demo = pub('demo-api.js');
  assert.doesNotThrow(() => new vm.Script(appJs, { filename: 'public/app.js' }));
  assert.doesNotThrow(() => new vm.Script(demo, { filename: 'public/demo-api.js' }));

  assert.match(appJs, /'POST', `\/api\/memories\/\$\{encodeURIComponent\(id\)\}\/restore`/, 'Restore calls the restore route');
  assert.match(appJs, /Replaced on \$\{escapeHtml\(when\)\} by the note above/, 'a superseded note says what happened to it');
  assert.match(appJs, /class="btn small ghost restore-memory" type="button">Restore</);
  assert.match(appJs, /class="btn small ghost danger delete-memory" type="button">Strike</);
  assert.match(appJs, /Replaced notes are never sent to a model\./, 'the line above the list says so');
  assert.match(appJs, /for \(const memory of memories\) start\(memory\);/, 'every saved memory is rendered, whatever its pointers say');
  assert.match(appJs, /class="memory-importance"/, 'importance is shown when present');
  assert.match(appJs, /minImportance: Number\(\$\('#cfg-min-importance'\)\.value\)/);
  assert.match(appJs, /keepSuperseded: \$\('#cfg-keep-superseded'\)\.checked/);
  assert.match(appJs, /memory\.date \? `\[\$\{memory\.date\}\] ` : ''/, 'the outgoing preview shows each note with the date it is sent with');
  for (const id of ['memory-superseded-note', 'mind-superseded-note', 'cfg-min-importance', 'cfg-keep-superseded']) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  assert.doesNotMatch(html, /\son[a-z]+="/i, 'CSP forbids inline handlers');
  assert.match(css, /\.memory-card\.superseded \{/);

  // The public demo: same fields, one superseded pair, the restore route answered.
  assert.match(demo, /id: 'm-0'[^\n]*valid_to: ago\(31\), superseded_by: 'm-2', importance: 6/);
  assert.match(demo, /\\\/api\\\/memories\\\/\(\[\^\/\]\+\)\\\/restore\$/);
  assert.match(demo, /only a superseded memory can be restored' \}, 409/);
  assert.match(demo, /minImportance: 3, keepSuperseded: true/);
  assert.match(demo, /superseded: memories\.length - current\(\)\.length/);
  const fixtureRows = demo.slice(demo.indexOf('let memories = ['), demo.indexOf('let documents = [')).split('\n').filter((line) => line.includes("{ id: 'm-"));
  assert.ok(fixtureRows.length >= 9);
  for (const line of fixtureRows) {
    for (const field of ['valid_to:', 'superseded_by:', 'importance:']) assert.ok(line.includes(field), `fixture memory missing ${field} ${line.slice(0, 40)}`);
  }
});
