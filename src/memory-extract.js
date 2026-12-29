import { getProvider, isLocalProviderEndpoint, providerEndpointHost } from './providers/index.js';
import { appendLedger } from './ledger.js';
import { headWithin, maskerForSend } from './privacy/mask.js';
import { contentWords, sharesWord } from './words.js';

/**
 * Memory that keeps time (ADR-28): the write path is extract, then reconcile.
 *
 *   1. One model call proposes facts (JSON under a schema on Ollama, "- fact"
 *      lines everywhere else), each with an importance from 1 to 10.
 *   2. Node drops what is not worth a model's attention: facts rated below
 *      `memory.minImportance`, facts that open with a pronoun, and duplicates
 *      of a current memory (token-set similarity — no model involved).
 *   3. A fact that overlaps current memories goes to ONE more model call for
 *      the whole batch, which answers add / none / replace N per fact. Node
 *      validates that answer strictly: anything it cannot read means "add".
 *   4. A replaced memory is superseded (kept, dated, never sent to a model
 *      again) rather than left standing beside the fact that outdated it.
 *
 * Known limits, stated here because this is where they apply:
 *   - Overlap is lexical. "Lives in Berlin" and "moved to Lisbon" share no
 *     words, so they are never compared and both stay current; the dated,
 *     oldest-first prompt (src/chat.js) is what tells the model which is newer.
 *   - The reconcile verdict is a model's judgement. A wrong "replace" retires
 *     a memory that was still true (it stays restorable in the Memory view
 *     unless `memory.keepSuperseded` is off); a wrong "none" drops a new fact.
 *     How often a contradiction is caught depends on the model: in manual
 *     runs against a local Ollama, a 1B model answered "add" where an 8B
 *     model answered "replace". A missed one leaves both notes current.
 *   - A memory is dated by when it was recorded. A fact distilled from an old
 *     imported conversation therefore carries the day it was distilled, not
 *     the day it was said.
 *   - Reconciling costs a second model call per exchange or conversation
 *     whenever a proposed fact overlaps a current memory.
 */

const DEFAULT_MIN_IMPORTANCE = 3;
const DUPLICATE_SIMILARITY = 0.8;
const MAX_NEIGHBOURS = 8;
const MIN_SHARED_TOKENS = 2;
const FACT_MIN_CHARS = 8;
const FACT_MAX_CHARS = 300;

// Asked of Ollama only (its /api/chat `format` field); see providers/ollama.js.
const FACTS_SCHEMA = {
  type: 'object',
  properties: {
    facts: {
      type: 'array',
      items: {
        type: 'object',
        properties: { fact: { type: 'string' }, importance: { type: 'integer' } },
        required: ['fact', 'importance'],
      },
    },
  },
  required: ['facts'],
};

const DECISIONS_SCHEMA = {
  type: 'object',
  properties: {
    decisions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          fact: { type: 'integer' },
          action: { type: 'string', enum: ['add', 'none', 'replace'] },
          target: { type: 'integer' },
        },
        required: ['fact', 'action'],
      },
    },
  },
  required: ['decisions'],
};

// The wording was chosen by running it, not by taste. On seven imported
// conversations an 8B local model under the earlier, shorter rules missed the
// one standing instruction in them ("keep answers short"), wrote "has a
// specific trigger to review the mortgage" without the trigger, guessed a
// profession, and made one person another's nephew. Under these rules, at
// temperature 0, the same model kept the instruction and the trigger's value
// and guessed nothing. It still records an occasional one-off request and a
// date the assistant worked out; a 1B model still invents. Rules lower the
// rate. They do not make a small model a careful reader, which is why every
// note names the model that wrote it and can be edited or struck.
const FACT_RULES =
  'Rules:\n' +
  "- Record only what the USER said about themselves, their people, their work, or their decisions. The assistant's turns are there for context: never record something only the assistant said, suggested, or worked out.\n" +
  '- Keep the specifics the user gave: every name, number, date, amount, place, and condition belongs in the fact. A fact that leaves its value out is useless: do not write it.\n' +
  '- Do not guess, infer, or generalise. If the user did not say it, it is not a fact.\n' +
  '- An instruction about how the user wants to be answered is a fact: record it.\n' +
  '- What the user asked for just this once (a list, ideas, a draft) is not a fact about them: leave it out.\n' +
  '- Each fact must stand alone: begin it with "The user" or with the name of the person or thing it is about, and when it is about another person say who they are to the user. Do not write "he", "she", "it", or "they" unless the same fact names who or what that is.\n' +
  '- Write each fact as one complete sentence. One fact per decision or event: do not restate it in other words or split it into its parts.\n' +
  '- Rate how much it matters that this is remembered: 1-2 for a passing detail that will not matter next month; 3-5 for useful background, such as what the user works on or with; 6-8 for a standing preference or instruction, a decision, a commitment, or a person close to the user; 9-10 for health, safety, or identity.\n';

// How the other speaker is named in a memory-writing prompt. The label does
// part of the first rule's work: in the same trial, facts lifted from the
// assistant's own checklist stopped appearing once its turns were marked.
const ASSISTANT_LABEL = 'Assistant (context only, not a source of facts)';

const FACTS_AS_LINES =
  'Output one fact per line, each starting with "- " and ending with its rating as "(importance N)". ' +
  'If there is nothing durable, output exactly: NONE';

const FACTS_AS_JSON =
  'Answer with JSON only, in this shape: {"facts": [{"fact": "<one complete sentence>", "importance": <1 to 10>}]}. ' +
  'If there is nothing durable, answer {"facts": []}.';

const RECONCILE_SYSTEM =
  'You keep the long-term memory of a personal AI consistent. Each NEW fact below is followed by a numbered list of ' +
  'EXISTING memories that may be about the same thing. For each new fact choose exactly one action:\n' +
  '- add: the new fact is new information.\n' +
  '- none: the existing memories already say it.\n' +
  '- replace: the new fact makes ONE existing memory out of date (same subject, with a newer or contradicting value). ' +
  "Give that memory's number.\n" +
  'If you are not sure, choose add.\n';

// No placeholder and no worked example: a small model copies either one
// back, and a copied example could read as a real decision.
const DECISIONS_AS_LINES =
  "Answer with one line per new fact and nothing else: the new fact's number, a colon, then the word add, none, or replace. " +
  "After replace, write the existing memory's number.";

const DECISIONS_AS_JSON =
  'Answer with JSON only, in this shape: {"decisions": [{"fact": <new fact number>, "action": "add" | "none" | "replace", ' +
  '"target": <existing memory number, only for replace>}]}.';

/*
 * Masking (ADR-29) for the calls that WRITE memory. When the model that would
 * write is on a remote endpoint and `privacy.mask` is on, the instruction and
 * the prompt (the known notes and the exchange) leave with placeholders, and
 * what the model returns is restored on this machine before a single fact is
 * parsed, compared or stored. A local endpoint is not touched. Same limits as
 * chat: only the listed terms and the ticked patterns are substituted, and a
 * placeholder the model rewrote beyond recognition is stored as it came back.
 *
 * `head` is the budget cut these prompts already made (the first N
 * characters of a note list, a message, a title) — moved, when the call is
 * masked, so that it never falls inside a value that would be substituted and
 * leaves half of it readable.
 */
function maskedCall(config, { local }) {
  const masker = maskerForSend(config, { local });
  return {
    leaving: (text) => (masker ? masker.mask(text) : text),
    restored: (text) => (masker ? masker.unmask(text) : text),
    head: (text, max) => headWithin(masker, text, max),
  };
}

/**
 * Auto memory extraction (opt-in): after a chat exchange, ask the model to
 * distill durable facts about the user and store them as memory notes.
 * Fire-and-forget — failures are silent, chat latency is never affected.
 */
// What the memory-writer reads in place of an answer that was built from
// retrieved files (ADR-31). Text in a file can be written by anyone — a
// forwarded email, a downloaded PDF — and an answer that quotes it would carry
// it into memory as if the person had said it. Their own message is still read.
const REPLY_WITHHELD = '[reply withheld: it drew on the user\'s files, and a file is not something the user said]';

export async function autoExtractMemories({
  store,
  config,
  providerId = config.defaults.provider,
  model,
  userMessage,
  assistantReply,
  replyDrewOnFiles = false,
  conversationId = null,
}) {
  const target = extractionTarget(config, { providerId, model });
  if (!target) return;

  const mask = maskedCall(config, { local: target.local });
  const system =
    'You maintain the long-term memory of a personal AI. From the exchange, extract at most 3 NEW durable facts ' +
    'worth remembering about the user: stable preferences, identity, projects, decisions, or corrections. ' +
    'Ignore small talk, one-off questions, and anything already known.\n' +
    FACT_RULES;
  const policy = notePolicy(config, { local: target.local });
  const known = knownBlock(store, {
    items: 30,
    maxChars: 3000,
    head: mask.head,
    policy,
    // What the notes are matched against is what the writer will read anyway.
    about: `${userMessage} ${replyDrewOnFiles ? '' : assistantReply}`,
  });
  const prompt =
    `Already known:\n${known.text}\n\nExchange:\nUser: ${mask.head(userMessage, 2000)}\n` +
    `${ASSISTANT_LABEL}: ${replyDrewOnFiles ? REPLY_WITHHELD : mask.head(assistantReply, 1500)}\n\nNew durable facts:`;

  await extractAndReconcile({
    store,
    config,
    writer: target,
    mask,
    system,
    prompt,
    knownIds: known.ids,
    quoteNotes: policy !== 'none',
    maxFacts: 3,
    origin: 'extracted',
    sourceConversationId: conversationId,
    // A live exchange is happening now: nothing in memory is newer than it.
    live: true,
  });
}

/**
 * Which model would WRITE memory after an exchange, given the provider and
 * model that answered the chat — or null when auto-extraction would skip:
 * the target is not configured, or "cognition stays home" refuses a remote
 * one. The cognition role (`memory.extractionModel`) overrides both: a
 * dedicated extraction model, usually small and local, owns memory-writing
 * regardless of which model handled the chat. Shared with the outgoing
 * preview (ADR-26) so the declaration names the model that would really run.
 */
export function extractionTarget(config, { providerId = config.defaults.provider, model } = {}) {
  if (config.memory?.extractionModel) {
    providerId = config.defaults.provider;
    model = config.memory.extractionModel;
  }
  const provider = getProvider(providerId);
  const cfg = config.providers[providerId];
  if (!provider.isConfigured(cfg)) return null;
  // Cognition stays home: with extractLocalOnly on, a remote provider may
  // chat, but it may not WRITE memory. Skipping (not erroring) is the
  // fire-and-forget path's contract; the Mind view surfaces the policy.
  const local = isLocalProviderEndpoint(providerId, cfg);
  if (config.memory?.extractLocalOnly && !local) return null;
  const effectiveModel = model || (providerId === config.defaults.provider ? config.defaults.model : undefined);
  return { providerId, provider, cfg, model: effectiveModel, local };
}

/**
 * Distill durable memories out of one whole (typically imported) conversation.
 * Unlike autoExtractMemories this is a deliberate foreground operation
 * ("sovereign distill" / import-chat --distill): errors propagate to the
 * caller so a CLI run can report exactly which conversation failed instead of
 * silently marking it done. Returns the facts that were actually added.
 */
export async function distillConversationMemories({
  store,
  config,
  providerId = config.defaults.provider,
  model,
  conversation,
  messages,
  signal,
}) {
  if (config.memory?.extractionModel) {
    providerId = config.defaults.provider;
    model = config.memory.extractionModel;
  }
  const provider = getProvider(providerId);
  const cfg = config.providers[providerId];
  if (!provider.isConfigured(cfg)) {
    throw new Error(`Provider "${providerId}" is not configured; configure it in Settings or pass a different provider`);
  }
  const local = isLocalProviderEndpoint(providerId, cfg);
  // Deliberate foreground operation → fail loudly, never silently downgrade.
  if (config.memory?.extractLocalOnly && !local) {
    throw new Error(
      `memory.extractLocalOnly is enabled and provider "${providerId}" is not a local endpoint — ` +
        'distillation writes long-term memory and is restricted to models running on hardware you control. ' +
        'Point the default provider at a local endpoint, or disable the restriction in Settings.'
    );
  }

  const mask = maskedCall(config, { local });
  const transcript = boundedTranscript(messages, { cut: mask.head });
  if (!transcript) return [];

  const system =
    'You maintain the long-term memory of a personal AI. The user imported this conversation from another AI platform. ' +
    'Extract at most 5 NEW durable facts about the user worth remembering permanently: stable preferences, identity, ' +
    'projects, decisions, or corrections. Ignore small talk, one-off questions, assistant knowledge, and anything ' +
    'already known.\n' +
    FACT_RULES;
  const policy = notePolicy(config, { local });
  const known = knownBlock(store, { items: 40, maxChars: 4000, head: mask.head, policy, about: transcript });
  const prompt = `Already known:\n${known.text}\n\nImported conversation${conversation.title ? ` "${mask.head(conversation.title, 200)}"` : ''}:\n${transcript}\n\nNew durable facts:`;

  const effectiveModel = model || (providerId === config.defaults.provider ? config.defaults.model : undefined);
  return extractAndReconcile({
    store,
    config,
    writer: { providerId, provider, cfg, model: effectiveModel },
    mask,
    system,
    prompt,
    knownIds: known.ids,
    quoteNotes: policy !== 'none',
    maxFacts: 5,
    origin: 'distilled',
    sourceConversationId: conversation.id,
    // An imported conversation was said when it happened, not today.
    live: false,
    saidAt: conversation.updated_at ?? conversation.created_at,
    signal,
  });
}

/**
 * The shared write path. Both model calls finish before anything is written,
 * and every write lands in one transaction: a provider failure half-way
 * leaves memory exactly as it was. Returns the facts that were added.
 */
async function extractAndReconcile({ store, config, writer, mask, system, prompt, knownIds = [], quoteNotes = true, maxFacts, origin, sourceConversationId, live, saidAt, signal }) {
  const structured = writer.provider.id === 'ollama';
  // What every model call on this path shares: the configured context window,
  // the masker (ADR-29; a no-op for a local writer), and where to write the
  // ledger line when the writer is not on this machine.
  const call = { store, mask, conversationId: sourceConversationId, contextTokens: config.limits?.contextTokens, signal };
  const answer = await complete(writer, {
    ...call,
    system: `${system}${structured ? FACTS_AS_JSON : FACTS_AS_LINES}`,
    prompt,
    format: structured ? FACTS_SCHEMA : undefined,
    // The "already known" notes quoted in the prompt.
    memoryIds: knownIds,
  });

  const minImportance = config.memory?.minImportance ?? DEFAULT_MIN_IMPORTANCE;
  // The writer answered in placeholders. Each fact is restored after parsing,
  // not before: a restored value holding a quote would break the JSON.
  const proposed = parseFacts(answer, { structured })
    .map((candidate) => ({ ...candidate, fact: mask.restored(candidate.fact) }))
    .filter((candidate) => standsAlone(candidate.fact))
    // An unrated fact (importance null) is kept: no rating is not a low rating.
    .filter((candidate) => candidate.importance === null || candidate.importance >= minImportance)
    .slice(0, maxFacts);
  if (!proposed.length) return [];

  const active = store.listActiveMemories().map((memory) => ({ memory, tokens: tokenSet(memory.content) }));
  const candidates = dropDuplicates(proposed, active);
  if (!candidates.length) return [];

  for (const candidate of candidates) candidate.neighbours = neighboursOf(candidate, active);
  const contested = candidates.filter((candidate) => candidate.neighbours.length > 0);
  // Asking the writer whether a new fact replaces an old one means quoting the
  // old one to it. With remote notes set to "none" that is not allowed, so the
  // question is not asked: the new fact is added and the old one stays, each
  // with its date, as when a model misses a contradiction.
  const decisions = contested.length && quoteNotes ? await reconcile(writer, contested, { structured, call }) : new Map();

  const keepSuperseded = config.memory?.keepSuperseded ?? true;
  const added = [];
  store.atomic(() => {
    for (const candidate of candidates) {
      const decision = decisions.get(candidate) ?? { action: 'add' };
      if (decision.action === 'none') continue;
      let outdated = null;
      if (decision.action === 'replace') {
        const verdict = replaceVerdict(store, decision.target, { live, saidAt });
        if (verdict === 'older') continue;
        if (verdict === 'replace') outdated = decision.target;
      }
      const memory = store.addMemory(candidate.fact, {
        origin,
        sourceConversationId,
        authorProvider: writer.providerId,
        authorModel: writer.model || null,
        importance: candidate.importance,
      });
      if (outdated) {
        // keepSuperseded off is the overwrite behaviour: the old note goes
        // through the ordinary delete path, so secure_delete zeroes it.
        if (keepSuperseded) store.supersedeMemory(outdated.id, memory.id);
        else store.deleteMemory(outdated.id);
      }
      added.push(candidate.fact);
    }
  });
  return added;
}

/**
 * Whether a model's "replace" may be carried out against `target`:
 *   'replace' — retire the target in favour of the new fact;
 *   'add'     — keep both (the new fact is added, the target stays current);
 *   'older'   — the new fact is the stale one; it is not stored at all.
 */
function replaceVerdict(store, target, { live, saidAt }) {
  // The model answered a moment ago; the person may have struck or restored
  // something since. Read the row again inside the transaction.
  const current = store.getMemory(target.id);
  if (!current || current.valid_to !== null) return 'add';
  // Trust rule: a machine-written fact never retires what the person typed
  // ('manual'), nor a note recorded before provenance existed (NULL — it may
  // well have been typed). Both stay current beside the new fact, and the
  // person decides in the Memory view.
  if (current.origin === 'manual' || current.origin === null) return 'add';
  // A live exchange is the newest evidence there is. An imported
  // conversation is not: it was said when the conversation happened, which
  // may be years before the memory it seems to contradict. When either date
  // cannot be read, nothing is retired and both notes stay current.
  if (live) return 'replace';
  const said = Date.parse(saidAt);
  const held = Date.parse(statedAt(store, current));
  if (!Number.isFinite(said) || !Number.isFinite(held)) return 'add';
  return said >= held ? 'replace' : 'older';
}

/**
 * When the thing a memory records was said, as far as the store can tell:
 * the source conversation's last activity for a distilled memory whose
 * conversation still exists, otherwise the day the memory was recorded.
 */
function statedAt(store, memory) {
  if (memory.origin === 'distilled' && memory.source_conversation_id) {
    const conversation = store.getConversation(memory.source_conversation_id);
    if (conversation) return conversation.updated_at ?? conversation.created_at;
  }
  return memory.created_at;
}

async function complete(writer, { system, prompt, format, signal, contextTokens, store, mask, conversationId, memoryIds = [] }) {
  // As it leaves: placeholders in place when the writer is remote and masking
  // is on. The ledger line and the request are built from the same text.
  const sent = { system: mask.leaving(system), prompt: mask.leaving(prompt) };
  // Recorded as the request is handed to the provider, like a chat send: a
  // call that then fails to connect is still on record as sent.
  if (store && !isLocalProviderEndpoint(writer.providerId, writer.cfg)) {
    recordRemoteExtract(store, { providerId: writer.providerId, cfg: writer.cfg, model: writer.model, ...sent, conversationId, memoryIds });
  }
  let out = '';
  const stream = writer.provider.chatStream({
    cfg: writer.cfg,
    model: writer.model,
    system: sent.system,
    messages: [{ role: 'user', content: sent.prompt }],
    maxTokens: 1024,
    // Writing memory is transcription, not composition: the most likely
    // reading, the same every time. (Anthropic is left at its default, as in
    // chat: some of its models refuse a temperature.)
    temperature: writer.provider.id === 'anthropic' ? undefined : 0,
    contextTokens,
    signal,
    // Only Ollama is ever handed a schema; the other providers would ignore it.
    ...(format ? { format } : {}),
  });
  for await (const part of stream) {
    if (part.type === 'delta') out += part.text;
  }
  return out;
}

/**
 * Which notes a memory-writing request may quote (ADR-31). A writer on this
 * machine is shown every current note. A remote one follows the same setting
 * as remote chat, `privacy.remoteMemory`: only the notes that share a word
 * with the text being read (the default), all of them, or none.
 */
function notePolicy(config, { local }) {
  return local ? 'all' : config.privacy?.remoteMemory ?? 'relevant';
}

/**
 * The "already known" block of a memory-writing prompt, and the ids of the
 * memories whose text is in it. Current memories only: a superseded note is
 * never shown to a model again. The block is cut at `maxChars`, so a memory
 * counts when any of its text made it in. Those ids go on the ledger line
 * for a remote extraction: a memory shown to a remote model as context has
 * been sent to that host, whichever feature sent it. `policy` and `about`
 * narrow the block for a remote writer (see notePolicy).
 */
function knownBlock(store, { items, maxChars, head, policy = 'all', about = '' }) {
  if (policy === 'none') return { text: '(none)', ids: [] };
  let memories = store.listActiveMemories({ limit: items });
  if (policy === 'relevant') {
    const words = contentWords(about, 400);
    memories = memories.filter((memory) => sharesWord(memory.content, words));
  }
  const ids = [];
  let offset = 0;
  for (const memory of memories) {
    // "- " precedes the text, so its first character sits two past the line start.
    if (offset + 2 >= maxChars) break;
    ids.push(memory.id);
    offset += memory.content.length + 3;
  }
  // `head` is the budget cut, moved off a value the masker would substitute.
  return { text: head(memories.map((m) => `- ${m.content}`).join('\n'), maxChars) || '(none)', ids };
}

/**
 * The ledger line for memory-writing that ran on a remote provider (ADR-30):
 * the host, the model, the size of the prompt as it crosses the wire, and
 * the ids of the memories it quoted. Never the exchange or the notes
 * themselves. Local memory-writing is not recorded, for the reason local
 * chat is not. Extraction and reconciliation are two calls, so a remote
 * writer leaves up to two lines per exchange.
 */
function recordRemoteExtract(store, { providerId, cfg, model, system, prompt, conversationId, memoryIds }) {
  const context = [{ role: 'system', content: system }, { role: 'user', content: prompt }];
  appendLedger(store, 'remote.extract', {
    provider: providerId,
    host: providerEndpointHost(cfg),
    model: model || null,
    bytes: Buffer.byteLength(JSON.stringify(context), 'utf8'),
    conversationId,
    memoryIds,
  });
}

/** Facts as { fact, importance | null }. JSON when it was asked for and is valid; "- fact" lines otherwise. */
function parseFacts(text, { structured }) {
  return (structured ? parseFactsJson(text) : null) ?? parseFactLines(text);
}

/**
 * The schema-constrained answer, checked again in Node: a schema fixes the
 * shape a model emits, not whether a server honoured it. Returns null (so
 * the line parser gets its turn) when the text is not the JSON asked for.
 */
function parseFactsJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(text.trim());
  } catch {
    return null;
  }
  if (!isObject(parsed) || !Array.isArray(parsed.facts)) return null;
  const facts = [];
  for (const item of parsed.facts) {
    if (!isObject(item) || typeof item.fact !== 'string') return null;
    const fact = item.fact.replace(/\s+/g, ' ').trim();
    if (!validFactText(fact)) continue;
    facts.push({ fact, importance: clampImportance(item.importance) });
  }
  return facts;
}

/** tolerate model quirks: "- fact" / "• fact" / "* fact" lines, stray NONE entries, an optional trailing "(importance N)" */
function parseFactLines(text) {
  const facts = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*[-•*]\s+(.+)$/);
    if (!match) continue;
    let fact = match[1].trim();
    let importance = null;
    const rated = fact.match(/[\s\-–—:]*\(importance:?\s*(\d{1,3})(?:\s*\/\s*10)?\)\s*$/i);
    if (rated) {
      importance = clampImportance(Number(rated[1]));
      fact = fact.slice(0, rated.index).trim();
    }
    if (validFactText(fact)) facts.push({ fact, importance });
  }
  return facts;
}

// Length, and at least three words: under a JSON schema a small model has
// been seen to answer with labels ("Studio Rent", "The user") instead of
// sentences, and a label is not a fact anyone can act on.
function validFactText(fact) {
  if (fact.length < FACT_MIN_CHARS || fact.length > FACT_MAX_CHARS || /^NONE\b/i.test(fact)) return false;
  return fact.split(/\s+/).length >= 3;
}

/** 1 to 10, or null when the model gave no usable number (stored as unrated, never guessed). */
function clampImportance(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(10, Math.max(1, Math.round(value)));
}

/**
 * The prompt asks for facts that stand alone; a small model does not always
 * comply ("He is interested in model trains."). A fact that OPENS with a
 * third-person pronoun cannot have named its subject first, so it is dropped
 * here. This catches only that opening position — a dangling pronoun later
 * in a sentence is left to the prompt. "It" is not on the list: "It is
 * important to the user that…" is a legitimate opening.
 */
function standsAlone(fact) {
  return !/^(he|she|they|him|her|hers|his|them|their|theirs)\b/i.test(fact);
}

/**
 * Word tokens for comparing two facts: lowercased runs of letters and digits,
 * three characters or longer. Shorter tokens are kept only when they contain
 * a digit — "Windows 10" and "Windows 11" must not read as the same fact, or
 * a changed number would be discarded as a duplicate instead of superseding.
 */
function tokenSet(text) {
  const tokens = new Set();
  for (const [token] of String(text).toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    if (token.length >= 3 || /\p{N}/u.test(token)) tokens.add(token);
  }
  return tokens;
}

// Words that say nothing about WHICH fact this is; two facts sharing only
// these are not neighbours. English only — a limit of the overlap test.
const TRIVIAL_TOKENS = new Set([
  'the', 'and', 'for', 'are', 'was', 'were', 'has', 'have', 'had', 'that', 'this', 'with', 'from', 'into', 'not', 'but',
  'user', 'users', 'their', 'they', 'them', 'his', 'her', 'him', 'she', 'its', 'you', 'your', 'who', 'what', 'when',
  'where', 'which', 'will', 'would', 'can', 'could', 'should', 'about', 'than', 'then', 'also', 'any', 'all', 'some',
  'more', 'most', 'very', 'been', 'being', 'does', 'did', 'every', 'each', 'other', 'over', 'out', 'now',
]);

function sharedCount(a, b, { skipTrivial = false } = {}) {
  let shared = 0;
  for (const token of a) {
    if (b.has(token) && !(skipTrivial && TRIVIAL_TOKENS.has(token))) shared++;
  }
  return shared;
}

function jaccard(a, b) {
  const shared = sharedCount(a, b);
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

function addsNoToken(tokens, other) {
  for (const token of tokens) if (!other.has(token)) return false;
  return true;
}

/**
 * Deterministic dedupe, before any model is asked: a candidate that says what
 * a CURRENT memory already says (or what an earlier candidate in the same
 * batch says) is dropped. Superseded memories are not consulted — a fact
 * that comes back after being replaced is news again.
 *
 * "Says the same" is deliberately narrower than similarity alone. Two facts
 * are duplicates when their token sets are at least 80% alike (Jaccard) AND
 * the candidate brings no token the other lacks. Similarity by itself would
 * discard "…favourite language is Zig" as a copy of "…favourite language is
 * Rust" — one changed word in a long sentence scores above 0.8 — and a
 * discarded candidate can never supersede anything. A near-copy that does
 * carry a new word is left for the reconcile call to judge.
 *
 * Limit: this is bag-of-words. A candidate that only DROPS a word ("is
 * allergic" after "is not allergic") still reads as a duplicate.
 */
function dropDuplicates(proposed, active) {
  const kept = [];
  for (const { fact, importance } of proposed) {
    const tokens = tokenSet(fact);
    const lower = fact.toLowerCase();
    const repeats = (other, otherTokens) =>
      other.toLowerCase() === lower ||
      (jaccard(tokens, otherTokens) >= DUPLICATE_SIMILARITY && addsNoToken(tokens, otherTokens));
    if (active.some((entry) => repeats(entry.memory.content, entry.tokens))) continue;
    if (kept.some((earlier) => repeats(earlier.fact, earlier.tokens))) continue;
    kept.push({ fact, importance, tokens });
  }
  return kept;
}

/** Up to eight current memories sharing at least two non-trivial tokens with the candidate, closest first. */
function neighboursOf(candidate, active) {
  return active
    .map((entry, index) => ({ memory: entry.memory, index, shared: sharedCount(candidate.tokens, entry.tokens, { skipTrivial: true }) }))
    .filter((entry) => entry.shared >= MIN_SHARED_TOKENS)
    .sort((a, b) => b.shared - a.shared || b.index - a.index)
    .slice(0, MAX_NEIGHBOURS)
    .map((entry) => entry.memory);
}

/**
 * One model call for every candidate that has neighbours. Returns a Map from
 * candidate to { action: 'add' | 'none' } or { action: 'replace', target }.
 * A candidate the answer does not cover, covers twice in different ways, or
 * covers with an action or target that is not valid, is absent from the Map —
 * and absent means "add". Doubt never destroys.
 */
async function reconcile(writer, contested, { structured, call }) {
  const prompt = contested
    .map((candidate, index) => {
      const existing = candidate.neighbours.map((memory, n) => `${n + 1}. ${oneLine(memory.content, call.mask.head)}`).join('\n');
      return `New fact ${index + 1}: ${candidate.fact}\nExisting memories for new fact ${index + 1}:\n${existing}`;
    })
    .join('\n\n');
  const answer = await complete(writer, {
    ...call,
    system: `${RECONCILE_SYSTEM}${structured ? DECISIONS_AS_JSON : DECISIONS_AS_LINES}`,
    prompt,
    format: structured ? DECISIONS_SCHEMA : undefined,
    // Every neighbour is quoted in full, so each has been shown to the writer.
    memoryIds: [...new Set(contested.flatMap((candidate) => candidate.neighbours.map((memory) => memory.id)))],
  });

  const raw = (structured ? parseDecisionsJson(answer) : null) ?? parseDecisionLines(answer);
  const decisions = new Map();
  const ambiguous = new Set();
  for (const { fact, action, target } of raw) {
    const candidate = Number.isInteger(fact) ? contested[fact - 1] : undefined;
    if (!candidate || ambiguous.has(candidate)) continue;
    let decision = null;
    if (action === 'add' || action === 'none') decision = { action };
    else if (action === 'replace' && Number.isInteger(target) && candidate.neighbours[target - 1]) {
      decision = { action, target: candidate.neighbours[target - 1] };
    }
    if (!decision) continue;
    const earlier = decisions.get(candidate);
    if (earlier && (earlier.action !== decision.action || earlier.target !== decision.target)) {
      decisions.delete(candidate);
      ambiguous.add(candidate);
      continue;
    }
    decisions.set(candidate, decision);
  }
  return decisions;
}

function parseDecisionsJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(text.trim());
  } catch {
    return null;
  }
  if (!isObject(parsed) || !Array.isArray(parsed.decisions)) return null;
  return parsed.decisions
    .filter(isObject)
    .map((item) => ({ fact: item.fact, action: typeof item.action === 'string' ? item.action.toLowerCase() : null, target: item.target }));
}

/** "1: add" / "2: none" / "3: replace 2" — one per line; a line in any other form is not a decision. */
function parseDecisionLines(text) {
  const decisions = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:new\s+fact\s+)?#?(\d{1,3})\s*[:.)-]\s*(add|none|replace)(?:\s+(?:memory\s+)?#?(\d{1,3}))?\s*\.?\s*$/i);
    if (!match) continue;
    decisions.push({
      fact: Number(match[1]),
      action: match[2].toLowerCase(),
      target: match[3] === undefined ? undefined : Number(match[3]),
    });
  }
  return decisions;
}

function oneLine(text, head = (value, max) => value.slice(0, max)) {
  return head(String(text).replace(/\s+/g, ' ').trim(), FACT_MAX_CHARS);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A conversation can be arbitrarily long; keep the prompt bounded by taking
 * the head and tail (where identity and conclusions usually live) and noting
 * the elision instead of pretending the middle was read.
 */
function boundedTranscript(messages, { maxChars = 9000, cut = (text, max) => text.slice(0, max) } = {}) {
  const lines = messages
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => `${m.role === 'user' ? 'User' : ASSISTANT_LABEL}: ${cut(m.content, 1200)}`);
  if (!lines.length) return '';
  const head = [];
  const tail = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length > maxChars * 0.6) break;
    head.push(line);
    used += line.length + 1;
  }
  for (let i = lines.length - 1; i > head.length - 1; i--) {
    const line = lines[i];
    if (used + line.length > maxChars) break;
    tail.unshift(line);
    used += line.length + 1;
  }
  const omitted = lines.length - head.length - tail.length;
  return [...head, ...(omitted > 0 ? [`[... ${omitted} messages omitted ...]`] : []), ...tail].join('\n');
}
