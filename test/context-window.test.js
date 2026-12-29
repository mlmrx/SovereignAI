// The context window asked of Ollama (limits.contextTokens → options.num_ctx)
// and the one visible sign that the engine read less than was sent
// (`contextCut` in the chat stream's done event). A mock engine on loopback
// stands in for Ollama throughout; nothing here reaches a real one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { contextCut, outgoingTotals } from '../src/chat.js';
import { DEFAULT_CONFIG, loadConfig, mergeConfigUpdate } from '../src/config.js';
import { distillConversationMemories } from '../src/memory-extract.js';
import { ollama } from '../src/providers/ollama.js';

const root = path.resolve(import.meta.dirname, '..');
const pub = (file) => fs.readFileSync(path.join(root, 'public', file), 'utf8');

// Records every chat request body and ends each stream with whatever final
// line the test set, so one engine can play "new", "old" and "truncating".
async function startMockEngine() {
  const engine = { chats: [], final: { prompt_eval_count: 12, eval_count: 3 } };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ models: [{ name: 'mock-model', digest: 'sha256:abc123' }] }));
      }
      if (req.url !== '/api/chat') {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: `mock engine has no ${req.url}` }));
      }
      engine.chats.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(
        JSON.stringify({ message: { content: '- The user keeps bees in the garden.' }, done: false }) + '\n' +
          JSON.stringify({ done: true, done_reason: 'stop', ...engine.final }) + '\n'
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  engine.baseUrl = `http://127.0.0.1:${server.address().port}`;
  engine.close = () => new Promise((resolve) => server.close(resolve));
  return engine;
}

async function startApp(engine, { limits, autoExtract = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-context-'));
  fs.writeFileSync(path.join(home, 'sovereign.config.json'), JSON.stringify({
    providers: { ollama: { enabled: true, baseUrl: engine.baseUrl } },
    defaults: { provider: 'ollama', model: 'mock-model' },
    embeddings: { model: '' },
    memory: { autoExtract },
    ...(limits ? { limits } : {}),
  }));
  const app = createApp(home, { env: {}, hardware: { detectGpu: async () => null } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = async (pathname, body) => {
    const res = await fetch(base + pathname, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, text: await res.text() };
  };
  return {
    app,
    post,
    // The done event of one chat turn, parsed out of the SSE body.
    async chat(body) {
      const { status, text } = await post('/api/chat', body);
      assert.equal(status, 200, text);
      const block = text.split('\n\n').find((part) => part.startsWith('event: done'));
      assert.ok(block, `no done event in: ${text.slice(0, 400)}`);
      return JSON.parse(block.split('\n').find((line) => line.startsWith('data:')).slice(5));
    },
    async close() {
      await new Promise((resolve) => app.server.close(resolve));
      app.store.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

async function until(condition, label) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('limits.contextTokens is 0 by default, and only 0 or a real window is accepted', () => {
  assert.equal(DEFAULT_CONFIG.limits.contextTokens, 0, 'the default leaves the window to the engine, as before this key existed');

  // A config file written before the key existed opens and behaves the same.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-context-old-'));
  try {
    fs.writeFileSync(path.join(home, 'sovereign.config.json'), JSON.stringify({ limits: { historyChars: 12000, ragChunks: 4, maxTokens: 2048 } }));
    assert.deepEqual(loadConfig(home, { env: {} }).limits, { historyChars: 12000, ragChunks: 4, maxTokens: 2048, contextTokens: 0 });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }

  const current = structuredClone(DEFAULT_CONFIG);
  for (const accepted of [0, 2048, 8192, 131072, 1048576]) {
    assert.equal(mergeConfigUpdate(current, { limits: { contextTokens: accepted } }).limits.contextTokens, accepted);
  }
  for (const refused of [1, 2047, -1, 1048577, 4096.5, '8192', null, true]) {
    assert.throws(
      () => mergeConfigUpdate(current, { limits: { contextTokens: refused } }),
      /limits\.contextTokens must be 0 \(let the engine decide\) or an integer from 2048 to 1048576/,
      `${JSON.stringify(refused)} must be refused with a message that says what is allowed`
    );
  }
  // Setting it leaves the other limits alone.
  assert.equal(mergeConfigUpdate(current, { limits: { contextTokens: 8192 } }).limits.historyChars, DEFAULT_CONFIG.limits.historyChars);
});

test('the Ollama provider sends num_ctx only when a window is configured', async () => {
  const engine = await startMockEngine();
  const call = async (extra) => {
    for await (const part of ollama.chatStream({ cfg: { baseUrl: engine.baseUrl }, model: 'mock-model', messages: [{ role: 'user', content: 'Hi' }], maxTokens: 64, ...extra })) void part;
    return engine.chats.at(-1).options;
  };
  try {
    assert.deepEqual(await call({}), { num_predict: 64 }, 'no key at all when the caller passes nothing');
    assert.deepEqual(await call({ contextTokens: 0 }), { num_predict: 64 }, '0 means the engine decides: nothing is sent, not num_ctx: 0');
    assert.deepEqual(await call({ contextTokens: undefined }), { num_predict: 64 });
    assert.deepEqual(await call({ contextTokens: 8192 }), { num_predict: 64, num_ctx: 8192 });
  } finally {
    await engine.close();
  }
});

test('a configured window reaches the engine on chat and on both memory-writing calls; unconfigured, on none', async () => {
  const engine = await startMockEngine();
  const configured = await startApp(engine, { limits: { contextTokens: 8192 }, autoExtract: true });
  try {
    await configured.chat({ message: 'I keep bees in the garden.' });
    // Auto-extraction is fire-and-forget after the reply: wait for its call.
    await until(() => engine.chats.length === 2, 'the memory-writing call');
    assert.match(engine.chats[1].messages[0].content, /long-term memory/, 'the second call is the extraction');
    assert.deepEqual(engine.chats.map((chat) => chat.options.num_ctx), [8192, 8192], 'one model is never asked for two different windows');

    const conversation = configured.app.store.listConversations()[0];
    await distillConversationMemories({
      store: configured.app.store,
      config: configured.app.config,
      conversation,
      messages: configured.app.store.listMessages(conversation.id),
    });
    assert.equal(engine.chats.length, 3);
    assert.equal(engine.chats[2].options.num_ctx, 8192, 'distillation sends it too');
  } finally {
    await configured.close();
  }

  engine.chats.length = 0;
  const unconfigured = await startApp(engine, { autoExtract: true });
  try {
    await unconfigured.chat({ message: 'I keep bees in the garden.' });
    await until(() => engine.chats.length === 2, 'the memory-writing call');
    for (const chat of engine.chats) assert.ok(!('num_ctx' in chat.options), 'with the default, the request is what it was before this key existed');
  } finally {
    await unconfigured.close();
    await engine.close();
  }
});

test('the provider passes the cached prompt count through only when the engine reports one', async () => {
  const engine = await startMockEngine();
  const usageFor = async (final) => {
    engine.final = final;
    let usage;
    for await (const part of ollama.chatStream({ cfg: { baseUrl: engine.baseUrl }, model: 'mock-model', messages: [{ role: 'user', content: 'Hi' }] })) {
      if (part.type === 'done') usage = part.usage;
    }
    return usage;
  };
  try {
    assert.deepEqual(await usageFor({ prompt_eval_count: 40, eval_count: 3 }), { input_tokens: 40, output_tokens: 3 }, 'an engine that says nothing about its cache gets no invented field');
    assert.deepEqual(await usageFor({ prompt_eval_count: 40, prompt_eval_cached_count: 0, eval_count: 3 }), { input_tokens: 40, output_tokens: 3, cached_input_tokens: 0 }, 'zero cached is still a report');
    assert.deepEqual(await usageFor({ prompt_eval_count: 40, prompt_eval_cached_count: 32, eval_count: 3 }), { input_tokens: 40, output_tokens: 3, cached_input_tokens: 32 });
  } finally {
    await engine.close();
  }
});

test('contextCut speaks only when the engine counted the whole prompt and still read under 60% of a large one', () => {
  // 12,000 characters of content: an estimate of exactly 3,000 tokens.
  const large = { outgoing: { system: 's'.repeat(4000), messages: [{ role: 'user', content: 'u'.repeat(8000) }] } };
  assert.equal(outgoingTotals(large).approxTokens, 3000);

  assert.deepEqual(contextCut(large, { input_tokens: 1700, cached_input_tokens: 0 }), { sentApprox: 3000, engineCounted: 1700 });
  assert.deepEqual(contextCut(large, { input_tokens: 1799, cached_input_tokens: 1500 }), { sentApprox: 3000, engineCounted: 1799 }, 'a cache hit does not hide a cut: the count is still the whole prompt read');

  // At or above 60% of the estimate: within what a tokenizer can differ by.
  assert.equal(contextCut(large, { input_tokens: 1800, cached_input_tokens: 0 }), null);
  assert.equal(contextCut(large, { input_tokens: 3400, cached_input_tokens: 0 }), null);

  // The false warning this must never give: an engine that does not report a
  // cached count may be counting only what it evaluated again, so a small
  // number on a follow-up turn means "cached", not "cut".
  assert.equal(contextCut(large, { input_tokens: 40 }), null);
  assert.equal(contextCut(large, { input_tokens: 40, cached_input_tokens: null }), null);
  // A cached count larger than the total is not the documented meaning of
  // either field, so nothing is concluded from it.
  assert.equal(contextCut(large, { input_tokens: 40, cached_input_tokens: 2900 }), null);
  // No count, or a count of nothing, is not evidence.
  assert.equal(contextCut(large, { input_tokens: null, cached_input_tokens: 0 }), null);
  assert.equal(contextCut(large, { input_tokens: 0, cached_input_tokens: 0 }), null);
  assert.equal(contextCut(large, {}), null);
  assert.equal(contextCut(large, undefined), null);

  // 8,000 characters: an estimate of exactly 2,000, which is not "above 2,000".
  const small = { outgoing: { system: '', messages: [{ role: 'user', content: 'u'.repeat(8000) }] } };
  assert.equal(outgoingTotals(small).approxTokens, 2000);
  assert.equal(contextCut(small, { input_tokens: 10, cached_input_tokens: 0 }), null, 'a short prompt is never called cut');
  const justOver = { outgoing: { system: '', messages: [{ role: 'user', content: 'u'.repeat(8004) }] } };
  assert.deepEqual(contextCut(justOver, { input_tokens: 10, cached_input_tokens: 0 }), { sentApprox: 2001, engineCounted: 10 });
});

test('the done event carries contextCut for a turn the engine truncated, with the sent size the preview declared, and otherwise has no such key', async () => {
  const engine = await startMockEngine();
  const t = await startApp(engine);
  const message = `Summarise this. ${'The quarterly report mentions hives, frames and honey yields. '.repeat(220)}`;
  try {
    const preview = JSON.parse((await t.post('/api/chat/preview', { message })).text);
    assert.ok(preview.totals.approxTokens > 2000, 'the turn is large enough to judge');

    // A window of 2,048 tokens against roughly 3,400 sent.
    engine.final = { prompt_eval_count: 1024, prompt_eval_cached_count: 0, eval_count: 9 };
    const cut = await t.chat({ message });
    assert.deepEqual(cut.contextCut, { sentApprox: preview.totals.approxTokens, engineCounted: 1024 });
    assert.equal(cut.usage.input_tokens, 1024, 'usage still carries the engine\'s own number');

    // The same engine reading (nearly) all of it.
    engine.final = { prompt_eval_count: preview.totals.approxTokens, prompt_eval_cached_count: 0, eval_count: 9 };
    assert.ok(!('contextCut' in await t.chat({ message })), 'nothing is said about a prompt that fit');

    // An older engine: small count, no cached count. Silence, not a guess.
    engine.final = { prompt_eval_count: 30, eval_count: 9 };
    assert.ok(!('contextCut' in await t.chat({ message })), 'a small count from an engine that does not report its cache proves nothing');

    // A short turn in a fresh conversation, however little the engine counted.
    engine.final = { prompt_eval_count: 5, prompt_eval_cached_count: 0, eval_count: 9 };
    const fresh = await startApp(engine);
    try {
      assert.ok(!('contextCut' in await fresh.chat({ message: 'Hello there.' })));
    } finally {
      await fresh.close();
    }
  } finally {
    await t.close();
    await engine.close();
  }
});

test('Settings offers the window where Ollama is configured and the chat shows the cut under the answer it applies to', () => {
  const html = pub('app.html').replace(/\r\n/g, '\n');
  const app = pub('app.js').replace(/\r\n/g, '\n');
  const ollamaCard = html.slice(html.indexOf('id="cfg-ollama-enabled"'), html.indexOf('id="cfg-freetoken-enabled"'));
  assert.match(ollamaCard, /<input id="cfg-context-tokens" type="number"[^>]*min="0"[^>]*max="1048576"/);
  // The trade, in one plain sentence, next to the field.
  assert.match(ollamaCard, /A larger window uses more RAM or VRAM; one too small makes Ollama silently drop older turns and then the start of the prompt, which is where memory notes are\./);

  assert.match(app, /\$\('#cfg-context-tokens'\)\.value = state\.config\.limits\?\.contextTokens \|\| '';/, 'the saved value is shown; 0 shows as empty');
  assert.match(app, /limits: \{ contextTokens: Number\(\$\('#cfg-context-tokens'\)\.value\.trim\(\) \|\| 0\) \}/, 'Save sends it, empty as 0, and leaves validation to the server');

  assert.match(app, /contextCut = packet\.data\.contextCut \|\| null;/);
  assert.match(app, /if \(contextCut\) \$\('\.message-content', pending\.row\)\.appendChild\(renderContextCut\(contextCut\)\);/);
  const render = app.slice(app.indexOf('function renderContextCut'), app.indexOf('function renderSources'));
  assert.match(render, /The engine read about \$\{Number\(engineCounted\)\.toLocaleString\(\)\} of roughly \$\{Number\(sentApprox\)\.toLocaleString\(\)\} tokens sent\./);
  assert.match(render, /may have been cut/, 'inferred from two approximate numbers, so it does not assert');
  assert.match(render, /scrollToSettings\('provider-settings'\); \$\('#cfg-context-tokens'\)\.focus\(\)/, 'it points at the field that fixes it');
  assert.doesNotMatch(render, /innerHTML/, 'server numbers reach the page as text only');
  assert.match(pub('style.css'), /\.message-notice \{/);

  // The public demo answers /api/config from a fixture in the real shape.
  assert.match(pub('demo-api.js'), /limits: \{ historyChars: 24_000, ragChunks: 6, maxTokens: 32_000, contextTokens: 0 \}/);
});

test('doctor says who chooses the context window when SovereignAI does not, without changing its verdict', (t) => {
  const run = (label, config) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `sovereign-context-doctor-${label}-`));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    fs.writeFileSync(path.join(home, 'sovereign.config.json'), JSON.stringify({ name: 'Window', setupComplete: true, embeddings: { provider: 'ollama', model: '' }, ...config }));
    const result = spawnSync(process.execPath, ['--no-warnings', path.join(root, 'bin', 'sovereign.js'), 'doctor', '--no-network'], {
      cwd: root,
      env: { ...process.env, SOVEREIGN_HOME: home },
      encoding: 'utf8',
      timeout: 20_000,
    });
    const output = result.stdout + result.stderr;
    return { status: result.status, line: output.split('\n').find((l) => l.includes('Context window')), verdict: output.split('\n').find((l) => l.startsWith('Result:')) };
  };
  const ollamaDefaults = { providers: { ollama: { enabled: true, baseUrl: 'http://127.0.0.1:11434' } }, defaults: { provider: 'ollama', model: 'someone/private-finetune' } };

  const engineDecides = run('default', ollamaDefaults);
  assert.ok(engineDecides.line, 'the line is printed');
  assert.match(engineDecides.line, /^\s*\[info\] Context window — chosen by Ollama \(limits\.contextTokens is 0\)/);
  assert.match(engineDecides.line, /4k tokens under 24 GiB of VRAM, 32k from 24 to 48 GiB, 256k above/, 'the default as Ollama documents it');
  assert.match(engineDecides.line, /"ollama ps" shows the one in use$/, 'the whole sentence survives the 240-character cut');

  const configured = run('configured', { ...ollamaDefaults, limits: { contextTokens: 8192 } });
  assert.equal(configured.line, undefined, 'nothing to say once a window is chosen');
  assert.equal(engineDecides.verdict, configured.verdict, 'information, never a warning or a failure');
  assert.equal(engineDecides.status, configured.status);

  const remote = run('remote', { providers: { ollama: { enabled: false }, openai: { enabled: true, baseUrl: 'https://api.example.com', apiKey: 'k' } }, defaults: { provider: 'openai', model: 'm' } });
  assert.equal(remote.line, undefined, 'the key applies to Ollama only, so another default provider is told nothing');
});
