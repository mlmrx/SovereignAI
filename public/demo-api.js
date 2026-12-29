'use strict';
/* The command center, running in public on a workspace that does not exist.
 *
 * This file ships with the app but is INERT anywhere except the public demo
 * host: on your own machine it returns immediately and the real server answers
 * every call, byte for byte as before. On mysovereign.ai there is no server at
 * all, so it answers the app's own fetches from a fixture — which means the
 * page a visitor clicks through is the product's real app.html and app.js,
 * not a mock-up of them. Only the data is invented, and the banner says so.
 *
 * The fixture's resident is Atlas, the same scripted persona the other demo
 * surfaces use, so the whole playground tells one consistent fiction.
 */
(() => {
  if (!/(^|\.)mysovereign\.ai$|\.vercel\.app$/.test(location.hostname)) return;

  const now = Date.now();
  const ago = (days, hours = 0) => new Date(now - days * 864e5 - hours * 36e5).toISOString();
  const clone = (value) => JSON.parse(JSON.stringify(value));

  /* ---------------- the workspace ---------------- */
  const personas = [
    { id: 'p-atlas', name: 'Atlas', description: 'The everyday mind — direct, warm, cites its receipts.', system_prompt: 'You are the user\'s sovereign AI.', provider: null, model: null, temperature: null, use_memory: 1, use_knowledge: 1, use_tools: 0, created_at: ago(96), updated_at: ago(11) },
    { id: 'p-scribe', name: 'Scribe', description: 'Long-form drafting with the citations left in.', system_prompt: 'You draft carefully.', provider: null, model: null, temperature: 0.4, use_memory: 1, use_knowledge: 1, use_tools: 0, created_at: ago(90), updated_at: ago(30) },
    { id: 'p-ledger', name: 'Ledger', description: 'Money, renewals, and contracts. Nothing leaves the house.', system_prompt: 'You are precise about numbers.', provider: 'ollama', model: 'gemma4:e4b', temperature: 0.2, use_memory: 1, use_knowledge: 1, use_tools: 1, created_at: ago(74), updated_at: ago(6) },
  ];

  // valid_to / superseded_by / importance as the server returns them: m-0 was
  // replaced by m-2 and is kept for the record; importance is the writing
  // model's 1-10 rating, null where nobody rated (manual and pre-tracking rows).
  let memories = [
    { id: 'm-0', content: 'Ships on Windows 10, tests against WSL Ubuntu before every release.', created_at: ago(140), origin: 'extracted', source_conversation_id: 'c-0', updated_at: null, author_provider: 'ollama', author_model: 'gemma4:e4b', valid_to: ago(31), superseded_by: 'm-2', importance: 6 },
    { id: 'm-1', content: 'Prefers Friday demos with the whole team present.', created_at: ago(37), origin: 'manual', source_conversation_id: null, updated_at: null, author_provider: null, author_model: null, valid_to: null, superseded_by: null, importance: null },
    { id: 'm-2', content: 'Ships on Windows 11, tests against WSL Ubuntu before every release.', created_at: ago(31), origin: 'extracted', source_conversation_id: 'c-2', updated_at: null, author_provider: 'ollama', author_model: 'gemma4:e4b', valid_to: null, superseded_by: null, importance: 6 },
    { id: 'm-3', content: 'Decided in March to keep the mortgage variable — revisit if base rate passes 5%.', created_at: ago(29), origin: 'distilled', source_conversation_id: 'c-3', updated_at: null, author_provider: 'ollama', author_model: 'gemma4:e4b', valid_to: null, superseded_by: null, importance: 7 },
    { id: 'm-4', content: 'The studio lease renews every March; the notice window is 60 days.', created_at: ago(22), origin: 'distilled', source_conversation_id: 'c-4', updated_at: null, author_provider: 'ollama', author_model: 'gemma4:e4b', valid_to: null, superseded_by: null, importance: 7 },
    { id: 'm-5', content: 'Wants answers short, with the reasoning shown underneath.', created_at: ago(18), origin: 'extracted', source_conversation_id: 'c-1', updated_at: ago(4), author_provider: 'ollama', author_model: 'gemma4:e4b', valid_to: null, superseded_by: null, importance: 5 },
    { id: 'm-6', content: 'Allergic to penicillin — noted from the pharmacy import, not from chat.', created_at: ago(15), origin: 'distilled', source_conversation_id: null, updated_at: null, author_provider: 'ollama', author_model: 'gemma4:e4b', valid_to: null, superseded_by: null, importance: 10 },
    { id: 'm-7', content: 'Drinks too much espresso.', created_at: ago(240), origin: null, source_conversation_id: null, updated_at: null, author_provider: null, author_model: null, valid_to: null, superseded_by: null, importance: null },
    { id: 'm-8', content: 'Nephew\'s birthday is 12 October; he is into model trains this year.', created_at: ago(9), origin: 'manual', source_conversation_id: null, updated_at: null, author_provider: null, author_model: null, valid_to: null, superseded_by: null, importance: null },
  ];

  let documents = [
    { id: 'd-1', name: 'studio-lease-2026.pdf', size: 384_221, chunk_count: 42, embedded: 42, created_at: ago(46) },
    { id: 'd-2', name: 'insurance-policy-shield.pdf', size: 221_004, chunk_count: 28, embedded: 28, created_at: ago(40) },
    { id: 'd-3', name: 'board-minutes-q2.docx', size: 96_400, chunk_count: 17, embedded: 17, created_at: ago(24) },
    { id: 'd-4', name: 'mortgage-offer.pdf', size: 512_880, chunk_count: 55, embedded: 0, created_at: ago(12) },
    { id: 'd-5', name: 'warranty-espresso-machine.pdf', size: 48_120, chunk_count: 6, embedded: 6, created_at: ago(5) },
  ];

  const conversations = [
    { id: 'c-1', persona_id: 'p-atlas', title: 'How I want answers written', created_at: ago(40), updated_at: ago(18), distilled_at: ago(17) },
    { id: 'c-2', persona_id: 'p-atlas', title: 'Release checklist for 0.5', created_at: ago(33), updated_at: ago(31), distilled_at: ago(30) },
    { id: 'c-3', persona_id: 'p-ledger', title: 'Fixed or variable, one more time', created_at: ago(30), updated_at: ago(29), distilled_at: ago(28) },
    { id: 'c-4', persona_id: 'p-ledger', title: 'What the studio lease actually says', created_at: ago(23), updated_at: ago(22), distilled_at: ago(21) },
    { id: 'c-5', persona_id: 'p-scribe', title: 'Draft: letter to the insurer', created_at: ago(6), updated_at: ago(6), distilled_at: null },
  ];

  const said = (id, conversation_id, role, content, days) => ({ id, conversation_id, role, content, provider: role === 'assistant' ? 'ollama' : null, model: role === 'assistant' ? 'gemma4:e4b' : null, model_digest: role === 'assistant' ? 'sha256:46e0c10c039e' : null, tokens_in: null, tokens_out: null, created_at: ago(days), tool_calls: null });

  // The one reply in this fixture that used tools (Ledger has "Use tools" on).
  // Its dates are worked out here, the way date_calc works them out, so the
  // chips and the sentence agree whenever the demo is opened: the 1 March
  // that followed the day the question was asked, and 60 days before it.
  const leaseAsked = new Date(now - 23 * 864e5);
  const leaseYear = leaseAsked.getUTCFullYear() + (leaseAsked.getUTCMonth() >= 2 ? 1 : 0);
  const leaseRenewal = `${leaseYear}-03-01`;
  const leaseNotice = new Date(Date.UTC(leaseYear, 2, 1) - 60 * 864e5).toISOString().slice(0, 10);
  // As the server stores it: JSON text of { name, args, ok, summary } per call, never the results.
  const leaseLookups = JSON.stringify([
    { name: 'search_documents', args: { query: 'studio lease renewal notice' }, ok: true, summary: '3 passages' },
    { name: 'date_calc', args: { date: leaseRenewal, add_days: -60 }, ok: true, summary: leaseNotice },
  ]);
  const messages = {
    'c-1': [
      said('x-3', 'c-1', 'user', 'From now on, keep answers short and put the reasoning underneath, so I can skip it when I am in a hurry.', 40),
      said('x-4', 'c-1', 'assistant', 'Understood: the answer first, in a sentence or two, then the reasoning below it. I have kept that as a memory, so it holds in every conversation and not only this one.', 40),
    ],
    'c-2': [
      said('x-5', 'c-2', 'user', 'What is left on the release checklist for 0.5? I ship on Windows 11 and test against WSL Ubuntu before every release.', 33),
      said('x-6', 'c-2', 'assistant', 'Three items are open: run the full suite under WSL Ubuntu, rebuild the Windows installer, and read the export format notes against the changelog. The suite is the slow one, so start there.', 33),
    ],
    'c-3': [
      said('x-7', 'c-3', 'user', 'Fixed or variable on the mortgage — walk me through it one more time.', 30),
      said('x-8', 'c-3', 'assistant', 'On the offer you uploaded, the variable rate stays cheaper unless the base rate passes 5%. You decided in March to keep the mortgage variable and to revisit at that point; nothing in the offer has changed since.', 30),
    ],
    'c-5': [
      said('x-9', 'c-5', 'user', 'Draft a letter to the insurer asking why the annual premium went up.', 6),
      said('x-10', 'c-5', 'assistant', 'A first draft:\n\nDear Shield Insurance,\n\nI am writing about policy SH-40192. The annual premium on this year\'s renewal notice is higher than last year\'s, and the notice does not say why. Please send a breakdown of the change and confirm the renewal date.\n\nYours faithfully', 6),
    ],
    'c-4': [
      { id: 'x-1', conversation_id: 'c-4', role: 'user', content: 'When does the studio lease renew, and how long is the notice window?', provider: null, model: null, model_digest: null, tokens_in: null, tokens_out: null, created_at: ago(23), tool_calls: null },
      { id: 'x-2', conversation_id: 'c-4', role: 'assistant', content: `It renews every March, on the 1st, and the notice window is 60 days — so the last day to give notice is ${leaseNotice}.\n\nThat comes from clause 14 of studio-lease-2026.pdf, which I have indexed; the renewal date also matches a reminder that arrived in your inbox import.`, provider: 'ollama', model: 'gemma4:e4b', model_digest: 'sha256:46e0c10c039e', tokens_in: 2210, tokens_out: 96, created_at: ago(23), tool_calls: leaseLookups },
    ],
  };

  const lifeRecords = {
    counts: { total: 514 },
    // Field names follow what the Mind view actually reads (occurrences /
    // daysSinceLastSeen on the audit, merchant / daysAway / subject on the
    // radar) — a fixture that invents its own keys renders "undefined".
    audit: {
      estimatedMonthly: 268.4,
      recurring: [
        { merchant: 'IronWorks Gym', amount: 49, currency: 'USD', cadence: 'monthly', occurrences: 14, daysSinceLastSeen: 8, confidence: 'high' },
        { merchant: 'Shield Insurance', amount: 103.33, currency: 'USD', cadence: 'monthly', occurrences: 11, daysSinceLastSeen: 12, confidence: 'high' },
        { merchant: 'Adobe Creative Cloud', amount: 59.99, currency: 'USD', cadence: 'monthly', occurrences: 22, daysSinceLastSeen: 3, confidence: 'high' },
        { merchant: 'Cloud storage (2TB)', amount: 9.99, currency: 'USD', cadence: 'monthly', occurrences: 19, daysSinceLastSeen: 6, confidence: 'medium' },
        { merchant: 'Streaming bundle', amount: 46.09, currency: 'USD', cadence: 'monthly', occurrences: 9, daysSinceLastSeen: 2, confidence: 'medium' },
      ],
    },
    renewals: {
      undated: 3,
      upcoming: [
        { merchant: 'IronWorks Gym', daysAway: 29, amount: 588, currency: 'USD', subject: 'Your membership renews automatically — cancellation window closes in 1 day', confidence: 'high' },
        { merchant: 'Shield Insurance', daysAway: 12, amount: 1240, currency: 'USD', subject: 'Annual premium due — policy SH-40192', confidence: 'high' },
        { merchant: 'Passport (Home Office)', daysAway: 96, amount: null, currency: null, subject: 'Travel document expiry noted from a booking confirmation', confidence: 'medium' },
      ],
    },
  };

  // What the AI knows now: everything a newer fact has not replaced. Counts,
  // the Mind view and the portfolio describe these, exactly as the server does.
  const current = () => memories.filter((m) => !m.valid_to);
  const byOrigin = () => {
    const c = { manual: 0, extracted: 0, distilled: 0, tool: 0, untracked: 0 };
    for (const m of current()) c[m.origin && c[m.origin] !== undefined ? m.origin : 'untracked']++;
    return c;
  };

  const FIXTURES = () => ({
    '/api/status': {
      name: 'Atlas', version: '0.5.0', uptimeSeconds: 82_400,
      counts: { personas: personas.length, conversations: conversations.length, documents: documents.length, memories: current().length, training_projects: 1 },
      defaults: { provider: 'ollama', model: 'gemma4:e4b' },
      setupComplete: true,
      encryptedAtRest: false,
    },
    '/api/config': {
      name: 'Atlas', host: '127.0.0.1', port: 4321, authToken: '••••••••',
      providers: {
        ollama: { enabled: true, baseUrl: 'http://localhost:11434' },
        freetoken: { enabled: true, baseUrl: 'http://127.0.0.1:1919', apiKey: '' },
        openai: { enabled: false, baseUrl: 'https://api.openai.com', apiKey: '' },
        anthropic: { enabled: true, baseUrl: 'https://api.anthropic.com', apiKey: '••••••••' },
      },
      defaults: { provider: 'ollama', model: 'gemma4:e4b' },
      embeddings: { provider: 'ollama', model: 'nomic-embed-text' },
      memory: { autoExtract: true, extractLocalOnly: true, extractionModel: 'gemma4:e4b', minImportance: 3, keepSuperseded: true },
      privacy: { outgoingPreview: 'ask', outgoingPreviewTrusted: [], mask: { enabled: false, terms: [], patterns: [] }, remoteMemory: 'relevant' },
      ledger: { enabled: true },
      training: { enabled: false, baseUrl: 'http://127.0.0.1:7331', authToken: '', allowRemote: false, allowInsecurePrivateNetwork: false },
      limits: { historyChars: 24_000, ragChunks: 6, maxTokens: 32_000, contextTokens: 0 },
      trustedExtensionOrigins: [], setupComplete: true,
    },
    '/api/mind': {
      name: 'Atlas',
      memories: { ...byOrigin(), total: current().length, superseded: memories.length - current().length, recent: current().slice(0, 5).map(clone) },
      imports: { platforms: [{ platform: 'chatgpt', conversations: 212 }, { platform: 'claude', conversations: 64 }], conversations: 276, undistilled: 0 },
      documents: { count: documents.length, embedded: documents.filter((d) => d.embedded > 0).length },
    },
    '/api/personas': personas,
    '/api/conversations': conversations,
    '/api/memories': memories,
    '/api/documents': documents,
    '/api/life': lifeRecords,
    '/api/providers': [
      { id: 'ollama', label: 'Ollama', enabled: true, configured: true, local: true, ok: true, detail: 'Ollama 0.40.26 · 3 models' },
      { id: 'freetoken', label: 'FreeToken', enabled: true, configured: true, local: true, ok: true, detail: 'FreeToken 0.2.5 · serving gemma-4-26B-A4B-it' },
      { id: 'openai', label: 'OpenAI-compatible', enabled: false, configured: false, local: false },
      { id: 'anthropic', label: 'Anthropic (Claude)', enabled: true, configured: true, local: false, ok: true, detail: 'key present' },
    ],
    '/api/models': [{ provider: 'ollama', models: [
      { id: 'gemma4:e4b', label: 'gemma4:e4b', digest: '46e0c10c039e019119339687c3c1757cc81b9da49709a3b3924863ba87ca666e' },
      { id: 'granite4.2:8b', label: 'granite4.2:8b', digest: '28f8fd6cdc677661426adab9338ce3c013d7e69a5bea9e704b36418a2f4ef7cf' },
      { id: 'nomic-embed-text:latest', label: 'nomic-embed-text:latest', digest: '0a109f422b47e3a30ba2b10eca18548e944e8a23073ee3f3e947ec8f4d0d0c0e' },
    ] }],
    '/api/model-recipes': [
      { id: 'r-1', name: 'atlas-terse', base: 'gemma4:e4b', status: 'built', created_at: ago(20) },
    ],
    '/api/portfolio': { markdown: '# Atlas — portfolio\n\n_A seed crystal of this workspace: memories with provenance, personas, and a knowledge inventory. Paste it into any AI you will ever use._\n\n## Memories (' + current().length + ')\n' + current().map((m) => `- ${m.content} _(${m.origin || 'origin unknown'})_`).join('\n') },
    '/api/search': [
      { id: 'k-1', documentId: 'd-1', document: 'studio-lease-2026.pdf', content: 'STUDIO LEASE AGREEMENT — 2026. Clause 3. Term. The initial term runs twelve months from 1 March 2026. Clause 14. Renewal. This agreement renews automatically for successive one-year terms each March unless either party gives written notice of non-renewal no later than sixty (60) days before the renewal date. Rent for any renewal term increases by the lesser of 3% or the published CPI figure. Clause 15. Deposit. The security deposit of two months’ rent is held in a separate account and returned within 30 days of move-out, less documented damages.', score: 0.48, method: 'keyword', rank: 1.63, coverage: 1, terms: ['lease', 'renew'], focus: 'Clause 14. Renewal. This agreement renews automatically for successive one-year terms each March unless either party gives written notice of non-renewal no later than sixty (60) days before the renewal date.' },
      { id: 'k-2', documentId: 'd-5', document: 'ops-meeting-2026-08-12.md', content: 'Ops meeting, 12 August 2026. Lease: renewal window opens in January; decide by 1 January whether to give notice (60 days before 1 March). Ask landlord about the CPI clause. Insurance: renewal quote due in October; get two comparison quotes. Subscriptions audit: cancel the two design tools nobody used since May.', score: 0.55, method: 'keyword', rank: 1.55, coverage: 1, terms: ['lease', 'renew'], focus: 'Lease: renewal window opens in January; decide by 1 January whether to give notice (60 days before 1 March). Ask landlord about the CPI clause.' },
      { id: 'k-3', documentId: 'd-2', document: 'insurance-policy-shield.pdf', content: 'SHIELD CONTENTS INSURANCE — POLICY SCHEDULE. The policy term runs twelve months from the commencement date stated in the schedule and renews on written confirmation. Studio equipment is covered up to $40,000 per event; the excess is $500. Claims must be lodged within 14 days.', score: 1, method: 'keyword', rank: 1.5, coverage: 0.5, terms: ['renew'], focus: 'The policy term runs twelve months from the commencement date stated in the schedule and renews on written confirmation. Studio equipment is covered up to $40,000 per event; the excess is $500.' },
    ],
    // The starter shelf and the sizing hint as a 32 GB / RTX 4060 (8 GB) box
    // sees them — generated from the real sizing rules, not hand-tuned. Before
    // these existed the demo answered {} and the shelf threw a TypeError.
    '/api/model-shelf': {
      curatedAt: '2026-12',
      note: 'A dated, opinionated starter shelf — not a leaderboard. The landscape churns monthly: verify current versions and licenses on Hugging Face before relying on an entry. Weight licenses belong to their publishers. Sizes are the Ollama library’s Q4 downloads where it lists one and a rule of thumb otherwise; the newest Ollama tags here need Ollama 0.40.25 or later.',
      sizedAgainst: 'this machine',
      gpu: { vramGB: 8, name: 'NVIDIA GeForce RTX 4060', vendor: 'nvidia', unifiedMemory: false, source: 'nvidia-smi' },
      roles: [
        { role: 'everyday-chat', label: 'Everyday chat', job: 'The default local brain: general questions, drafting, summarizing.', models: [
          { base: 'gemma4:e4b', hf: 'google/gemma-4-E4B-it', paramsB: 8, downloadGB: 6.6, license: 'Apache-2.0', why: 'Google’s small Gemma 4, under Apache-2.0 where Gemma 3 carried use restrictions: image input, a 128K context, 140+ languages. Its card counts 4.5B effective parameters, 8B with embeddings — and the 8B is what you download.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 6.6, sizedBy: 'download', fit: 'fits', engineEnabled: null },
          { base: 'qwen3.5:9b', hf: 'Qwen/Qwen3.5-9B', paramsB: 9, downloadGB: 6.6, license: 'Apache-2.0', why: 'More headroom when you have the RAM: thinking on by default, image input, a 262K native context.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 6.6, sizedBy: 'download', fit: 'fits', engineEnabled: null },
          { base: 'granite4.2:3b', hf: 'ibm-granite/granite-4.2-3b', paramsB: 3, downloadGB: 2.2, license: 'Apache-2.0', why: 'IBM’s small text model for modest machines: a 128K context, and thinking you can turn down or off.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 2.2, sizedBy: 'download', fit: 'fits', engineEnabled: null },
        ] },
        { role: 'memory-cognition', label: 'Memory & cognition', job: 'The model that WRITES your memory: auto-extraction and distillation. Small, fast, and local — pair it with \'cognition stays home\'.', models: [
          { base: 'qwen3.5:2b', hf: 'Qwen/Qwen3.5-2B', paramsB: 2, downloadGB: 1.9, license: 'Apache-2.0', why: 'Small, permissive, and non-thinking by default per its card — the right shape for a job that runs after every exchange.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 1.9, sizedBy: 'download', fit: 'fits', engineEnabled: null },
          { base: 'qwen3.5:4b', hf: 'Qwen/Qwen3.5-4B', paramsB: 4, downloadGB: 3.3, license: 'Apache-2.0', why: 'The step up when the 2B misses nuance. Thinking is on by default, so each pass takes longer.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 3.3, sizedBy: 'download', fit: 'fits', engineEnabled: null },
          { base: 'lfm3:1.7b', hf: 'LiquidAI/LFM3-1.7B', paramsB: 1.7, downloadGB: 1.1, license: 'LFM Open License v1.0 (custom — commercial use only under US$10M annual revenue; read it)', why: 'Liquid AI’s on-device model: a 256K context, built for tool calling and structured output. Reasoning is on by default, and its own card says switching it off “can be inconsistent”.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 1.1, sizedBy: 'download', fit: 'fits', engineEnabled: null },
        ] },
        { role: 'reasoning', label: 'Reasoning & analysis', job: 'Multi-step thinking on your own hardware: plans, math, tricky questions.', models: [
          { base: 'qwen3.8:27b', hf: 'Qwen/Qwen3.8-27B', paramsB: 27, downloadGB: 18, license: 'Apache-2.0', why: 'Still the newest dense Qwen: thinking mode, image input, a 262K native context. An 18 GB download at Q4 — tight on a 32 GB machine, comfortable from 48.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 18, sizedBy: 'download', fit: 'tight', engineEnabled: null },
          { base: 'muse-glimmer-1.5:30b', hf: 'meta-models/Muse-Glimmer-1.5-30B', paramsB: 29.6, downloadGB: 19, license: 'Apache-2.0', why: 'Meta’s open dense model, published December 2026: text, image and video in, a context past a million tokens, reasoning effort you set per request. 19 GB at Q4 — the edge of what 32 GB holds.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 19, sizedBy: 'download', fit: 'tight', engineEnabled: null },
          { base: 'granite4.2:8b', hf: 'ibm-granite/granite-4.2-8b', paramsB: 8, downloadGB: 5.3, license: 'Apache-2.0', why: 'The mid-size step for a 16 GB machine: text only, a 128K context, full thinking by default.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 5.3, sizedBy: 'download', fit: 'fits', engineEnabled: null },
          { base: 'phi4-mini', hf: 'microsoft/Phi-4-mini-instruct', paramsB: 3.8, downloadGB: 2.5, license: 'MIT', why: 'Structured reasoning in 3.8B parameters, MIT weights. An older pick that stays because nothing has replaced it: no Phi-5 has shipped.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 2.5, sizedBy: 'download', fit: 'fits', engineEnabled: null },
        ] },
        { role: 'coding', label: 'Coding', job: 'Code completion and questions inside the editor integrations.', models: [
          { base: 'qwen2.5-coder:7b', hf: 'Qwen/Qwen2.5-Coder-7B-Instruct', paramsB: 7.6, downloadGB: 4.7, license: 'Apache-2.0', why: 'From 2024 and still the small dedicated code model here: Qwen has shipped no smaller coder since.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 4.7, sizedBy: 'download', fit: 'fits', engineEnabled: null },
          { base: 'qwen2.5-coder:1.5b', hf: 'Qwen/Qwen2.5-Coder-1.5B-Instruct', paramsB: 1.5, downloadGB: 1, license: 'Apache-2.0', why: 'Fast-enough completions on machines without a GPU.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 1, sizedBy: 'download', fit: 'fits', engineEnabled: null },
          { base: 'devstral-small-2:24b', hf: 'mistralai/Devstral-Small-2-24B-Instruct-2512', paramsB: 24, downloadGB: 15, license: 'Apache-2.0', why: 'Mistral’s coding-agent model, for when you have the memory: a 256K context and image input. 15 GB at Q4 — tight on 32 GB.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 15, sizedBy: 'download', fit: 'tight', engineEnabled: null },
        ] },
        { role: 'embeddings', label: 'Embeddings (semantic search)', job: 'Powers knowledge retrieval. Set it under Settings → Knowledge embeddings; BM25 keyword search always works without it.', models: [
          { base: 'nomic-embed-text', hf: 'nomic-ai/nomic-embed-text-v1.5', paramsB: 0.14, downloadGB: 0.3, license: 'Apache-2.0', why: 'The default: small, solid, permissive.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 0.3, sizedBy: 'download', fit: 'fits', engineEnabled: null },
          { base: 'embeddinggemma-2:270m', hf: 'google/embeddinggemma-2', paramsB: 0.27, downloadGB: 0.4, license: 'Apache-2.0', why: 'Google’s 2026 embedder in its text-only size: 100+ languages, an 8K-token window per its card, 768 dimensions you can truncate.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 0.4, sizedBy: 'download', fit: 'fits', engineEnabled: null },
          { base: 'bge-m3', hf: 'BAAI/bge-m3', paramsB: 0.57, downloadGB: 1.2, license: 'MIT', why: 'Stronger multilingual retrieval when your documents aren’t only English.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 1.2, sizedBy: 'download', fit: 'fits', engineEnabled: null },
        ] },
        { role: 'vision', label: 'Vision (experimental)', job: 'Describe or read images locally.', models: [
          { base: 'minicpm-v4.6:1b', hf: 'openbmb/MiniCPM-V-4.6', paramsB: 1.3, downloadGB: 1.6, license: 'Apache-2.0', why: 'Small image understanding in a 1.6 GB download. It takes the place of moondream, which the Ollama library last updated two years ago.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 1.6, sizedBy: 'download', fit: 'fits', engineEnabled: null },
          { base: 'gemma4:12b', hf: 'google/gemma-4-12B-it', paramsB: 12, downloadGB: 8, license: 'Apache-2.0', why: 'Multimodal chat with real quality: image input, a 256K context, configurable thinking. Tight on 16 GB, comfortable from 24.', architecture: 'dense', engine: 'ollama', approxGBAtQ4: 8, sizedBy: 'download', fit: 'fits', engineEnabled: null },
        ] },
        { role: 'frontier-moe', label: 'Frontier-class, locally (sparse MoE)', engine: 'freetoken', job: 'Big sparse models on one gaming GPU plus host RAM: the experts live in RAM and only the few active per token hit the GPU. Served by FreeToken, except the entries marked Ollama, which ship as GGUF and Ollama pulls directly — pick one as your default model rather than as a recipe base.', models: [
          { base: 'Qwen/Qwen4-35B-A3B', hf: 'Qwen/Qwen4-35B-A3B', paramsB: 35, activeParamsB: 3, architecture: 'moe', license: 'Apache-2.0', why: 'Alibaba’s December 2026 sparse model: 35B of experts with about 3B active per token, a million-token native context, image input. It also carries a 20B n-gram embedding table, about 19 GiB, which FreeToken reads from disk instead of holding in RAM — so it sizes like a 35B model: comfortable from 48 GB, borderline at 32.', engine: 'freetoken', approxGBAtQ4: 21, sizedBy: 'rule', fit: 'too-big', engineEnabled: true, approxActiveGBAtQ4: 1.8, gpuFit: 'fits' },
          { base: 'openai/gpt-oss-20b', hf: 'openai/gpt-oss-20b', paramsB: 21, activeParamsB: 3.6, architecture: 'moe', license: 'Apache-2.0', why: 'OpenAI’s open-weight reasoning model in its native MXFP4 — about 13 GB on disk, with real chain-of-thought.', engine: 'freetoken', approxGBAtQ4: 12.6, sizedBy: 'rule', fit: 'fits', engineEnabled: true, approxActiveGBAtQ4: 2.2, gpuFit: 'fits' },
          { base: 'google/gemma-4-26B-A4B-it', hf: 'google/gemma-4-26B-A4B-it', paramsB: 25.2, activeParamsB: 3.8, architecture: 'moe', license: 'Apache-2.0', why: 'Google’s sparse Gemma 4: strong multilingual chat, and FreeToken serves its image input as well as its text.', engine: 'freetoken', approxGBAtQ4: 15.1, sizedBy: 'rule', fit: 'tight', engineEnabled: true, approxActiveGBAtQ4: 2.3, gpuFit: 'fits' },
          { base: 'openai/gpt-oss-120b', hf: 'openai/gpt-oss-120b', paramsB: 117, activeParamsB: 5.1, architecture: 'moe', license: 'Apache-2.0', why: 'Near-frontier reasoning on a single desktop GPU — its experts are ~70 GB at Q4, and every one of them must live in host RAM.', engine: 'freetoken', approxGBAtQ4: 70.2, sizedBy: 'rule', fit: 'too-big', engineEnabled: true, approxActiveGBAtQ4: 3.1, gpuFit: 'fits' },
          { base: 'qwen4:35b-a3b', hf: 'Qwen/Qwen4-35B-A3B', paramsB: 35, activeParamsB: 3, downloadGB: 37, architecture: 'moe', engine: 'ollama', license: 'Apache-2.0', why: 'The same Qwen4 as Ollama pulls it: one 37 GB download with the embedding table included, sized here as if all of it must stay resident — tight on 64 GB of RAM, comfortable from 96.', approxGBAtQ4: 37, sizedBy: 'download', fit: 'too-big', engineEnabled: null, approxActiveGBAtQ4: 1.8, gpuFit: null },
          { base: 'nemotron-3.5-lightning:30b', hf: 'nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16', paramsB: 30, activeParamsB: 3, downloadGB: 25, architecture: 'moe', engine: 'ollama', license: 'OpenMDW-1.1 (commercial use allowed)', why: 'NVIDIA’s sparse hybrid (Mamba-2, attention, and MoE layers): 30B of experts, 3B active per token, a context of up to 1M tokens. Its Q4 build is a 25 GB download — more than its parameter count suggests — so 48 GB of RAM is tight and 64 comfortable.', approxGBAtQ4: 25, sizedBy: 'download', fit: 'too-big', engineEnabled: null, approxActiveGBAtQ4: 1.8, gpuFit: null },
          { base: 'lfm2.5:24b', hf: 'LiquidAI/LFM2.5-24B-A2B', paramsB: 24, activeParamsB: 2.45, downloadGB: 15, architecture: 'moe', engine: 'ollama', license: 'LFM Open License v1.0 (custom — commercial use only under US$10M annual revenue; read it)', why: 'Liquid AI’s sparse model, the lightest on this tier: 24B total with about 2.5B active per token, text only, and it always thinks before it answers. 15 GB at Q4 — tight on 32 GB.', approxGBAtQ4: 15, sizedBy: 'download', fit: 'tight', engineEnabled: null, approxActiveGBAtQ4: 1.5, gpuFit: null },
        ] },
      ],
    },
    '/api/model-recommendation': {
      hardware: { totalMemoryGB: 32 },
      corpus: { documents: 4, totalDocumentChars: 182400, memories: 8 },
      modelFit: { applies: true, totalMemoryGB: 32, budgetGB: 19.2, quant: 'Q4_K_M', approxParamsB: 32, label: '~32B at Q4_K_M', reasoning: 'This device reports 32 GB of memory. Reserving headroom for the OS, this app, and the context window, roughly 19.2 GB is usable for model weights — room for a model of up to about 32B at Q4_K_M. That is the ceiling, not the comfortable size: the starter shelf marks each entry as fitting, tight, or too big for this machine, from its real download where one is listed. Larger context windows or running other memory-heavy apps at the same time will eat into this.' },
      fineTuning: { suggested: false, exampleCount: 0, reasoning: 'No approved training dataset yet. Retrieval (knowledge base + memory) already covers most personalization — Fine-Tuning Studio is worth it once you have a reviewed, locked set of examples that show the model *how* to respond, not just facts for it to draw on.' },
      gpu: { vramGB: 8, name: 'NVIDIA GeForce RTX 4060', vendor: 'nvidia', unifiedMemory: false, source: 'nvidia-smi' },
      sparseFit: { applies: true, largest: { base: 'google/gemma-4-26B-A4B-it', paramsB: 25.2, activeParamsB: 3.8 }, reasoning: 'Sparse (MoE) models change the ceiling: with FreeToken, this machine’s 32 GB of RAM can hold the experts of google/gemma-4-26B-A4B-it (25.2B total) while the 8 GB GPU runs the ~3.8B active set. See the frontier tier on the starter shelf.' },
    },
  });

  /* ---------------- the activity ledger ----------------
     A short chain in the shapes the server returns. The acts are invented
     like the rest of this workspace, but the chain is real: each hash is
     computed here, in the visitor's browser, by the server's own rule
     (SHA-256 of prev_hash, seq, at, kind and the canonical JSON, joined by
     newlines), so Verify recomputes something rather than reciting "ok".
     Every `data` object below is written with its keys already sorted,
     which is what makes JSON.stringify the canonical form here. */
  const LEDGER_ACTS = [
    [ago(31), 'memory.add', { authorModel: 'gemma4:e4b', authorProvider: 'ollama', id: 'm-2', origin: 'extracted' }],
    [ago(22, 2), 'remote.send', { bytes: 2890, conversationId: 'c-4', documentIds: ['d-1'], host: 'api.anthropic.com', memoryIds: ['m-4', 'm-9'], model: 'claude-sonnet-5', provider: 'anthropic' }],
    [ago(12), 'document.add', { chunks: 55, id: 'd-4' }],
    [ago(6, 3), 'remote.send', { bytes: 721, conversationId: 'c-5', documentIds: [], host: 'api.anthropic.com', memoryIds: ['m-4', 'm-9'], model: 'claude-sonnet-5', provider: 'anthropic' }],
    [ago(4), 'memory.edit', { id: 'm-5' }],
    [ago(3), 'config.change', { keys: ['memory.extractLocalOnly'] }],
    [ago(2), 'memory.strike', { id: 'm-9', sentTo: [{ host: 'api.anthropic.com', lastAt: ago(6, 3), times: 2 }] }],
    [ago(1), 'ledger.checkpoint', { hash: '', seq: 7 }],
  ];

  async function sha256Hex(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  let ledgerRows = null;
  async function ledgerChain() {
    if (ledgerRows) return ledgerRows;
    const rows = [];
    let prev = '0'.repeat(64);
    for (const [at, kind, fields] of LEDGER_ACTS) {
      const seq = rows.length + 1;
      // The checkpoint names the entry it signed, so its hash is only known here.
      const data = JSON.stringify(kind === 'ledger.checkpoint' ? { ...fields, hash: rows[fields.seq - 1].hash } : fields);
      const hash = await sha256Hex(`${prev}\n${seq}\n${at}\n${kind}\n${data}`);
      rows.push({ seq, at, kind, data, prev_hash: prev, hash });
      prev = hash;
    }
    ledgerRows = rows;
    return rows;
  }

  async function verifyLedgerChain() {
    const rows = await ledgerChain();
    let prev = '0'.repeat(64);
    for (const row of rows) {
      const hash = await sha256Hex(`${row.prev_hash}\n${row.seq}\n${row.at}\n${row.kind}\n${row.data}`);
      if (row.prev_hash !== prev || hash !== row.hash) {
        return { ok: false, entries: rows.length, head: { seq: rows.length, hash: rows[rows.length - 1].hash }, brokenAt: row.seq, reason: `entry ${row.seq} was changed after it was written` };
      }
      prev = row.hash;
    }
    return { ok: true, entries: rows.length, head: { seq: rows.length, hash: prev } };
  }

  async function ledgerListing(url) {
    const rows = await ledgerChain();
    const params = new URL(url, location.href).searchParams;
    const kind = params.get('kind');
    const limit = Math.min(Number(params.get('limit')) || 50, 500);
    const entries = rows.filter((row) => !kind || row.kind === kind).reverse().slice(0, limit)
      .map((row) => ({ ...row, data: JSON.parse(row.data) }));
    return { enabled: true, head: { seq: rows.length, hash: rows[rows.length - 1].hash }, entries };
  }

  /* Where a memory has been, from the remote sends above that name it. */
  async function memoryTrail(id) {
    const hosts = new Map();
    for (const row of await ledgerChain()) {
      const data = JSON.parse(row.data);
      if (row.kind !== 'remote.send' || !data.memoryIds.includes(id)) continue;
      const seen = hosts.get(data.host);
      if (seen) { seen.times++; seen.lastAt = row.at; }
      else hosts.set(data.host, { host: data.host, times: 1, firstAt: row.at, lastAt: row.at });
    }
    return { sentTo: [...hosts.values()] };
  }

  /* ---------------- scripted answers ---------------- */
  const ANSWERS = [
    {
      match: /lease|renew|notice|studio/i,
      sources: [{ documentId: 'd-1', name: 'studio-lease-2026.pdf', excerpt: 'clause 14 — renews annually each March, sixty (60) days written notice' }],
      memories: [{ id: 'm-4', content: 'The studio lease renews every March; the notice window is 60 days.' }],
      text: 'The studio lease renews each **March**, and the notice window is **60 days** — so the last useful date to give notice is the end of December.\n\nI am reading clause 14 of `studio-lease-2026.pdf`, which is indexed on this machine, and a memory you kept in July says the same thing. Both are cited beside this answer: the document I retrieved, and the memory I recalled.\n\nNothing here was inferred. If I had nothing to retrieve, I would say so instead of guessing.',
    },
    {
      match: /subscription|spend|money|renewal|gym|cost/i,
      sources: [],
      memories: [{ id: 'm-4', content: 'The studio lease renews every March; the notice window is 60 days.' }],
      text: 'Your recurring spend comes to about **$268 a month**, across five subscriptions I found in your own inbox export — no bank connection, no credentials, just the archive you already had a legal right to.\n\nThe one worth acting on: **IronWorks Gym** auto-renews in 29 days at $588, and the cancellation window closes tomorrow. That was mined from a booking confirmation, and the evidence excerpt is attached to the record.',
    },
    {
      match: /memory|remember|receipt|provenance|know about me/i,
      sources: [],
      memories: [
        { id: 'm-2', content: 'Ships on Windows 11, tests against WSL Ubuntu before every release.' },
        { id: 'm-7', content: 'Drinks too much espresso.' },
      ],
      text: 'I hold **8 durable memories** about you, and each one can answer *says who?*\n\nTwo examples, both cited beside this answer. One was extracted from a conversation and names the model that wrote it — `ollama/gemma4:e4b`. The other predates provenance tracking entirely, so it honestly reads **origin unknown**; we refuse to backfill a plausible guess.\n\nOpen **Memory** in the sidebar to see all eight with their receipts, and strike any of them. Striking zeroes the bytes on disk — in a real install, not here.',
    },
    {
      match: /.*/,
      sources: [],
      memories: [],
      text: 'This is the **real command center** — the same `app.html` and `app.js` a running SovereignAI serves — but there is no server behind this page, so my voice is scripted and the workspace is invented.\n\nWhat is genuinely real is everything around this message: the navigation, the Mind view and its provenance counts, the memory ledger with its receipts, the knowledge atlas, the settings.\n\nTry asking about **the lease**, **subscriptions**, or **what you remember about me** — or run the real thing with one command and ask it anything at all.',
    },
  ];

  /* ---------------- the fetch stand-in ---------------- */
  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
  });

  function sseStream(packets) {
    const encoder = new TextEncoder();
    return new ReadableStream({
      async start(controller) {
        for (const [event, data, delay] of packets) {
          await new Promise((r) => setTimeout(r, delay));
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        }
        controller.close();
      },
    });
  }

  function chatResponse(body) {
    const answer = ANSWERS.find((a) => a.match.test(body.message || '')) || ANSWERS[ANSWERS.length - 1];
    const persona = personas.find((p) => p.id === body.personaId) || personas[0];
    const words = answer.text.split(/(?<=\s)/);
    const packets = [['meta', {
      conversationId: body.conversationId || 'c-demo',
      conversationTitle: (body.message || 'New conversation').slice(0, 48),
      persona: persona.name,
      provider: 'ollama',
      model: 'gemma4:e4b',
      sources: answer.sources,
      memories: answer.memories,
      // Local provider: nothing left the machine, so there is no receipt.
      outgoing: null,
    }, 120]];
    for (const w of words) packets.push(['delta', { text: w }, 16]);
    packets.push(['done', {
      usage: { input_tokens: 1840 + words.length, output_tokens: words.length },
      modelDigest: 'sha256:46e0c10c039e',
      stopReason: 'end_turn',
    }, 60]);
    return new Response(sseStream(packets), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  /* The customs declaration, as the demo's local default provider sees it:
     Ollama on localhost, so nothing leaves and the app never has to open the
     dialog — but the manifest is here, shaped exactly like the server's. */
  function previewManifest(body) {
    const answer = ANSWERS.find((a) => a.match.test(body.message || '')) || ANSWERS[ANSWERS.length - 1];
    const persona = personas.find((p) => p.id === body.personaId) || personas[0];
    const message = body.message || '';
    const history = (messages[body.conversationId] || []).map((m) => ({ role: m.role, content: m.content }));
    // The notes as the server sends them: oldest first, each with the day it
    // was recorded.
    const recalled = answer.memories
      .map((m) => ({ ...m, date: (memories.find((row) => row.id === m.id)?.created_at || '').slice(0, 10) || null }))
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const notes = recalled.length
      ? ['Relevant long-term notes the user asked you to remember. They are listed oldest first, each with the date it was recorded; a later note is newer and wins when two disagree:\n' + recalled.map((m) => `- ${m.date ? `[${m.date}] ` : ''}${m.content}`).join('\n')]
      : [];
    const system = [persona.system_prompt, ...notes].join('\n\n---\n\n');
    const context = [{ role: 'system', content: system }, ...history, { role: 'user', content: message }];
    const chars = context.reduce((sum, m) => sum + m.content.length, 0);
    return {
      provider: { id: 'ollama', label: 'Ollama', local: true, host: 'localhost:11434' },
      model: 'gemma4:e4b',
      parts: {
        system,
        memories: recalled,
        sources: answer.sources.map((s) => ({ documentId: s.documentId, title: s.name, excerpt: s.excerpt, score: 0.82, method: 'hybrid' })),
        history,
        message,
      },
      totals: { chars, bytes: new TextEncoder().encode(JSON.stringify(context)).length, approxTokens: Math.ceil(chars / 4), messages: context.length },
      extraction: { provider: 'ollama', model: 'gemma4:e4b', local: true },
      // The demo's provider is local: every current note is read and none is held back.
      memoryPolicy: null,
      // Masking is off in the demo and the provider is local: nothing is substituted.
      masked: [],
      maskMap: [],
    };
  }

  /* Search across conversations, answered the way the server answers it: a
     real term match over this fixture's own conversations and messages, in
     the server's response shape. Smaller than the server's on purpose — a
     dozen messages need no BM25 index, so order here is coverage of the
     typed terms and then the title, and the excerpt is a window around the
     first match rather than the densest sentence. What counts as a term and
     as a match follows the server: three letters or more, not a filler
     word, equal or a prefix form of at least four letters. */
  const FILLER = new Set(['the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'her', 'was', 'one', 'our', 'out', 'has', 'had', 'his', 'how', 'its', 'let', 'may', 'she', 'too', 'use', 'who', 'why', 'did', 'does', 'from', 'have', 'into', 'more', 'most', 'that', 'than', 'them', 'then', 'they', 'this', 'what', 'when', 'where', 'which', 'while', 'with', 'will', 'would', 'your', 'about', 'there', 'these', 'those', 'should', 'could']);
  const wordsOf = (text) => String(text || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1);
  const covers = (word, term) => word === term || (Math.min(word.length, term.length) >= 4 && (word.startsWith(term) || term.startsWith(word)));

  function excerpt(content, terms) {
    const text = String(content).replace(/\s+/g, ' ').trim();
    if (text.length <= 240) return text;
    const lower = text.toLowerCase();
    const first = terms.map((term) => lower.indexOf(term)).filter((at) => at >= 0).sort((a, b) => a - b)[0] || 0;
    const from = Math.max(0, Math.min(first - 80, text.length - 240));
    return text.slice(from, from + 240).trim();
  }

  function searchConversations(query, limit) {
    const terms = [...new Set(wordsOf(query).filter((word) => word.length >= 3 && !FILLER.has(word)))];
    if (!terms.length) return { query, terms, searched: 0, truncated: false, results: [] };
    const covered = (text) => { const words = wordsOf(text); return terms.filter((term) => words.some((word) => covers(word, term))); };
    const found = [];
    for (const conversation of conversations) {
      const inTitle = covered(conversation.title);
      const hits = (messages[conversation.id] || [])
        .map((message) => ({ message, terms: covered(message.content) }))
        .filter((hit) => hit.terms.length)
        .sort((a, b) => b.terms.length - a.terms.length)
        .slice(0, 3);
      if (!hits.length && !inTitle.length) continue;
      found.push({
        rank: hits.length ? 1 + hits[0].terms.length / terms.length + (inTitle.length ? 0.15 : 0) : inTitle.length / terms.length,
        group: {
          conversationId: conversation.id,
          title: conversation.title,
          updatedAt: conversation.updated_at,
          personaId: conversation.persona_id,
          ...(conversation.source_platform ? { sourcePlatform: conversation.source_platform } : {}),
          hits: hits.map((hit) => ({ messageId: hit.message.id, role: hit.message.role, createdAt: hit.message.created_at, focus: excerpt(hit.message.content, hit.terms), terms: hit.terms })),
        },
      });
    }
    found.sort((a, b) => b.rank - a.rank);
    return {
      query,
      terms,
      searched: Object.values(messages).reduce((count, list) => count + list.length, 0),
      truncated: false,
      results: found.slice(0, limit).map((entry) => entry.group),
    };
  }

  const REFUSED = 'Not in the demo — this page has no server behind it. Run the real thing and it works.';
  const realFetch = window.fetch.bind(window);

  window.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    if (!url.startsWith('/api/')) return realFetch(input, init);

    const method = (init.method || 'GET').toUpperCase();
    const path = url.split('?')[0];
    let body = {};
    try { body = init.body ? JSON.parse(init.body) : {}; } catch { /* not JSON */ }

    if (path === '/api/chat' && method === 'POST') return chatResponse(body);
    if (path === '/api/chat/preview' && method === 'POST') return json(previewManifest(body));

    if (method === 'GET') {
      if (path === '/api/ledger') return json(await ledgerListing(url));
      if (path === '/api/ledger/verify') return json(await verifyLedgerChain());
      const trail = path.match(/^\/api\/memories\/(.+)\/trail$/);
      if (trail) return json(await memoryTrail(decodeURIComponent(trail[1])));
      const table = FIXTURES();
      if (table[path]) return json(table[path]);
      // Before the single-conversation match below, which would otherwise
      // take "search" for a conversation id.
      if (path === '/api/conversations/search') {
        const asked = new URLSearchParams(url.split('?')[1] || '');
        const query = (asked.get('q') || '').trim();
        if (!query) return json({ error: 'q is required' }, 400);
        return json(searchConversations(query, Math.min(50, Math.max(1, Number(asked.get('limit')) || 20))));
      }
      const conversation = path.match(/^\/api\/conversations\/(.+)$/);
      if (conversation) {
        const found = conversations.find((c) => c.id === conversation[1]) || conversations[0];
        return json({ ...found, messages: messages[found.id] || [] });
      }
      return json({});
    }

    // Writes are simulated locally so the interface behaves honestly: a memory
    // you add appears, a memory you strike is gone. Nothing leaves the browser
    // and a reload restores the fixture.
    if (path === '/api/memories' && method === 'POST') {
      const created = { id: `m-${Date.now()}`, content: body.content || '', created_at: new Date().toISOString(), origin: 'manual', source_conversation_id: null, updated_at: null, author_provider: null, author_model: null, valid_to: null, superseded_by: null, importance: null };
      memories = [created, ...memories];
      return json(created);
    }
    // Restore: a replaced memory becomes current again; the note that replaced
    // it is left alone. Same answers as the server: 404 unknown, 409 not replaced.
    const restoreId = path.match(/^\/api\/memories\/([^/]+)\/restore$/);
    if (restoreId && method === 'POST') {
      const found = memories.find((m) => m.id === restoreId[1]);
      if (!found) return json({ error: 'Memory not found' }, 404);
      if (!found.valid_to) return json({ error: 'This memory is current; only a superseded memory can be restored' }, 409);
      memories = memories.map((m) => (m.id === found.id ? { ...m, valid_to: null, superseded_by: null } : m));
      return json(memories.find((m) => m.id === found.id));
    }
    const memoryId = path.match(/^\/api\/memories\/([^/]+)$/);
    if (memoryId) {
      if (method === 'DELETE') {
        // Striking a note clears pointers to it; what it replaced stays replaced.
        memories = memories
          .filter((m) => m.id !== memoryId[1])
          .map((m) => (m.superseded_by === memoryId[1] ? { ...m, superseded_by: null } : m));
        return json({ ok: true });
      }
      if (method === 'PUT' || method === 'PATCH') {
        memories = memories.map((m) => (m.id === memoryId[1] ? { ...m, content: body.content ?? m.content, updated_at: new Date().toISOString() } : m));
        return json(memories.find((m) => m.id === memoryId[1]) || {});
      }
    }
    const documentId = path.match(/^\/api\/documents\/(.+)$/);
    if (documentId && method === 'DELETE') { documents = documents.filter((d) => d.id !== documentId[1]); return json({ ok: true }); }

    return json({ error: REFUSED }, 501);
  };

  /* ---------------- put the demo inside the website ----------------
     The app owns the whole viewport by design, which on the public host left
     a visitor with no way back out to the site. The same shared header every
     other page carries is injected above it — real links, not a back button —
     and the app is pushed down to make room. The shell's own stylesheet is
     used rather than a copy, so this frame can never drift from the others.
     shell.js is deliberately NOT loaded: it would stamp a data-theme onto a
     UI that has its own appearance. */
  const NAV = [
    ['/', 'Home'],
    ['/watch', 'Why'],
    ['/playground', 'What'],
    ['/command-center', 'How'],
    ['/sovereignty', 'Ledger'],
    ['/blog', 'Blog'],
  ];

  function siteHeader() {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/shell.css';
    document.head.appendChild(link);

    // The same visit counter the rest of the site loads from shell.js, which
    // this page deliberately does not load. It is reached only on the public
    // host (everything below the guard at the top of this file is), and the
    // bar at the bottom of the page says it is counting.
    if (/(^|\.)mysovereign\.ai$/.test(location.hostname)) {
      const counter = document.createElement('script');
      counter.defer = true;
      counter.src = '/_vercel/insights/script.js';
      document.head.appendChild(counter);
    }

    const header = document.createElement('header');
    header.className = 'shell-bar';
    header.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:9998';

    const inner = document.createElement('div');
    inner.className = 'shell-in';

    const brand = document.createElement('a');
    brand.className = 'shell-brand';
    brand.href = '/';
    brand.innerHTML = '<svg viewBox="0 0 100 100" aria-hidden="true"><path fill="#d97757" d="M50 4 90 27v46L50 96 10 73V27z"/><path fill="#1b1a18" d="M34 29h34v10H45v7h18v10H45v7h23v10H34z"/></svg> SovereignAI';

    const nav = document.createElement('nav');
    nav.className = 'shell-links';
    for (const [href, label] of NAV) {
      const a = document.createElement('a');
      a.href = href;
      a.textContent = label;
      if (href === '/command-center') a.setAttribute('aria-current', 'page');
      nav.appendChild(a);
    }
    const cta = document.createElement('a');
    cta.className = 'shell-cta';
    cta.href = '/#install';
    cta.textContent = 'Run it';
    nav.appendChild(cta);

    inner.append(brand, nav);
    header.appendChild(inner);
    document.body.prepend(header);
    return { header, stylesheet: link };
  }

  /* ---------------- say what this is, unmissably ---------------- */
  function honestyBar() {
    const bar = document.createElement('div');
    bar.setAttribute('role', 'status');
    bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:9998;display:flex;gap:14px;align-items:center;justify-content:center;flex-wrap:wrap;padding:9px 16px;background:var(--shell-mass);border-top:1px solid var(--shell-terra);color:var(--shell-ink);font:12.5px/1.5 ui-monospace,Consolas,monospace';
    const label = document.createElement('span');
    label.innerHTML = '<b style="color:var(--shell-terra)">how it works</b> — the real interface, an invented workspace. No server behind this page. Visits are counted, without cookies.';
    const back = document.createElement('a');
    back.href = '/playground';
    back.textContent = '⬡ more of the playground';
    back.style.cssText = 'color:var(--shell-dim);text-decoration:none';
    bar.append(label, back);
    document.body.appendChild(bar);
    return bar;
  }

  addEventListener('DOMContentLoaded', () => {
    const { header, stylesheet } = siteHeader();
    const bar = honestyBar();
    // The app sizes itself to the viewport, so give the two bars their room
    // out of the body box rather than letting them cover the interface. Both
    // bars wrap onto a second line on a phone, so their room is measured
    // rather than assumed: a fixed 47px left the app's top edge under the
    // header at narrow widths.
    document.body.style.boxSizing = 'border-box';
    const fit = () => {
      document.body.style.paddingTop = `${header.offsetHeight || 47}px`;
      document.body.style.paddingBottom = `${bar.offsetHeight || 40}px`;
    };
    fit();
    stylesheet.addEventListener('load', fit);
    addEventListener('load', fit);
    addEventListener('resize', fit);
  });
})();
