/**
 * The starter shelf: a curated, dated, opinionated list of small open-weight
 * models, organized by the JOB they're good at — not a leaderboard, not
 * benchmarks, and not auto-scraped. Curation is versioned opinion: every
 * entry says why it's here, what license its weights carry, and what memory
 * it roughly needs; `curatedAt` says when that opinion was formed, because
 * this landscape churns monthly and a stale shelf should look stale.
 *
 * Small models are this product's sweet spot twice over: they are the models
 * that actually fit the hardware our users own, and they are the right shape
 * for the product's own cognition roles — the model that writes memory
 * (extraction/distillation) and the one that embeds should be small, fast,
 * and local even when chat rents a frontier model.
 *
 * Pure data + pure functions; the server route supplies live RAM numbers.
 */

import { GB_PER_BILLION_AT_Q4, USABLE_MEMORY_FRACTION } from './model-recommendation.js';

export const SHELF_CURATED_AT = '2026-12';

// Two ways an entry is sized, and the difference is deliberate.
//
// The rule of thumb (imported from model-recommendation.js so the two cannot
// drift): ~0.6 GB per billion parameters at Q4, against ~60% of system RAM
// usable. It is all we have for a model nobody has packaged yet. The same
// fraction is applied to GPU memory for the active set of a sparse model —
// the KV cache and activations need room too.
//
// `downloadGB`: what the Ollama library actually lists for the entry's Q4
// build, read off its tags page when the shelf was curated. Where an entry
// carries it, it wins over the rule — because the rule undercounts anything
// that ships more than its headline parameters. A vision encoder, an
// embedding table, a hybrid layer stack: Nemotron 3.5 Lightning is "30B" and
// 18 GB by the rule, and a 25 GB download in fact; Qwen4-35B-A3B is "35B" and
// a 37 GB download. The August shelf sized Nemotron by the rule and told
// people with 32 GB that it fit. FreeToken-served entries keep the rule on
// TOTAL parameters: FreeToken serves a publisher's own checkpoint rather than
// an Ollama build, so there is no library figure to read.
const Q4_GB_PER_B = GB_PER_BILLION_AT_Q4;
const USABLE_FRACTION = USABLE_MEMORY_FRACTION;

export const MODEL_SHELF = [
  {
    role: 'everyday-chat',
    label: 'Everyday chat',
    job: 'The default local brain: general questions, drafting, summarizing.',
    models: [
      { base: 'gemma4:e4b', hf: 'google/gemma-4-E4B-it', paramsB: 8, downloadGB: 6.6, license: 'Apache-2.0', why: 'Google’s small Gemma 4, under Apache-2.0 where Gemma 3 carried use restrictions: image input, a 128K context, 140+ languages. Its card counts 4.5B effective parameters, 8B with embeddings — and the 8B is what you download.' },
      { base: 'qwen3.5:9b', hf: 'Qwen/Qwen3.5-9B', paramsB: 9, downloadGB: 6.6, license: 'Apache-2.0', why: 'More headroom when you have the RAM: thinking on by default, image input, a 262K native context.' },
      { base: 'granite4.2:3b', hf: 'ibm-granite/granite-4.2-3b', paramsB: 3, downloadGB: 2.2, license: 'Apache-2.0', why: 'IBM’s small text model for modest machines: a 128K context, and thinking you can turn down or off.' },
    ],
  },
  {
    role: 'memory-cognition',
    label: 'Memory & cognition',
    job: "The model that WRITES your memory: auto-extraction and distillation. Small, fast, and local — pair it with 'cognition stays home'.",
    models: [
      { base: 'qwen3.5:2b', hf: 'Qwen/Qwen3.5-2B', paramsB: 2, downloadGB: 1.9, license: 'Apache-2.0', why: 'Small, permissive, and non-thinking by default per its card — the right shape for a job that runs after every exchange.' },
      { base: 'qwen3.5:4b', hf: 'Qwen/Qwen3.5-4B', paramsB: 4, downloadGB: 3.3, license: 'Apache-2.0', why: 'The step up when the 2B misses nuance. Thinking is on by default, so each pass takes longer.' },
      { base: 'lfm3:1.7b', hf: 'LiquidAI/LFM3-1.7B', paramsB: 1.7, downloadGB: 1.1, license: 'LFM Open License v1.0 (custom — commercial use only under US$10M annual revenue; read it)', why: 'Liquid AI’s on-device model: a 256K context, built for tool calling and structured output. Reasoning is on by default, and its own card says switching it off “can be inconsistent”.' },
    ],
  },
  {
    role: 'reasoning',
    label: 'Reasoning & analysis',
    job: 'Multi-step thinking on your own hardware: plans, math, tricky questions.',
    models: [
      { base: 'qwen3.8:27b', hf: 'Qwen/Qwen3.8-27B', paramsB: 27, downloadGB: 18, license: 'Apache-2.0', why: 'Still the newest dense Qwen: thinking mode, image input, a 262K native context. An 18 GB download at Q4 — tight on a 32 GB machine, comfortable from 48.' },
      { base: 'muse-glimmer-1.5:30b', hf: 'meta-models/Muse-Glimmer-1.5-30B', paramsB: 29.6, downloadGB: 19, license: 'Apache-2.0', why: 'Meta’s open dense model, published December 2026: text, image and video in, a context past a million tokens, reasoning effort you set per request. 19 GB at Q4 — the edge of what 32 GB holds.' },
      { base: 'granite4.2:8b', hf: 'ibm-granite/granite-4.2-8b', paramsB: 8, downloadGB: 5.3, license: 'Apache-2.0', why: 'The mid-size step for a 16 GB machine: text only, a 128K context, full thinking by default.' },
      { base: 'phi4-mini', hf: 'microsoft/Phi-4-mini-instruct', paramsB: 3.8, downloadGB: 2.5, license: 'MIT', why: 'Structured reasoning in 3.8B parameters, MIT weights. An older pick that stays because nothing has replaced it: no Phi-5 has shipped.' },
    ],
  },
  {
    role: 'coding',
    label: 'Coding',
    job: 'Code completion and questions inside the editor integrations.',
    models: [
      { base: 'qwen2.5-coder:7b', hf: 'Qwen/Qwen2.5-Coder-7B-Instruct', paramsB: 7.6, downloadGB: 4.7, license: 'Apache-2.0', why: 'From 2024 and still the small dedicated code model here: Qwen has shipped no smaller coder since.' },
      { base: 'qwen2.5-coder:1.5b', hf: 'Qwen/Qwen2.5-Coder-1.5B-Instruct', paramsB: 1.5, downloadGB: 1, license: 'Apache-2.0', why: 'Fast-enough completions on machines without a GPU.' },
      { base: 'devstral-small-2:24b', hf: 'mistralai/Devstral-Small-2-24B-Instruct-2512', paramsB: 24, downloadGB: 15, license: 'Apache-2.0', why: 'Mistral’s coding-agent model, for when you have the memory: a 256K context and image input. 15 GB at Q4 — tight on 32 GB.' },
    ],
  },
  {
    role: 'embeddings',
    label: 'Embeddings (semantic search)',
    job: "Powers knowledge retrieval. Set it under Settings → Knowledge embeddings; BM25 keyword search always works without it.",
    models: [
      { base: 'nomic-embed-text', hf: 'nomic-ai/nomic-embed-text-v1.5', paramsB: 0.14, downloadGB: 0.3, license: 'Apache-2.0', why: 'The default: small, solid, permissive.' },
      { base: 'embeddinggemma-2:270m', hf: 'google/embeddinggemma-2', paramsB: 0.27, downloadGB: 0.4, license: 'Apache-2.0', why: 'Google’s 2026 embedder in its text-only size: 100+ languages, an 8K-token window per its card, 768 dimensions you can truncate.' },
      { base: 'bge-m3', hf: 'BAAI/bge-m3', paramsB: 0.57, downloadGB: 1.2, license: 'MIT', why: 'Stronger multilingual retrieval when your documents aren’t only English.' },
    ],
  },
  {
    role: 'vision',
    label: 'Vision (experimental)',
    job: 'Describe or read images locally.',
    models: [
      { base: 'minicpm-v4.6:1b', hf: 'openbmb/MiniCPM-V-4.6', paramsB: 1.3, downloadGB: 1.6, license: 'Apache-2.0', why: 'Small image understanding in a 1.6 GB download. It takes the place of moondream, which the Ollama library last updated two years ago.' },
      { base: 'gemma4:12b', hf: 'google/gemma-4-12B-it', paramsB: 12, downloadGB: 8, license: 'Apache-2.0', why: 'Multimodal chat with real quality: image input, a 256K context, configurable thinking. Tight on 16 GB, comfortable from 24.' },
    ],
  },
  // Sparse mixture-of-experts models. The group's engine is FreeToken, and the
  // FreeToken-served entries come first: for them `base` is the Hugging Face
  // id, which is what `ft serve --model` takes, `paramsB` stays the TOTAL
  // parameter count — that is what has to live in host RAM — and
  // `activeParamsB` is the per-token active set that actually hits the GPU,
  // both as stated on each model card (Dec 2026). Every one of them is named
  // in FreeToken's docs/models.md; an entry that is not does not get to claim
  // `ft serve`.
  //
  // An entry carrying `engine: 'ollama'` ships as GGUF and Ollama pulls it
  // directly: its `base` is the Ollama tag, it is sized by the Ollama locality
  // gate from its real download, and it gets no `gpuFit` — Ollama keeps the
  // whole weight set resident, so the RAM verdict is the only honest number.
  // Keep this group LAST: the shelf's dense ordering (and its tests) assume
  // the first big entry is a dense one.
  {
    role: 'frontier-moe',
    label: 'Frontier-class, locally (sparse MoE)',
    engine: 'freetoken',
    job: 'Big sparse models on one gaming GPU plus host RAM: the experts live in RAM and only the few active per token hit the GPU. Served by FreeToken, except the entries marked Ollama, which ship as GGUF and Ollama pulls directly — pick one as your default model rather than as a recipe base.',
    models: [
      { base: 'Qwen/Qwen4-35B-A3B', hf: 'Qwen/Qwen4-35B-A3B', paramsB: 35, activeParamsB: 3, architecture: 'moe', license: 'Apache-2.0', why: 'Alibaba’s December 2026 sparse model: 35B of experts with about 3B active per token, a million-token native context, image input. It also carries a 20B n-gram embedding table, about 19 GiB, which FreeToken reads from disk instead of holding in RAM — so it sizes like a 35B model: comfortable from 48 GB, borderline at 32.' },
      { base: 'openai/gpt-oss-20b', hf: 'openai/gpt-oss-20b', paramsB: 21, activeParamsB: 3.6, architecture: 'moe', license: 'Apache-2.0', why: 'OpenAI’s open-weight reasoning model in its native MXFP4 — about 13 GB on disk, with real chain-of-thought.' },
      { base: 'google/gemma-4-26B-A4B-it', hf: 'google/gemma-4-26B-A4B-it', paramsB: 25.2, activeParamsB: 3.8, architecture: 'moe', license: 'Apache-2.0', why: 'Google’s sparse Gemma 4: strong multilingual chat, and FreeToken serves its image input as well as its text.' },
      { base: 'openai/gpt-oss-120b', hf: 'openai/gpt-oss-120b', paramsB: 117, activeParamsB: 5.1, architecture: 'moe', license: 'Apache-2.0', why: 'Near-frontier reasoning on a single desktop GPU — its experts are ~70 GB at Q4, and every one of them must live in host RAM.' },
      { base: 'qwen4:35b-a3b', hf: 'Qwen/Qwen4-35B-A3B', paramsB: 35, activeParamsB: 3, downloadGB: 37, architecture: 'moe', engine: 'ollama', license: 'Apache-2.0', why: 'The same Qwen4 as Ollama pulls it: one 37 GB download with the embedding table included, sized here as if all of it must stay resident — tight on 64 GB of RAM, comfortable from 96.' },
      { base: 'nemotron-3.5-lightning:30b', hf: 'nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16', paramsB: 30, activeParamsB: 3, downloadGB: 25, architecture: 'moe', engine: 'ollama', license: 'OpenMDW-1.1 (commercial use allowed)', why: 'NVIDIA’s sparse hybrid (Mamba-2, attention, and MoE layers): 30B of experts, 3B active per token, a context of up to 1M tokens. Its Q4 build is a 25 GB download — more than its parameter count suggests — so 48 GB of RAM is tight and 64 comfortable.' },
      { base: 'lfm2.5:24b', hf: 'LiquidAI/LFM2.5-24B-A2B', paramsB: 24, activeParamsB: 2.45, downloadGB: 15, architecture: 'moe', engine: 'ollama', license: 'LFM Open License v1.0 (custom — commercial use only under US$10M annual revenue; read it)', why: 'Liquid AI’s sparse model, the lightest on this tier: 24B total with about 2.5B active per token, text only, and it always thinks before it answers. 15 GB at Q4 — tight on 32 GB.' },
    ],
  },
];

/** The engine that serves an entry: its own override, else its group's, else Ollama. */
export function effectiveEngine(model, group) {
  return model.engine ?? group.engine ?? 'ollama';
}

/**
 * The sparse candidates the FreeToken recommendation sizes against:
 * { base, paramsB, activeParamsB }. Only the tier's FreeToken-served entries
 * qualify — an Ollama-served sparse entry is not on FreeToken's model list,
 * so `ft serve` is not a claim we make for it.
 */
export function sparseCandidates() {
  const group = MODEL_SHELF.find((entry) => entry.role === 'frontier-moe');
  return group
    ? group.models.filter((model) => effectiveEngine(model, group) === 'freetoken').map(({ base, paramsB, activeParamsB }) => ({ base, paramsB, activeParamsB }))
    : [];
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

/**
 * What an entry needs in memory at Q4, in GB: its listed download where the
 * shelf recorded one, else the parameter rule. See the note above MODEL_SHELF.
 */
export function entryNeedGB(model) {
  return Number.isFinite(model.downloadGB) ? model.downloadGB : round1(model.paramsB * Q4_GB_PER_B);
}

/**
 * The words the shelf badge uses for a fit. Exported so anything else that
 * reports a fit — `sovereign doctor` today — says exactly what the badge in
 * the command center says; a test pins the two together.
 */
export const FIT_LABELS = { fits: 'fits here', tight: 'tight fit', 'too-big': 'needs more RAM' };

// The memory sizes machines are actually sold in. A threshold is rounded UP
// to one of these, because "comfortable from 36 GB" is advice nobody can act
// on: the next machine you can buy has 48. This is also what makes the
// computed threshold agree with the prose on the shelf cards, which was
// written by hand against the same numbers — Qwen3.8-27B lands on 48 GB and
// Nemotron 3.5 Lightning on 64, exactly as their `why` lines say.
const COMMON_MEMORY_GB = [8, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512];

/**
 * How much total RAM makes `needGB` a comfortable fit rather than a tight one,
 * inverting the same rule `fitWithin` applies: need ≤ 75% of the usable
 * budget, and the budget is `USABLE_FRACTION` of total.
 */
function comfortableFromGB(needGB) {
  const exact = needGB / (USABLE_FRACTION * 0.75);
  return COMMON_MEMORY_GB.find((size) => size >= exact) ?? Math.ceil(exact);
}

/**
 * Size a configured model id against this machine, for callers outside the
 * shelf UI. Returns null when the id is not on the shelf: an unknown model's
 * parameter count is unknown, and guessing it from the name would be the kind
 * of confident wrongness this product exists to avoid.
 *
 * Matching is by Ollama tag or Hugging Face id, tolerating the `:latest`
 * suffix Ollama adds and the `hf.co/` prefix it uses for direct GGUF pulls.
 */
export function shelfFit(modelId, { totalMemoryBytes }) {
  const wanted = normalizeModelId(modelId);
  if (!wanted) return null;
  for (const group of MODEL_SHELF) {
    for (const model of group.models) {
      if (normalizeModelId(model.base) !== wanted && normalizeModelId(model.hf) !== wanted) continue;
      const totalGB = Number.isFinite(totalMemoryBytes) && totalMemoryBytes > 0 ? totalMemoryBytes / 1024 ** 3 : null;
      if (totalGB === null) return null;
      const budgetGB = totalGB * USABLE_FRACTION;
      const needGB = entryNeedGB(model);
      const fit = fitWithin(needGB, budgetGB);
      return {
        base: model.base,
        role: group.role,
        engine: effectiveEngine(model, group),
        architecture: model.architecture ?? 'dense',
        needGB,
        sizedBy: Number.isFinite(model.downloadGB) ? 'download' : 'rule',
        budgetGB: round1(budgetGB),
        fit,
        label: FIT_LABELS[fit],
        comfortableFromGB: comfortableFromGB(needGB),
      };
    }
  }
  return null;
}

function normalizeModelId(id) {
  if (typeof id !== 'string' || !id.trim()) return null;
  return id.trim().toLowerCase().replace(/^hf\.co\//, '').replace(/:latest$/, '');
}

/**
 * Three-valued fit of `needGB` against a memory budget: comfortable, tight, or
 * not at all. Thresholds are rounded to the same one decimal as the need
 * values so binary float noise (4 × 0.6 × 0.75 is 1.7999…98) cannot flip a
 * boundary case.
 */
function fitWithin(needGB, budgetGB) {
  return needGB <= round1(budgetGB * 0.75) ? 'fits' : needGB <= round1(budgetGB) ? 'tight' : 'too-big';
}

/**
 * Annotate the shelf with what fits THIS machine. Pure; RAM (and, when known,
 * the GPU) injected.
 *
 * - `endpointLocal`: whether the Ollama endpoint is on this device — the
 *   locality gate for every dense entry.
 * - `engines`: `{ [engine]: { enabled, local } }` for non-Ollama engines
 *   (today: freetoken). An entry served by such an engine is sized against
 *   this machine only when THAT engine is local; unknown engines fall back to
 *   `endpointLocal`.
 * - `gpu`: `{ vramBytes, name, unifiedMemory, source }` from hardware.js, or
 *   null when nothing was probed.
 *
 * `fit` is always computed on TOTAL params against RAM — for a sparse model
 * that is the honest number, because FreeToken keeps every expert in host
 * memory. `gpuFit` (FreeToken-served sparse entries only) sizes the active
 * set against VRAM; a sparse entry Ollama serves gets `gpuFit: null`, since
 * Ollama does not split experts between RAM and the GPU that way.
 */
export function shelfWithFit({ totalMemoryBytes, endpointLocal, engines = {}, gpu = null }) {
  const totalGB = Number.isFinite(totalMemoryBytes) && totalMemoryBytes > 0 ? totalMemoryBytes / 1024 ** 3 : null;
  const budgetGB = totalGB === null ? null : totalGB * USABLE_FRACTION;
  const vramGB = gpu && Number.isFinite(gpu.vramBytes) && gpu.vramBytes > 0 ? gpu.vramBytes / 1024 ** 3 : null;
  const vramBudgetGB = vramGB !== null && !gpu.unifiedMemory ? vramGB * USABLE_FRACTION : null;
  return {
    curatedAt: SHELF_CURATED_AT,
    note:
      'A dated, opinionated starter shelf — not a leaderboard. The landscape churns monthly: verify current versions and licenses on Hugging Face before relying on an entry. Weight licenses belong to their publishers. Sizes are the Ollama library’s Q4 downloads where it lists one and a rule of thumb otherwise; the newest Ollama tags here need Ollama 0.40.25 or later.',
    // Sized against this machine when a local engine is on it: Ollama for the
    // dense entries, FreeToken for the sparse tier.
    sizedAgainst: endpointLocal || Object.values(engines).some((engine) => engine?.local) ? 'this machine' : null,
    gpu: gpu
      ? { vramGB: vramGB === null ? null : round1(vramGB), name: gpu.name ?? null, vendor: gpu.vendor ?? null, unifiedMemory: Boolean(gpu.unifiedMemory), source: gpu.source ?? null }
      : null,
    roles: MODEL_SHELF.map((group) => ({
      ...group,
      models: group.models.map((model) => {
        const architecture = model.architecture ?? 'dense';
        const engine = effectiveEngine(model, group);
        const engineInfo = engines[engine];
        const local = engine === 'ollama' ? Boolean(endpointLocal) : (engineInfo?.local ?? Boolean(endpointLocal));
        const needGB = entryNeedGB(model);
        const fit = budgetGB !== null && local ? fitWithin(needGB, budgetGB) : null;
        const sized = { ...model, architecture, engine, approxGBAtQ4: needGB, sizedBy: Number.isFinite(model.downloadGB) ? 'download' : 'rule', fit, engineEnabled: engineInfo ? Boolean(engineInfo.enabled) : null };
        if (architecture === 'moe') {
          const activeGB = round1(model.activeParamsB * Q4_GB_PER_B);
          sized.activeParamsB = model.activeParamsB;
          sized.approxActiveGBAtQ4 = activeGB;
          // Same locality gate as `fit`: a remote engine's active set is not this GPU's problem.
          // Only FreeToken streams the active set to the GPU; under Ollama the rule is RAM alone.
          // FreeToken is CUDA-only, so an active-set fit is a claim only an
          // NVIDIA card can carry. An AMD or Intel GPU gets its badge and its
          // RAM verdict, and silence about a promise we cannot keep.
          sized.gpuFit = engine === 'freetoken' && vramBudgetGB !== null && local && gpu?.vendor === 'nvidia' ? fitWithin(activeGB, vramBudgetGB) : null;
        }
        return sized;
      }),
    })),
  };
}
