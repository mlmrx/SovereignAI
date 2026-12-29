import { getProvider, isLocalProviderEndpoint, providerEndpointHost } from './providers/index.js';
import { appendLedger } from './ledger.js';

/**
 * Auto memory extraction (opt-in): after a chat exchange, ask the model to
 * distill durable facts about the user and store them as memory notes.
 * Fire-and-forget — failures are silent, chat latency is never affected.
 */
export async function autoExtractMemories({
  store,
  config,
  providerId = config.defaults.provider,
  model,
  userMessage,
  assistantReply,
  conversationId = null,
}) {
  const target = extractionTarget(config, { providerId, model });
  if (!target) return;
  const { provider, cfg, model: effectiveModel } = target;
  providerId = target.providerId;

  const known = knownNotes(store.listMemories().slice(-30), 3000);
  const existing = known.text;
  const system =
    'You maintain the long-term memory of a personal AI. From the exchange, extract at most 3 NEW durable facts ' +
    'worth remembering about the user: stable preferences, identity, projects, decisions, or corrections. ' +
    'Ignore small talk, one-off questions, and anything already known. ' +
    'Output one fact per line, each starting with "- ". If there is nothing durable, output exactly: NONE';
  const prompt =
    `Already known:\n${existing}\n\nExchange:\nUser: ${userMessage.slice(0, 2000)}\n` +
    `Assistant: ${assistantReply.slice(0, 1500)}\n\nNew durable facts:`;

  if (!target.local) {
    recordRemoteExtract(store, { providerId, cfg, model: effectiveModel, system, prompt, conversationId, memoryIds: known.ids });
  }
  let out = '';
  const stream = provider.chatStream({
    cfg,
    model: effectiveModel,
    system,
    messages: [{ role: 'user', content: prompt }],
    maxTokens: 1024,
    contextTokens: config.limits?.contextTokens,
  });
  for await (const part of stream) {
    if (part.type === 'delta') out += part.text;
  }

  const facts = parseFactLines(out, 3);
  const alreadyKnown = new Set(store.listMemories().map((m) => m.content.toLowerCase()));
  for (const fact of facts) {
    if (!alreadyKnown.has(fact.toLowerCase())) {
      store.addMemory(fact, {
        origin: 'extracted',
        sourceConversationId: conversationId,
        authorProvider: providerId,
        authorModel: effectiveModel || null,
      });
    }
  }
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
  // Deliberate foreground operation → fail loudly, never silently downgrade.
  const local = isLocalProviderEndpoint(providerId, cfg);
  if (config.memory?.extractLocalOnly && !local) {
    throw new Error(
      `memory.extractLocalOnly is enabled and provider "${providerId}" is not a local endpoint — ` +
        'distillation writes long-term memory and is restricted to models running on hardware you control. ' +
        'Point the default provider at a local endpoint, or disable the restriction in Settings.'
    );
  }

  const transcript = boundedTranscript(messages);
  if (!transcript) return [];

  const knownBefore = knownNotes(store.listMemories().slice(-40), 4000);
  const existing = knownBefore.text;
  const system =
    'You maintain the long-term memory of a personal AI. The user imported this conversation from another AI platform. ' +
    'Extract at most 5 NEW durable facts about the user worth remembering permanently: stable preferences, identity, ' +
    'projects, decisions, or corrections. Ignore small talk, one-off questions, assistant knowledge, and anything ' +
    'already known. Output one fact per line, each starting with "- ". If there is nothing durable, output exactly: NONE';
  const prompt = `Already known:\n${existing}\n\nImported conversation${conversation.title ? ` "${conversation.title.slice(0, 200)}"` : ''}:\n${transcript}\n\nNew durable facts:`;

  const effectiveModel = model || (providerId === config.defaults.provider ? config.defaults.model : undefined);
  if (!local) {
    recordRemoteExtract(store, {
      providerId,
      cfg,
      model: effectiveModel,
      system,
      prompt,
      conversationId: conversation.id,
      memoryIds: knownBefore.ids,
    });
  }
  let out = '';
  const stream = provider.chatStream({
    cfg,
    model: effectiveModel,
    system,
    messages: [{ role: 'user', content: prompt }],
    maxTokens: 1024,
    contextTokens: config.limits?.contextTokens,
    signal,
  });
  for await (const part of stream) {
    if (part.type === 'delta') out += part.text;
  }

  const facts = parseFactLines(out, 5);
  const known = new Set(store.listMemories().map((m) => m.content.toLowerCase()));
  const added = [];
  for (const fact of facts) {
    if (known.has(fact.toLowerCase())) continue;
    store.addMemory(fact, {
      origin: 'distilled',
      sourceConversationId: conversation.id,
      authorProvider: providerId,
      authorModel: effectiveModel || null,
    });
    known.add(fact.toLowerCase());
    added.push(fact);
  }
  return added;
}

/**
 * The "already known" block of a memory-writing prompt, and the ids of the
 * memories whose text is in it. The block is cut at `maxChars`, so a memory
 * counts when any of its text made it in. Those ids go on the ledger line
 * for a remote extraction: a memory shown to a remote model as context has
 * been sent to that host, whichever feature sent it.
 */
function knownNotes(memories, maxChars) {
  const ids = [];
  let offset = 0;
  for (const memory of memories) {
    // "- " precedes the text, so its first character sits two past the line start.
    if (offset + 2 >= maxChars) break;
    ids.push(memory.id);
    offset += memory.content.length + 3;
  }
  return { text: memories.map((m) => `- ${m.content}`).join('\n').slice(0, maxChars) || '(none)', ids };
}

/**
 * The ledger line for memory-writing that ran on a remote provider (ADR-30):
 * the host, the model, the size of the prompt as it crosses the wire, and
 * the ids of the memories it quoted. Never the exchange or the notes
 * themselves. Local memory-writing is not recorded, for the reason local
 * chat is not.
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

/** tolerate model quirks: "- fact" / "• fact" / "* fact" lines, stray NONE entries */
function parseFactLines(text, max) {
  return [...text.matchAll(/^\s*[-•*]\s+(.{8,300})$/gm)]
    .map((m) => m[1].trim())
    .filter((f) => !/^NONE\b/i.test(f))
    .slice(0, max);
}

/**
 * A conversation can be arbitrarily long; keep the prompt bounded by taking
 * the head and tail (where identity and conclusions usually live) and noting
 * the elision instead of pretending the middle was read.
 */
function boundedTranscript(messages, { maxChars = 9000 } = {}) {
  const lines = messages
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 1200)}`);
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
