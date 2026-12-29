# SovereignAI Export Format

This document specifies the archive `sovereign export` writes and `sovereign
import` reads. It exists so the archive is useful **without SovereignAI**: any
tool can read, verify, produce, or migrate this format from this page alone.
If you build an importer or exporter against it, you are the audience.

Format names are versioned independently of the app: this page describes
`sovereignai-export/1` and `sovereignai-export-encrypted/1`.

## Design commitments

1. **No prose flattening.** Every table exports as structured rows with ids,
   timestamps, and relationships intact — a re-import reconstructs state, not
   a transcript of it.
2. **Verifiable, not just downloadable.** The archive carries checksums of its
   own contents (see [Manifest](#manifest)). Verification detects corruption,
   truncation, and silent modification.
3. **Honest limits.** The manifest is *integrity*, not *authenticity*: there
   is no signature, so it proves the file matches itself, not who wrote it.
   Secrets (provider keys, tokens, trainer endpoints) are deliberately never
   exported.

## Plaintext envelope (`sovereignai-export/1`)

```json
{
  "sovereignai": "0.7.0",
  "format": "sovereignai-export/1",
  "exportedAt": "2026-12-28T12:00:00.000Z",
  "manifest": { "algorithm": "sha256-json-v1", "tables": { "...": {} }, "sha256": "…" },
  "data": {
    "personas": [],
    "conversations": [],
    "messages": [],
    "memories": [],
    "life_records": [],
    "documents": [],
    "chunks": [],
    "model_recipes": [],
    "training_projects": [],
    "training_examples": [],
    "training_datasets": [],
    "training_runs": [],
    "ledger": [],
    "ledger_imported": []
  }
}
```

- `sovereignai` — version of the app that wrote the archive.
- `format` — envelope identifier; bump suffix on breaking change.
- `data` — one array of row objects per table. All fourteen keys are optional
  on import; present tables are validated and upserted by `id`. The two
  ledger sections are the exception: their rows are filed, never upserted
  (see [ledger](#ledger)).
- Exports written before v0.5 have no `format` or `manifest` key; importers
  MUST accept their absence.

## Manifest

`algorithm: "sha256-json-v1"` means:

- For each table: `tables[name].sha256 = SHA-256(JSON.stringify(rows))` over
  the UTF-8 bytes of the compact JSON serialization of that table's array,
  exactly as parsed from this file (`JSON.stringify(JSON.parse(file).data[name])`).
  `tables[name].rows` is the array length.
- `manifest.sha256` (the archive digest) = SHA-256 of the string formed by
  joining `"<name>:<tableSha256>"` for every table, sorted by table name,
  with `"\n"`.

Verification recomputes both and compares. Rules for importers:

- Manifest present and matching → import.
- Manifest present and mismatching → **refuse**, and say which tables differ.
  The owner's documented escape hatch for deliberate hand-edits is deleting
  the `manifest` key — an explicit act that leaves no ambiguity about whether
  verification happened.
- Manifest absent → import, and say that no verification happened.

## Encrypted envelope (`sovereignai-export-encrypted/1`)

The plaintext envelope above, serialized and encrypted:

```json
{
  "format": "sovereignai-export-encrypted/1",
  "kdf":    { "name": "scrypt", "N": 131072, "r": 8, "p": 1, "salt": "<base64, 16 bytes>" },
  "cipher": { "name": "aes-256-gcm", "iv": "<base64, 12 bytes>", "authTag": "<base64, 16 bytes>" },
  "ciphertext": "<base64>"
}
```

- Key = scrypt(passphrase, salt, 32 bytes) with the recorded `N`, `r`, `p`.
  SovereignAI has written `N = 131072` since v0.6.0, which needs about
  128 MiB to derive; v0.5.0 wrote `N = 16384`. A decryptor uses whatever the
  file records.
- Plaintext = the full plaintext envelope JSON (manifest included), UTF-8.
- Decryptors MUST bounds-check declared kdf parameters before deriving
  (SovereignAI refuses `N > 2^20`, non-power-of-two `N`, `r > 32`, `p > 16`)
  so a hostile file cannot turn key derivation into a memory bomb.
- GCM's auth tag already authenticates the ciphertext; the inner manifest
  additionally survives decryption for at-rest verification workflows.

Everything needed to decrypt except the passphrase is in the file — standard
OpenSSL/libsodium tooling can recover the data without SovereignAI.

## Table schemas

Field types are JSON. `null`-able fields say so. Timestamps are ISO-8601
strings. Ids are opaque strings unique within their table.

### personas
`id, name, description, system_prompt, provider (null), model (null), temperature (null), use_memory (0|1), use_knowledge (0|1), use_tools (0|1), created_at, updated_at`

- `use_tools` — whether this persona's model may call the built-in read-only
  tools during a chat turn (search the owner's documents and other
  conversations, date arithmetic, a calculator). `0` by default. Archives
  written before the field existed omit it; importers MUST read its absence
  as `0`. The flag is a permission, not a promise: tools run only when the
  model is served by Ollama on the same machine and reports tool support.

### conversations
`id, persona_id (null), title, created_at, updated_at, external_id (null), source_platform (null), distilled_at (null)`

- `external_id` + `source_platform` identify a conversation imported from
  another AI platform (idempotency key for re-imports).
- `distilled_at` — when this imported conversation was last swept for durable
  memories; `null` = never swept.

### messages
`id, conversation_id, role (user|assistant|system), content, provider (null), model (null), model_digest (null), tokens_in (null), tokens_out (null), created_at, tool_calls (JSON string | null)`

- `model_digest` — the exact weights that produced an assistant reply (the
  Ollama model digest), when resolvable. `null` for providers that expose no
  digest and for rows predating tracking — unknown, never guessed.
- `tool_calls` — what an assistant reply looked up with the built-in tools
  before it answered, as a **string** of JSON: an array, in the order the
  calls ran, of `{ "name": text, "args": object, "ok": true|false, "summary": text }`.
  `name` is the tool (`search_documents`, `search_conversations`,
  `date_calc`, `calculate`, or whatever name the model asked for when `ok` is
  `false`); `args` are the arguments the model gave, with long text
  shortened; `ok` is `false` when the call was refused or failed; `summary`
  is one line about the result (`3 passages`, `2026-12-31`, `error: …`).
  The results themselves are **not** stored or exported. `null` = the reply
  made no tool calls, or predates the field. With tool calls,
  `tokens_in` / `tokens_out` are sums over every request of the turn.
  Importers MUST read an absent field as `null`, and SHOULD refuse a value
  that is not a JSON array of such objects (SovereignAI accepts at most 64
  calls and 64 KiB). A SovereignAI older than this field ignores it on
  import: the conversation arrives whole, without the list of lookups.

### memories
`id, content, created_at, origin (null), source_conversation_id (null), updated_at (null), author_provider (null), author_model (null), valid_to (null), superseded_by (null), importance (null)`

- `origin` — how the memory entered the system: `"manual"` (recorded by the
  owner), `"extracted"` (auto-extracted from a live chat), `"distilled"`
  (distilled from imported history), `"tool"` (added by a connected program
  through the MCP tool `add_memory`), or `null` (recorded before provenance
  tracking existed, v0.5 — deliberately not backfilled; an unknown origin is
  reported as unknown, not guessed). SovereignAI refuses any other value on
  import. `"tool"` was added in v0.7.0: v0.6.0 and earlier refuse an archive
  that holds a memory with it.
- `source_conversation_id` — provenance pointer, not a live foreign key: the
  conversation may since have been deleted and the pointer stays truthful.
- `updated_at` — last edit; `null` = never edited since tracking began.
- `author_provider` / `author_model` — which model wrote a machine-authored
  memory (`extracted`/`distilled` origins). `null` on manual rows (the author
  is the human) and on rows predating tracking.
- `valid_to` — when the memory stopped being current because a newer fact
  replaced it; `null` = still current. A memory is current from `created_at`
  until `valid_to`; there is no separate valid-from field. A superseded memory
  is kept for the record and is never placed in a prompt.
- `superseded_by` — the `id` of the memory that replaced this one. A pointer,
  not a live foreign key: the replacement may since have been deleted (then
  this is `null` while `valid_to` stays set) or be absent from the archive.
  Importers MUST refuse a row that sets `superseded_by` without `valid_to`,
  or that names itself.
- `importance` — an integer from 1 (trivia) to 10 (identity, health, safety,
  standing commitments), as rated by the model that wrote the memory; `null`
  = unrated (every manual memory, and every row predating the field). It is a
  model's opinion, recorded as data — never backfilled, never guessed.

Archives written before these three fields existed omit them; importers MUST
read their absence as `null`, so every such memory imports as current and
unrated. The reverse does not hold, and it is a real limit: a SovereignAI
older than these fields ignores them on import, so a superseded memory in a
newer archive arrives there as a current one. If you write an importer, a row
with a non-null `valid_to` is history, not a fact to act on.

### life_records
`id, kind (receipt|subscription|renewal|booking), merchant, amount (null), currency (null), occurred_at (null), renews_at (null), confidence (high|medium), source_platform, external_id (null), subject, sender, excerpt, created_at`

- Structured facts extracted from imported life data (Life Import rails;
  rail #1 is email). `external_id` is the source's stable id — the email
  Message-ID — making re-imports idempotent per (platform, message, kind).
- `excerpt` is the evidence the record was built from (subject + matched
  lines, ≤400 chars). Full source bodies are deliberately never stored.
- Heuristic output: `confidence` is part of the data, not UI decoration.

### documents
`id, name, size, chunk_count, embedded (0|1), created_at`

### chunks
`id, document_id, idx, content, embedding (JSON string of number[] | null)`

### model_recipes
`id, title, name, base, system, parameters (JSON string), template, license, messages (JSON string), quantize (null), created_at, updated_at, last_built_at (null)`

### training_projects / training_examples / training_datasets / training_runs
The fine-tuning lineage tables; see `docs/FINE_TUNING.md`. Notable:
`training_examples.provenance` (JSON string) and `content_hash` (SHA-256) —
the same provenance-and-integrity discipline this format applies to memory.

### ledger
`seq, at, kind, data (JSON string), prev_hash, hash`

The activity ledger: an append-only, hash-chained record of **acts**, never
content. An entry holds ids, hosts, sizes, model names, and counts — no
message text, memory text, document name, file path, search term, or key.

- `seq` — position in the chain, starting at 1, with no gaps.
- `at` — ISO-8601 timestamp of the act.
- `kind` — what happened; see the list below.
- `data` — the details as a **string** of canonical JSON: object keys sorted
  at every depth, no whitespace between tokens. It is a string, not an
  object, so that the bytes each hash was computed over survive a round trip
  through any JSON parser.
- `prev_hash` — the `hash` of the entry before it; 64 zeros for entry 1.
- `hash` — lowercase hex of
  `SHA-256(prev_hash + "\n" + seq + "\n" + at + "\n" + kind + "\n" + data)`
  over UTF-8 bytes, with `seq` in decimal and `data` exactly as the string in
  this file.

To verify a chain without SovereignAI: walk the rows in `seq` order, check
that `seq` counts up from 1, that each `prev_hash` equals the previous row's
`hash`, and that recomputing the formula gives each row's `hash`.

Kinds and their `data`:

| kind | data |
| --- | --- |
| `remote.send` | `provider, host, model, bytes, conversationId, memoryIds[], documentIds[]` — a chat turn handed to a non-local provider. `bytes` is the UTF-8 length of the outgoing message array as JSON. |
| `remote.extract` | `provider, host, model, bytes, conversationId, memoryIds[]` — memory-writing that ran on a non-local provider; `memoryIds` are the memories it was shown as already known. |
| `memory.add` | `id, origin, authorProvider, authorModel` |
| `memory.edit` | `id` |
| `memory.strike` | `id, sentTo[]` of `{ host, times, lastAt }` — where the memory had been sent before it was struck, as far as recorded. |
| `document.add` | `id, chunks` |
| `document.delete` | `id` |
| `conversation.delete` | `id` |
| `chat.import` | `platform, conversations` |
| `export` | `encrypted, tables, digest` — `tables` maps table name to row count; `digest` is the archive digest. |
| `import` | `digest, tables` — `digest` is `null` when it could not be computed. |
| `config.change` | `keys[]` — dotted names of the settings that changed, never their values. Turning encryption at rest on or off, or changing its passphrase, is recorded here as `vault.on`, `vault.off` or `vault.passphrase`. |
| `ledger.checkpoint` | `seq, hash` — the entry a signed checkpoint was made of. |

Calls to a local model are not recorded, by design.

What a chain proves, and what it does not: it proves the record was not
edited **after a checkpoint the owner holds somewhere else**
(`sovereign audit checkpoint`). Without an outside copy, anyone who can write
the database file — or this archive, if they also rebuild its manifest — can
rebuild the whole chain and it will verify. It shows integrity, not
completeness.

An export cannot contain the `export` entry that records it: that entry
names the archive digest, which is computed over the archive. The entry
stays in the ledger of the workspace that made the export.

**On import**, the rows of `ledger` are **not** added to the importing
workspace's own ledger. Two histories cannot be one chain, so they are
stored unchanged in `ledger_imported` under the archive digest, and the
importing workspace's ledger gains one `import` entry. Row shapes are
validated; a chain that no longer hashes is still imported, and reported by
`sovereign audit verify`. An archive with no `ledger` key (written before the
ledger existed) imports as before.

### ledger_imported
`archive_digest, seq, at, kind, data (JSON string), prev_hash, hash, imported_at`

Ledgers this workspace received through earlier imports, each a complete
chain of its own under the `archive_digest` (the `manifest.sha256`, as
recomputed from the data, of the archive that carried it). The other fields
are as in [ledger](#ledger). Read-only: rows are never changed after they are
filed, and importing the same archive again files nothing new. On import,
these rows keep their own `archive_digest`, so a workspace that has moved
more than once still carries each earlier history separately.

## What is deliberately NOT exported

Runtime configuration and secrets: provider URLs and API keys, trainer
endpoints, bearer tokens. A backup must be movable without silently copying
credentials or redirecting a restored instance at an old endpoint. Configure
these again after restore.

The ledger's signing key (`ledger-signing.key` in the SovereignAI home) is
not exported either. A checkpoint is a statement about one workspace's
chain; a restored workspace starts a chain of its own and signs with a key
of its own.

The `vault` row is never exported. It exists only in a workspace that is
encrypted at rest and holds the key-derivation parameters and the wrapped
key. An archive is the same whether or not the workspace is encrypted at
rest: every value is written as plain text in the plaintext envelope, or the
whole archive is sealed with its own passphrase in the encrypted envelope.
An archive never contains a sealed value.

## Related surfaces

- `sovereign verify <file>` — check an archive against its manifest without
  importing.
- `sovereign audit verify [--checkpoint file]` — recompute the live ledger's
  chain, and every imported one, in place.
- `sovereign portfolio` — NOT this format: a human-readable markdown
  distillation (memories with provenance, personas, knowledge inventory)
  made for pasting into other tools, not for restore.
