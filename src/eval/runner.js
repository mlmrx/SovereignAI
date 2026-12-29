import { performance } from 'node:perf_hooks';
import { assembleChatRequest } from '../chat.js';
import { getProvider, isLocalProviderEndpoint, providerEndpointHost } from '../providers/index.js';
import { DEFAULT_ANTHROPIC_MODEL } from '../providers/anthropic.js';
import { redactApiKeys } from '../util.js';
import { maskerForSend } from '../privacy/mask.js';
import { checkAnswer } from './checks.js';

export const MAX_RUNS = 5;
// Any fixed number would do; what matters is that every model and every run
// gets the same one. Only Ollama takes a seed here (see `planEval`).
export const EVAL_SEED = 7;
// Below this, the answer arrived in effectively one piece and there is no
// stream to time, so no tokens-per-second figure is reported for that request.
const MIN_STREAM_WINDOW_MS = 50;

/** A mistake in how the command was invoked or the workspace is set up, as opposed to a failing engine. */
export class EvalUsageError extends Error {}

/**
 * Decide everything about a run before a single request is made: which
 * provider, persona and models, how many requests, and what would leave this
 * machine. The CLI shows or refuses on this plan, then hands it to `runEval`.
 */
export function planEval({ store, config, suite, models, personaName, runs = 1 }) {
  if (!Number.isInteger(runs) || runs < 1 || runs > MAX_RUNS) {
    throw new EvalUsageError(`--runs must be a whole number from 1 to ${MAX_RUNS}`);
  }
  const providerId = config.defaults.provider;
  const provider = getProvider(providerId);
  const providerCfg = config.providers[providerId];
  if (!provider.isConfigured(providerCfg)) {
    throw new EvalUsageError(`The default provider "${providerId}" is not enabled or not fully configured. Set it up in Settings (or sovereign.config.json), then run the eval again.`);
  }

  let modelList = models;
  if (!modelList?.length) {
    const fallback = config.defaults.model || (providerId === 'anthropic' ? DEFAULT_ANTHROPIC_MODEL : '');
    if (!fallback) throw new EvalUsageError('No default model is selected. Pass --models a,b or choose a default model in Settings.');
    modelList = [fallback];
  }

  const persona = resolvePersona(store, config, personaName);
  const workspaceCases = suite.cases.filter((testCase) => testCase.context === 'workspace').length;
  const notes = [];
  if (persona.provider || persona.model) {
    notes.push(
      `Persona "${persona.name}" normally answers with ${persona.provider ?? providerId}/${persona.model ?? 'the default model'}; ` +
        `the eval ignores that and runs the models under test on ${providerId}.`
    );
  }
  if (workspaceCases && !persona.use_memory && !persona.use_knowledge) {
    notes.push(`Persona "${persona.name}" uses neither memory nor knowledge, so the "workspace" cases carry no workspace context.`);
  }

  // Everything that would leave this machine. Chat requests carry the question
  // plus whatever memory and document excerpts a chat would place. Retrieval
  // also embeds each question, on the embeddings endpoint, exactly as chat does.
  const leaving = [];
  const local = isLocalProviderEndpoint(providerId, providerCfg);
  const chatRequests = modelList.length * suite.cases.length * runs;
  if (!local) {
    leaving.push({ what: 'chat', requests: chatRequests, host: providerEndpointHost(providerCfg) ?? providerId });
  }
  const embeddings = remoteEmbeddingHost(config);
  if (embeddings && persona.use_knowledge && workspaceCases) {
    leaving.push({ what: 'embedding', requests: workspaceCases, host: embeddings });
  }

  return {
    provider,
    providerCfg,
    local,
    host: providerEndpointHost(providerCfg),
    persona,
    models: modelList,
    runs,
    chatRequests,
    leaving,
    notes,
    // Anthropic rejects sampling parameters, so nothing is forced there.
    temperature: providerId === 'anthropic' ? null : 0,
    // The OpenAI-compatible servers this product talks to do not all accept a
    // seed, and some reject unknown fields, so it is sent to Ollama only.
    seed: providerId === 'ollama' ? EVAL_SEED : null,
  };
}

/** The embeddings endpoint's host when retrieval would call one that is not on this machine; otherwise null. */
function remoteEmbeddingHost(config) {
  const { provider: providerId, model } = config.embeddings ?? {};
  if (!providerId || !model) return null;
  const provider = getProvider(providerId);
  const cfg = config.providers[providerId];
  if (!provider.embed || !provider.isConfigured(cfg)) return null;
  return isLocalProviderEndpoint(providerId, cfg) ? null : providerEndpointHost(cfg) ?? providerId;
}

function resolvePersona(store, config, wanted) {
  const personas = store.listPersonas();
  if (wanted) {
    const byId = personas.find((persona) => persona.id === wanted);
    if (byId) return byId;
    const named = personas.filter((persona) => persona.name.toLowerCase() === wanted.toLowerCase());
    if (named.length === 1) return named[0];
    if (named.length > 1) {
      throw new EvalUsageError(`More than one persona is named "${wanted}". Pass its id instead: ${named.map((persona) => persona.id).join(', ')}`);
    }
    throw new EvalUsageError(`No persona named "${wanted}". Available: ${personas.map((persona) => persona.name).join(', ') || '(none)'}`);
  }
  // The same default a chat falls back to.
  const preferred = config.defaults?.personaId ? store.getPersona(config.defaults.personaId) : null;
  const persona = preferred ?? personas[0];
  if (!persona) throw new EvalUsageError('This workspace has no personas. Create one in the web UI first.');
  return persona;
}

/**
 * The workspace as the eval is allowed to see it: the reads a chat turn makes
 * to assemble its prompt, and no method that writes. "An eval changes nothing"
 * therefore holds by construction rather than by care. If `assembleChatRequest`
 * ever needs another read, it fails loudly here instead of silently reaching
 * the real store.
 *
 * The persona is presented without its own provider or model: the models under
 * test are the ones named on the command line, not the persona's.
 */
function readOnlyWorkspace(store, persona) {
  const evalPersona = { ...persona, provider: null, model: null };
  return {
    getPersona: (id) => (id === persona.id ? evalPersona : null),
    listPersonas: () => [evalPersona],
    listActiveMemories: (options) => store.listActiveMemories(options),
    getKnowledgeVersion: () => store.getKnowledgeVersion(),
    listAllChunks: () => store.listAllChunks(),
  };
}

/**
 * Build what each case sends. Done once per case, before any model runs, so
 * every model and every repeat is asked with byte-identical context: a paired
 * comparison is only fair when the pairs really are the same question.
 */
async function assembleCases({ store, config, suite, plan }) {
  const workspace = readOnlyWorkspace(store, plan.persona);
  // assembleChatRequest insists on a model; which one is irrelevant to the
  // prompt it builds, and the model it resolves is not used.
  const assemblyConfig = { ...config, defaults: { ...config.defaults, model: plan.models[0] } };
  const assembled = [];
  for (const testCase of suite.cases) {
    if (testCase.context === 'none') {
      // Masked like any other remote send (ADR-29); null for a local engine.
      const masker = maskerForSend(config, { local: plan.local });
      const leaving = (text) => (masker ? masker.mask(text) : text);
      assembled.push({
        testCase,
        system: leaving(plan.persona.system_prompt),
        messages: [{ role: 'user', content: leaving(testCase.ask) }],
        masker,
        placed: { memories: 0, sources: 0 },
      });
      continue;
    }
    const request = await assembleChatRequest({ store: workspace, config: assemblyConfig, personaId: plan.persona.id, message: testCase.ask });
    assembled.push({
      testCase,
      // As a chat would send it: with placeholders in place when the engine
      // is remote and masking is on.
      system: request.outgoing.system,
      messages: request.outgoing.messages,
      masker: request.masker,
      placed: { memories: request.memories.length, sources: request.sources.length },
    });
  }
  return assembled;
}

/**
 * Run every case against every model, model by model (so a local engine loads
 * each model once rather than swapping on every request). Returns raw results;
 * `buildReport` turns them into the figures.
 *
 * A provider error stops the whole run. A report built from the cases that
 * happened to succeed would compare models on different questions.
 */
export async function runEval({ store, config, suite, plan, onProgress = () => {} }) {
  const cases = await assembleCases({ store, config, suite, plan });
  const results = [];
  for (const model of plan.models) {
    const caseResults = [];
    for (const [caseIndex, { testCase, system, messages, masker, placed }] of cases.entries()) {
      const runs = [];
      for (let run = 1; run <= plan.runs; run++) {
        let reply;
        try {
          reply = await askOnce({ plan, model, system, messages, maxTokens: config.limits.maxTokens, contextTokens: config.limits.contextTokens });
        } catch (err) {
          throw new Error(
            `${model} failed on case "${testCase.id}": ${redactApiKeys(String(err?.message ?? err))}. ` +
              'No report was produced, because a partial run would compare models on different cases.',
            { cause: err }
          );
        }
        // Checked as the person would read it: placeholders turned back into their words.
        if (masker) reply.answer = masker.unmask(reply.answer);
        const verdict = checkAnswer(reply.answer, testCase.expect);
        runs.push({ ...verdict, ...reply });
        onProgress({ model, caseId: testCase.id, caseIndex, caseCount: cases.length, run, runs: plan.runs, passed: verdict.passed });
      }
      caseResults.push({ id: testCase.id, context: testCase.context, placed, runs });
    }
    results.push({ model, cases: caseResults });
  }
  return results;
}

async function askOnce({ plan, model, system, messages, maxTokens, contextTokens }) {
  const started = performance.now();
  let firstTokenMs = null;
  let answer = '';
  let usage = {};
  let stopReason = 'end_turn';
  const stream = plan.provider.chatStream({
    cfg: plan.providerCfg,
    model,
    system,
    messages,
    temperature: plan.temperature ?? undefined,
    seed: plan.seed ?? undefined,
    maxTokens,
    // The same window a chat is given, so a case is cut (or not) exactly as
    // the real conversation would be.
    contextTokens,
  });
  for await (const part of stream) {
    // The first thing the model produced, thinking included: that is when the
    // person stops waiting. Thinking text itself is never checked or kept.
    if ((part.type === 'delta' || part.type === 'reasoning') && firstTokenMs === null) firstTokenMs = performance.now() - started;
    if (part.type === 'delta') answer += part.text;
    else if (part.type === 'done') {
      usage = part.usage ?? {};
      stopReason = part.stopReason ?? 'end_turn';
    }
  }
  const totalMs = performance.now() - started;
  const outputTokens = Number.isFinite(usage.output_tokens) && usage.output_tokens > 0 ? usage.output_tokens : null;
  // Output tokens over the time the model spent producing them (first token to
  // end of stream). An approximation: the provider's count includes thinking
  // tokens, and the window is measured here, not inside the engine.
  const streamMs = firstTokenMs === null ? 0 : totalMs - firstTokenMs;
  const tokensPerSecond = outputTokens !== null && streamMs >= MIN_STREAM_WINDOW_MS ? outputTokens / (streamMs / 1000) : null;
  return { answer, firstTokenMs, totalMs, outputTokens, tokensPerSecond, stopReason };
}
