# SovereignAI

**Your private AI command center.** Bring your preferred model, durable memory, and personal knowledge into one workspace you can inspect, move, and run yourself.

> **Why this exists:** [You are the most fragmented database on earth](docs/WHY.md) — and the reassembled you is only safe on hardware you control.
> **What "sovereign" means here, audited:** [The Sovereignty Ledger](docs/SOVEREIGNTY.md) — every layer, its status, its compromise, your exit. Name it, shape its behavior, add your documents, and use Model Studio to create an inspectable, portable recipe for a named model on your configured Ollama endpoint. Zero runtime dependencies. Fair-source licensed (FSL-1.1-MIT) — every release becomes MIT two years after it ships.

```bash
node bin/sovereign.js start
# → open http://127.0.0.1:4321 — the setup wizard walks you through the rest
# → then open /guide.html — an interactive guide that checks itself off
#   against your real workspace as you learn
```

> **Status:** v0.7.0 (December 28, 2026). New since v0.6.0: memory that keeps time, masking, the activity ledger, encryption at rest, read-only tools for local models, `sovereign eval`, conversation search, and build attestations on the release files. The list is under [New in v0.7.0](#new-in-v070); sixteen use cases, each written from a real run, are walked through at [mysovereign.ai/showcase](https://mysovereign.ai/showcase).
>
> v0.6.0 (August 29, 2026) was the first public release: the customs declaration (what leaves your machine is shown before any remote send and receipted after, ADR-26); [FreeToken](https://github.com/FlashML-org/FreeToken) as a recognized local engine with a frontier sparse-MoE tier on the starter shelf, GPU-aware sizing, and a model's reasoning shown live in chat (never stored); the starter shelf and the cognition role; the open-weights rails; cognition sovereignty and the public [Sovereignty Ledger](docs/SOVEREIGNTY.md); Life Import rail #1 (email); the August 2026 [security audit](docs/SECURITY_AUDIT_2026-08.md) with every recommendation resolved; a multi-arch container image and a Linux arm64 binary; and the public site at [mysovereign.ai](https://mysovereign.ai). Before it, v0.5.0 brought portability both ways — memory provenance, checksummed (and optionally encrypted) export archives with a [documented open format](docs/EXPORT_FORMAT.md), the Personal Context Portfolio, and opt-in memory distillation — on top of the command center UI, source-aware chat, Fine-Tuning Studio, BYOC rails, chat-history import, and single binaries.

## New in v0.7.0

Each feature is described with its limit under [Useful from the first conversation](#useful-from-the-first-conversation). The decision records are ADR-27 to ADR-36 in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

- **Memory keeps time** (ADR-28): a newer fact replaces an older note; the replaced note is kept and can be restored.
- **Masking** (ADR-29): terms you list leave for a remote provider as placeholders and come back as your words.
- **Activity ledger** (ADR-30): a hash-chained record of what was sent, struck, imported, exported and reconfigured; `sovereign audit`.
- **What a file says is not what you said** (ADR-31): excerpts are fenced as data, a reply built from files is not learned as memory, and a remote provider is sent only the notes that share a word with the message.
- **Encryption at rest** (ADR-32): `sovereign vault on` seals what you wrote, inside the database, under a passphrase. Off by default.
- **Tools in chat** (ADR-33): a local Ollama model may call four read-only tools. Off by default.
- **`sovereign eval`** (ADR-34): score models on your own questions, with answers checked in code.
- **Conversation search** (ADR-35): `sovereign search`, the field above the conversation list, and the MCP tool `search_conversations`.
- **Attestations, install, context window** (ADR-36): v0.7.0 is the first release whose binaries, extension packages and container image carry build attestations (v0.6.0 and earlier have none); the web app can be installed from a browser; the context window is a setting you can see.
- **`/api/ask` refuses an unknown persona name** with 404 instead of answering as the default persona.
- **Models and hardware**: the starter shelf re-curated for December and sized from each model's published download instead of a rule of thumb (the August shelf undersized Nemotron 3.5 Lightning); `sovereign doctor` reports whether the default model fits; AMD and Intel GPU detection; an optional API key for a FreeToken engine started with `--api-key`; the first-run wizard detects a running FreeToken; the Compose GPU overlay; the found screen (ADR-27). What changed and why: [mysovereign.ai/blog/what-changed-since-august](https://mysovereign.ai/blog/what-changed-since-august).
- **Fixes**: the subscription audit no longer double-counts; `sovereign verify` prints "1 row", not "1 rows"; the distill notice says a conversation may take two model calls; the memory writer runs at temperature 0 on every provider except Anthropic.

## Create your own AI in 5 simple steps

First run opens a guided wizard in the web UI:

1. **Name it** — "Mia", "Atlas", whatever feels right
2. **Pick its brain** — a local Ollama model, Claude with your API key, or any OpenAI-compatible endpoint. The wizard tells you exactly where prompts and context will be processed. (A local FreeToken engine — frontier-class sparse MoE models on one gaming GPU — is offered by the wizard only when one is already answering on this machine; otherwise enable it afterwards in Settings → Providers. `sovereign doctor` says so when it finds one running.)
3. **Shape its personality** — describe it in your own words, tap trait chips (concise / warm / technical / challenger / teacher)
4. **Feed it your data** — drop in TXT, Markdown, **PDF**, and **DOCX** files; everything is indexed locally. Optionally let it learn about you automatically from conversations
5. **Make it real** — review the runtime, privacy path, knowledge, and memory choices before creation. On Ollama you can also **build it into a named model artifact** on the configured endpoint, e.g. `mia:latest`.

## Model Studio: build without giving up ownership

Model Studio turns the model build into data you control instead of a one-shot form. Save reusable recipes in your local SovereignAI SQLite database, tune the base model, system prompt, generation parameters, prompt template, license, quantization, and seed messages, then build or revise the artifact whenever you choose. Every recipe has a readable Ollama Modelfile representation and is included in full-workspace JSON export/import, so it can be inspected, versioned, copied, or restored without SovereignAI. The base model field accepts any open-weight source Ollama can resolve, including Hugging Face GGUF repos (`hf.co/<owner>/<repo>[:<quant>]`) — an in-app search browses public GGUF repos and their quantization variants to help fill it in, without downloading anything until you build.

The ownership boundary is explicit:

- **The recipe is yours here** — it lives with your personas, conversations, memory, and knowledge in the SovereignAI home you selected.
- **The artifact is yours there** — a build calls `/api/create` on the Ollama endpoint you configured. A local endpoint keeps build inputs and the resulting artifact on that machine; a remote endpoint receives the recipe inputs and stores the artifact remotely.
- **There is no hidden training claim** — Model Studio packages a base model with configurable inference behavior and metadata. It does not update the source model's weights or perform fine-tuning. Actual LoRA/QLoRA training is a separate, explicitly consented Fine-Tuning Studio workflow.

SovereignAI does not upload recipes, workspace data, or model artifacts to a project-owned cloud. Remote processing happens only when you select a remote provider or configure a non-local Ollama endpoint. Portable exports contain the recipe and the ingredients needed to render its Modelfile—not Ollama weight blobs. Your control of the recipe and artifact does not replace the license of the selected base model; review and follow those terms before use or redistribution. Quantization is available only when the source and selected format are eligible (Ollama supports it for FP16/FP32 sources).

## Fine-Tuning Studio: actual training on infrastructure you control

Fine-Tuning Studio guides a user through selecting conversations, recording source and destination consent, reviewing/redacting every example, freezing leakage-protected train/evaluation JSONL, and submitting a real LoRA or QLoRA job to a compatible local or self-hosted trainer. Trainer status is authoritative—SovereignAI never simulates training progress or success. Deployment requires evaluation evidence or an explicit documented skip, a trainer-attested Ollama tag and digest, and a matching model at the configured Ollama endpoint.

Training is disabled by default and has no hosted fallback. The workflow never calls an OpenAI fine-tuning API; OpenAI-compatible chat remains an independent optional provider configured with the user's own key. See the [guided fine-tuning design](docs/FINE_TUNING.md) and [trainer v1 protocol](integrations/trainer/README.md).

## Useful from the first conversation

- **The first five minutes** — after setup, drop your ChatGPT or Claude export into the **Arrival** door: it's parsed on your machine, your AI distills who you are from it in front of you, and greets you knowing your name, projects, and preferences — every remembered fact naming the conversation it came from. No export handy? Skip it; the door stays open in the Mind view.
- **The Mind view** — the new landing surface: a control room for the context layer you own. What your AI knows (counted by provenance: added by you, learned from chats, distilled from imports, added by a connected tool), the latest entries with receipts, the latest activity-ledger entries, imported-history state with one-click distillation, and every outbound door — portfolio, MCP, editors, verified export.
- **The customs declaration** — before any message goes to a remote provider, the web UI shows exactly what would leave: the system prompt, the memories placed in it, the retrieved excerpts, the prior messages, and your message, each expandable, with sizes and the host. Send, cancel, or stop asking for that provider (revocable in Settings). Local endpoints never ask — nothing leaves — and every remote answer carries a receipt ("left the machine · 6.2 KB → api.openai.com"). No classifier decides what is sensitive: you see the bytes.
- **Masking** — in Settings → Data & privacy, list the terms you want kept back and tick any of four strict patterns (email address, card number, IBAN, phone number in international format). Before a send to a remote provider each match is replaced by a placeholder such as `[[TERM_1]]`, and the placeholders in the answer are turned back into your words on this machine. Limit: this is substitution of what you listed, not anonymisation. Anything else leaves as written, the term list is plain text in `sovereign.config.json`, and a remote embeddings endpoint receives the query unmasked (ADR-29, [operations](docs/OPERATIONS.md#masking)).
- **Fewer notes for a remote model** — in a chat turn, a remote provider is sent only the memory notes that share a word with your message (`privacy.remoteMemory`: `relevant` by default, or `all`, or `none`), and the declaration says how many stayed. A model on this machine is not filtered this way. Document excerpts reach the model fenced as quoted data, and a reply that drew on your files is not used to write memory. Limit: `relevant` is word matching, not understanding, so a preference such as "keep replies short" is held back unless you choose `all`. The fence lowers the odds that an instruction planted in a file is followed; a twelve-run trial showed no difference with or without it (ADR-31, [operations](docs/OPERATIONS.md#which-memory-notes-a-remote-provider-is-sent)).
- **The activity ledger** — a hash-chained record of acts: sends to a remote provider, memory adds, edits and strikes, document adds and deletes, conversation deletes, imports, exports, setting changes and checkpoints, as ids, hosts and sizes, never content. The Mind view shows the latest entries, `sovereign audit` prints and verifies the chain, and the strike dialog lists the hosts a note was already sent to. Limit: it shows that the record was not edited, not that it is complete, and only against a signed checkpoint (`sovereign audit checkpoint`) that you keep on another machine. Calls to a local model are not recorded, by design (ADR-30, [operations](docs/OPERATIONS.md#the-activity-ledger)).
- **Life signals (rail #1: email)** — `sovereign import-email your-takeout.mbox` scans your mail archive on your machine (no model calls, bodies never stored, no logins — you bring the export) for receipts, subscriptions, renewals, and bookings. The Mind view then answers the questions no single vendor can: **what am I paying for monthly** (subscription audit with estimated total) and **what renews in the next 90 days** (renewals radar). Every record keeps the evidence it was built from. [How it works and what it refuses to do](docs/LIFE_IMPORT.md).
- **The Sovereign Path (`/guide.html`)** — an interactive, self-verifying guide: ten waypoints from first launch to full ownership, each with a live check against your own workspace's API. It turns terracotta when your instance can prove you've been there — progress as evidence, not decoration.
- **Command center** — see provider readiness, workspace counts, recent conversations, and context-aware workflows at a glance.
- **Context you can trust** — every chat shows its active persona, model, local/remote data path, memory state, and knowledge state.
- **Sources, not mystery** — knowledge-grounded answers include an expandable drawer with the exact retrieved excerpts, documents, methods, and scores.
- **The found screen** — search your documents and get the passage that answers first, set large with your terms lit and its source beneath it as a receipt; the rest as one-line glances; and a receipt of the method and how much would reach the model. It is the same ranking and the same excerpts the chat uses, so the preview is never a different truth — and "Ask about this" carries the question into chat.
- **Search every conversation** — the field above the conversation list, `sovereign search "<words>"`, `GET /api/conversations/search` and the MCP tool `search_conversations` return the matching passages from all conversations, imported history included, on this machine and with no model call. Limit: it matches words and their endings, not meaning, over the newest 50,000 messages; when a workspace has more, the result says how many were searched (ADR-35, [operations](docs/OPERATIONS.md#searching-conversations)).
- **Memory you control** — add, search, edit, or forget durable context; automatic extraction is an explicit opt-in.
- **Memory that keeps time** — notes are dated and reach the model oldest first, under a line that says a later note wins. When the memory writer finds a fact that replaces a machine-written note, the old note is marked replaced, kept in the Memory view with a Restore button (while `memory.keepSuperseded` is on, the default) and never sent to a model. A note you typed is never replaced. Limit: overlap between notes is found by shared words with an English filler-word list, and whether a contradiction is caught depends on the model doing the writing (ADR-28).
- **Tools in chat** — a persona with "Use tools" on lets its model call four read-only tools during a turn: `search_documents`, `search_conversations`, `date_calc` and `calculate`. Each lookup is shown as a chip in the transcript and stored with the reply; what a tool returned is not stored. Limit: off by default, and tools run only with an Ollama model on this machine that reports the `tools` capability, never with a remote provider. Small models call tools erratically (ADR-33, [operations](docs/OPERATIONS.md#tools-in-chat)).
- **Weights you control** — curate immutable datasets and run actual LoRA/QLoRA training through a trainer you operate, with consent, holdout, lineage, and deployment gates.
- **Measure a model on your own questions** — `sovereign eval suite.json --models a,b` puts your questions, with your memory and documents, to each model, checks the answers in code (no judge model), and reports each pass rate with a Wilson 95% interval and an exact sign test between models. It writes nothing to the workspace. Limit: the checks match text, not meaning. A remote provider is refused unless you add `--allow-remote`, and such a run is not recorded in the activity ledger (ADR-34, [operations](docs/OPERATIONS.md#evaluate-models-on-your-own-questions)).
- **Encryption at rest** — `sovereign vault on` seals conversations, memory, documents and the other text you wrote, inside the database, with AES-256-GCM under a passphrase only you hold. It is off by default and is controlled at the command line only. Limit: there is no recovery if the passphrase is lost; it protects a copy of the data folder, not a machine where the workspace is open; and the config file (API keys, mask terms), the activity ledger, and the counts, dates and sizes of your data stay readable (ADR-32, [operations](docs/OPERATIONS.md#encryption-at-rest)).
- **Check what you install** — from v0.7.0 each release file and the container image carries a build attestation (`gh attestation verify`, [operations](docs/OPERATIONS.md#verifying-release-downloads)). The web app has a manifest, so a phone or desktop browser can install it pointed at your own instance. The context window asked of Ollama is a setting (Settings → Providers, `limits.contextTokens`), and an answer carries a notice when Ollama read much less than was sent. Limit: an attestation shows where a file was built, not that the code is good; there is no service worker or offline cache, so the installed app shows nothing without the server; the notice rests on an estimate and exists for Ollama only (ADR-36).
- **Sixteen walkthroughs** — [mysovereign.ai/showcase](https://mysovereign.ai/showcase) plays sixteen use cases in the browser, each written from a real run and each stating its limit.
- **Responsive and accessible** — full mobile navigation, keyboard-visible actions, labeled controls, live generation status, and reduced-motion support.
- **Bottega surfaces (experimental)** — a reimagined three-surface interface: `/xbrain.html` (the Mind Field: a full-viewport constellation where every hexagonal cell is a real memory or document — the cells your AI truly recalls ignite and thread into the answer while it streams, with voice/recall/trace faces and select-to-keep consented memory), `/xbrain-ledger.html` (the Memory Ledger: every kept memory as an auditable line you can amend or strike), and `/xbrain-atlas.html` (the Knowledge Atlas: probe your documents with real retrieval scores before asking anything). Design brief: [`docs/BOTTEGA_DESIGN_BRIEF.md`](docs/BOTTEGA_DESIGN_BRIEF.md).
- **Race-safe streaming** — stop generation, switch views safely, copy answers or code, and keep a persona consistent for each conversation.

## Why sovereign

- **Own the runtime** — one Node process on your hardware. **Zero npm dependencies**: no supply chain, auditable, works offline. Docker image available.
- **Own the brain** — Ollama models (the starter shelf's December 2026 picks include Gemma 4 and Qwen3.5 for everyday chat, Qwen3.8-27B and Muse Glimmer 1.5 for reasoning — each a tight fit on a 32 GB machine at Q4 and comfortable from 48 — and Qwen4-35B-A3B and NVIDIA's Nemotron 3.5 Lightning in the sparse tier; every Ollama entry is sized from its real download), [FreeToken](https://github.com/FlashML-org/FreeToken) for frontier-class sparse MoE models on one gaming GPU (20B–120B total, 3–5B active per token), OpenAI-compatible servers (vLLM, llama.cpp, LM Studio, Groq…), or BYO-key Anthropic; switchable per persona. Model Studio saves portable recipes and builds custom named artifacts on the Ollama endpoint you control.
- **Own the memory** — conversations, long-term memory (manual notes + optional automatic fact extraction), and a document knowledge base in local SQLite. Hybrid retrieval: semantic embeddings when available, BM25 keyword always — fully offline capable.
- **Own the data** — PDF/DOCX/text ingestion runs entirely locally (even the parsers are dependency-free). Portable JSON backups cover personas, chats, memory, life records, knowledge, model recipes, fine-tuning project history, and the activity ledger; provider/trainer settings and secrets are deliberately omitted and reconfigured separately. Archives are checksummed and verifiable (`sovereign verify`), optionally encrypted with a passphrase only you hold, and the format is [openly documented](docs/EXPORT_FORMAT.md) so your data outlives this software. On disk the database is readable text unless you turn on [encryption at rest](docs/OPERATIONS.md#encryption-at-rest) (`sovereign vault on`).
- **Own the provenance** — every memory records how it entered the system (added by you, auto-extracted, distilled from imported history, or added by a connected tool through MCP), from which conversation, and when it was last edited. Records that predate tracking say so instead of pretending. The Personal Context Portfolio (`sovereign portfolio`) turns that layer into one markdown document you can paste into any other AI tool — the export door platforms don't build.
- **Share on your terms** — `sovereign start --lan` exposes it on your LAN or tailnet behind an auto-generated bearer token. The `#token=` fragment keeps the secret out of HTTP request URLs and access logs. Default is localhost-only.

## Install

**Single binary (no Node, no install):** download `sovereign-v*` for Windows,
macOS, or Linux from [Releases](https://github.com/mlmrx/SovereignAI/releases),
make it executable, and run it — the Node runtime, app, and web UI are all
inside one file. See [operations](docs/OPERATIONS.md#single-binary-installs)
for the one-time SmartScreen/Gatekeeper confirmation unsigned binaries need.

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/mlmrx/SovereignAI/main/scripts/install.ps1 | iex
```

**macOS / Linux:**

```bash
curl -fsSL https://raw.githubusercontent.com/mlmrx/SovereignAI/main/scripts/install.sh | sh
```

**Docker:**

```bash
# macOS/Linux: keep and display the token before starting
export SOVEREIGN_TOKEN="$(openssl rand -hex 24)"
echo "Save this URL: http://localhost:4321/#token=$SOVEREIGN_TOKEN"
docker compose --profile ollama up -d
```

```powershell
# Windows PowerShell
$env:SOVEREIGN_TOKEN = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
Write-Host "Save this URL: http://localhost:4321/#token=$env:SOVEREIGN_TOKEN"
docker compose --profile ollama up -d
```

Reuse that token for future container recreations (or store `SOVEREIGN_TOKEN=...` in the Git-ignored `.env` file). To use Ollama already running on the Docker host, omit `--profile ollama` and set `OLLAMA_BASE_URL=http://host.docker.internal:11434` before `docker compose up -d`. The same shape works for FreeToken (`FREETOKEN_BASE_URL=http://host.docker.internal:1919`), but FreeToken binds loopback by default and its request auth is off unless you start it with `--api-key` — only rebind it (`ft serve --host 0.0.0.0`) on a machine whose firewall you trust, and give it a key when you do (`FREETOKEN_API_KEY` on both sides, or Settings → Providers).

**From source:** Node 22.5+, `git clone`, `node bin/sovereign.js start`. Local models: [Ollama](https://ollama.com) + `ollama pull gemma4:e4b` (and `ollama pull nomic-embed-text` for semantic search). Frontier-class locally: [FreeToken](https://github.com/FlashML-org/FreeToken) (`ft serve --model Qwen/Qwen4-35B-A3B`; NVIDIA RTX 30-series or newer), then enable it in Settings → Providers — `sovereign doctor` tells you when it finds one running.

Installed launchers keep one stable AI home in `%LOCALAPPDATA%\SovereignAI` on Windows or `~/.sovereignai` on macOS/Linux, regardless of the current directory. Set `SOVEREIGN_HOME` explicitly when you want a separate project-specific instance. See [operations and troubleshooting](docs/OPERATIONS.md).

Upgrading from v0.2 requires one state-location check before the first v0.3 launch; Docker users should also preserve the old container-layer config. Follow the [v0.2 migration guide](docs/OPERATIONS.md#upgrading-from-v02).

```
sovereign start [--port N] [--host H] [--lan]   # run the server; the default command (--lan binds 0.0.0.0 behind a token)
sovereign init             # create the config in the active SovereignAI home
sovereign doctor [--no-network]   # diagnose home, config, database, providers, models, model fit, and encryption at rest
sovereign mcp              # MCP server (stdio) for Claude/Codex/Cursor/Gemini CLI
sovereign export [file] [--encrypt]   # checksummed JSON archive (optionally AES-256-GCM encrypted)
sovereign import <file>    # restore from an export (verifies checksums, decrypts if needed)
sovereign verify <file>    # check an archive against its manifest without importing
sovereign audit [show] [--limit N] [--kind k] [--json]   # print the activity ledger, newest last
sovereign audit verify [--checkpoint file]   # recompute the hash chain; with a checkpoint, check its signature and its entry
sovereign audit checkpoint [file]   # write a signed checkpoint to keep somewhere that is not this machine
sovereign portfolio [file] # your Personal Context Portfolio as pasteable markdown
sovereign import-chat <file> [--from platform] [--persona id] [--distill]   # bring in chat history from another AI platform
sovereign import-email <file.mbox> [--limit N] [--dry-run]   # Life Import rail #1: receipts, subscriptions, renewals, bookings
sovereign distill [--limit N] [--redo]   # sweep imported conversations for durable memories (opt-in, one or two model calls each)
sovereign eval <suite.json> [--models a,b] [--persona name] [--runs N] [--json]   # score models on your own questions
sovereign eval init [file] # write a starter suite to edit
sovereign search <query> [--limit N] [--json]   # keyword search across every conversation, no model call
sovereign vault status     # is the database encrypted at rest, and how many protected values are sealed
sovereign vault on         # encrypt at rest under a passphrase only you hold (stop the server first; no recovery)
sovereign vault seal       # seal whatever is stored unsealed while the vault is on
sovereign vault off        # decrypt everything in place and remove the vault
sovereign vault passphrase # change the passphrase; the data is not rewritten
sovereign byoc <action>    # deploy + manage instances on a Docker host YOU own, over SSH
sovereign help             # the full help, with options and environment variables
```

**Bring your own cloud:** `sovereign byoc deploy --host you@your-box` provisions a hardened instance on any Linux machine with SSH and Docker — a VPS, a homelab, on-prem. Your data stays on your host; the deploy tooling keeps only connection metadata and a token _hash_, and revoking its SSH key severs it completely. Don't already have a box? `sovereign byoc gpu deploy <runpod|vastai|lambda>` rents a GPU instance and deploys onto it — **unverified against live provider infrastructure, test with the cheapest GPU type first**; see [the BYOC connector](docs/BYOC_SSH_CONNECTOR.md) for exactly what that means and what it costs.

**Ride the open-weights wave:** the 20B–120B-total sparse MoE class now runs on the GPU you own through FreeToken (see the starter shelf's frontier tier), and the wave keeps landing on ordinary machines — Qwen3.8-27B (dense, Apache-2.0, 262K context, vision) fits a 32 GB machine at Q4, and NVIDIA's Nemotron 3.5 Lightning (30B total, 3B active) is the first frontier-tier sparse model Ollama pulls directly; when a release is too big even for that — the 300B+ class — `sovereign byoc gpu serve runpod --gpu-type <id> --model <huggingface-id>` rents a GPU running vLLM's OpenAI-compatible server with those exact weights and wires it in as a provider (`--wire`). One command to serve, one to destroy, billing disclosed at every step. Meanwhile every answer from a local model now carries a **weight-digest receipt** (which exact weights replied), and the Hugging Face browser shows each repo's **declared license at the point of choice** — open weights are not automatically open license.

**Bring your history with you:** `sovereign import-chat` (CLI, or Settings → Data & privacy in the web UI) parses ChatGPT's and Claude's official export ZIPs directly — built with real confidence, since both are well-documented, stable formats. Imported history starts as archive prose; add `--distill` (or run `sovereign distill` later) to opt into sweeping it for durable memories with your configured model — one model call per conversation, two when a new fact may replace a note already held; idempotent, every distilled memory tagged with its source. Gemini's Google Takeout export is supported experimentally (prompts only; see [the chat import guide](docs/CHAT_IMPORT.md)). Everything else — Grok, Kimi, GLM, DeepSeek, Qwen, or any platform without a dedicated parser — goes through a documented generic JSON format instead of a guessed-at one. Parsing is entirely local; re-running the same file is safe and never duplicates history.

## Your AI, everywhere

| Surface                         | What you get                                                                                                 | Where                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| **MCP server**                  | Your AI's memory, knowledge and conversation search inside **Claude Desktop, Claude Code, Codex CLI, Cursor, Devin Desktop, Gemini CLI** | [`integrations/mcp/`](integrations/mcp/README.md)             |
| **VS Code extension** (`.vsix`) | Streaming chat panel, ask-about-selection, save-code-to-knowledge (also Cursor/VSCodium)                     | [`integrations/vscode/`](integrations/vscode/README.md)       |
| **JetBrains plugin**            | Tool-window chat + editor actions for IntelliJ, PyCharm, WebStorm, GoLand…                                   | [`integrations/jetbrains/`](integrations/jetbrains/README.md) |
| **Browser extension** (MV3)     | Popup chat + right-click "save to my AI's knowledge / memory"                                                | [`integrations/browser/`](integrations/browser/README.md)     |
| **OpenAPI schema**              | The HTTP API described for any OpenAPI client. Built for ChatGPT Custom GPTs, which OpenAI retired Dec 11, 2026 | [`integrations/chatgpt/`](integrations/chatgpt/README.md)     |

Releases: tagging `v*` triggers CI that packages the `.vsix`, browser zip, JetBrains plugin zip, and single-file executables for Windows/macOS/Linux into a GitHub Release, publishes the Docker image to GHCR, and attests each file and the image (v0.7.0 is the first release with attestations). Marketplace publishing activates when `VSCE_PAT` / `OVSX_PAT` repo secrets are added; every store artifact ships icons and listing copy per the [store submission guide](docs/STORE_SUBMISSION.md).

## Architecture

```
bin/sovereign.js        CLI (start · init · doctor · mcp · export · import · verify · audit · portfolio · import-chat · import-email · distill · eval · search · vault · byoc)
src/
  server.js             HTTP server, REST API, SSE, static UI, bearer auth
  chat.js               orchestration: history + memory + RAG → stream; the outgoing preview; the tool loop
  config.js             configuration: defaults, validation, redaction
  db.js                 SQLite storage (node:sqlite, built into Node 22)
  portability.js        export manifest (per-table SHA-256) + encrypted archives
  portfolio.js          Personal Context Portfolio (pasteable markdown seed crystal)
  mcp.js                MCP server (stdio JSON-RPC, zero deps)
  memory-extract.js     memory writing: extract facts, then reconcile them with notes already held (opt-in)
  distill.js            streamed memory sweep over imported conversations
  conversation-search.js  keyword search across every conversation (BM25, in memory)
  ledger.js             activity ledger: hash chain, verification, signed checkpoints
  vault.js              encryption at rest: key wrapping, sealing and opening values
  vault-columns.js      which columns the vault seals, and why each other column stays readable
  vault-admin.js        what the "sovereign vault" commands run: on · seal · off · passphrase · status
  privacy/              mask.js: placeholders for listed terms and matched patterns before a remote send
  tools/                the four read-only tools a local model may call: search-documents · search-conversations · date-calc · calculate
  eval/                 sovereign eval: suite · runner · checks · stats · report
  providers/            gateway: ollama (chat/embed/create) · freetoken (local MoE engine) · openai-compat · anthropic
  training/             canonical dataset snapshots · self-hosted trainer protocol client
  ingest/               zero-dep file ingestion: ZIP reader → DOCX · PDF · text · mbox
  rag/                  chunker · BM25 · hybrid retriever
  chat-import/          chat history parsers: chatgpt · claude · gemini · generic JSON
  life/                 email scan → life records · subscription audit and renewals radar
  byoc/                 SSH connector: preflight · provision · upgrade/rollback · verifiable delete
  model-shelf.js · model-recommendation.js · hardware.js   starter shelf · fit rules · best-effort GPU probe
  model-recipes.js · hf-catalog.js                         Model Studio recipes · Hugging Face GGUF browser
  answers/ · watchtower/  tooling for the public site (the answer bank, the weekly signals digest); the app does not load them
public/                 command center + wizard + Fine-Tuning Studio + Bottega triptych + guide + the public site (land.html, showcase.html)
integrations/           mcp · vscode · jetbrains · browser · chatgpt · trainer protocol
scripts/                install.ps1 · install.sh · build-sea.mjs (single binary) · make-icons.mjs · site builders
Dockerfile / compose    container distribution (ghcr.io image via CI) · docker-compose.gpu.yml (NVIDIA overlay)
test/                   node:test suite
```

Decision records: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## API (localhost)

All routes are on the same server as the web UI. Routes that stream are marked SSE; the rest answer JSON.

- **Status and providers** — `GET /api/status` (name, version, uptime, counts, defaults, `setupComplete`, and `encryptedAtRest`: whether the database is encrypted at rest) · `GET /api/providers` · `GET /api/providers/freetoken/detect` · `GET /api/models` · `GET/PUT /api/config`
- **Chat** — `POST /api/chat` (SSE) · `POST /api/chat/preview` (the context a send would carry, assembled by the same code; nothing is sent or written) · `POST /api/ask` (JSON; a `persona` name that matches no persona is refused with 404 and nothing is sent)
- **Personas** — `GET/POST /api/personas` · `PUT/DELETE /api/personas/:id`
- **Conversations** — `GET /api/conversations` · `GET /api/conversations/search?q=&limit=` (keyword search, no model call) · `GET/PUT/PATCH/DELETE /api/conversations/:id` · `POST /api/chat-import` · `POST /api/distill` (SSE memory distillation over imported history)
- **Memory** — `GET/POST /api/memories` · `PUT/PATCH/DELETE /api/memories/:id` · `POST /api/memories/:id/restore` (make a replaced note current again) · `GET /api/memories/:id/trail` (the hosts a note was sent to, as far as the ledger recorded)
- **Knowledge** — `GET/POST /api/documents` (text or base64 PDF/DOCX) · `DELETE /api/documents/:id` · `GET /api/search?q=`
- **Activity ledger** — `GET /api/ledger?limit=&kind=` · `GET /api/ledger/verify`
- **Mind and life records** — `GET /api/mind` (provenance counts, receipts, import state) · `GET /api/life` · `DELETE /api/life/records/:id`
- **Portability** — `GET /api/export` · `POST /api/import` (manifest-verified; an encrypted archive is refused here and imported with the CLI) · `GET /api/portfolio`
- **Models** — CRUD and build routes under `/api/model-recipes` · `POST /api/create-model` (legacy direct Ollama build) · `GET /api/model-shelf` · `GET /api/model-recommendation` · `GET /api/model-catalog/search` · `GET /api/model-catalog/files`

No route turns encryption at rest on or off, or accepts its passphrase: that is done with `sovereign vault` at the command line.

Fine-tuning routes live under `/api/training`: project/source/example curation, immutable dataset locking/export, trainer capabilities, run submit/refresh/cancel, evaluation decisions, and digest-gated Ollama persona assignment. Dataset bytes are sent only by the run-submission route after endpoint-bound consent.

Model recipe routes are `GET/POST /api/model-recipes`, `GET/PUT/DELETE /api/model-recipes/:id`, and `POST /api/model-recipes/:id/build`. A build response includes the generated Modelfile and ownership metadata so clients can show where the artifact was created.

Security: binds `127.0.0.1` by default. When `authToken` or `SOVEREIGN_TOKEN` is configured, **every** API request—including loopback and tunnel traffic—requires the bearer token. `--lan` generates one and prints a `#token=` browser URL; the browser stores it locally and sends it only as an authorization header. Tokenless localhost mode also rejects cross-origin browser writes, unsafe host headers, and non-JSON mutations.

Plain HTTP does not encrypt bearer tokens, prompts, or retrieved context. Use it only on a trusted local network or encrypted overlay/tailnet; terminate HTTPS before exposing SovereignAI anywhere else.

At rest, the database is readable text unless you turn on the vault (`sovereign vault on`). What it covers and what it leaves readable: [encryption at rest](docs/OPERATIONS.md#encryption-at-rest).

## Development

```bash
npm test                    # node:test — nothing to install, there are no dependencies
node scripts/build-sea.mjs  # build + smoke-test the single binary for this platform
```

`npm test` runs 657 checks (counted December 28, 2026): core, UI-contract, integration, API, security, config, provider, training, ingestion, CLI, single-binary, and Compose checks, plus memory supersession, masking, the ledger's chain and checkpoints, the outgoing declaration, the vault, the tool loop, the eval harness, conversation search, and the public site's own claims. Docker image builds remain covered by CI.

## Roadmap

- [x] Core platform: gateway, memory, RAG, personas, portability
- [x] Integrations: MCP, VS Code, browser, ChatGPT Actions
- [x] Setup wizard (guided first-run in the web UI)
- [x] PDF/DOCX ingestion, auto memory extraction
- [x] JetBrains plugin; release pipeline for store publishing
- [x] Install scripts, Docker image, LAN/tailnet mode
- [ ] Store listings live — everything is submission-ready ([guide](docs/STORE_SUBMISSION.md)); the remaining step is marketplace accounts (VS Code, Chrome, AMO, JetBrains)
- [x] Guided local/self-hosted LoRA/QLoRA workflow with reviewed JSONL export
- [x] Mobile-friendly command center, visible citations, editable memory, and safe streaming controls
- [x] Single-binary builds (Node SEA) for Windows, macOS, and Linux
- [x] Bottega experimental triptych (Mind Field · Memory Ledger · Knowledge Atlas) with honest recall reporting
- [x] Interactive self-verifying user guide (`/guide.html`, The Sovereign Path)
- [x] BYOC rail #1: SSH deploy to any Docker host you own, with health-verified upgrades, auto-rollback, export-to-owner, and verifiable delete
- [~] BYOC rail 1.5: rent a GPU instance (RunPod, Vast.ai, Lambda Cloud) instead of bringing your own box — built and tested against mocked APIs, but **unverified against live provider infrastructure** ([details](docs/BYOC_SSH_CONNECTOR.md#rail-15--gpu-marketplace-provisioning))
- [x] Chat history import from ChatGPT and Claude's official exports (built with real confidence), Gemini via Google Takeout (experimental), and a documented generic JSON format covering every other platform ([details](docs/CHAT_IMPORT.md))
- [x] Memory provenance: every memory records how it entered (manual / auto-extracted / distilled), from which conversation, and when it was edited — never fabricated for pre-existing records
- [x] Verified, portable exports: per-table checksums and an archive digest in a [documented open format](docs/EXPORT_FORMAT.md), `sovereign verify`, and optional passphrase encryption (AES-256-GCM, scrypt)
- [x] Personal Context Portfolio: memories + personas + knowledge inventory as one pasteable markdown seed crystal (`sovereign portfolio`, `GET /api/portfolio`)
- [x] Opt-in memory distillation over imported chat history (`sovereign distill`, `import-chat --distill`) — idempotent, provenance-tagged, costs printed up front
- [x] The first five minutes: Arrival (import → live distillation → provenance-grounded reveal), the Mind control-room view as the landing surface, and streamed distillation (`POST /api/distill`) in the web UI
- [x] Cognition sovereignty: machine-written memories name their authoring model, the "cognition stays home" switch, checksummed (optionally minisign-signed) releases, and the public [Sovereignty Ledger](docs/SOVEREIGNTY.md)
- [x] Life Import rail #1 — email ([details](docs/LIFE_IMPORT.md)): zero-dep mbox scanning into evidence-backed life records, with the subscription audit and renewals radar in the Mind view
- [x] Open-weights rails: `byoc gpu serve` (rented GPU running vLLM with the open weights you choose, OpenAI-compat wire-in), weight-digest receipts on every local answer, and weight-license disclosure in the Hugging Face browser
- [x] The starter shelf + the cognition role: curated small models by job (with licenses, dated curation, and fit badges for your machine), and `memory.extractionModel` — a small local model that owns what gets learned about you while chat uses anything
- [x] FreeToken as a recognized local engine: frontier-class sparse MoE models (20B–120B total, 3–5B active) on one gaming GPU, detected by `sovereign doctor`, MoE-aware sizing with a best-effort GPU probe and a frontier tier on the starter shelf, and a model's reasoning shown live in chat — never stored
- [x] The customs declaration: what leaves your machine is shown before it leaves — a side-effect-free preview byte-identical to the real request, a receipt on every remote answer, local endpoints never gating, and no PII classifier by design
- [x] The found screen: a search ends in the passage that answers, ranked the same way chat ranks it (ADR-27)
- [x] Memory that keeps time: dated notes, a newer fact supersedes an older machine-written note, and the replaced note is kept and restorable (ADR-28)
- [x] Masking: listed terms and four strict patterns leave for a remote provider as placeholders and are restored in the answer (ADR-29)
- [x] The activity ledger: a hash-chained record of acts, `sovereign audit show | verify | checkpoint`, and the trail of where a note was sent (ADR-30)
- [x] What a file says is not what you said: fenced excerpts, no memory written from a reply built on files, `privacy.remoteMemory`, and the `tool` origin for notes added through MCP (ADR-31)
- [x] Encryption at rest: `sovereign vault on | status | seal | passphrase | off`, off by default, no recovery (ADR-32)
- [x] Tools in chat: four read-only tools for a local Ollama model that supports tool calling, per persona, off by default (ADR-33)
- [x] `sovereign eval`: your own questions, checks in code, Wilson intervals and an exact sign test (ADR-34)
- [x] Conversation search in the web UI, the CLI, the API and MCP (ADR-35)
- [x] Build attestations on release files and the container image, an installable web app, and a visible context-window setting (ADR-36)
- [ ] Life Import rail #2 — bank/card statements (CSV/OFX), extending the same audit with authoritative amounts

### Known gaps in v0.7.0

- `sovereign eval --allow-remote` runs are not recorded in the activity ledger.
- Superseding and restoring a memory are not ledger events.
- A remote embeddings endpoint receives the query unmasked, and the declaration does not show that.
- API keys and the mask term list are plain text in `sovereign.config.json`, outside the vault.
- What an MCP client reads through the search and list tools is not recorded in the ledger.
- The fence around document excerpts showed no measured effect in a twelve-run trial: the planted instruction was not obeyed with or without it. It is kept as cheap defence, not as a proven one.

### Deliberately absent

Tools in chat are local and read-only on purpose (ADR-33). There are no tools on remote providers, no OpenAI-compatible or Anthropic tool formats, no tools that write, no web search, no code execution, and SovereignAI does not connect to outside MCP servers as a client. There is no classifier that decides what is private (ADR-26): masking substitutes only what you list.

## Contributing

The mechanics are short and live in [CONTRIBUTING.md](CONTRIBUTING.md): sign your commits (DCO, no CLA), never add a runtime dependency, keep the honesty rule, run `npm test`. Bug fixes and honest-gap closures: just send them. Features: open an issue first. Security: [SECURITY.md](SECURITY.md) — never a public issue. **Model and hardware reports are the contribution we value most** — the starter shelf's fit badges are a rule of thumb, and your machine is the measurement; there is an issue template for exactly that.

Stated plainly: the core is fair source (FSL-1.1-MIT), not open source. If that is a line you don't cross, we understand — each release converts to MIT two years after it ships, and reports and issues need no license at all.

## License

[FSL-1.1-MIT](LICENSE) — the Functional Source License. Free to use, read, modify, fork, and self-host, for individuals and companies alike; the only restricted act is selling a competing SovereignAI product or service on a release younger than two years. On its second anniversary, every release automatically becomes plain MIT — that grant is irrevocable and written into the license text itself.

The covenant is enforced by license text, not promised: your exit is a date you can compute, not our goodwill. Nothing an individual needs to own all twelve layers is ever paywalled, rate-limited, or feature-stripped; the commercial path works by addition (a managed edition, organization features, commercial grants — see the [licensing policy](docs/LICENSING.md)), never by clawing back what's free. The code is yours to run; the [name is not](TRADEMARKS.md). Contributions ship under the [DCO](CONTRIBUTING.md) — no CLA to sign. The thin-client integrations (VS Code, JetBrains, browser) remain plain MIT.
