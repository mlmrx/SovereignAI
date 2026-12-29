# Security

SovereignAI's whole claim is that your data stays on hardware you control.
A vulnerability that breaks that claim matters more here than in most
software, so reports are read first and answered fast.

## Reporting a vulnerability

**Email `security@mysovereign.ai`.** Do not open a public issue for anything
that could expose a user's data, bypass authentication, or reach the host.

Include what you can: the version (`sovereign --version` or the image tag),
the steps to reproduce, and what an attacker gains. A proof of concept is
welcome; exploitation of anyone else's instance is not.

What you can expect from us:

- **Acknowledgement within 72 hours.**
- **A fix or a mitigation within 14 days** for anything that exposes data or
  the host; longer, with a stated reason, for lower-severity findings.
- **Credit in the release notes** if you want it, and a heads-up before the
  advisory goes out.
- No legal action against good-faith research that stays within your own
  instances and data.

## Scope

In scope: the `sovereign` server and CLI, the providers and connectors it
ships, the export/import format, the MCP server, the editor and browser
integrations, the single-binary and container builds, and the public website
at mysovereign.ai. That includes encryption at rest (the vault), masking,
the activity ledger, and the tools a local model may call.

Out of scope: the models themselves and the engines that run them (Ollama,
FreeToken, vLLM — report to them), rented-GPU providers, and anything that
requires an attacker to already be root on the user's machine.

## What is already on the record

- The August 2026 audit and every fix it produced:
  [`docs/SECURITY_AUDIT_2026-08.md`](docs/SECURITY_AUDIT_2026-08.md).
- The limits we state rather than hide (plain HTTP does not encrypt tokens
  or prompts; a LAN endpoint is not "local"):
  [`docs/SOVEREIGNTY.md`](docs/SOVEREIGNTY.md).
- Encryption at rest exists, is off by default, and is turned on with
  `sovereign vault on`. It seals what you wrote (conversations, memory,
  documents and the other protected columns) inside the database with
  AES-256-GCM under a passphrase only you hold. It protects a copy of the
  data folder read by someone without the passphrase: a backup, a synced
  folder, a stolen or discarded disk. It does not protect against anything
  running as you while the workspace is open, against a weak passphrase, or
  against losing the passphrase (there is no recovery), and it does not
  cover `sovereign.config.json` (API keys, the access token, the mask term
  list), the activity ledger and its signing key, the counts, dates and
  sizes of your data, or exports made without `--encrypt`. ADR-32 in
  [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and
  [`docs/OPERATIONS.md`](docs/OPERATIONS.md#encryption-at-rest) list every
  limit.
- Masking is substitution of the terms and patterns the owner listed, not
  anonymisation, and a remote embeddings endpoint receives the query
  unmasked (ADR-29).
- The activity ledger shows that its record was not edited only against a
  signed checkpoint kept on another machine. Without one, anyone who can
  write the database file can rebuild the chain, and the signing key sits
  unencrypted beside the database (ADR-30).
- Text from a file or a tool result can still mislead a model. Excerpts and
  tool results are fenced as quoted data, which lowers the odds that a
  planted instruction is followed and does not remove them; the tools a
  local model may call only read or compute (ADR-31, ADR-33).
- Verifying release downloads, including the build attestations that v0.7.0
  and later releases carry (v0.6.0 and earlier have none):
  [`docs/OPERATIONS.md`](docs/OPERATIONS.md#verifying-release-downloads).

## Supported versions

The latest release and `main`. Older releases receive fixes only when the
fix is trivial to backport.
