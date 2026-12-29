import { ndjsonLines, ensureOk } from './parsers.js';
import { withTimeoutSignal, safeFetch } from '../util.js';

export const ollama = {
  id: 'ollama',
  label: 'Ollama',

  isConfigured(cfg) {
    return Boolean(cfg.enabled && cfg.baseUrl);
  },

  async health(cfg) {
    const res = await safeFetch(`${cfg.baseUrl}/api/version`, { signal: AbortSignal.timeout(3000) });
    await ensureOk(res, 'Ollama');
    const { version } = await res.json();
    return { ok: true, detail: `Ollama ${version}` };
  },

  async listModels(cfg) {
    const res = await safeFetch(`${cfg.baseUrl}/api/tags`, { signal: AbortSignal.timeout(5000) });
    await ensureOk(res, 'Ollama');
    const { models = [] } = await res.json();
    return models.map((m) => ({
      id: m.name,
      label: m.name,
      ...(typeof m.digest === 'string' ? { digest: m.digest.toLowerCase().replace(/^sha256:/, '') } : {}),
    }));
  },

  /**
   * What the engine says one model can do: the `capabilities` array of
   * POST /api/show (request body `{ model }`), for example
   * ["completion", "tools", "thinking"]. Returns null when the engine answers
   * without that field (an Ollama too old to report it): unknown, which a
   * caller must not read as "cannot". Throws when the engine does not answer
   * or does not know the model.
   *
   * Read on 2026-12-28: docs.ollama.com/api-reference/show-model-details
   * (request `model`, optional `verbose`; response `capabilities`, an array
   * of strings, "List of supported features") and docs/api.md in
   * github.com/ollama/ollama (same request field; its example response shows
   * `capabilities: ["completion", "vision"]`). Neither page lists the value
   * for tool calling; the string "tools" is from the engine's source,
   * types/model/capability.go (`CapabilityTools = Capability("tools")`), read
   * the same day. The capability is the engine's reading of the model's
   * prompt template, not a measure of how well the model calls tools.
   */
  async modelCapabilities(cfg, model) {
    const res = await safeFetch(`${cfg.baseUrl}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(5000),
    });
    await ensureOk(res, 'Ollama');
    const { capabilities } = await res.json();
    return Array.isArray(capabilities) ? capabilities.filter((entry) => typeof entry === 'string') : null;
  },

  /**
   * Yields { type: 'reasoning', text } (0..n — Ollama >= 0.9 emits message.thinking
   * for thinking models; absent otherwise), { type: 'delta', text } (0..n), then
   * { type: 'done', usage, stopReason }.
   *
   * contextTokens (limits.contextTokens) is sent as options.num_ctx when it is
   * above 0. At 0 no num_ctx is sent and the engine picks the window itself
   * (from OLLAMA_CONTEXT_LENGTH, the model's own parameter, or a default its
   * documentation ties to available VRAM). Chat and memory-writing calls pass
   * the same configured value, so one model is never asked for two windows.
   *
   * `format` (optional) is a JSON schema object: Ollama constrains the reply to
   * JSON matching it (the top-level `format` field of /api/chat — structured
   * outputs, added in Ollama 0.5). An older Ollama may refuse the request, and
   * the constraint covers shape, not meaning — callers still validate what
   * comes back.
   *
   * `tools` (optional) is a list of function schemas
   * `{ type: 'function', function: { name, description, parameters } }`, sent
   * as the top-level `tools` field of /api/chat. Without it (or with an empty
   * list) the request is byte for byte what it was before tools existed. When
   * the model asks for tools, the stream also yields
   * { type: 'tool_calls', calls: [{ name, arguments }] } (0..n, one per
   * stream line that carries calls; a caller gathers them), and the caller
   * answers by calling again with two more kinds of message in `messages`:
   * `{ role: 'assistant', content, tool_calls: [{ name, arguments }], thinking? }`
   * and `{ role: 'tool', tool_name, content }`; `wireMessage` below puts them
   * in Ollama's shape.
   *
   * Field names read on 2026-12-28, not taken from memory:
   * docs.ollama.com/capabilities/tool-calling, docs.ollama.com/api/chat, and
   * docs/api.md in github.com/ollama/ollama. Confirmed there: request `tools`
   * as above; response `message.tool_calls[].function.name` and
   * `.function.arguments`, where arguments is a JSON OBJECT, not a string;
   * a tool result is `{ role: "tool", tool_name, content }` (`tool_name`, not
   * `name`); an assistant turn sent back carries
   * `tool_calls: [{ type: "function", function: { index, name, arguments } }]`;
   * when streaming, "gather every chunk of thinking, content, and tool_calls,
   * then return those fields together with any tool results in the follow-up
   * request". No page shows an `id` on a call or a `tool_call_id` on a result,
   * so none is sent or expected.
   * Could not verify: whether one call is ever split across stream lines
   * (every example shows whole calls, and each is read as whole here), and
   * whether every engine version sends arguments as an object. So arguments
   * that arrive as a string are parsed as JSON when they parse to an object
   * and are otherwise passed on as they came, for the caller to refuse.
   */
  async *chatStream({ cfg, model, system, messages, temperature, seed, maxTokens = 32000, contextTokens = 0, signal, format, tools }) {
    const body = {
      model,
      stream: true,
      messages: [...(system ? [{ role: 'system', content: system }] : []), ...messages.map(wireMessage)],
    };
    if (format) body.format = format;
    if (Array.isArray(tools) && tools.length > 0) body.tools = tools;
    body.options = { num_predict: maxTokens };
    if (contextTokens > 0) body.options.num_ctx = contextTokens;
    if (temperature !== null && temperature !== undefined) body.options.temperature = temperature;
    // Only `sovereign eval` passes a seed, so repeated runs of one question
    // start from the same sampler state. Chat never sets it: the field is
    // absent from a chat request, as it always was.
    if (Number.isInteger(seed)) body.options.seed = seed;
    const res = await safeFetch(`${cfg.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: withTimeoutSignal(signal),
    });
    await ensureOk(res, 'Ollama');
    let usage = {};
    let stopReason = 'end_turn';
    for await (const line of ndjsonLines(res.body)) {
      if (line.error) throw new Error(`Ollama error: ${line.error}`);
      const thinking = line.message?.thinking;
      if (typeof thinking === 'string' && thinking) yield { type: 'reasoning', text: thinking };
      const text = line.message?.content;
      if (typeof text === 'string' && text) yield { type: 'delta', text };
      const calls = readToolCalls(line.message?.tool_calls);
      if (calls.length > 0) yield { type: 'tool_calls', calls };
      if (line.done) {
        usage = { input_tokens: line.prompt_eval_count ?? null, output_tokens: line.eval_count ?? null };
        // Passed on only when the engine reports it. Its presence is what
        // tells a reader of `usage` that input_tokens is the whole prompt the
        // engine read (cached tokens included); an engine that does not send
        // it may be counting only the tokens it had to evaluate again.
        if (Number.isInteger(line.prompt_eval_cached_count)) usage.cached_input_tokens = line.prompt_eval_cached_count;
        // Ollama says why it stopped in done_reason ('stop' | 'length'); a budget cut is
        // the one case the client diagnoses differently.
        stopReason = line.done_reason === 'length' ? 'length' : 'end_turn';
      }
    }
    yield { type: 'done', usage, stopReason };
  },

  /**
   * Bake a named model from a base model + system prompt on the configured
   * Ollama endpoint (Ollama Modelfile), e.g. `mia:latest`.
   */
  async createModel(cfg, { name, base, system = '', parameters = {}, template = '', license = '', messages = [], quantize = null }) {
    const body = { model: name, from: base, stream: false };
    if (system) body.system = system;
    if (Object.keys(parameters).length) body.parameters = parameters;
    if (template) body.template = template;
    if (license) body.license = license;
    if (messages.length) body.messages = messages;
    if (quantize) body.quantize = quantize;
    const res = await safeFetch(`${cfg.baseUrl}/api/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30 * 60 * 1000),
    });
    await ensureOk(res, 'Ollama create');
    let result;
    try {
      result = await res.json();
    } catch {
      throw new Error('Ollama create returned an invalid JSON response');
    }
    if (!result || typeof result !== 'object' || result.status !== 'success') {
      const status = typeof result?.status === 'string' ? `: ${result.status.slice(0, 200)}` : '';
      throw new Error(`Ollama create did not report terminal success${status}`);
    }
    return { model: name, status: 'success' };
  },

  /** Batch-embed texts. Returns array of vectors. */
  async embed(cfg, model, texts) {
    const res = await safeFetch(`${cfg.baseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: texts }),
      signal: AbortSignal.timeout(120000),
    });
    await ensureOk(res, 'Ollama embeddings');
    const { embeddings } = await res.json();
    return embeddings;
  },
};

/**
 * A message as Ollama's /api/chat reads it. A plain `{ role, content }`
 * message is returned as the same object, so a turn without tools serializes
 * exactly as it always did.
 */
function wireMessage(message) {
  if (message.role === 'tool') {
    return { role: 'tool', tool_name: message.tool_name, content: message.content };
  }
  if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
    return {
      role: 'assistant',
      content: message.content ?? '',
      ...(message.thinking ? { thinking: message.thinking } : {}),
      tool_calls: message.tool_calls.map((call, index) => ({
        type: 'function',
        function: { index, name: call.name, arguments: call.arguments },
      })),
    };
  }
  return message;
}

/**
 * The calls on one stream line as `{ name, arguments }`. Nothing is trusted:
 * an entry that is not an object is dropped, a missing name becomes '' (which
 * no tool has, so the caller answers it with an error result), and arguments
 * are passed on as an object when they are one or parse to one.
 */
function readToolCalls(value) {
  if (!Array.isArray(value)) return [];
  const calls = [];
  for (const entry of value) {
    const fn = entry && typeof entry === 'object' ? entry.function : null;
    if (!fn || typeof fn !== 'object') continue;
    let args = fn.arguments;
    if (typeof args === 'string') {
      try {
        const parsed = JSON.parse(args);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
      } catch {
        /* left as the string it was; argument validation refuses it by name */
      }
    }
    calls.push({ name: typeof fn.name === 'string' ? fn.name : '', arguments: args ?? {} });
  }
  return calls;
}
