// Which memory notes a remote provider is sent (ADR-31). A model on this
// machine reads every current note. A remote one reads only the notes that
// share a word with the message, unless the person chose otherwise — and the
// declaration says how many stayed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { DEFAULT_CONFIG, mergeConfigUpdate, normalizeConfig } from '../src/config.js';
import { selectMemories } from '../src/chat.js';
import { autoExtractMemories } from '../src/memory-extract.js';
import { openDb } from '../src/db.js';

const root = path.resolve(import.meta.dirname, '..');
const pub = (file) => fs.readFileSync(path.join(root, 'public', file), 'utf8');

const NOTES = [
  'Rents a studio on Tanner Row; the lease renews each March.',
  'Prefers short replies with no preamble.',
  'Sister Dana lives in Leeds.',
  'Pays invoices on the last Friday of the month.',
  "Is allergic to penicillin.",
];
const memories = NOTES.map((content, index) => ({ id: `m${index + 1}`, content, created_at: `2026-0${index + 1}-10T09:00:00.000Z` }));
const ids = (selected) => selected.map((memory) => memory.id);

test('relevantOnly keeps a note only when it shares a real word with the message', () => {
  // Without the rule a small store goes whole.
  assert.deepEqual(ids(selectMemories(memories, 'When does the lease renew?')), ['m1', 'm2', 'm3', 'm4', 'm5']);

  const only = (query) => ids(selectMemories(memories, query, { relevantOnly: true }));
  assert.deepEqual(only('When does the lease renew?'), ['m1'], 'renew matches renews; "the" and "does" match nothing');
  assert.deepEqual(only("What is Dana's address?"), ['m3'], 'a possessive is the same word');
  assert.deepEqual(only('Which invoice is due, and is the STUDIO lease paid?'), ['m1', 'm4'], 'plural and case aside, oldest first');
  // Common words tie a message to nothing: "is", "the", "with", "you", "what", "know", "about".
  assert.deepEqual(only('What do you know about me, and what is the plan with this?'), []);
  // A part of a word is not the word: "rent" is not "rents"' stem here, "pen" is not "penicillin".
  assert.deepEqual(only('pen'), []);
  assert.deepEqual(only(''), []);
  // The budget still applies to what is eligible.
  const long = [{ id: 'a', content: `lease ${'x'.repeat(400)}`, created_at: '2026-01-01T00:00:00.000Z' }, ...memories];
  const cut = selectMemories(long, 'lease', { relevantOnly: true, maxChars: 80 });
  assert.ok(cut.length >= 1 && cut.every((memory) => /lease/.test(memory.content)));
  assert.ok(cut.reduce((sum, memory) => sum + memory.content.length + 16, 0) <= 80);
});

test('privacy.remoteMemory: relevant by default, three values, anything else refused', () => {
  assert.equal(DEFAULT_CONFIG.privacy.remoteMemory, 'relevant');
  // A config written before the setting existed.
  const before = structuredClone(DEFAULT_CONFIG);
  delete before.privacy.remoteMemory;
  assert.equal(normalizeConfig(before).privacy.remoteMemory, 'relevant');
  const update = (remoteMemory) => mergeConfigUpdate(structuredClone(DEFAULT_CONFIG), { privacy: { remoteMemory } }).privacy;
  for (const mode of ['relevant', 'all', 'none']) assert.equal(update(mode).remoteMemory, mode);
  assert.equal(update('none').outgoingPreview, 'ask', 'the other privacy settings are untouched');
  assert.throws(() => update('some'), /privacy\.remoteMemory must be one of: relevant, all, none/);
});

async function startApp(t, config) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-remote-memory-'));
  fs.writeFileSync(path.join(home, 'sovereign.config.json'), JSON.stringify(config));
  const app = createApp(home, { env: {}, hardware: { detectGpu: async () => null } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    app.store.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  for (const note of NOTES) app.store.addMemory(note);
  return {
    app,
    async preview(message) {
      const res = await fetch(`${base}/api/chat/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }) });
      assert.equal(res.status, 200);
      return res.json();
    },
  };
}

const remote = (privacy) => ({
  providers: { ollama: { enabled: false }, openai: { enabled: true, baseUrl: 'https://remote-memory-mock.example', apiKey: 'sk-test-remote-memory-0123456789' } },
  defaults: { provider: 'openai', model: 'mock-model' },
  embeddings: { model: '' },
  memory: { autoExtract: false },
  ...(privacy ? { privacy } : {}),
});

test('a remote send carries only the notes that bear on the message, and the declaration counts the rest', async (t) => {
  const { preview } = await startApp(t, remote());
  const lease = await preview('When does the lease renew?');
  assert.deepEqual(lease.parts.memories.map((memory) => memory.content), [NOTES[0]]);
  assert.deepEqual(lease.memoryPolicy, { mode: 'relevant', held: 4 });
  // The declaration is the request: what is not listed is not in the system prompt either.
  assert.ok(lease.parts.system.includes('Tanner Row'));
  for (const kept of ['Dana', 'penicillin', 'no preamble', 'last Friday']) {
    assert.ok(!lease.parts.system.includes(kept), `"${kept}" stayed on the machine`);
  }

  const nothing = await preview('Good morning!');
  assert.deepEqual(nothing.parts.memories, []);
  assert.deepEqual(nothing.memoryPolicy, { mode: 'relevant', held: 5 });
  assert.ok(!nothing.parts.system.includes('long-term notes'), 'no empty notes block is sent');
});

test('"all" sends every current note that fits; "none" sends no note at all', async (t) => {
  const all = await startApp(t, remote({ remoteMemory: 'all' }));
  const everything = await all.preview('Good morning!');
  assert.equal(everything.parts.memories.length, 5);
  assert.deepEqual(everything.memoryPolicy, { mode: 'all', held: 0 });

  const none = await startApp(t, remote({ remoteMemory: 'none' }));
  const held = await none.preview('When does the lease renew?');
  assert.deepEqual(held.parts.memories, []);
  assert.deepEqual(held.memoryPolicy, { mode: 'none', held: 5 });
  assert.ok(!held.parts.system.includes('Tanner Row'));
});

test('a model on this machine reads every current note whatever the setting says', async (t) => {
  const { preview } = await startApp(t, {
    providers: { ollama: { enabled: true, baseUrl: 'http://127.0.0.1:9' } },
    defaults: { provider: 'ollama', model: 'llama3' },
    embeddings: { model: '' },
    memory: { autoExtract: false },
    privacy: { remoteMemory: 'none' },
  });
  const local = await preview('Good morning!');
  assert.equal(local.provider.local, true);
  assert.equal(local.parts.memories.length, 5);
  assert.equal(local.memoryPolicy, null, 'nothing leaves, so there is nothing to hold back');
});

test('the setting is in Settings, saved with the rest, and the dialog says how many notes stay', () => {
  const html = pub('app.html');
  const js = pub('app.js');
  assert.match(html, /<select id="cfg-remote-memory">\s*<option value="relevant">[^<]+<\/option>\s*<option value="all">[^<]+<\/option>\s*<option value="none">None<\/option>/);
  assert.ok(html.includes('That is word matching, not understanding'), 'the limit is said where the choice is made');
  assert.ok(js.includes("remoteMemory: $('#cfg-remote-memory').value"));
  assert.ok(js.includes("$('#cfg-remote-memory').value = state.config.privacy?.remoteMemory || 'relevant'"));
  assert.ok(js.includes('renderOutgoingParts(manifest.parts || {}, manifest.memoryPolicy)'));
  assert.ok(pub('demo-api.js').includes("remoteMemory: 'relevant'"));
});

// ---- the memory writer follows the same setting ----

// A remote OpenAI-compatible engine, stubbed at fetch: it records what it was
// sent and answers with the lines it is given, one per request.
function stubRemoteWriter(t, answers) {
  const requests = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (!url.startsWith('https://remote-memory-mock.example/')) return original(input, init);
    const body = JSON.parse(init.body);
    requests.push(body.messages.map((message) => message.content).join('\n'));
    const text = answers[Math.min(requests.length - 1, answers.length - 1)];
    const stream = `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  t.after(() => { globalThis.fetch = original; });
  return requests;
}

function writerStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-remote-writer-'));
  const store = openDb(dir);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (const note of NOTES) store.addMemory(note);
  return store;
}

const writerConfig = (privacy) => normalizeConfig(mergeConfigUpdate(structuredClone(DEFAULT_CONFIG), { ...remote(privacy), memory: { autoExtract: true, extractLocalOnly: false } }));
const learnRemotely = (store, config) => autoExtractMemories({
  store, config, userMessage: 'The lease on the studio now renews each April, not March.', assistantReply: 'Noted.', conversationId: null,
});

test('a remote memory writer is shown only the notes that bear on the exchange', async (t) => {
  const requests = stubRemoteWriter(t, ['- The lease on the studio of the user renews each April. (importance 6)', '1: add']);
  await learnRemotely(writerStore(t), writerConfig());
  assert.ok(requests.length >= 1);
  assert.ok(requests[0].includes('Tanner Row'), 'the note about the lease is quoted');
  for (const request of requests) {
    for (const kept of ['Dana', 'penicillin', 'no preamble', 'last Friday']) {
      assert.ok(!request.includes(kept), `"${kept}" stayed on the machine`);
    }
  }
});

test('with remote notes set to none, a remote memory writer is shown no note and is not asked to compare', async (t) => {
  const requests = stubRemoteWriter(t, ['- The lease on the studio of the user renews each April. (importance 6)', '1: replace 1']);
  const store = writerStore(t);
  await learnRemotely(store, writerConfig({ remoteMemory: 'none' }));
  assert.equal(requests.length, 1, 'one request: the comparison would have quoted a note');
  for (const note of NOTES) assert.ok(!requests[0].includes(note), 'no note is in the request');
  assert.match(requests[0], /Already known:\n\(none\)/);
  // The new fact is kept and the old note stays current beside it.
  const current = store.listActiveMemories().map((memory) => memory.content);
  assert.ok(current.includes(NOTES[0]));
  assert.ok(current.some((content) => /renews each April/.test(content)));
});

test('with remote notes set to all, a remote memory writer is shown every current note, as before', async (t) => {
  const requests = stubRemoteWriter(t, ['NONE']);
  await learnRemotely(writerStore(t), writerConfig({ remoteMemory: 'all' }));
  for (const note of NOTES) assert.ok(requests[0].includes(note));
});
