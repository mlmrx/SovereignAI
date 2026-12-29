import { getProvider, isLocalProviderEndpoint, providerEndpointHost } from './providers/index.js';
import { retrieve, formatContext } from './rag/retriever.js';
import { autoExtractMemories, extractionTarget } from './memory-extract.js';
import { createUnmaskStream, headWithin, maskerForSend } from './privacy/mask.js';
import { HttpError } from './util.js';
import { appendLedger } from './ledger.js';

/**
 * Assemble one chat turn without touching the database: resolve the persona
 * and model, load and trim the prior turns, place memory notes and knowledge
 * excerpts into the system prompt, and return the exact array that would be
 * handed to `provider.chatStream`. Side-effect-free by contract — this is what
 * `POST /api/chat/preview` shows before a remote send (ADR-26) and what
 * `handleChat` streams from, so the declaration and the request cannot drift
 * apart. Retrieval runs (it is a read); nothing is created or written.
 *
 * Masking (ADR-29) happens here and nowhere else. When the endpoint is remote
 * and `privacy.mask` is on, everything that leaves — the system prompt with
 * its notes and excerpts, the history, the new message — is passed through
 * ONE masker and returned under `outgoing`. The provider call, the
 * declaration and the sizes all read `outgoing`, so they cannot disagree
 * about what left. `message`, `memories` and `sources` beside it stay as the
 * person wrote them: they are for the local database and for the browser on
 * this machine. A local endpoint gets no masker and `outgoing` is the
 * original text, untouched.
 *
 * Limit: retrieval runs before masking, on the real message. If the
 * embeddings provider is itself a remote endpoint, the query it embeds is
 * not masked and is not part of the declaration.
 */
export async function assembleChatRequest({ store, config, conversationId, personaId, message }) {
  const text = typeof message === 'string' ? message.trim() : '';
  if (!text) throw new HttpError(400, 'message is required');
  if (text.length > 200_000) throw new HttpError(413, 'message must be at most 200,000 characters');

  const persona = resolvePersona(store, personaId, config);
  const { provider, providerCfg, model } = resolveModel(config, persona);

  const conversation = conversationId ? store.getConversation(conversationId) : null;
  if (conversationId && !conversation) throw new HttpError(404, 'Conversation not found');

  const local = isLocalProviderEndpoint(provider.id, providerCfg);
  const masker = maskerForSend(config, { local });
  const leaving = (value) => (masker ? masker.mask(value) : value);

  // History is the transcript as stored before this turn is persisted.
  const stored = conversation ? store.listMessages(conversation.id) : [];
  const history = historyClearOfCutValues(trimHistory(stored, config.limits.historyChars), stored, masker);
  const { system, sources, memories, memoriesHeld } = await buildSystemPrompt({
    store,
    config,
    persona,
    query: text,
    masker,
    // A local endpoint reads every current note; a remote one reads what
    // `privacy.remoteMemory` allows (ADR-31).
    memoryPolicy: local ? 'all' : config.privacy?.remoteMemory ?? 'relevant',
  });

  // The budgets above (history, notes) are measured on the real text; a
  // placeholder can be longer than the value it stands for, so the masked
  // context may run a little over them. The sizes reported are the real ones.
  // In wire order — system, history, message — so placeholders are numbered
  // in the order the model reads them.
  const outgoing = {
    system: leaving(system),
    history: masker ? history.map((turn) => ({ role: turn.role, content: leaving(turn.content) })) : history,
    message: leaving(text),
  };
  // The exact array handed to provider.chatStream.
  outgoing.messages = [...outgoing.history, { role: 'user', content: outgoing.message }];
  // Counted here, from what crosses the wire and nothing else: the notes and
  // excerpts masked below for the declaration repeat text that is already
  // inside the system prompt and would be counted twice.
  const masked = masker ? masker.entries() : [];
  // `date` is the day prefix each note carries in the system prompt above.
  outgoing.memories = memories.map((memory) => ({ id: memory.id, content: leaving(memory.content), date: memory.date }));
  outgoing.sources = sources.map((source) => ({
    documentId: source.documentId,
    title: leaving(source.document),
    excerpt: leaving(source.content),
    score: source.score,
    method: source.method,
  }));

  return {
    persona,
    conversation,
    provider,
    providerCfg,
    model,
    local,
    endpointHost: providerEndpointHost(providerCfg),
    // As the person wrote them — for the local database and this machine's browser.
    message: text,
    memories,
    sources,
    // Current notes that were NOT placed in this request. Reported for a
    // remote send only, where it answers "what stayed here?" (ADR-31).
    memoriesHeld: local ? 0 : memoriesHeld,
    // As it leaves — the only form a provider, the declaration or a size may read.
    outgoing,
    // Null when nothing is to be altered (local endpoint, or masking off).
    masker,
    masked,
    temperature: provider.id === 'anthropic' ? undefined : persona.temperature,
  };
}

/**
 * The context as it crosses the wire: the system prompt as a leading
 * system-role message when present, then the trimmed history, then the new
 * user turn — the `messages` array an OpenAI-compatible or Ollama endpoint
 * receives verbatim (Anthropic carries the same content as `system` +
 * `messages`). "bytes" everywhere in the product means the UTF-8 length of
 * this array serialized as JSON. With masking on, this is the masked text:
 * the sizes are the sizes of what really left.
 */
export function outgoingContext(request) {
  const { system, messages } = request.outgoing;
  return [...(system ? [{ role: 'system', content: system }] : []), ...messages];
}

/** Sizes of what leaves: characters of content, bytes on the wire, a rough token count, message count. */
export function outgoingTotals(request) {
  const context = outgoingContext(request);
  const chars = context.reduce((sum, part) => sum + part.content.length, 0);
  return {
    chars,
    bytes: Buffer.byteLength(JSON.stringify(context), 'utf8'),
    approxTokens: Math.ceil(chars / 4),
    messages: context.length,
  };
}

/**
 * The customs declaration (ADR-26): everything that would leave for this turn,
 * with sizes, and nothing else — no API key, no endpoint URL (host only), and
 * no write of any kind. Same body and validation as `handleChat`.
 *
 * With masking on (ADR-29) every part is shown as it will leave, placeholders
 * in place. `masked` says what was substituted and how often; `maskMap` says
 * what each placeholder stands for. The map is the one thing here that does
 * NOT leave: this response goes to the person's own browser so their dialog
 * can show it, and it is never sent to a provider or written anywhere.
 */
export async function previewChatRequest({ store, config, body }) {
  const request = await assembleChatRequest({
    store,
    config,
    conversationId: body.conversationId,
    personaId: body.personaId,
    message: body.message,
  });
  const { provider, persona } = request;
  let extraction = null;
  if (config.memory?.autoExtract && persona.use_memory) {
    const target = extractionTarget(config, { providerId: provider.id, model: request.model });
    if (target) extraction = { provider: target.providerId, model: target.model ?? null, local: target.local };
  }
  return {
    provider: { id: provider.id, label: provider.label, local: request.local, host: request.endpointHost },
    model: request.model,
    parts: {
      system: request.outgoing.system,
      memories: request.outgoing.memories,
      sources: request.outgoing.sources,
      history: request.outgoing.history,
      message: request.outgoing.message,
    },
    // How many current notes stay on this machine for this send, and the
    // setting that decided it. Null for a local endpoint: nothing leaves.
    memoryPolicy: request.local ? null : { mode: config.privacy?.remoteMemory ?? 'relevant', held: request.memoriesHeld },
    totals: outgoingTotals(request),
    extraction,
    masked: request.masked.map(({ placeholder, kind, occurrences }) => ({ placeholder, kind, occurrences })),
    maskMap: (request.masker?.entries() ?? []).map(({ placeholder, value }) => ({ placeholder, value })),
  };
}

/**
 * Orchestrate one chat turn:
 * assemble context (persona + history + memory + knowledge) → stream the
 * model's reply over SSE → persist both sides of the exchange locally.
 */
export async function handleChat({ store, config, body, sse, signal }) {
  const request = await assembleChatRequest({
    store,
    config,
    conversationId: body.conversationId,
    personaId: body.personaId,
    message: body.message,
  });
  const { persona, provider, providerCfg, model, message, masker } = request;
  // The stream's meta carries excerpts of what was placed in the prompt; the
  // full text is the preview's business (ADR-26).
  const sources = request.sources.map(({ content, ...source }) => source);
  const memories = request.memories.map(({ content, ...memory }) => memory);

  const conversation =
    request.conversation ?? store.createConversation({ persona_id: persona.id, title: message.slice(0, 64) });
  store.addMessage({ conversation_id: conversation.id, role: 'user', content: message });

  // Weight provenance: resolve which exact weights will answer, in parallel
  // with the stream. Ollama exposes a digest; other providers don't — NULL
  // then, reported as unknown rather than guessed.
  let modelDigest = null;
  const digestPromise = resolveModelDigest(provider, providerCfg, model)
    .then((digest) => (modelDigest = digest))
    .catch(() => null);

  sse.send('meta', {
    conversationId: conversation.id,
    conversationTitle: conversation.title,
    persona: persona.name,
    provider: provider.id,
    model,
    sources,
    memories,
    // The receipt (ADR-26): how much left and for which host — null when the
    // provider is local and nothing left the machine. `masked` is how many
    // distinct placeholders stood in for the person's values (ADR-29).
    outgoing: request.local
      ? null
      : {
          ...outgoingTotalsForReceipt(request),
          host: request.endpointHost,
          masked: request.masked.length,
          memoriesHeld: request.memoriesHeld,
        },
  });

  let text = '';
  // Reasoning ("thinking") deltas are relayed to the client as they stream and
  // then dropped: they are never appended to `text`, never stored, and never fed
  // to memory extraction. Only the character count survives, so the UI can say
  // honestly that reasoning was shown but not kept.
  let reasoningChars = 0;
  let usage = {};
  let stopReason = 'end_turn';
  if (!request.local) recordRemoteSend(store, request, conversation.id);

  // The model answers in placeholders; the person reads their own words
  // (ADR-29). Both streams are restored before anything reaches the browser or
  // the database, through a restorer that waits when a delta ends in the
  // middle of a placeholder. When nothing was masked the deltas pass through
  // exactly as before.
  const restoring = Boolean(masker) && masker.entries().length > 0;
  const answerStream = restoring ? createUnmaskStream(masker) : null;
  const reasoningStream = restoring ? createUnmaskStream(masker) : null;
  const emitAnswer = (chunk) => {
    if (restoring && !chunk) return; // the restorer is holding a tail back
    text += chunk;
    sse.send('delta', { text: chunk });
  };
  const emitReasoning = (chunk) => {
    if (restoring && !chunk) return;
    reasoningChars += chunk.length;
    sse.send('reasoning', { text: chunk });
  };

  try {
    const stream = provider.chatStream({
      cfg: providerCfg,
      model,
      system: request.outgoing.system,
      messages: request.outgoing.messages,
      temperature: request.temperature,
      maxTokens: config.limits.maxTokens,
      contextTokens: config.limits.contextTokens,
      signal,
    });
    for await (const part of stream) {
      if (part.type === 'delta') {
        // Reasoning comes first; whatever it was still holding belongs before the answer.
        if (restoring) emitReasoning(reasoningStream.flush());
        emitAnswer(restoring ? answerStream.push(part.text) : part.text);
      } else if (part.type === 'reasoning') {
        emitReasoning(restoring ? reasoningStream.push(part.text) : part.text);
      } else if (part.type === 'done') {
        usage = part.usage ?? {};
        stopReason = part.stopReason ?? 'end_turn';
      }
    }
    if (restoring) {
      emitReasoning(reasoningStream.flush());
      emitAnswer(answerStream.flush());
    }
  } catch (err) {
    if (signal?.aborted) {
      // client went away mid-stream — keep whatever was generated, including
      // the tail the restorer was still holding (nobody is left to send it to)
      if (restoring) text += answerStream.flush();
      persistAssistant();
      return;
    }
    if (restoring) {
      emitReasoning(reasoningStream.flush());
      emitAnswer(answerStream.flush());
    }
    if (text) sse.send('delta', { text: `\n\n⚠️ Stream interrupted: ${err.message}` });
    persistAssistant(err.message);
    sse.send('error', { message: err.message });
    sse.end();
    return;
  }

  if (!text && stopReason === 'refusal') {
    text = 'The model declined this request for safety reasons.';
    sse.send('delta', { text });
  }

  await digestPromise; // resolved or null by now; never throws
  const saved = persistAssistant();
  const cut = contextCut(request, usage);
  sse.send('done', {
    conversationId: conversation.id,
    messageId: saved?.id ?? null,
    usage,
    stopReason,
    modelDigest,
    reasoningChars,
    // Present only when the engine read far less than was sent (see contextCut).
    ...(cut ? { contextCut: cut } : {}),
  });
  sse.end();

  if (config.memory?.autoExtract && text && persona.use_memory) {
    autoExtractMemories({
      store,
      config,
      providerId: provider.id,
      model,
      userMessage: message,
      assistantReply: text,
      // The reply quotes whatever retrieval placed in the prompt. A file is
      // not something the person said, so it must not be able to write to
      // memory through the answer: memory-writing reads the person's own
      // message for this turn and nothing else (ADR-31).
      replyDrewOnFiles: request.sources.length > 0,
      conversationId: conversation.id,
    }).catch(() => {});
  }

  function persistAssistant(errorNote) {
    const content = text || (errorNote ? `⚠️ ${errorNote}` : '');
    if (!content) return null;
    const saved = store.addMessage({
      conversation_id: conversation.id,
      role: 'assistant',
      content,
      provider: provider.id,
      model,
      model_digest: modelDigest,
      tokens_in: usage.input_tokens ?? null,
      tokens_out: usage.output_tokens ?? null,
    });
    store.touchConversation(conversation.id);
    return saved;
  }
}

/**
 * Did the engine read much less than this turn sent? Ollama's documentation
 * does not say what it does with a chat prompt longer than its context
 * window. Its source does (server/prompt.go and llm/llama_server.go, read on
 * 2026-12-28, and free to change): no error by default; the oldest turns are
 * dropped first, and when the system prompt and the newest message still do
 * not fit, tokens are discarded from near the start of the prompt, which is
 * where this product puts the instructions, memory notes and document
 * excerpts. The only trace is the prompt token count in the engine's final
 * message, so that is what is compared: `{ sentApprox, engineCounted }` when
 * the engine counted less than 60% of the estimate of what was sent,
 * otherwise null.
 *
 * Built to stay silent rather than be wrong:
 * - Only when the engine also reported how many prompt tokens came from its
 *   cache (`usage.cached_input_tokens`, which only the Ollama provider sets).
 *   Ollama added that field in September 2026 ("Report cached prompt tokens",
 *   #17943) and from then on documents prompt_eval_count as the tokens in the
 *   prompt, cache hits included. Some earlier 0.30 builds counted only the
 *   tokens evaluated again (fixed in #16428), so on an engine without the
 *   field a small number on a follow-up turn can mean "cached", not "cut" —
 *   and limiting the check to a conversation's first turn would not help,
 *   because the instructions at the start of every prompt are cached across
 *   conversations too.
 * - Only above 2,000 estimated tokens, where a cut is plausible at all.
 * - The estimate is characters / 4, the same rule as the outgoing preview. It
 *   is not a tokenizer: text that packs more than about 6.7 characters into a
 *   token on average (long runs of spaces or of one repeated character) could
 *   trip this without any cut. Hence "about" and "may" in what the UI says.
 * - Not seen at all: a cut smaller than 40%, any provider other than Ollama,
 *   and an engine too old to report the cached count.
 */
export function contextCut(request, usage) {
  const engineCounted = usage?.input_tokens;
  const cached = usage?.cached_input_tokens;
  if (!Number.isInteger(engineCounted) || engineCounted <= 0) return null;
  if (!Number.isInteger(cached) || cached < 0 || cached > engineCounted) return null;
  const sentApprox = outgoingTotals(request).approxTokens;
  if (sentApprox <= 2000 || engineCounted >= sentApprox * 0.6) return null;
  return { sentApprox, engineCounted };
}

/**
 * The ledger line for a turn that leaves the machine (ADR-30): which host,
 * which model, how many bytes, and the ids of the memories and documents
 * whose text rode along. Ids and sizes only; the text itself is never
 * written. Recorded as the request is handed to the provider, never at
 * preview time, so a declaration the person cancelled leaves no line. A
 * request that then fails to connect is still on record as sent: the ledger
 * cannot know how much of it arrived, and over-reporting is the safe side.
 *
 * A local model call is not recorded at all. A local send is nobody's
 * business, and a ledger of every question asked of a local model would
 * itself be a privacy liability.
 */
function recordRemoteSend(store, request, conversationId) {
  appendLedger(store, 'remote.send', {
    provider: request.provider.id,
    host: request.endpointHost,
    model: request.model || null,
    bytes: outgoingTotals(request).bytes,
    conversationId,
    memoryIds: request.memories.map((memory) => memory.id),
    documentIds: [...new Set(request.sources.map((source) => source.documentId))],
  });
}

// The receipt carries the sizes, not the message count (that is the preview's).
function outgoingTotalsForReceipt(request) {
  const { chars, bytes, approxTokens } = outgoingTotals(request);
  return { bytes, chars, approxTokens };
}

// One digest lookup per (endpoint, model) per minute — never blocks the
// stream, never fails the chat, returns null when the provider has no
// notion of a weight digest.
const digestCache = new Map();
const DIGEST_TTL_MS = 60_000;
async function resolveModelDigest(provider, cfg, model) {
  if (provider.id !== 'ollama' || !model) return null;
  const key = `${cfg?.baseUrl ?? ''}\0${model}`;
  const cached = digestCache.get(key);
  if (cached && Date.now() - cached.at < DIGEST_TTL_MS) return cached.digest;
  const models = await provider.listModels(cfg);
  const digest = models.find((m) => m.id === model)?.digest ?? null;
  digestCache.set(key, { digest, at: Date.now() });
  return digest;
}

function resolvePersona(store, personaId, config) {
  if (personaId) {
    const persona = store.getPersona(personaId);
    if (!persona) throw new HttpError(404, 'Persona not found');
    return persona;
  }
  if (config?.defaults?.personaId) {
    const persona = store.getPersona(config.defaults.personaId);
    if (persona) return persona;
  }
  const first = store.listPersonas()[0];
  if (!first) throw new HttpError(400, 'No personas exist — create one first');
  return first;
}

function resolveModel(config, persona) {
  const providerId = persona.provider || config.defaults.provider;
  const provider = getProvider(providerId);
  const providerCfg = config.providers[providerId];
  if (!provider.isConfigured(providerCfg)) {
    throw new HttpError(400, `Provider "${providerId}" is not configured — open Settings to set it up`);
  }
  // A workspace default model only belongs to its default provider. Reusing an
  // Ollama model name for an Anthropic/OpenAI persona (or vice versa) produces
  // a confusing upstream error; provider overrides must name their own model.
  const model = persona.model || (providerId === config.defaults.provider ? config.defaults.model : '');
  if (!model && providerId !== 'anthropic') {
    throw new HttpError(400, 'No model selected — pick a default model in Settings');
  }
  return { provider, providerCfg, model };
}

/** Keep the most recent turns within the character budget. */
export function trimHistory(messages, maxChars) {
  const out = [];
  let total = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const remaining = Math.max(0, maxChars - total);
    if (remaining === 0) break;
    const content = m.content.length > remaining ? m.content.slice(-remaining) : m.content;
    out.unshift({ role: m.role, content });
    total += content.length;
    if (content.length < m.content.length) break;
  }
  // providers require the transcript to start with a user turn
  while (out.length > 0 && out[0].role !== 'user') out.shift();
  return out;
}

/**
 * `trimHistory` cuts the oldest kept turn to fit the character budget. When
 * the send is masked, a cut inside a listed value would leave its tail
 * readable ("…es Duarte") and unmatched, so the cut is moved to the end of
 * that value. Without a masker the history is returned as it came.
 */
function historyClearOfCutValues(history, stored, masker) {
  if (!masker || history.length === 0) return history;
  // `history` is a suffix of `stored`; only its first turn can have been cut.
  const original = stored[stored.length - history.length].content;
  const kept = history[0].content.length;
  if (kept >= original.length) return history;
  const content = original.slice(masker.safeCut(original, original.length - kept, 'tail'));
  const rest = history.slice(1);
  if (content) return [{ role: history[0].role, content }, ...rest];
  // The whole remainder was one value: drop the turn, and keep the rule that
  // a transcript starts with a user turn.
  while (rest.length > 0 && rest[0].role !== 'user') rest.shift();
  return rest;
}

async function buildSystemPrompt({ store, config, persona, query, masker, memoryPolicy = 'all' }) {
  const parts = [persona.system_prompt];
  let sources = [];
  let memories = [];
  let memoriesHeld = 0;

  if (persona.use_memory && memoryPolicy === 'none') {
    memoriesHeld = store.listActiveMemories({ limit: 1000 }).length;
  } else if (persona.use_memory) {
    // Current memories only: a superseded note is kept on disk for the record
    // and never reaches a model (ADR-28). At most the 1000 most recent are
    // considered, so a very large store is ranked from its newest thousand.
    // Notes are cut to a budget too; with a masker, never through a value it
    // would substitute (ADR-29).
    const current = store.listActiveMemories({ limit: 1000 });
    const selected = selectMemories(current, query, {
      cut: (content, max) => headWithin(masker, content, max),
      relevantOnly: memoryPolicy === 'relevant',
    });
    memoriesHeld = current.length - selected.length;
    if (selected.length > 0) {
      parts.push(MEMORY_BLOCK_HEADER + selected.map(memoryLine).join('\n'));
      // Reported to clients so recall can be shown truthfully: these notes
      // were actually placed in the prompt for this turn. The stream carries
      // the excerpt; the outgoing preview shows the whole note (`content`).
      memories = selected.map((m) => ({ id: m.id, excerpt: String(m.content).slice(0, 300), content: String(m.content), date: noteDate(m) }));
    }
  }

  if (persona.use_knowledge) {
    const results = await retrieve({ store, config, query });
    if (results.length > 0) {
      parts.push(formatContext(results));
      sources = results.map((r) => ({
        id: r.id,
        chunkId: r.id,
        documentId: r.documentId,
        document: r.document,
        excerpt: r.content.slice(0, 600),
        score: r.score,
        method: r.method,
        // The whole excerpt as placed in the prompt (the stream carries only `excerpt`).
        content: r.content,
      }));
    }
  }

  return { system: parts.join('\n\n---\n\n'), sources, memories, memoriesHeld };
}

// The one place the model is told how to read time in its notes: when a
// stale value sits beside the current one, the date and the order are what
// let it pick the current one.
const MEMORY_BLOCK_HEADER =
  'Relevant long-term notes the user asked you to remember. ' +
  'They are listed oldest first, each with the date it was recorded; a later note is newer and wins when two disagree:\n';

// Words that say nothing about what a message is about. English only: in
// another language the rule below falls back to any shared word of three
// letters or more, which holds back less.
const COMMON_WORDS = new Set(
  ('a about above after again all also am an and any are as at be because been before being below between both but by can ' +
    'could did do does doing done down during each few for from further had has have having he her here hers him his how i ' +
    'if in into is it its just know let like make me more most much my need no nor not now of off on once one only or other ' +
    'our out over own please same say she should so some such tell than that the their them then there these they thing ' +
    'things this those through to too under until up us use very want was we were what when where which while who whom ' +
    'why will with would you your yours').split(' ')
);

// A run of letters and digits, with a possessive ending kept so it can be
// dropped: "five-year" is two words, "Dana's" is one.
const WORD = /[\p{L}\p{N}]+(?:['’]s)?/gu;

// "invoices" and "invoice's" count as "invoice"; nothing cleverer than that.
function wordKey(word) {
  const base = word.toLowerCase().replace(/['’]s$/u, '');
  return base.length > 3 && base.endsWith('s') && !base.endsWith('ss') ? base.slice(0, -1) : base;
}

/** The words of a message that can tie it to a note: three letters or more, not a common word, at most `max` of them. */
function contentWords(text, max) {
  const words = new Set();
  for (const match of String(text).matchAll(WORD)) {
    const key = wordKey(match[0]);
    if (key.length < 3 || COMMON_WORDS.has(key)) continue;
    words.add(key);
    if (words.size >= max) break;
  }
  return words;
}

function sharesWord(content, words) {
  if (words.size === 0) return false;
  for (const match of String(content).matchAll(WORD)) {
    if (words.has(wordKey(match[0]))) return true;
  }
  return false;
}

// What each note costs beyond its own text: "- [2026-03-12] " and a newline.
const NOTE_LINE_OVERHEAD = 16;

/** The day a note was recorded (created_at, UTC) as YYYY-MM-DD, or null when the stored value is not a readable date. */
function noteDate(memory) {
  const time = Date.parse(memory.created_at);
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : null;
}

// A note whose date cannot be read is sent without one rather than with a made-up day.
function memoryLine(memory) {
  const date = noteDate(memory);
  return date ? `- [${date}] ${memory.content}` : `- ${memory.content}`;
}

/**
 * Choose the memory notes for one turn, within a hard prompt budget, and
 * return them oldest first (the order they were given in).
 *
 * Only current memories are eligible: anything with a valid_to is dropped
 * here as well as in the store query, so no caller can leak a superseded note.
 * When every current note fits the budget, all of them go — a small store is
 * better sent whole than retrieved from. Otherwise notes are ranked by
 * query-term overlap, then importance (unrated counts as 5), then recency,
 * and the budget is filled in that order; the last note taken may be cut to
 * fit. `maxChars` counts each note's text plus its "- [date] " prefix.
 *
 * `relevantOnly` is the rule for a remote endpoint (ADR-31): a note is
 * eligible only if it shares a word with the message, common words and plural
 * endings aside. Everything else stays on the machine, however much room the
 * budget has. It is word overlap, not understanding: a note that bears on the
 * question without sharing a word with it is held back too.
 */
export function selectMemories(
  memories,
  query,
  {
    maxChars = 6000,
    maxItems = 200,
    maxTerms = 128,
    maxCandidates = 1000,
    cut = (content, max) => content.slice(0, max),
    relevantOnly = false,
  } = {}
) {
  // Both chat input and imported memory can be large. Retrieval must stay
  // predictably bounded because it runs on the single Node event loop before
  // provider streaming begins.
  const current = memories.filter((memory) => memory.valid_to === undefined || memory.valid_to === null);
  const firstCandidate = Math.max(0, current.length - maxCandidates);
  const asked = relevantOnly ? contentWords(query, maxTerms) : null;
  const candidates = current
    .slice(firstCandidate)
    .map((memory, candidateIndex) => ({
      memory,
      index: firstCandidate + candidateIndex,
      content: cut(String(memory.content ?? ''), Math.max(maxChars, 2000)),
    }))
    .filter((entry) => entry.content && (!asked || sharesWord(entry.content, asked)));

  const wholeStore = candidates.reduce((sum, entry) => sum + entry.content.length + NOTE_LINE_OVERHEAD, 0);
  if (firstCandidate === 0 && candidates.length <= maxItems && wholeStore <= maxChars) {
    return candidates.map((entry) => ({ ...entry.memory, content: entry.content }));
  }

  const terms = new Set();
  for (const match of String(query).toLowerCase().matchAll(/[\p{L}\p{N}_-]{3,}/gu)) {
    terms.add(match[0]);
    if (terms.size >= maxTerms) break;
  }
  const ranked = candidates.map((entry) => {
    const lower = entry.content.toLowerCase();
    let score = 0;
    for (const term of terms) if (lower.includes(term)) score++;
    return { ...entry, score, importance: Number.isInteger(entry.memory.importance) ? entry.memory.importance : 5 };
  });
  ranked.sort((a, b) => b.score - a.score || b.importance - a.importance || b.index - a.index);

  const selected = [];
  let used = 0;
  for (const entry of ranked) {
    if (selected.length >= maxItems) break;
    const remaining = maxChars - used - NOTE_LINE_OVERHEAD;
    if (remaining <= 0) break;
    const content = cut(entry.content, remaining);
    if (!content) continue; // only when `cut` gave way to a value that did not fit
    selected.push({ ...entry, content });
    used += content.length + NOTE_LINE_OVERHEAD;
  }
  // Ranking decides WHAT is sent; time decides the order it is read in.
  return selected.sort((a, b) => a.index - b.index).map((entry) => ({ ...entry.memory, content: entry.content }));
}
