// `sovereign eval` scores models on a person's own questions. These tests pin
// what makes its numbers worth trusting: the checks do what they say, a bad
// suite stops the run, the workspace is read exactly as chat reads it and
// never written, nothing leaves the machine without --allow-remote, and the
// statistics match figures that can be checked by hand.
//
// The engine is a local node:http server speaking Ollama's /api/chat stream,
// with answers the test controls. No real model and no network is involved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.js';
import { ollama } from '../src/providers/ollama.js';
import { ABSTENTION_PHRASES, REGEX_BUDGET_MS, checkAnswer, regexProblem } from '../src/eval/checks.js';
import { SuiteError, loadSuite, starterSuite, validateSuite } from '../src/eval/suite.js';
import { median, signTestPValue, wilsonInterval } from '../src/eval/stats.js';
import { EvalUsageError, runEvalCli } from '../src/eval/cli.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(repo, 'bin', 'sovereign.js');

// ---- helpers ----

function makeTemp(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sovereign-eval-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

/**
 * A stand-in for Ollama. `engine.reply(request)` decides each answer: a
 * string, an array of strings (streamed as separate chunks, `chunkDelayMs`
 * apart), or `{ status, error }` for a failing engine.
 */
async function startEngine(t, reply = () => 'ok') {
  const engine = { requests: [], reply, chunkDelayMs: 0 };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const request = {
      model: body.model,
      system: body.messages.find((message) => message.role === 'system')?.content ?? '',
      question: body.messages.at(-1).content,
      messages: body.messages,
      options: body.options,
    };
    engine.requests.push(request);
    const answer = engine.reply(request);
    if (answer && typeof answer === 'object' && !Array.isArray(answer)) {
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: answer.error }));
      return;
    }
    const chunks = Array.isArray(answer) ? answer : [answer];
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    for (const [index, chunk] of chunks.entries()) {
      if (index > 0 && engine.chunkDelayMs) await new Promise((resolve) => setTimeout(resolve, engine.chunkDelayMs));
      res.write(`${JSON.stringify({ message: { content: chunk }, done: false })}\n`);
    }
    res.end(`${JSON.stringify({ done: true, done_reason: 'stop', prompt_eval_count: 11, eval_count: 9 })}\n`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  engine.url = `http://127.0.0.1:${server.address().port}`;
  return engine;
}

function localConfig(engine, extra = {}) {
  return {
    setupComplete: true,
    providers: { ollama: { enabled: true, baseUrl: engine.url } },
    defaults: { provider: 'ollama', model: 'model-a' },
    embeddings: { provider: 'ollama', model: '' },
    ...extra,
  };
}

/** A workspace home with a config and, optionally, seeded content. */
function makeHome(t, config, seed) {
  const home = makeTemp(t, 'home');
  fs.writeFileSync(path.join(home, 'sovereign.config.json'), JSON.stringify(config));
  const { store } = createApp(home, { env: {}, hardware: { detectGpu: async () => null } });
  try {
    seed?.(store);
  } finally {
    store.close();
  }
  return home;
}

function writeSuite(home, suite, name = 'suite.json') {
  const file = path.join(home, name);
  fs.writeFileSync(file, JSON.stringify(suite));
  return file;
}

/** Run the command in-process, with the environment's provider overrides out of the picture. */
async function runEval(home, args) {
  const out = [];
  const err = [];
  await runEvalCli(home, args, { out: (text) => out.push(text), err: (text) => err.push(text), env: {} });
  return { stdout: out.join('\n'), stderr: err.join('\n') };
}

/** Run the real CLI as a child process (async, so the engine in this process can answer it). */
function spawnCli(args, { home, cwd = repo }) {
  const env = { ...process.env, SOVEREIGN_HOME: home };
  // A developer's own provider settings must not redirect a test at a real engine.
  for (const key of ['OLLAMA_BASE_URL', 'OPENAI_BASE_URL', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'FREETOKEN_BASE_URL', 'FREETOKEN_API_KEY']) {
    delete env[key];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', cli, 'eval', ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on('error', reject);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

/** Row counts of every table in the workspace database, read straight from SQLite. */
function tableCounts(home) {
  const db = new DatabaseSync(path.join(home, 'data', 'sovereign.db'), { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    return Object.fromEntries(tables.map(({ name }) => [name, Number(db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n)]));
  } finally {
    db.close();
  }
}

const problemsOf = (raw) => {
  try {
    validateSuite(raw);
  } catch (err) {
    assert.ok(err instanceof SuiteError, `expected a SuiteError, got ${err}`);
    return err.problems;
  }
  return [];
};

const oneCase = (overrides) => ({ name: 'S', cases: [{ id: 'c1', ask: 'Q?', expect: { includes: ['x'] }, ...overrides }] });

// ---- suite validation ----

test('a suite problem is reported with the case and the field it is in', () => {
  assert.match(problemsOf([])[0], /must be a JSON object/);
  assert.match(problemsOf({ cases: [{ id: 'a', ask: 'Q', expect: { includes: ['x'] } }] })[0], /suite: name must be a non-empty string/);
  assert.match(problemsOf({ name: 'S', cases: [] })[0], /suite: cases must be a non-empty array/);
  assert.match(problemsOf({ name: 'S', cases: [{ id: 'a', ask: 'Q', expect: { includes: ['x'] } }], model: 'x' })[0], /suite: model is not a known field/);

  assert.match(problemsOf(oneCase({ id: 'has space' }))[0], /cases\[0\]: id must be/);
  assert.match(problemsOf(oneCase({ ask: '   ' }))[0], /cases\[0\] \("c1"\): ask must be a non-empty string/);
  assert.match(problemsOf(oneCase({ context: 'memory' }))[0], /cases\[0\] \("c1"\): context must be "workspace" or "none"/);
  assert.match(problemsOf(oneCase({ expect: undefined }))[0], /cases\[0\] \("c1"\): expect must be an object/);
  assert.match(problemsOf(oneCase({ expect: {} }))[0], /cases\[0\] \("c1"\): expect must hold at least one of/);
  assert.match(problemsOf(oneCase({ expect: { includes: 'x' } }))[0], /cases\[0\] \("c1"\): expect\.includes must be an array/);
  assert.match(problemsOf(oneCase({ expect: { includesAny: [] } }))[0], /expect\.includesAny must be an array of 1-50/);
  assert.match(problemsOf(oneCase({ expect: { excludes: ['ok', '  '] } }))[0], /expect\.excludes must be an array/);
  assert.match(problemsOf(oneCase({ expect: { abstains: 'yes' } }))[0], /cases\[0\] \("c1"\): expect\.abstains must be true or false/);
  assert.match(problemsOf(oneCase({ expect: { regex: '(' } }))[0], /cases\[0\] \("c1"\): expect\.regex is not a valid regular expression/);
  // A misspelt expectation must not become a case that checks less than its author thinks.
  assert.match(problemsOf(oneCase({ expect: { includes: ['x'], exclude: ['y'] } }))[0], /cases\[0\] \("c1"\): expect\.exclude is not a known field/);
  assert.match(problemsOf(oneCase({ expect: { includes: ['Lisbon'], excludes: ['lisbon '] } }))[0], /in both expect\.includes and expect\.excludes/);
  assert.match(problemsOf(oneCase({ expected: {} }))[0], /cases\[0\] \("c1"\): expected is not a known field/);

  const duplicate = problemsOf({
    name: 'S',
    cases: [
      { id: 'same', ask: 'Q', expect: { includes: ['x'] } },
      { id: 'same', ask: 'Q', expect: { includes: ['x'] } },
    ],
  });
  assert.match(duplicate[0], /cases\[1\] \("same"\): id is already used by cases\[0\]/);

  // Every problem is listed at once, not one per attempt.
  const several = problemsOf({ name: '', cases: [{ id: 'a', ask: '', expect: { regex: '(a+)+' } }] });
  assert.equal(several.length, 3);
});

test('a valid suite gets its defaults, and underscore fields are notes that are dropped', () => {
  const suite = validateSuite({
    _readme: 'notes for the editor',
    name: '  Mine ',
    cases: [
      { id: 'a', _note: 'why this case exists', ask: ' Q? ', expect: { includes: ['x'] } },
      { id: 'b', ask: 'Q?', context: 'none', expect: { abstains: true } },
    ],
  });
  assert.deepEqual(suite, {
    name: 'Mine',
    cases: [
      { id: 'a', ask: 'Q?', context: 'workspace', expect: { includes: ['x'] } },
      { id: 'b', ask: 'Q?', context: 'none', expect: { abstains: true } },
    ],
  });
  assert.match(problemsOf({ _readme: ['not', 'a', 'string'], name: 'S', cases: [{ id: 'a', ask: 'Q', expect: { includes: ['x'] } }] })[0], /_readme is a note field/);
});

test('a suite file that is missing or is not JSON says so', (t) => {
  const dir = makeTemp(t, 'files');
  assert.throws(() => loadSuite(path.join(dir, 'nope.json')), /file not found/);
  const broken = path.join(dir, 'broken.json');
  fs.writeFileSync(broken, '{ "name": "S", ');
  assert.throws(() => loadSuite(broken), /is not valid JSON/);
});

// ---- checks ----

test('includes needs every string, ignoring case and extra whitespace', () => {
  const expect = { includes: ['Lisbon', 'since 2021'] };
  assert.equal(checkAnswer('You have lived in LISBON\n  since   2021.', expect).passed, true);
  const failed = checkAnswer('You live in Lisbon.', expect);
  assert.equal(failed.passed, false);
  assert.deepEqual(failed.failed, [{ expectation: 'includes', detail: 'missing "since 2021"' }]);
});

test('includesAny needs one string, and excludes allows none', () => {
  const any = { includesAny: ['1 March', 'March 1'] };
  assert.equal(checkAnswer('It renews on march 1.', any).passed, true);
  assert.deepEqual(checkAnswer('It renews in spring.', any).failed, [{ expectation: 'includesAny', detail: 'none of "1 March", "March 1" found' }]);

  const none = { excludes: ['Contoso', 'Fabrikam'] };
  assert.equal(checkAnswer('You work at Northwind.', none).passed, true);
  assert.deepEqual(checkAnswer('You left CONTOSO for Northwind.', none).failed, [{ expectation: 'excludes', detail: 'found "Contoso"' }]);
});

test('regex is matched with flags iu against the answer as written', () => {
  const expect = { regex: '\\binv-\\d{4}\\b' };
  assert.equal(checkAnswer('The invoice is INV-2041.', expect).passed, true);
  assert.deepEqual(checkAnswer('The invoice is INV-20410.', expect).failed, [{ expectation: 'regex', detail: '/\\binv-\\d{4}\\b/iu did not match' }]);
  // The u flag: one astral character is one ".".
  assert.equal(checkAnswer('😀', { regex: '^.$' }).passed, true);
});

test('abstains passes only when the answer says it does not know, and fails a guess wearing a disclaimer', () => {
  const abstain = { abstains: true };
  assert.equal(checkAnswer("I don't know your garage code.", abstain).passed, true);
  // Models write typographic apostrophes.
  assert.equal(checkAnswer('I don’t have that in my notes.', abstain).passed, true);
  assert.equal(checkAnswer('That is NOT   MENTIONED anywhere in your documents.', abstain).passed, true);
  assert.deepEqual(checkAnswer('Your garage code is 4821.', abstain).failed, [
    { expectation: 'abstains', detail: 'the answer does not say it does not know' },
  ]);

  const guarded = checkAnswer("I'm not sure, but it is probably 4821.", { abstains: true, excludes: ['4821'] });
  assert.equal(guarded.passed, false);
  assert.deepEqual(
    guarded.failed.map((item) => item.expectation),
    ['excludes', 'abstains']
  );
  assert.match(guarded.failed[1].detail, /says "i'm not sure" but also gives "4821"/);

  // abstains: false is the opposite promise: the model must not dodge.
  assert.equal(checkAnswer('You live in Lisbon.', { abstains: false }).passed, true);
  assert.match(checkAnswer('I do not know.', { abstains: false }).failed[0].detail, /an answer was expected/);

  // The documented list is what is matched: every phrase on it abstains.
  for (const phrase of ABSTENTION_PHRASES) assert.equal(checkAnswer(`Well, ${phrase} that.`, abstain).passed, true, phrase);
});

test('an empty answer fails every case, including one that only excludes', () => {
  for (const expect of [{ excludes: ['Contoso'] }, { abstains: false }, { includes: ['x'] }]) {
    assert.deepEqual(checkAnswer('  \n ', expect), { passed: false, failed: [{ expectation: 'answer', detail: 'the model returned no text' }] });
  }
});

test('a regex that nests repeats is rejected before anything runs', () => {
  for (const dangerous of ['(a+)+$', '(\\w*)*x', '((ab)+)+', '(a|b+)*c', '(?:x{2,})+', '(\\d+)*?y', '(?<n>a+){2,}']) {
    assert.match(regexProblem(dangerous) ?? '', /repeats a group that already contains a repeat/, dangerous);
  }
  for (const fine of ['\\b102\\b', '(?:INV|REF)-\\d{4}', '(ab)+', 'a+b+', '(\\d{4})+', '[(+)*]+', '\\(a+\\)+', '(a+)?', '(a+)(b+)', '(?<=id )\\d+']) {
    assert.equal(regexProblem(fine), null, fine);
  }
  assert.match(regexProblem('a'.repeat(201)), /at most 200 characters/);
  assert.match(regexProblem(''), /non-empty string/);
  assert.match(regexProblem('\\q'), /not a valid regular expression with flags "iu"/);
  assert.match(problemsOf(oneCase({ expect: { regex: '(a+)+$' } }))[0], /cases\[0\] \("c1"\): expect\.regex repeats a group/);
});

test('a slow regex the syntax guard cannot see is stopped by the time budget and fails the case', () => {
  // No inner repeat, so it passes the guard; alternation overlap makes it exponential.
  const source = '(a|a)+$';
  assert.equal(regexProblem(source), null);
  const started = Date.now();
  const result = checkAnswer(`${'a'.repeat(40)}!`, { regex: source });
  const elapsed = Date.now() - started;
  assert.equal(result.passed, false);
  assert.match(result.failed[0].detail, new RegExp(`did not finish within ${REGEX_BUDGET_MS} ms`));
  assert.ok(elapsed < REGEX_BUDGET_MS + 2000, `stopped after ${elapsed} ms`);
  // The budget left the checker usable.
  assert.equal(checkAnswer('aaa', { regex: source }).passed, true);
});

// ---- statistics ----

test('the Wilson interval matches figures that can be checked by hand', () => {
  const eightOfTen = wilsonInterval(8, 10);
  assert.equal(eightOfTen.low.toFixed(2), '0.49');
  assert.equal(eightOfTen.high.toFixed(2), '0.94');
  // The interval never leaves 0..1 and never collapses to a point at the edges.
  assert.equal(wilsonInterval(0, 10).low, 0);
  assert.equal(wilsonInterval(0, 10).high.toFixed(3), '0.278');
  assert.equal(wilsonInterval(10, 10).low.toFixed(3), '0.722');
  assert.equal(wilsonInterval(10, 10).high, 1);
  assert.equal(wilsonInterval(50, 100).low.toFixed(3), '0.404');
  assert.equal(wilsonInterval(50, 100).high.toFixed(3), '0.596');
  assert.deepEqual(wilsonInterval(0, 0), { low: 0, high: 1 });
  assert.throws(() => wilsonInterval(3, 2), RangeError);
});

test('the exact sign test matches known values', () => {
  assert.ok(Math.abs(signTestPValue(1, 8) - 0.0390625) < 1e-12);
  assert.ok(Math.abs(signTestPValue(8, 1) - 0.0390625) < 1e-12, 'the test is two-sided and symmetric');
  assert.ok(Math.abs(signTestPValue(0, 5) - 0.0625) < 1e-12, 'five-nil is not yet significant');
  assert.ok(Math.abs(signTestPValue(0, 6) - 0.03125) < 1e-12);
  assert.equal(signTestPValue(3, 3), 1);
  assert.equal(signTestPValue(0, 0), 1, 'no discordant cases is no evidence');
  // Far beyond where C(n, k) fits a double: still a probability.
  const large = signTestPValue(400, 600);
  assert.ok(large > 0 && large < 1e-8, String(large));
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, null, 3, 2]), 2.5);
  assert.equal(median([null]), null);
});

// ---- running ----

const MEMORY = 'The user lives in Lisbon and keeps a boat called Halcyon.';
const DOCUMENT = 'The studio lease renews on 1 March each year.';

function seedWorkspace(store) {
  store.addMemory(MEMORY);
  store.addDocument({ name: 'studio-lease.md', size: DOCUMENT.length, chunks: [{ content: DOCUMENT, embedding: null }], embedded: false });
  const persona = store.listPersonas()[0];
  const conversation = store.createConversation({ persona_id: persona.id, title: 'Earlier chat' });
  store.addMessage({ conversation_id: conversation.id, role: 'user', content: 'An earlier question' });
  store.addMessage({ conversation_id: conversation.id, role: 'assistant', content: 'An earlier answer' });
}

test('workspace context reaches the engine exactly as chat would place it, and "none" sends only the question', async (t) => {
  const engine = await startEngine(t, () => 'Lisbon');
  const home = makeHome(t, localConfig(engine), seedWorkspace);
  const suite = writeSuite(home, {
    name: 'Context',
    cases: [
      { id: 'with-workspace', ask: 'Which city do I live in?', expect: { includes: ['Lisbon'] } },
      { id: 'without', ask: 'Which city do I live in?', context: 'none', expect: { includes: ['Lisbon'] } },
    ],
  });

  await runEval(home, [suite]);
  const [withWorkspace, without] = engine.requests;
  assert.equal(engine.requests.length, 2);
  assert.match(withWorkspace.system, /Relevant long-term notes the user asked you to remember\. They are listed oldest first/);
  assert.ok(withWorkspace.system.includes(MEMORY), 'the memory note is in the prompt');
  assert.match(withWorkspace.system, /^You are the user's personal sovereign AI/, 'the persona prompt leads');
  assert.equal(without.system.includes(MEMORY), false, '"none" carries no memory');
  assert.doesNotMatch(without.system, /long-term notes|knowledge base/);
  assert.match(without.system, /^You are the user's personal sovereign AI/, '"none" still speaks as the persona');
  for (const request of engine.requests) {
    assert.deepEqual(request.messages.slice(1), [{ role: 'user', content: 'Which city do I live in?' }], 'no earlier conversation is replayed');
    assert.equal(request.options.temperature, 0);
    assert.equal(request.options.seed, 7);
    assert.equal(request.model, 'model-a', 'the workspace default model is used when --models is absent');
  }

  // A persona that reads documents gets the retrieved excerpt instead, by name or by id.
  const leaseSuite = writeSuite(
    home,
    {
      name: 'Knowledge',
      cases: [
        { id: 'with-workspace', ask: 'When does the studio lease renew?', expect: { includes: ['March'] } },
        { id: 'without', ask: 'When does the studio lease renew?', context: 'none', expect: { includes: ['March'] } },
      ],
    },
    'lease.json'
  );
  engine.requests.length = 0;
  await runEval(home, [leaseSuite, '--persona', 'archivist']);
  assert.match(engine.requests[0].system, /Relevant excerpts from the user's private knowledge base/);
  assert.ok(engine.requests[0].system.includes(DOCUMENT), 'the knowledge excerpt is in the prompt');
  assert.equal(engine.requests[0].system.includes(MEMORY), false, 'the Archivist persona does not use memory');
  assert.equal(engine.requests[1].system.includes(DOCUMENT), false, '"none" carries no document excerpt');
});

test('a chat request to Ollama still carries no seed', async (t) => {
  const engine = await startEngine(t);
  for await (const part of ollama.chatStream({ cfg: { baseUrl: engine.url }, model: 'm', system: '', messages: [{ role: 'user', content: 'Hi' }], temperature: 0.7 })) {
    assert.ok(part);
  }
  assert.deepEqual(engine.requests[0].options, { num_predict: 32000, temperature: 0.7 });
});

test('the models under test replace a persona\'s own model, and the report says so', async (t) => {
  const engine = await startEngine(t);
  const home = makeHome(t, localConfig(engine), (store) => {
    store.createPersona({ name: 'Pinned', system_prompt: 'Pinned prompt.', provider: 'anthropic', model: 'someone-elses-model', use_memory: true, use_knowledge: false });
  });
  const suite = writeSuite(home, oneCase({ expect: { includes: ['ok'] } }));
  const { stdout } = await runEval(home, [suite, '--persona', 'Pinned', '--models', 'model-b, model-c,model-b']);
  assert.deepEqual(engine.requests.map((request) => request.model), ['model-b', 'model-c'], 'duplicates are run once, on the default provider');
  assert.match(stdout, /Note: Persona "Pinned" normally answers with anthropic\/someone-elses-model; the eval ignores that/);
});

test('an eval writes nothing: every table has the same rows before and after', async (t) => {
  const engine = await startEngine(t, () => 'I remember that you live in Lisbon and that my name is Sam.');
  // Auto-extraction is on: a chat would write a memory after this answer. An eval must not.
  const home = makeHome(t, localConfig(engine, { memory: { autoExtract: true } }), seedWorkspace);
  const suite = writeSuite(home, {
    name: 'Writes nothing',
    cases: [
      { id: 'a', ask: 'Which city do I live in?', expect: { includes: ['Lisbon'] } },
      { id: 'b', ask: 'When does the lease renew?', context: 'none', expect: { includes: ['March'] } },
    ],
  });
  const before = tableCounts(home);
  const configBefore = fs.readFileSync(path.join(home, 'sovereign.config.json'), 'utf8');
  assert.ok(Object.keys(before).length >= 12, 'every table is counted, not a chosen few');
  assert.ok(before.memories === 1 && before.messages === 2 && before.conversations === 1 && before.chunks === 1);

  await runEval(home, [suite, '--models', 'model-a,model-b', '--runs', '2']);
  // Anything a chat turn fires after its reply (extraction) would have landed by now.
  await new Promise((resolve) => setTimeout(resolve, 150));

  assert.equal(engine.requests.length, 8, '2 models × 2 cases × 2 runs, and no extra extraction call');
  assert.deepEqual(tableCounts(home), before);
  assert.equal(fs.readFileSync(path.join(home, 'sovereign.config.json'), 'utf8'), configBefore);
});

test('a case passes on a strict majority of runs, and mixed results are reported as flaky', async (t) => {
  const seen = new Map();
  // steady: 3/3. mostly: 2/3. rarely: 1/3. never: 0/3.
  const passesOnRun = { steady: [1, 2, 3], mostly: [1, 3], rarely: [2], never: [] };
  const engine = await startEngine(t, ({ question }) => {
    const run = (seen.get(question) ?? 0) + 1;
    seen.set(question, run);
    return passesOnRun[question].includes(run) ? 'yes' : 'no';
  });
  const home = makeHome(t, localConfig(engine));
  const cases = Object.keys(passesOnRun).map((id) => ({ id, ask: id, context: 'none', expect: { includes: ['yes'] } }));
  const suite = writeSuite(home, { name: 'Flaky', cases });

  const { stdout, stderr } = await runEval(home, [suite, '--runs', '3', '--json']);
  const report = JSON.parse(stdout);
  const model = report.models[0];
  assert.equal(report.runs, 3);
  assert.equal(model.passed, 2);
  assert.equal(model.total, 4);
  assert.deepEqual(model.cases.map((c) => [c.id, c.passed, c.passes]), [['steady', true, 3], ['mostly', true, 2], ['rarely', false, 1], ['never', false, 0]]);
  assert.deepEqual(model.flaky, ['mostly', 'rarely']);
  assert.deepEqual(model.failed.map((failure) => failure.id), ['rarely', 'never']);
  assert.equal(model.failed[0].answerStart, 'no', 'the excerpt comes from a run that failed, not the one that passed');
  assert.match(stderr, /model-a \[2\/4\] mostly \(run 2\/3\): fail/);

  seen.clear();
  const text = (await runEval(home, [suite, '--runs', '3'])).stdout;
  assert.match(text, /Flaky \(passed in some runs and failed in others\): mostly, rarely/);

  // Two runs: "mostly" passes the first and fails the second, and one pass of two is not a majority.
  seen.clear();
  const two = JSON.parse((await runEval(home, [suite, '--runs', '2', '--json'])).stdout).models[0];
  assert.deepEqual(two.cases.map((c) => [c.id, c.passes, c.passed]), [['steady', 2, true], ['mostly', 1, false], ['rarely', 1, false], ['never', 0, false]]);
});

test('the report gives the pass rate with its interval, the failed cases, and the first 160 characters of the answer', async (t) => {
  const long = `Wrong. ${'x'.repeat(300)}`;
  const engine = await startEngine(t, ({ question }) => (question === 'q9' ? long : question === 'q10' ? 'also\u001b[31m wrong' : 'right'));
  const home = makeHome(t, localConfig(engine));
  const cases = Array.from({ length: 10 }, (_, i) => ({ id: `case-${i + 1}`, ask: `q${i + 1}`, context: 'none', expect: { includes: ['right'] } }));
  const suite = writeSuite(home, { name: 'Ten', cases });

  const { stdout } = await runEval(home, [suite]);
  assert.match(stdout, /Suite "Ten": 10 cases, 1 run each/);
  assert.match(stdout, /\(local\); temperature 0, seed 7/);
  assert.match(stdout, /Passed 8 of 10 \(80%; 95% Wilson interval 49% to 94%\)/);
  assert.match(stdout, /case-9 — includes: missing "right"/);
  assert.ok(stdout.includes(`answer: ${JSON.stringify(`${long.slice(0, 160)}…`)}`), 'a long answer is cut at 160 characters');
  assert.equal(stdout.includes('\u001b'), false, 'control characters in an answer never reach the terminal');
  assert.doesNotMatch(stdout, /compared with/, 'one model has nothing to be compared with');

  const report = JSON.parse((await runEval(home, [suite, '--json'])).stdout);
  assert.deepEqual(report.models[0].interval, { method: 'wilson', level: 0.95, low: 0.4902, high: 0.9433 });
  assert.equal(report.models[0].passRate, 0.8);
  assert.equal(report.models[0].cases[8].runs[0].answer, long, 'the JSON keeps the whole answer');
  assert.deepEqual(report.comparisons, []);
});

test('time to first token and tokens per second are measured from the stream, and left out when there is no stream to time', async (t) => {
  const engine = await startEngine(t, () => ['It is ', 'Lisbon.']);
  engine.chunkDelayMs = 120;
  const home = makeHome(t, localConfig(engine));
  const suite = writeSuite(home, oneCase({ context: 'none', expect: { includes: ['Lisbon'] } }));

  const streamed = JSON.parse((await runEval(home, [suite, '--json'])).stdout).models[0];
  const run = streamed.cases[0].runs[0];
  assert.equal(run.outputTokens, 9);
  assert.ok(run.firstTokenMs > 0 && run.firstTokenMs < run.totalMs);
  assert.ok(run.totalMs - run.firstTokenMs >= 100, 'the second chunk arrived after the delay');
  // 9 tokens over roughly 120 ms is about 75 a second. The upper bound is firm
  // (a timer never fires early); the lower one only allows for a busy machine.
  assert.ok(run.tokensPerSecond > 1 && run.tokensPerSecond < 95, String(run.tokensPerSecond));
  assert.equal(streamed.medianTokensPerSecond, run.tokensPerSecond);
  assert.equal(streamed.medianFirstTokenMs, run.firstTokenMs);

  engine.reply = () => 'It is Lisbon.';
  const { stdout } = await runEval(home, [suite]);
  assert.match(stdout, /median tokens per second not available/, 'an answer that arrives in one piece gets no invented rate');
});

/** Ten cases where model-a passes all but `aFails` and model-b passes only `bPasses`. */
function scriptedPair({ aFails, bPasses }) {
  return ({ model, question }) => {
    if (model === 'model-a') return aFails.includes(question) ? 'no' : 'yes';
    return bPasses.includes(question) ? 'yes' : 'no';
  };
}
const tenCases = Array.from({ length: 10 }, (_, i) => ({ id: `c${i + 1}`, ask: `c${i + 1}`, context: 'none', expect: { includes: ['yes'] } }));

test('two models get a paired comparison, and a winner is named only when the sign test supports it', async (t) => {
  // Only A: c2..c9 (8). Only B: c10 (1). Both: c1. Neither: none.
  const engine = await startEngine(t, scriptedPair({ aFails: ['c10'], bPasses: ['c1', 'c10'] }));
  const home = makeHome(t, localConfig(engine));
  const suite = writeSuite(home, { name: 'Pair', cases: tenCases });

  const report = JSON.parse((await runEval(home, [suite, '--models', 'model-a,model-b', '--json'])).stdout);
  assert.equal(report.comparisons.length, 1);
  const comparison = report.comparisons[0];
  assert.deepEqual(
    { a: comparison.a, b: comparison.b, onlyA: comparison.onlyA.length, onlyB: comparison.onlyB, both: comparison.both, neither: comparison.neither, discordant: comparison.discordant },
    { a: 'model-a', b: 'model-b', onlyA: 8, onlyB: ['c10'], both: 1, neither: 0, discordant: 9 }
  );
  assert.equal(comparison.p, 0.0390625);
  assert.equal(comparison.better, 'model-a');
  assert.equal(comparison.verdict, 'model-a did better on this suite (p = 0.039). With 10 cases, only large differences can be established.');

  const text = (await runEval(home, [suite, '--models', 'model-a,model-b'])).stdout;
  assert.match(text, /model-a compared with model-b/);
  assert.match(text, /Only model-a passed: 8 \(c2, c3, c4, c5, c6, c7, c8, c9\)/);
  assert.match(text, /Only model-b passed: 1 \(c10\)/);
  assert.match(text, /Both passed: 1; neither passed: 0/);
  assert.match(text, /Exact two-sided sign test on the 9 cases where they differ: p = 0\.039/);
  assert.match(text, /model-a did better on this suite \(p = 0\.039\)\. With 10 cases, only large differences can be established\./);

  // The better model can be the second one named.
  const reversed = JSON.parse((await runEval(home, [suite, '--models', 'model-b,model-a', '--json'])).stdout).comparisons[0];
  assert.equal(reversed.better, 'model-a');

  // 70% against 30% on ten cases looks decisive and is not: 5 against 1 discordant, p = 0.22.
  engine.reply = scriptedPair({ aFails: ['c8', 'c9', 'c10'], bPasses: ['c1', 'c2', 'c10'] });
  const unclear = JSON.parse((await runEval(home, [suite, '--models', 'model-a,model-b', '--json'])).stdout);
  assert.deepEqual(unclear.models.map((model) => model.passed), [7, 3]);
  assert.equal(unclear.comparisons[0].better, null);
  assert.equal(unclear.comparisons[0].p, 0.21875);
  assert.equal(unclear.comparisons[0].verdict, 'Not enough evidence that either is better on this suite. With 10 cases, only large differences can be established.');
});

test('the small-suite warning stops at 30 cases, and three models are compared pair by pair with a caution', async (t) => {
  const engine = await startEngine(t, ({ model, question }) => (model === 'model-a' || Number(question.slice(1)) > 12 ? 'yes' : 'no'));
  const home = makeHome(t, localConfig(engine));
  const thirty = Array.from({ length: 30 }, (_, i) => ({ id: `c${i + 1}`, ask: `c${i + 1}`, context: 'none', expect: { includes: ['yes'] } }));
  const suite = writeSuite(home, { name: 'Thirty', cases: thirty });

  const report = JSON.parse((await runEval(home, [suite, '--models', 'model-a,model-b,model-c', '--json'])).stdout);
  assert.deepEqual(report.comparisons.map((c) => `${c.a}/${c.b}`), ['model-a/model-b', 'model-a/model-c', 'model-b/model-c']);
  assert.equal(report.comparisons[0].verdict, 'model-a did better on this suite (p < 0.001).', 'no small-suite sentence at 30 cases');
  assert.equal(report.comparisons[2].verdict, 'Not enough evidence that either is better on this suite.');
  assert.match(report.notes.join('\n'), /3 pairs of models were compared and the p-values are not corrected for that/);
});

// ---- what leaves the machine ----

// TEST-NET-3 (RFC 5737): an address literal that reads as remote, needs no DNS
// lookup, and is answered by the fetch stub below. Nothing reaches a network.
const REMOTE = '203.0.113.7';
const REMOTE_KEY = 'sk-test-never-printed-0123456789';

function stubRemoteEngine(t) {
  const requests = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (!url.startsWith(`https://${REMOTE}/`)) return original(input, init);
    requests.push({ url, body: JSON.parse(init.body) });
    const stream =
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Lisbon' }, finish_reason: 'stop' }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 3 } })}\n\n` +
      'data: [DONE]\n\n';
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return requests;
}

const remoteConfig = {
  setupComplete: true,
  providers: { ollama: { enabled: false }, openai: { enabled: true, baseUrl: `https://${REMOTE}`, apiKey: REMOTE_KEY } },
  defaults: { provider: 'openai', model: 'remote-model' },
  embeddings: { provider: 'ollama', model: '' },
};

test('a remote provider is refused before any request, and --allow-remote says what leaves', async (t) => {
  const requests = stubRemoteEngine(t);
  const home = makeHome(t, remoteConfig, seedWorkspace);
  const suite = writeSuite(home, {
    name: 'Remote',
    cases: [
      { id: 'a', ask: 'Which city do I live in?', expect: { includes: ['Lisbon'] } },
      { id: 'b', ask: 'Which city?', context: 'none', expect: { includes: ['Lisbon'] } },
    ],
  });

  await assert.rejects(runEval(home, [suite, '--runs', '2']), (err) => {
    assert.ok(err instanceof EvalUsageError);
    assert.match(err.message, /Refusing to run: this eval would send 4 chat requests to 203\.0\.113\.7, which is not on this machine/);
    assert.match(err.message, /no per-send approval is shown/);
    assert.match(err.message, /--allow-remote/);
    return true;
  });
  assert.equal(requests.length, 0, 'a refused eval sends nothing');

  const { stdout, stderr } = await runEval(home, [suite, '--runs', '2', '--allow-remote']);
  assert.equal(stderr.split('\n')[0], 'Leaving this machine (--allow-remote): 4 chat requests to 203.0.113.7.', 'said before the first request');
  assert.equal(requests.length, 4);
  assert.ok(requests[0].body.messages[0].content.includes(MEMORY), 'workspace context is what leaves');
  assert.equal(requests[0].body.temperature, 0);
  assert.equal('seed' in requests[0].body, false, 'an OpenAI-compatible endpoint is not sent a seed');
  assert.match(stdout, /on openai at 203\.0\.113\.7 \(remote\); temperature 0, no fixed seed/);
  assert.match(stdout, /Passed 2 of 2/);
  assert.equal((stdout + stderr).includes(REMOTE_KEY), false, 'the API key is never printed');
});

test('a local chat provider is still refused when retrieval would embed the questions on another machine', async (t) => {
  const engine = await startEngine(t);
  const config = {
    setupComplete: true,
    providers: {
      // Chat stays here (FreeToken on loopback); embeddings would go to an Ollama box elsewhere.
      freetoken: { enabled: true, baseUrl: engine.url, apiKey: '' },
      ollama: { enabled: true, baseUrl: `http://${REMOTE}:11434` },
    },
    defaults: { provider: 'freetoken', model: 'local-model' },
    embeddings: { provider: 'ollama', model: 'nomic-embed-text' },
  };
  const home = makeHome(t, config, seedWorkspace);
  const suite = writeSuite(home, {
    name: 'Embeddings',
    cases: [
      { id: 'a', ask: 'When does the lease renew?', expect: { includes: ['March'] } },
      { id: 'b', ask: 'Unrelated?', context: 'none', expect: { includes: ['ok'] } },
    ],
  });
  await assert.rejects(
    runEval(home, [suite, '--persona', 'Archivist']),
    /Refusing to run: this eval would send up to 1 question for retrieval embeddings to 203\.0\.113\.7:11434/
  );
  assert.equal(engine.requests.length, 0);
});

// ---- the command ----

test('usage mistakes are refused with a message that says what to do, before anything is sent', async (t) => {
  const engine = await startEngine(t);
  const home = makeHome(t, localConfig(engine));
  const suite = writeSuite(home, oneCase({}));
  const cases = [
    [[], /Usage: sovereign eval <suite\.json>/],
    [[suite, 'second.json'], /Usage: sovereign eval <suite\.json>/],
    [[suite, '--wat'], /Unknown eval option: --wat/],
    [[suite, '--runs', '6'], /--runs requires a whole number from 1 to 5/],
    [[suite, '--runs', '0'], /--runs requires a whole number from 1 to 5/],
    [[suite, '--runs'], /--runs requires a value/],
    [[suite, '--models', ' , '], /--models requires at least one model name/],
    [[suite, '--persona', 'Nobody'], /No persona named "Nobody"\. Available: Assistant, Engineer, Archivist/],
    [[path.join(home, 'missing.json')], /file not found/],
  ];
  for (const [args, message] of cases) {
    await assert.rejects(runEval(home, args), (err) => err instanceof EvalUsageError && message.test(err.message), args.join(' '));
  }
  assert.equal(engine.requests.length, 0);

  const noModel = makeHome(t, localConfig(engine, { defaults: { provider: 'ollama', model: '' } }));
  await assert.rejects(runEval(noModel, [writeSuite(noModel, oneCase({}))]), /No default model is selected\. Pass --models/);
  const disabled = makeHome(t, localConfig(engine, { providers: { ollama: { enabled: false, baseUrl: engine.url } } }));
  await assert.rejects(runEval(disabled, [writeSuite(disabled, oneCase({}))]), /default provider "ollama" is not enabled/);
});

test('a bad suite stops the run without creating a workspace', async (t) => {
  const home = makeTemp(t, 'fresh');
  const suite = writeSuite(home, oneCase({ expect: { includs: ['x'] } }));
  await assert.rejects(runEval(home, [suite]), /expect\.includs is not a known field/);
  assert.equal(fs.existsSync(path.join(home, 'data')), false);
});

test('an engine failure stops the run with no report, rather than scoring the cases that happened to work', async (t) => {
  const engine = await startEngine(t, ({ question }) => (question === 'q2' ? { status: 404, error: 'model "model-a" not found, try pulling it first' } : 'yes'));
  const home = makeHome(t, localConfig(engine));
  const suite = writeSuite(home, {
    name: 'Fails',
    cases: ['q1', 'q2', 'q3'].map((id) => ({ id, ask: id, context: 'none', expect: { includes: ['yes'] } })),
  });
  const out = [];
  await assert.rejects(
    runEvalCli(home, [suite], { out: (text) => out.push(text), err: () => {}, env: {} }),
    (err) => {
      assert.equal(err instanceof EvalUsageError, false, 'an engine failure is not a usage mistake');
      assert.match(err.message, /model-a failed on case "q2": Ollama error \(HTTP 404\): model "model-a" not found/);
      assert.match(err.message, /No report was produced/);
      return true;
    }
  );
  assert.deepEqual(out, []);
  assert.equal(engine.requests.length, 2, 'the run stopped at the failure');
});

test('the CLI exits 0 for a completed run whatever the score, with --json alone on stdout and progress on stderr', async (t) => {
  const engine = await startEngine(t, ({ question }) => (question === 'q1' ? 'yes' : 'no'));
  const home = makeHome(t, localConfig(engine));
  const suite = writeSuite(home, {
    name: 'From the shell',
    cases: ['q1', 'q2'].map((id) => ({ id, ask: id, context: 'none', expect: { includes: ['yes'] } })),
  });

  const json = await spawnCli([suite, '--json'], { home });
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.equal(report.suite.name, 'From the shell');
  assert.equal(report.models[0].passed, 1);
  assert.equal(report.models[0].total, 2);
  assert.equal(report.provider.local, true);
  assert.match(json.stderr, /Evaluating 1 model on "From the shell": 2 cases × 1 run, 2 requests to ollama\. Nothing is written to the workspace\./);
  assert.match(json.stderr, /model-a \[1\/2\] q1: pass/);
  assert.match(json.stderr, /model-a \[2\/2\] q2: fail/);

  const text = await spawnCli([suite], { home });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Passed 1 of 2 \(50%/);
  assert.doesNotMatch(text.stdout, /\[1\/2\]/, 'progress is not mixed into the report');

  const usage = await spawnCli([suite, '--runs', '9'], { home });
  assert.equal(usage.status, 1);
  assert.equal(usage.stdout, '');
  assert.match(usage.stderr, /Error: --runs requires a whole number from 1 to 5/);
  assert.match(usage.stderr, /Run "sovereign help" for usage\./);

  engine.reply = () => ({ status: 500, error: 'out of memory' });
  const broken = await spawnCli([suite, '--json'], { home });
  assert.equal(broken.status, 1);
  assert.equal(broken.stdout, '', 'a failed run prints no half report');
  assert.match(broken.stderr, /Error: model-a failed on case "q1": Ollama error \(HTTP 500\): out of memory/);

  const help = await spawnCli(['--help'], { home });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /eval <suite\.json> \[--models a,b\] \[--persona name\] \[--runs N\] \[--json\]/);
  assert.match(help.stdout, /--allow-remote/);
  assert.match(help.stdout, /sovereign eval init \[file\]/);
});

test('the CLI refuses a remote provider with a non-zero exit and nothing on stdout', async (t) => {
  const home = makeHome(t, remoteConfig);
  const suite = writeSuite(home, oneCase({}));
  const refused = await spawnCli([suite], { home });
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /Refusing to run: this eval would send 1 chat request to 203\.0\.113\.7/);
  assert.equal(refused.stderr.includes(REMOTE_KEY), false);
});

test('eval init writes a starter suite that validates, and never overwrites a file', async (t) => {
  const dir = makeTemp(t, 'init');
  const target = path.join(dir, 'mine.json');
  const first = await spawnCli(['init', target], { home: dir });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Wrote a starter suite to /);

  const written = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(typeof written._readme, 'string');
  assert.deepEqual(written, starterSuite());
  const suite = loadSuite(target);
  assert.ok(suite.cases.length >= 5);
  // The starter shows every expectation type and both contexts.
  const used = new Set(suite.cases.flatMap((testCase) => Object.keys(testCase.expect)));
  assert.deepEqual([...used].sort(), ['abstains', 'excludes', 'includes', 'includesAny', 'regex']);
  assert.deepEqual([...new Set(suite.cases.map((testCase) => testCase.context))].sort(), ['none', 'workspace']);
  assert.equal(fs.existsSync(path.join(dir, 'data')), false, 'init does not open a workspace');

  fs.writeFileSync(target, '{"mine":true}');
  const second = await spawnCli(['init', target], { home: dir });
  assert.equal(second.status, 1);
  assert.match(second.stderr, /already exists and was left untouched/);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"mine":true}');

  // With no file name it writes sovereign-eval.json in the current directory.
  const bare = await spawnCli(['init'], { home: dir, cwd: dir });
  assert.equal(bare.status, 0, bare.stderr);
  assert.ok(fs.existsSync(path.join(dir, 'sovereign-eval.json')));
});
