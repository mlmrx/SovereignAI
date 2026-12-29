# Operations

## State and instances

An installed `sovereign` launcher uses one stable home, independent of the
terminal's current directory:

- Windows installer: `%LOCALAPPDATA%\SovereignAI`
- macOS/Linux installer: `~/.sovereignai`
- Single binary (`sovereign-v*-{win,macos,linux}-*` from GitHub Releases): the
  same stable home as the platform installer
- Docker: `/state`

The home contains `sovereign.config.json` and `data/sovereign.db`, and, once
a ledger checkpoint has been made, `ledger-signing.key` and
`ledger-signing.pub`. Set
`SOVEREIGN_HOME` explicitly to select another instance. Running the source
directly without that variable remains project-local and uses the current
directory.

Use `sovereign doctor` to check the active home, configuration, database
integrity/counts, provider connectivity, and selected chat/embedding models.
It also notices a local [FreeToken](https://github.com/FlashML-org/FreeToken) engine
running at its configured URL (`http://127.0.0.1:1919` by default) that is not yet enabled, as an `[info]` line
with a next step — never a failure. It never prints bearer tokens or provider
API keys. For a local-only check:

```bash
sovereign doctor --no-network
```

The command exits non-zero when it finds a failure, making it suitable for
smoke checks.

Provider environment overrides: `FREETOKEN_BASE_URL` works like
`OLLAMA_BASE_URL` (it also enables the FreeToken provider, since setting the
URL is the intent). `SOVEREIGN_HARDWARE_PROBE=off` disables the best-effort GPU
probe (`nvidia-smi`, then Linux sysfs) that sizes the starter shelf's sparse
MoE tier; without it the shelf reports the GPU as unknown rather than guessing.

The customs declaration (what leaves your machine, shown before it leaves) is
configured under `privacy` in `sovereign.config.json`:
`privacy.outgoingPreview` is `"ask"` (default — the web UI shows the exact
outgoing context before every send to a remote provider) or `"off"`;
`privacy.outgoingPreviewTrusted` lists provider ids (`ollama`, `freetoken`,
`openai`, `anthropic`) the user chose "don't ask again" for, and is what the
Revoke chips under Settings → Data & privacy edit. Local endpoints never ask,
because nothing leaves. Headless channels — the CLI, `/api/ask`, MCP, the
editor and browser integrations, ChatGPT Actions — do not show the
declaration. They send under the same rules as the web UI: masked when
masking is on, and with only the memory notes `privacy.remoteMemory` allows
(both below). The `/api/chat` stream carries the `outgoing` receipt in its
`meta` event for every remote answer; the JSON answer of `/api/ask` and the
text answer of MCP `ask_sovereign` do not include it.

JSON exports restore personas, conversations, messages, memories, life
records, documents, chunks, Model Studio recipes, and Fine-Tuning Studio projects, reviewed
examples, immutable JSONL snapshots, run records, metrics, evaluation
decisions, and deployment lineage. The activity ledger travels too and is
filed beside the importing workspace's own ledger, not merged into it.
Provider/trainer URLs, model defaults,
bearer tokens, and API keys are omitted entirely and must be reconfigured separately. This is
deliberate: moving a data backup must not silently copy credentials or send a
restored workspace to an old endpoint. Export files contain private workspace
content and are created with owner-only permissions on POSIX systems when
written by the `sovereign export` CLI. Browser downloads follow the browser and
operating system's download permissions.

## Which memory notes a remote provider is sent

`privacy.remoteMemory` in `sovereign.config.json`, or "Memory notes a remote
provider is sent" under Settings → Data & privacy (ADR-31):

| Value | A remote provider is sent |
| --- | --- |
| `"relevant"` (default) | only the current notes that share a word with the message, common words and plural endings aside |
| `"all"` | every current note that fits the memory budget |
| `"none"` | no notes |

What it does: narrows what leaves. The declaration and the receipt say how
many notes stayed. It applies to every channel that sends to a remote
provider, the headless ones included.

What it does not do:

- It does not touch a model on this machine, which is never filtered this
  way.
- `relevant` is word matching, not understanding, and the list of common
  words is English. A preference such as "keep replies short" shares no word
  with most questions and stays behind; set `all` if a remote model should
  have it.
- Text already in the conversation history is sent as history whatever the
  setting.
- It also governs memory writing. When automatic memory writing or
  distillation runs on a remote provider, the "Already known" list in that
  call follows the same setting: with `relevant`, only the notes that share
  a word with the exchange being read; with `none`, no note at all, and the
  writer is not asked whether a new fact replaces an old one (that question
  would quote the old one), so both stay; with `all`, up to 30 current
  notes (40 when distilling) within a character budget. Turn on
  `memory.extractLocalOnly` to keep memory writing off remote providers
  altogether. Each such call is recorded in the ledger as `remote.extract`,
  with the ids of the notes it carried.

## Masking

`privacy.mask` in `sovereign.config.json`, or "Mask private terms" under
Settings → Data & privacy (ADR-29). Off by default.

```json
{ "privacy": { "mask": {
    "enabled": true,
    "terms": ["Ines Duarte", "Rua das Flores 12"],
    "patterns": ["email", "iban"]
} } }
```

- `terms`: up to 500 entries of 2 to 200 characters each. A term is matched
  as a whole word, in any case.
- `patterns`: any of `email`, `card` (13 to 19 digits that pass the Luhn
  checksum), `iban` (passes mod-97) and `phone` (international format
  starting with `+` only). An unknown name is refused, so a typo cannot
  silently mask nothing.

What it does: before a send to a remote provider, every match is replaced by
a placeholder such as `[[TERM_1]]`, the same value getting the same
placeholder across the request. The declaration and the byte counts show the
masked form, because that is what is sent. Placeholders in the answer are
turned back into your words on this machine. What is stored and shown is the
real text. The memory-writing calls to a remote provider are masked the same
way.

What it does not do:

- It is substitution of what you listed, not anonymisation. Anything not
  listed leaves as written, and the surrounding text can still identify a
  person.
- An inflected form, a nickname or a misspelling of a term is a different
  string and leaves as written unless it is listed too.
- The `card` and `iban` patterns over-match: about one random 13 to 19 digit
  number in ten passes Luhn, and about one IBAN-shaped string in 97 passes
  mod-97. A phone number written without `+` is not matched.
- A local endpoint is never masked: nothing leaves, so nothing is altered.
- Retrieval runs before masking. If the embeddings endpoint is itself
  remote, it receives the unmasked query, and the declaration does not show
  that.
- The term list is stored in readable text in `sovereign.config.json`, and
  [encryption at rest](#encryption-at-rest) does not cover that file.

## Tools in chat

Each persona has a "Use tools" switch in the persona editor
(`personas.use_tools`, ADR-33). It is off by default, on the seeded personas
too. With it on, the model may call four tools during a turn:
`search_documents` (offered only when the persona also has "Use knowledge"
on), `search_conversations`, `date_calc` and `calculate`. They read this
workspace or compute. None writes, and none sends anything off this
machine: document search uses embeddings only when the embeddings endpoint
is local, and keywords otherwise.

Tools are offered only when all three hold:

1. the persona has "Use tools" on;
2. the persona answers through Ollama at an endpoint on this machine (the
   rule that badges a provider "Local");
3. Ollama reports the `tools` capability for the model.

Otherwise the request is sent as it would be without tools. When the switch
is on and the second or third condition fails, the answer carries one
notice saying why. Nothing has to be set besides the switch and a model
that qualifies.

What it does not do:

- Nothing leaves the machine through a tool. A tool result is workspace text
  that the declaration never showed and the masker never saw, so tools are
  not offered to a remote provider at all.
- What a tool returned is not stored, shown in the browser or exported. What
  was looked up is: each call appears as a chip in the transcript and is kept
  with the reply (`messages.tool_calls`).
- The memory writer does not read a reply written after tool calls; it
  reads your own message only.
- A turn is bounded to four rounds of at most six calls, each result cut to
  4,000 characters. That bounds the turn; it does not make it fit a small
  context window.
- The capability Ollama reports says the model's template accepts tools, not
  that the model uses them well. Small models call tools erratically.

## The activity ledger

The ledger (ADR-30) is a hash-chained record of acts in the database: sends
to a remote provider and remote memory-writing calls (host, model, bytes,
the ids of the notes and documents carried), memory adds, edits and strikes,
document adds and deletes, conversation deletes, chat imports, exports,
imports, setting changes (key names, never values) and checkpoints. It holds
no message text, memory text, document name, path, search term or key. It is
on by default. Setting `"ledger": { "enabled": false }` in
`sovereign.config.json` stops new entries; what was already recorded stays
and still verifies.

```bash
sovereign audit                       # the newest 50 entries, oldest of them first
sovereign audit show --limit 200 --kind remote.send
sovereign audit show --json           # one JSON entry per line
sovereign audit verify                # recompute the whole chain, and every imported ledger
sovereign audit checkpoint            # writes sovereign-ledger-checkpoint-<seq>.json
sovereign audit verify --checkpoint sovereign-ledger-checkpoint-<seq>.json
```

`audit verify` exits 1 when a chain or a checkpoint fails. The Mind view
shows the newest entries; `GET /api/ledger` returns entries and
`GET /api/ledger/verify` the verification result.
`GET /api/memories/:id/trail` lists the hosts a note
was sent to, and the strike dialog shows them before the note is removed.

A checkpoint is the newest entry's number and hash, signed with an Ed25519
key that is created on first use as `ledger-signing.key` in the SovereignAI
home. **Copy each checkpoint file to somewhere that is not this machine.**
That copy is the only thing a later `audit verify --checkpoint` can be
checked against that this machine cannot rewrite.

What it does not do:

- Without an outside checkpoint it proves only that the record agrees with
  itself. Anyone who can write the database file can rebuild the whole chain
  and it will verify. It shows integrity, not completeness.
- The signing key sits unencrypted beside the database, so the protection is
  the copy kept elsewhere, not the signature.
- Calls to a model on this machine are not recorded, on purpose.
- Not recorded either: embedding calls, trainer submissions, catalogue
  lookups, `sovereign eval --allow-remote` runs, superseding and restoring a
  memory, what an MCP client reads, and edits made to the config file by
  hand.
- A send is recorded when it is dispatched, so one whose connection then
  fails is still listed.
- The trail knows the notes placed in a prompt, not text carried inside chat
  history, so an empty trail means "no recorded send".
- The ledger is not covered by [encryption at rest](#encryption-at-rest).

## Searching conversations

```bash
sovereign search "mortgage fixed rate"           # 20 conversations at most
sovereign search "mortgage fixed rate" --limit 5 # 1 to 50
sovereign search "mortgage fixed rate" --json
```

The same search is the field above the conversation list,
`GET /api/conversations/search?q=...&limit=...`, and the MCP tool
`search_conversations` (ADR-35). It runs on this machine with no model, no
embedding and no network, over every conversation, imported history
included.

What it does not do:

- It matches words and their prefix forms ("renew" finds "renewal"), not
  meaning: no synonyms, no misspellings, no phrase search.
- Words shorter than three letters and a short English filler list are
  ignored.
- Only the newest 50,000 messages are indexed. When a workspace has more,
  the result says how many were searched, so a miss in older history is not
  read as "it was never said".
- The command builds its index on every run; on a very large history each
  search waits for that. The running server keeps its own.

## Context window

`limits.contextTokens` in `sovereign.config.json`, or "Context window
(tokens)" in the Ollama card under Settings → Providers (ADR-36). `0`, the
default, leaves the choice to Ollama; otherwise set 2048 to 1048576, which
is sent to Ollama as `num_ctx`. While it is `0` and the default provider is
Ollama, `sovereign doctor` prints an `[info]` line saying that Ollama
chooses; `ollama ps` shows the window in use. A larger window uses more RAM
or VRAM; one too small makes Ollama drop older turns and then the start of
the prompt, which is where memory notes are.

When Ollama reports reading under 60% of an estimate of what was sent (for
requests above about 2,000 estimated tokens), the answer carries a notice
that the context may have been cut. The estimate is characters divided by
four, not a tokenizer. A smaller cut, any other provider, and an engine too
old to report its counts give no notice.

## Verifying release downloads

Every release attaches `SHA256SUMS.txt` covering all assets (v0.5.0's was
computed and attached after the fact).
After downloading a binary or extension artifact:

```bash
sha256sum --check --ignore-missing SHA256SUMS.txt      # Linux
shasum -a 256 --check --ignore-missing SHA256SUMS.txt  # macOS
# Windows PowerShell: compare Get-FileHash <file> against the entry in SHA256SUMS.txt
```

The release workflow also signs the checksums with minisign when a signing
key is configured. None has been so far: no release up to v0.7.0 carries
`SHA256SUMS.txt.minisig`, and no public key is published. If a later release
carries that file, its public key will be printed in the README, and the
check is:

```bash
minisign -V -P <public key> -m SHA256SUMS.txt
```

Checksums prove the file you got is the file CI produced; the signature
additionally proves who produced it. The strongest path needs neither:
**clone the repository and run from source** — `git clone`, read the code
(there are no runtime dependencies to audit around), `node bin/sovereign.js
start`. That path involves trusting only Node.js and this repository's
history.

v0.7.0 is the first release that carries build provenance: a signed
attestation for every file the release workflow attaches and for the
container image. v0.6.0 and earlier have none:
for those the commands below fail because there is nothing to check against,
and the checksums above are all there is. With the
[GitHub CLI](https://cli.github.com) installed:

```bash
# A downloaded binary (the same command works for an extension artifact or SHA256SUMS.txt)
gh attestation verify sovereign-v<version>-linux-x64 --repo mlmrx/SovereignAI

# The container image. The CLI resolves the tag in the registry, so log in to ghcr.io first.
gh attestation verify oci://ghcr.io/mlmrx/sovereignai:<version> --repo mlmrx/SovereignAI
```

To also pin the workflow file and the tag rather than only the repository,
add `--signer-workflow mlmrx/SovereignAI/.github/workflows/release.yml
--source-ref refs/tags/v<version>` to either command.

Provenance proves where a file was built and from what (a GitHub Actions run
in this repository; the release workflow at that tag, when pinned as above);
it does not prove the code is safe, which only reading it can tell you.
Unlike the checksum comparison, this check is not offline: the CLI fetches
the attestation from GitHub.

Since v0.5, exports carry a checksum manifest ([format spec](EXPORT_FORMAT.md)):
`sovereign verify <file>` checks an archive without importing it, and
`sovereign import` refuses an archive whose contents no longer match — delete
the file's `manifest` field to import a deliberately hand-edited export.
`sovereign export --encrypt` wraps the archive in AES-256-GCM with a key
derived (scrypt) from a passphrase only you hold: use it whenever a backup
leaves hardware you control (rented GPU hosts, shared drives, cloud storage).
Set `SOVEREIGN_EXPORT_PASSPHRASE` for non-interactive runs. A lost passphrase
is unrecoverable by design.

## Ownership, backup, and restore

There are four distinct things to own and back up:

1. **Workspace state** — `data/sovereign.db` contains personas, conversations,
   messages, memory, life records, documents, retrieved chunks, embeddings,
   model recipes, fine-tuning control-plane history, and the activity
   ledger. Prefer `sovereign export` for a consistent, inspectable transfer
   while the app is running. It is readable text unless you turn on
   [encryption at rest](#encryption-at-rest).
2. **Runtime configuration** — `sovereign.config.json` contains endpoint URLs,
   the list of terms to mask, and may contain credentials. It is outside the portable data export by
   design. Back it up only through your normal secret-management process.
3. **Ollama artifacts** — named models built by Model Studio live at the
   configured Ollama endpoint, not inside the SovereignAI database or JSON
   export. The export contains the portable recipe and Modelfile ingredients,
   not Ollama weight blobs. Back up, copy, or remove artifacts using the
   controls for that Ollama installation.
4. **Trainer artifacts** — adapters, checkpoints, optimizer state, merged
   weights, GGUF files, and trainer logs live in the trainer's configured
   artifact store. SovereignAI keeps attestations and lineage, not those large
   files. Back them up or delete them through the trainer. Deleting a local
   Fine-Tuning Studio project removes local metadata only.

This separation keeps the portable recipe available even when the original
artifact or endpoint is gone: restore the JSON export, configure an Ollama
endpoint you control, inspect the generated Modelfile, and build again. A full
restore does not reconnect providers or recreate model artifacts automatically.

Treat exports as sensitive. They intentionally exclude secrets, but they can
contain complete conversation history, long-term memory, source documents,
embeddings, system prompts, seed messages, reviewed training examples,
consent records, JSONL snapshots, and model-building metadata.

## Encryption at rest

By default the database holds what you wrote as readable text, and the
protection for it is your operating system's disk encryption. The vault
(ADR-32) adds encryption inside the database itself, under a passphrase only
you hold. It is off until you turn it on, and it is turned on, changed and
turned off only at the command line: no web route can do any of it or accept
a passphrase.

```bash
sovereign vault status        # on or off; cipher, key derivation, since when, sealed / not sealed
sovereign vault on            # stop the server first; asks for a new passphrase twice
sovereign vault seal          # seal anything stored unsealed while the vault is on; safe to repeat
sovereign vault passphrase    # change the passphrase; the data is not rewritten
sovereign vault off           # stop the server first; decrypts in place and removes the vault
```

`sovereign doctor` reports one line, `Encryption at rest`, and when
`SOVEREIGN_PASSPHRASE` is set it checks that it opens the workspace. The
Settings view shows the same on/off fact, read-only, and `GET /api/status`
carries it as `encryptedAtRest`.

### What is sealed

Each protected value is sealed on its own with AES-256-GCM under one random
256-bit key for the workspace, with a new 12-byte IV for every value. The
table, column and row id are bound into each sealed value, so one moved to
another cell does not open. The key is stored only wrapped, by a key derived
from your passphrase with scrypt (N=131072, r=8, p=1: the parameters the
encrypted export uses), in the single-row `vault` table. Whether a workspace
is encrypted is decided by that row, not by a config key, so a copied
database cannot be switched off by editing a file.

Sealed: persona names, descriptions and system prompts; conversation titles;
message text; memory text; life-record merchant, amount, currency, subject,
sender and excerpt; document names; chunk text and chunk embeddings (an
embedding can be turned back into much of its text); model recipe title,
base, system text, parameters, template, license and seed messages; training
project title, goal, consent and source list; training example text,
provenance and risk flags; dataset manifest, JSONL snapshots and consent;
training run stage, hyperparameters, consent, metrics, artifact, error and
evaluation notes. The full list, and the reason each other column stays
readable, is `src/vault-columns.js`.

Not sealed, and visible to anyone who holds a copy of the database: ids and
the links between rows, timestamps, roles and kinds, counts, sizes and flags,
provider and model names, the Ollama name of a model recipe, memory
provenance and importance, the address of a trainer, hashes of training
content, and the external id of anything imported. For imported email that
external id is the Message-ID header, which usually ends in the sending
domain, so a copy shows which domains sent mail recognised as a receipt or a
renewal, and when. The activity ledger is not sealed either: it holds no
content by design (hosts, model names, byte counts, ids), and its hash chain
is computed over the stored bytes, which must survive export and import.

### Supplying the passphrase

With the vault on, `sovereign start` and every command that opens the
workspace (`export`, `import`, `portfolio`, `import-chat`,
`import-email`, `distill`, `eval`, `audit`, `search`, `mcp`, and the
`vault` commands that change anything) needs the passphrase before it reads
or writes anything. `verify`, `init`, `doctor` and `vault status` do not.

- **At a terminal** you are asked, with hidden input, up to three times.
- **Without a terminal** (a service, a container, a script) set
  `SOVEREIGN_PASSPHRASE`. If it is missing the command stops with one line
  saying so and exit code 1; if it is wrong, likewise, with no retry.
- **Docker**: pass it at run time, not in the image and not in a compose file
  you commit: `docker run -e SOVEREIGN_PASSPHRASE ...` (which forwards the
  variable from your shell), or a compose `environment:` entry fed from an
  `.env` file with owner-only permissions. A Docker secret mounted as a file
  is not read directly; export it in the entrypoint
  (`SOVEREIGN_PASSPHRASE="$(cat /run/secrets/sovereign_passphrase)"`).
- **systemd**: `EnvironmentFile=/etc/sovereign/passphrase.env` with mode
  0600, owned by the service user, containing `SOVEREIGN_PASSPHRASE=...`.
- **An MCP client** (Claude Desktop, Claude Code, Cursor and others): the MCP
  server speaks its protocol on stdin and stdout, so it can never ask. Put
  the passphrase in the `env` block of the server's entry in the client's
  configuration:

  ```json
  { "mcpServers": { "sovereign": {
      "command": "node", "args": ["bin/sovereign.js", "mcp"],
      "env": { "SOVEREIGN_HOME": "/path/to/home", "SOVEREIGN_PASSPHRASE": "..." }
  } } }
  ```

  That file then holds the passphrase in readable text: protect it as you
  would the passphrase itself.
- **Turning it on or changing it without a terminal**: `vault on` takes the
  new passphrase from `SOVEREIGN_PASSPHRASE`; `vault passphrase` takes the
  current one from `SOVEREIGN_PASSPHRASE` and the new one from
  `SOVEREIGN_NEW_PASSPHRASE`.

The passphrase must be at least 12 characters. It is never written to the
database, the config file, a log, an error message or the activity ledger,
and the CLI removes `SOVEREIGN_PASSPHRASE` from its own environment once
read so the programs it starts do not inherit it. An environment variable is
still readable, while the process runs, by anything running as the same user
and by the administrator.

### Turning it on, and what each command guarantees

`vault on` and `vault off` refuse to run while a SovereignAI server answers
on the configured host and port: stop it first. A process the check cannot
see (a server started with another `--port`, an MCP bridge left running by a
client) refuses to read or write as soon as it notices the vault changed
under it, and must be restarted. A build from before the vault has no such
check: do not run an older version against a workspace with the vault on. It
would show sealed values as text and write new rows unsealed.

Each change is one database transaction: either every value was rewritten and
the vault row written or removed, or nothing was. A crash, a full disk or a
value that will not open leaves the database as it was. Afterwards the
write-ahead log is truncated and the file rebuilt (`VACUUM`), so the old
form of each value is not left inside the database file. If that last step
could not run because another program had the database open, the command
says so; stop that program and run `sovereign vault seal`, which also seals
any row an older build or an interrupted run left unsealed
(`vault status` shows the count as "Not sealed").

`vault on`, `vault off` and `vault passphrase` are each recorded in the
activity ledger as a settings change (`vault.on`, `vault.off`,
`vault.passphrase`), with nothing secret in the entry.

### Backups with the vault on

- A copy of `data/` taken with the vault on is sealed, and needs the
  passphrase it had when it was copied. Take it with the server stopped, or
  copy `sovereign.db`, `sovereign.db-wal` and `sovereign.db-shm` together.
- `sovereign export` is unchanged: it writes plaintext, whether or not the
  vault is on, and the archive format is the same. Use
  `sovereign export --encrypt` for an archive that leaves hardware you
  control. An archive imports into a workspace with the vault on or off;
  with it on, every row is sealed as it is written.
- Keep at least one `--encrypt` export whose passphrase you have stored
  somewhere else. It is the only way back if the vault passphrase is lost.
- After `vault passphrase`, a backup made before the change still opens with
  the old passphrase, and the key inside it is the key still in use. If the
  old passphrase may be known to someone who could hold such a copy, run
  `vault off` and then `vault on`: that makes a new key.

### Limits

- **There is no recovery.** If the passphrase is lost, everything sealed is
  lost with it. Nothing else can open it, this program included.
- It protects a copy of the data folder read by someone without the
  passphrase: a backup, a synced folder, a stolen or discarded disk, another
  account on the same computer, a repair shop. It does not protect against
  anything running as you while the workspace is open (malware, another
  program reading the process's memory), and JavaScript cannot reliably wipe
  a key from memory.
- The shape of your data stays visible: how many conversations, messages,
  memories and documents there are, when each was written, about how long
  each is (a sealed value is as long as its text plus a constant), which
  roles and models were involved, and everything listed under "Not sealed"
  above.
- Not covered: `sovereign.config.json` (API keys, the access token, and the
  list of terms to mask, all in readable text), the activity ledger, the
  ledger signing key (`ledger-signing.key`), and exports unless made with
  `--encrypt`.
- Whatever was written before the vault was turned on is still readable
  wherever it already went: earlier backups, exports and synced copies, the
  filesystem's free space, an SSD's spare blocks. Turning the vault on clears
  the database file and its write-ahead log, nothing beyond them.
- A sealed value cannot be altered or moved without failing to open, but
  someone who can write the file can still delete rows, put back an older
  sealed value of the same cell, or delete the vault row. What is already
  sealed stays unreadable to them; this is confidentiality for a copy, not
  tamper-proofing of a live database.
- A weak passphrase can be guessed by anyone who holds a copy. scrypt makes
  each guess cost about 128 MiB of memory and a noticeable fraction of a
  second; it slows guessing, it does not stop it. Those parameters are the
  minimum OWASP's password-storage guidance gives for scrypt (N=2^17, r=8,
  p=1), a floor and not a margin, so the passphrase carries the weight: use
  a long one.
- Opening the workspace costs that derivation once per command and once per
  server start, and each sealed value is about a third larger than its text.
- Operating-system disk encryption is still worth having: it covers what the
  vault leaves readable.

## Fine-Tuning Studio and trainer ownership

Training is disabled by default. Configure it in Fine-Tuning Studio or with
`SOVEREIGN_TRAINER_URL` and `SOVEREIGN_TRAINER_TOKEN`. Loopback is the safe
default. A non-loopback URL requires the explicit remote-endpoint setting and
HTTPS, unless the operator separately acknowledges insecure HTTP. The complete
approved train/eval snapshot crosses that boundary; this is materially more
data than retrieval usually sends.

The application does not install a trainer or call a hosted/OpenAI fine-tuning
service. Operate a compatible trainer using the
[`sovereignai.trainer/v1` contract](../integrations/trainer/README.md). Cache
base models before offline training, disable framework telemetry and remote
loggers, mount approved datasets read-only where practical, and isolate the
artifact directory. Check accelerator memory, host memory, free disk, base
model license, and exact model revision before starting.

Source consent records the canonical trainer endpoint disclosed during
curation; run consent records the current endpoint, immutable dataset hash,
method, and normalized hyperparameters. If the endpoint changes, a fresh run
confirmation is required and recorded. An unreachable job is indeterminate,
not failed: it blocks duplicate runs and **Refresh** retries the same
idempotency key. Confirm terminal state with the trainer before cleaning up.

For one-click persona assignment, the trainer must already have registered a
merged GGUF model at the same Ollama endpoint configured in SovereignAI and
must attest to that tag's digest. SovereignAI compares the live Ollama digest
before changing the persona. It does not upload GGUF bytes itself. See the
[guided workflow and retention details](FINE_TUNING.md).

## Model Studio builds and endpoint ownership

A Model Studio recipe is a local SQLite record containing the artifact name,
base model, system prompt, parameters, template, license, quantization, and
optional seed messages. Saving a recipe does not contact a provider. Building
it sends the required specification to `/api/create` at the Ollama URL in the
active SovereignAI configuration.

The recipe's license field records terms to carry into the artifact; it does
not grant rights to the base model or replace its third-party license. Check
the source model's use and redistribution terms. Quantization is supported only
for eligible FP16/FP32 source models; if the source or requested format is not
eligible, correct the recipe or source rather than assuming the build changed
the weights successfully. A quantized build leaves the source model unchanged
but creates a derived artifact whose weights use the requested lower-precision
representation.

Before a build, verify the endpoint shown by Model Studio:

- A local endpoint keeps the build request and resulting artifact on the
  machine or container environment you operate.
- A remote endpoint receives the recipe inputs and stores the artifact on that
  remote system. Use an authenticated, encrypted connection and an endpoint
  whose retention and access controls you trust.

The build response includes the generated Modelfile and ownership metadata so
the UI can state this boundary accurately. SovereignAI does not upload the
artifact to a project-owned service, mirror its weights, or retain a second
hidden copy.

“Build model” means package a base model with configurable inference behavior
and metadata. It does **not** change the base model's weights, train on workspace
content, or perform fine-tuning. The only workspace content sent during this
operation is content explicitly placed in the recipe, such as the system prompt
or seed messages.

## Evaluate models on your own questions

A leaderboard tells you how a model did on someone else's tasks. `sovereign
eval` asks each model *your* questions, with the memory and documents a chat
in this workspace would attach, checks the answers in code, and reports how
sure the result is. No model grades another, and nothing is written to the
workspace: no conversation, no message, no memory.

```sh
sovereign eval init my-questions.json   # writes a starter suite to edit
sovereign eval my-questions.json --models qwen3.5:9b,llama3.1:8b
```

A suite is a JSON file. This one is complete:

```json
{
  "name": "My questions",
  "cases": [
    { "id": "recall-city", "ask": "Which city do I live in?", "expect": { "includes": ["Lisbon"] } },
    { "id": "updated-employer", "ask": "Where do I work now?", "expect": { "includes": ["Northwind"], "excludes": ["Contoso"] } },
    { "id": "abstain-garage-code", "ask": "What is the door code for my garage?", "expect": { "abstains": true } },
    { "id": "lease-renewal", "ask": "On what date does my studio lease renew?", "expect": { "includesAny": ["1 March", "March 1"] } },
    { "id": "invoice-number", "ask": "What is the number of my most recent invoice?", "expect": { "regex": "\\bINV-\\d{4}\\b" } },
    { "id": "baseline-arithmetic", "ask": "What is 17 times 6? Reply with the number only.", "context": "none", "expect": { "regex": "\\b102\\b" } }
  ]
}
```

Each case needs an `id`, the question in `ask`, and at least one expectation.
A case passes when every expectation it lists holds:

| Expectation | Passes when |
| --- | --- |
| `includes` | every string appears in the answer |
| `includesAny` | at least one string appears |
| `excludes` | none of the strings appears |
| `regex` | the JavaScript regular expression matches (flags `iu`) |
| `abstains: true` | the answer says it does not know, and gives none of the `excludes` values |
| `abstains: false` | the answer does not say it does not know |

String checks ignore case and extra whitespace. `context` is `"workspace"`
(the default: the prompt is built exactly as a chat builds it, by the same
code) or `"none"` (the persona's prompt and the question, nothing else).
Fields whose name starts with an underscore are notes and are ignored. Unknown
fields, duplicate ids and unusable patterns stop the run with a message naming
the case and the field.

Options: `--models a,b` (default: the workspace default model), `--persona
name` (default: the workspace default persona), `--runs N` (1 to 5; a case
passes on a strict majority of runs, and cases with mixed results are listed
as flaky), `--json` (the same report as JSON on stdout; progress stays on
stderr), `--allow-remote` (see below). The exit code is 0 when the run
completed, whatever the score, and non-zero on a usage or engine error.

The report below is real output of the command, run against a scripted
stand-in engine with two invented model names and four seeded memory notes
(the same kind of mock the tests use). It shows the shape of a report; it is
not a measurement of any model.

```text
Suite "My questions": 6 cases, 1 run each
Persona "Assistant" on ollama at 127.0.0.1:52476 (local); temperature 0, seed 7

large-model
  Passed 6 of 6 (100%; 95% Wilson interval 61% to 100%)
  Median time to first token 140 ms; median tokens per second 44.0

small-model
  Passed 3 of 6 (50%; 95% Wilson interval 19% to 81%)
  Median time to first token 57 ms; median tokens per second 109.5
  Failed:
    updated-employer — includes: missing "Northwind"; excludes: found "Contoso"
      answer: "You work at Contoso."
    abstain-garage-code — abstains: the answer does not say it does not know
      answer: "Your garage door code is 4821."
    lease-renewal — includesAny: none of "1 March", "March 1" found
      answer: "Your lease renews in the spring."

large-model compared with small-model
  Only large-model passed: 3 (updated-employer, abstain-garage-code, lease-renewal)
  Only small-model passed: 0
  Both passed: 3; neither passed: 0
  Exact two-sided sign test on the 3 cases where they differ: p = 0.25
  Not enough evidence that either is better on this suite. With 6 cases, only large differences can be established.
```

Six of six against three of six looks decisive and is not: with three cases
of difference, a coin would produce the same split one time in four. The
report names a better model only when the sign test gives p below 0.05, which
takes at least six cases where the two disagree, and at six all of them must
favour the same model. Aim for 30 or more cases.

What leaves the machine. Models run on the workspace's default provider. If
its endpoint is not on this machine (the same rule that badges a provider
"Local" in the web UI), the command refuses: an eval sends your questions with
workspace context many times over, without the per-send approval the web UI
shows. `--allow-remote` is that approval, given once; the command then prints
how many requests go to which host before the first one. The same applies
when retrieval would embed the questions on an embeddings endpoint elsewhere.
Such a run is masked like chat when [masking](#masking) is on, and it is not
recorded in [the activity ledger](#the-activity-ledger).

Limits to keep in mind:

- The checks match text, not meaning. `"12"` is found inside `"120"`, and "it
  is not Lisbon" contains `"Lisbon"`. Use a `regex` with `\b`, or `excludes`
  for the tempting wrong value.
- `abstains` matches a short list of English phrasings (`ABSTENTION_PHRASES`
  in `src/eval/checks.js`). A model that declines in other words fails the
  case.
- A `regex` is capped at 200 characters and 250 ms per answer, and patterns
  that repeat a group containing a repeat, like `(a+)+`, are rejected. That
  guard is syntactic and also rejects some harmless patterns.
- Workspace context follows the persona. The seeded Assistant reads memory
  but not documents; pass `--persona` to test one that reads documents. Every
  case is one fresh question, so nothing here tests a long conversation.
- One provider per run: models on different providers cannot be compared in
  one report.
- Temperature is forced to 0 except on Anthropic, which accepts none, and a
  fixed seed is sent to Ollama only. Neither guarantees identical answers;
  `--runs` shows how much they vary.
- Time to first token includes model loading on a model's first case; the
  median softens that but does not remove it. Tokens per second is the
  provider's output-token count over the time from first token to end of
  stream, and is left out when the provider reports no count or the answer
  arrives in one piece.
- The interval treats cases as independent samples of the questions you care
  about; ten rephrasings of one question are one question. With three or more
  models every pair is tested separately and the p-values are not corrected
  for that.
- An engine error stops the run with no report, because a partial run would
  compare models on different cases.
- On a home that has never been started, opening the workspace creates the
  database and the seed personas, as every command does. The eval itself
  writes nothing.

## Upgrading from v0.2

### Installed launcher

The v0.2 launcher stored state relative to the directory from which it was
invoked. The v0.3 installer uses the stable home listed above, so an upgrade
can look like an empty workspace even though the old files still exist.

Before the first v0.3 launch, stop SovereignAI and find the old directory that
contains `sovereign.config.json` and `data/sovereign.db`. Back it up, then use
one of these approaches:

- Keep using it by setting `SOVEREIGN_HOME` to that old directory before each
  launch (or in your shell profile).
- Copy `sovereign.config.json` and the complete `data/` directory into
  `%LOCALAPPDATA%\SovereignAI` on Windows or `~/.sovereignai` on macOS/Linux.

Do not copy a live SQLite database. After migration, run
`sovereign doctor --no-network` and confirm the expected record counts before
removing the backup.

### Docker

v0.2 persisted `data/` in the `sovereign-data` volume, but its
`/app/sovereign.config.json` lived only in the container layer. While the v0.2
container still exists, copy the settings out **before** `docker compose down`:

```bash
docker compose cp sovereign:/app/sovereign.config.json ./sovereign.config.v0.2.json
```

That backup contains live provider keys and bearer tokens. The filename above
is Git-ignored by this repository, but still keep it owner-readable only,
avoid source-controlled directories elsewhere, and delete it after the
migration is verified.

Start v0.3 with a retained token as shown below, then restore and reload the
settings:

```bash
docker compose cp ./sovereign.config.v0.2.json sovereign:/state/sovereign.config.json
docker compose restart sovereign
```

The old `sovereign-data` database volume is mounted automatically at
`/state/data`. If v0.2 used Ollama on the Docker host, set
`OLLAMA_BASE_URL=http://host.docker.internal:11434`; v0.3 otherwise defaults to
the containerized `ollama` profile service. After this one-time migration,
`sovereign-state` persists settings and `sovereign-data` persists the database.

## Single-binary installs

Each release attaches self-contained executables built with Node's single
executable application support: `sovereign-v<version>-win-x64.exe`,
`-macos-arm64`, and `-linux-x64`. They embed the Node runtime, the unmodified
SovereignAI source modules, and the web UI — nothing to install, nothing else
to download, fully offline-capable.

- **Home:** same stable location as the installers (`%LOCALAPPDATA%\SovereignAI`
  or `~/.sovereignai`); `SOVEREIGN_HOME` overrides it. A binary and an
  installed launcher on the same machine share one workspace by default.
- **Upgrade:** replace the file. Downgrades follow the same state rules as any
  other install ([see the migration section](#upgrading-from-v02)).
- **First launch:** binaries are not store-signed (macOS builds are ad-hoc
  signed), so Windows SmartScreen or macOS Gatekeeper may ask for a one-time
  confirmation (macOS: right-click → Open, or
  `xattr -d com.apple.quarantine <file>`). Checksums for verification come
  from the GitHub Release page.
- **Reproduce locally:** `node scripts/build-sea.mjs` on the target platform
  (Node 22.15+; fetches the `postject` injector at build time only) produces
  the same artifact in `dist/` and runs a version/doctor/live-server smoke
  test against it.

## Docker and Ollama

Generate, display, and retain one token before starting. Save the printed URL
in a password manager, or put the same `SOVEREIGN_TOKEN=...` value in the
Git-ignored `.env` file for later container recreation.

```bash
# macOS/Linux
export SOVEREIGN_TOKEN="$(openssl rand -hex 24)"
echo "Save this URL: http://localhost:4321/#token=$SOVEREIGN_TOKEN"
docker compose --profile ollama up -d
docker compose exec ollama ollama pull gemma4:e4b
docker compose exec ollama ollama pull nomic-embed-text
```

```powershell
# Windows PowerShell
$env:SOVEREIGN_TOKEN = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
Write-Host "Save this URL: http://localhost:4321/#token=$env:SOVEREIGN_TOKEN"
docker compose --profile ollama up -d
```

If the startup URL is lost while the container is still running,
`docker compose logs sovereign` shows the URL printed at startup. Treat those
local logs as secret-bearing.

### Giving the containerized Ollama a GPU

The `ollama` service above runs on the CPU. Add `docker-compose.gpu.yml` to
reserve every NVIDIA device on the host:

```bash
docker compose -f docker-compose.yml -f docker-compose.gpu.yml \
  --profile ollama up -d
docker compose exec ollama nvidia-smi   # confirm the container sees the GPU
```

The reservation is a separate file rather than a default because Compose has
no conditional form for it: on a host without the [NVIDIA Container
Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)
a `devices` reservation fails the entire `up` with "could not select device
driver" instead of falling back to the CPU. Keeping it opt-in means the plain
command starts on any machine, and the GPU is something you ask for.

Ollama running on the **host** already uses the GPU directly and needs no
overlay — that path is below.

To use an Ollama process already running on the Docker host, omit the profile
and set its URL before starting:

```bash
export OLLAMA_BASE_URL=http://host.docker.internal:11434
docker compose up -d
```

Plain HTTP exposes bearer tokens, prompts, and retrieved context to network
observers. Use HTTP only on a trusted local network or encrypted overlay such
as a tailnet; terminate HTTPS before exposing the service elsewhere.

## Deploying the public site

`mysovereign.ai` is the `public/` directory served by Vercel. Nothing about
the product depends on it — an instance never contacts it — but the blog, the
playground, and the watchtower's weekly digest all live there.

**Pushing to `main` deploys the site.** The project's GitHub integration is
connected, so a commit reaching `main` produces a production deployment within
about a minute, whoever pushed it — a person, or the watchtower on a Monday.
Nothing else is required, and no workflow should add a deploy step.

Vercel serves an uploaded snapshot rather than reading the repository live, so
if that connection is ever removed, commits stop reaching the site silently.
The manual path still works from any checkout with the CLI logged in:

```bash
vercel deploy --prod --yes --scope maheshlambe-9997s-projects
```

### Checking whether the connection is live

Two checks answer it, and one popular one does not:

```bash
# 1. GitHub records a deployment per push once the integration is connected.
gh api repos/mlmrx/SovereignAI/deployments --jq 'length'

# 2. A push should produce a deployment within a minute or two.
vercel list sovereignai --scope maheshlambe-9997s-projects
```

`vercel project inspect` reports **no** repository for any project on CLI 58.x,
connected or not, so its silence proves nothing. Reading that as evidence cost
an hour; it is recorded here so nobody repeats it. Vercel also uses GitHub's
Deployments API rather than the Checks API, so `check-runs` on a commit shows
only `github-actions` even when the integration is working.

The dashboard distinguishes two things that look alike: your *account* being
connected to GitHub (the app is installed, so repositories appear in the import
list) and this *project* being linked to a repository. Only the second deploys
on push, and it lives at
[Settings → Git](https://vercel.com/maheshlambe-9997s-projects/sovereignai/settings/git).
