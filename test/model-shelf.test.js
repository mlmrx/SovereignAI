import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { MODEL_SHELF, SHELF_CURATED_AT, shelfWithFit, entryNeedGB } from '../src/model-shelf.js';
import { autoExtractMemories } from '../src/memory-extract.js';
import { openDb } from '../src/db.js';
import { createApp } from '../src/server.js';

test('every shelf entry carries the honesty payload: license, why, size, hf pointer', () => {
  assert.match(SHELF_CURATED_AT, /^\d{4}-\d{2}$/, 'curation must be dated');
  assert.ok(MODEL_SHELF.length >= 5);
  for (const group of MODEL_SHELF) {
    assert.ok(group.role && group.label && group.job, `${group.role}: role metadata required`);
    assert.ok(group.models.length >= 1);
    for (const model of group.models) {
      assert.ok(model.base, `${group.role}: base required`);
      assert.ok(model.hf, `${model.base}: hf pointer required`);
      assert.ok(model.license, `${model.base}: weight license must be stated`);
      assert.ok(model.why, `${model.base}: curation without a reason is a leaderboard`);
      assert.ok(Number.isFinite(model.paramsB) && model.paramsB > 0, `${model.base}: paramsB required`);
    }
  }
  const cognition = MODEL_SHELF.find((group) => group.role === 'memory-cognition');
  assert.ok(cognition, 'the shelf must cover the cognition role — it is the product-specific reason small models matter');
});

test('shelfWithFit sizes against RAM and says nothing when it cannot know', () => {
  const sized = shelfWithFit({ totalMemoryBytes: 8 * 1024 ** 3, endpointLocal: true });
  assert.equal(sized.curatedAt, SHELF_CURATED_AT);
  const all = sized.roles.flatMap((group) => group.models);
  assert.ok(all.every((model) => ['fits', 'tight', 'too-big'].includes(model.fit)));
  const small = all.find((model) => model.paramsB <= 1.5);
  const big = all.find((model) => model.paramsB >= 12);
  assert.equal(small.fit, 'fits', 'a 1B-class model fits an 8GB machine');
  assert.equal(big.fit, 'too-big', 'a 12B model does not fit an 8GB machine');

  const remote = shelfWithFit({ totalMemoryBytes: 8 * 1024 ** 3, endpointLocal: false });
  assert.ok(remote.roles.flatMap((g) => g.models).every((model) => model.fit === null), 'remote endpoints must not be sized against this machine');
});

test('Qwen3.8-27B leads the reasoning group and is sized by its real download: tight at 32 GB, comfortable at 48', () => {
  const reasoning = MODEL_SHELF.find((group) => group.role === 'reasoning');
  assert.equal(reasoning.models[0].base, 'qwen3.8:27b');
  assert.equal(reasoning.models[0].hf, 'Qwen/Qwen3.8-27B');
  assert.equal(reasoning.models[0].license, 'Apache-2.0');
  const pick = (gb) => shelfWithFit({ totalMemoryBytes: gb * 1024 ** 3, endpointLocal: true }).roles.find((group) => group.role === 'reasoning').models[0];
  assert.equal(pick(32).approxGBAtQ4, 18, 'the Ollama library lists 18 GB for the Q4 build; the 0.6 GB/B rule would have said 16.2');
  assert.equal(pick(32).sizedBy, 'download');
  assert.equal(pick(32).fit, 'tight', '18 GB against a 19.2 GB budget, over the 14.4 GB comfort line');
  assert.equal(pick(48).fit, 'fits', '18 GB against a 28.8 GB budget, under its 21.6 GB comfort line');
  assert.equal(pick(16).fit, 'too-big');
  assert.equal(pick(32).engine, 'ollama');
  assert.equal(pick(32).gpuFit, undefined, 'dense: no active-set rule');
});

test('the cognition shelf carries Liquid’s LFM3 by its Ollama library tag, licence caveat attached', () => {
  const cognition = MODEL_SHELF.find((group) => group.role === 'memory-cognition');
  const lfm = cognition.models.find((model) => model.hf.startsWith('LiquidAI/'));
  assert.equal(lfm.base, 'lfm3:1.7b', 'LFM3 is in the Ollama library, so the hf.co/ pull the LFM2.5 entry needed is gone');
  assert.equal(lfm.hf, 'LiquidAI/LFM3-1.7B');
  assert.match(lfm.license, /LFM Open License v1\.0/);
  assert.match(lfm.license, /US\$10M/, 'the revenue threshold is on the shelf, not behind a link');
  assert.match(lfm.license, /read it/i, 'a custom license says so on the shelf');
  // The lead pick for a job that runs after every exchange should not think by default.
  assert.equal(cognition.models[0].base, 'qwen3.5:2b');
  assert.match(cognition.models[0].why, /non-thinking by default/);
});

// The August shelf sized every entry at 0.6 GB per billion parameters. That
// rule told a 32 GB machine that Nemotron 3.5 Lightning ("30B", so 18 GB) was
// a tight fit; its Q4 build is a 25 GB download and does not fit at all. An
// entry now records the size the Ollama library lists, and that wins.
test('a recorded download size wins over the parameter rule, and no Ollama entry is left to the rule', () => {
  assert.equal(entryNeedGB({ paramsB: 30 }), 18, 'no download recorded: 30B × 0.6');
  assert.equal(entryNeedGB({ paramsB: 30, downloadGB: 25 }), 25, 'download recorded: it wins');
  for (const group of MODEL_SHELF) {
    for (const model of group.models) {
      const ollamaServed = (model.engine ?? group.engine ?? 'ollama') === 'ollama';
      if (ollamaServed) {
        assert.ok(Number.isFinite(model.downloadGB) && model.downloadGB > 0, `${model.base}: an Ollama entry carries the size its library page lists`);
      } else {
        assert.equal(model.downloadGB, undefined, `${model.base}: FreeToken serves a publisher checkpoint, so there is no Ollama size to quote`);
      }
    }
  }
  // No tag appears twice: a shelf that lists the same pull under two jobs is padding.
  const tags = MODEL_SHELF.flatMap((group) => group.models.map((model) => model.base));
  assert.equal(new Set(tags).size, tags.length, 'every base on the shelf is distinct');
  // Nothing on the shelf still carries a use-restricted Gemma 3 or a 2024 Llama as a current pick.
  assert.ok(!tags.some((tag) => /^(gemma3|llama3\.2|qwen3:|moondream|deepseek-r1)/.test(tag)), 'superseded August picks are gone');
  assert.equal(SHELF_CURATED_AT, '2026-12');
});

test('GET /api/model-shelf serves the sized shelf', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-shelf-'));
  fs.writeFileSync(path.join(dir, 'sovereign.config.json'), JSON.stringify({ embeddings: { provider: 'ollama', model: '' }, providers: { ollama: { enabled: false } } }));
  const app = createApp(dir, { env: {}, hardware: { detectGpu: async () => null } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    app.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const res = await fetch(`http://127.0.0.1:${app.server.address().port}/api/model-shelf`);
  assert.equal(res.status, 200);
  const shelf = await res.json();
  assert.equal(shelf.curatedAt, SHELF_CURATED_AT);
  assert.match(shelf.note, /not a leaderboard/i);
  assert.ok(shelf.roles.some((group) => group.role === 'memory-cognition'));
});

test('the cognition role owns memory-writing: extractionModel overrides the chat model', async (t) => {
  let requestedModel = null;
  const provider = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requestedModel = JSON.parse(Buffer.concat(chunks).toString('utf8')).model;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"- Uses a tiny cognition model"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-cog-'));
  const store = openDb(dir);
  t.after(async () => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise((resolve) => provider.close(resolve));
  });

  await autoExtractMemories({
    store,
    config: {
      defaults: { provider: 'openai', model: 'big-chat-model' },
      providers: { openai: { enabled: true, baseUrl: `http://127.0.0.1:${provider.address().port}` } },
      memory: { autoExtract: true, extractLocalOnly: false, extractionModel: 'tiny-cognition-model' },
    },
    providerId: 'openai',
    model: 'big-chat-model', // what the CHAT used — must not be what extraction uses
    userMessage: 'I use a small model for cognition.',
    assistantReply: 'Noted.',
  });

  assert.equal(requestedModel, 'tiny-cognition-model', 'extraction must run the dedicated cognition model');
  const memory = store.listMemories()[0];
  assert.equal(memory.author_model, 'tiny-cognition-model', 'the author receipt must name the model that actually wrote it');
});
