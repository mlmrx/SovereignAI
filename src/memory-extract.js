import { getProvider, isLocalProviderEndpoint } from './providers/index.js';
import { headWithin, maskerForSend } from './privacy/mask.js';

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

  const { leaving, restored, head } = maskedCall(config, { local: target.local });
  const existing = head(store.listMemories().slice(-30).map((m) => `- ${m.content}`).join('\n'), 3000) || '(none)';
  const system =
    'You maintain the long-term memory of a personal AI. From the exchange, extract at most 3 NEW durable facts ' +
    'worth remembering about the user: stable preferences, identity, projects, decisions, or corrections. ' +
    'Ignore small talk, one-off questions, and anything already known. ' +
    'Output one fact per line, each starting with "- ". If there is nothing durable, output exactly: NONE';
  const prompt =
    `Already known:\n${existing}\n\nExchange:\nUser: ${head(userMessage, 2000)}\n` +
    `Assistant: ${head(assistantReply, 1500)}\n\nNew durable facts:`;

  let out = '';
  const stream = provider.chatStream({
    cfg,
    model: effectiveModel,
    system: leaving(system),
    messages: [{ role: 'user', content: leaving(prompt) }],
    maxTokens: 1024,
  });
  for await (const part of stream) {
    if (part.type === 'delta') out += part.text;
  }

  const facts = parseFactLines(restored(out), 3);
  const known = new Set(store.listMemories().map((m) => m.content.toLowerCase()));
  for (const fact of facts) {
    if (!known.has(fact.toLowerCase())) {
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
  const local = isLocalProviderEndpoint(providerId, cfg);
  // Deliberate foreground operation → fail loudly, never silently downgrade.
  if (config.memory?.extractLocalOnly && !local) {
    throw new Error(
      `memory.extractLocalOnly is enabled and provider "${providerId}" is not a local endpoint — ` +
        'distillation writes long-term memory and is restricted to models running on hardware you control. ' +
        'Point the default provider at a local endpoint, or disable the restriction in Settings.'
    );
  }

  const { leaving, restored, head } = maskedCall(config, { local });
  const transcript = boundedTranscript(messages, { cut: head });
  if (!transcript) return [];

  const existing = head(store.listMemories().slice(-40).map((m) => `- ${m.content}`).join('\n'), 4000) || '(none)';
  const system =
    'You maintain the long-term memory of a personal AI. The user imported this conversation from another AI platform. ' +
    'Extract at most 5 NEW durable facts about the user worth remembering permanently: stable preferences, identity, ' +
    'projects, decisions, or corrections. Ignore small talk, one-off questions, assistant knowledge, and anything ' +
    'already known. Output one fact per line, each starting with "- ". If there is nothing durable, output exactly: NONE';
  const prompt = `Already known:\n${existing}\n\nImported conversation${conversation.title ? ` "${head(conversation.title, 200)}"` : ''}:\n${transcript}\n\nNew durable facts:`;

  const effectiveModel = model || (providerId === config.defaults.provider ? config.defaults.model : undefined);
  let out = '';
  const stream = provider.chatStream({
    cfg,
    model: effectiveModel,
    system: leaving(system),
    messages: [{ role: 'user', content: leaving(prompt) }],
    maxTokens: 1024,
    signal,
  });
  for await (const part of stream) {
    if (part.type === 'delta') out += part.text;
  }

  const facts = parseFactLines(restored(out), 5);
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
function boundedTranscript(messages, { maxChars = 9000, cut = (text, max) => text.slice(0, max) } = {}) {
  const lines = messages
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${cut(m.content, 1200)}`);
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
