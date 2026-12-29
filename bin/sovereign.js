#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  loadConfig,
  saveConfig,
  configPath,
  scrubPersistedEnvironmentSecrets,
  DEFAULT_CONFIG,
  VERSION,
} from '../src/config.js';

// Source checkouts remain project-local by default. Installed launchers set
// SOVEREIGN_HOME to their stable install/state directory, and an explicit value
// always wins.
const rootDir = path.resolve(process.env.SOVEREIGN_HOME || process.cwd());
const dataDir = path.join(rootDir, 'data');
const [, , command = 'start', ...args] = process.argv;

class CliError extends Error {}

const HELP = `SovereignAI v${VERSION} — your own sovereign AI

Usage: sovereign <command>

Commands:
  start            Start the server (default)   [--port N] [--host H] [--lan]
  init             Create config in the active SovereignAI home
  doctor           Diagnose config, data, providers, models, and connectivity
  mcp              Run the MCP server (stdio) for Claude/Codex/Cursor/etc.
  export [file]    Export all data (personas, chats, memory, knowledge) to a
                   checksummed JSON archive   [--encrypt]
  import <file>    Import a previous export (verifies checksums; decrypts
                   encrypted archives after asking for the passphrase)
  verify <file>    Check an export archive against its own manifest without
                   importing anything
  audit [show] [--limit N] [--kind k] [--json]
                   Print the activity ledger, newest last: the hash-chained
                   record of acts (remote sends, strikes, imports, exports,
                   setting changes) — ids, hosts, and sizes, never content
  audit verify [--checkpoint file]
                   Recompute the whole chain; with a checkpoint, also check
                   its signature and that the ledger still holds that entry
  audit checkpoint [file]
                   Write a signed checkpoint of the ledger's newest entry, to
                   keep somewhere that is not this machine
  portfolio [file] Write the Personal Context Portfolio — memories (with
                   provenance), personas, and knowledge inventory as one
                   markdown document you can paste into any AI tool
  import-chat <file> [--from platform] [--persona id] [--distill]
                   Import chat history from another AI platform's export
                   (chatgpt, claude, gemini, or generic — auto-detected if
                   --from is omitted). Re-running the same file is safe;
                   already-imported conversations are skipped, not duplicated.
  import-email <file.mbox> [--limit N] [--dry-run]
                   Life Import rail #1: scan a Google Takeout / standard mbox
                   for receipts, subscriptions, renewals, and bookings —
                   pattern matching on your machine, no model calls, bodies
                   never stored (only the matched excerpt). --dry-run previews.
  distill [--limit N] [--redo]
                   Sweep imported conversations for durable memories using
                   your configured model (one model call per conversation, two
                   when a new fact may replace a note already held;
                   idempotent — swept conversations are skipped unless --redo)
  eval <suite.json> [--models a,b] [--persona name] [--runs N] [--json]
                   Score models on your own questions against your own memory
                   and documents. Answers are checked in code (no judge
                   model); the report gives each pass rate with a Wilson 95%
                   interval and, for two or more models, a paired exact sign
                   test that says when a difference is not established.
                   Writes nothing to the workspace. A provider that is not on
                   this machine is refused unless you add --allow-remote.
                   "sovereign eval init [file]" writes a starter suite to edit.
  search <query> [--limit N] [--json]
                   Search every conversation, imported history included, by
                   keyword — on this machine, no model call. Prints each
                   matching conversation (title, date) and the passages that
                   match (role, date, excerpt); --json prints the same result
                   as JSON. Words are matched, not meanings.
  vault status     Say whether the database is encrypted at rest and, when it
                   is, with what, since when, and how many protected values
                   are sealed
  vault on         Encrypt at rest: seal conversations, memory, documents and
                   the rest of what you wrote, inside the database, under a
                   passphrase only you hold. Stop the server first. If the
                   passphrase is lost there is no recovery. API keys, the
                   activity ledger and the shape of your data (counts, dates,
                   sizes) are not covered; see docs/OPERATIONS.md.
  vault seal       Seal whatever is stored unsealed while the vault is on (an
                   interrupted "vault on", rows written by an older version).
                   Safe to run again.
  vault off        Decrypt everything in place and remove the vault
  vault passphrase Change the passphrase; the data is not rewritten, and the
                   old passphrase still opens copies made before the change
  byoc <action>    Deploy and manage instances on a Docker host you own,
                   over SSH ("sovereign byoc help" for details)
  help             Show this help

Options:
  --lan            Bind 0.0.0.0 and protect remote API requests with a token
  --port N         Listen on a port from 1 to 65535
  --host H         Listen on an IP address or hostname (cannot combine with --lan)
  --no-network     With doctor, skip live provider and model checks

Environment:
  SOVEREIGN_HOME   Config + data directory. Installed launchers set a stable
                   default; set it explicitly for a separate/project instance.
  SOVEREIGN_EXPORT_PASSPHRASE
                   Passphrase for --encrypt / encrypted import in
                   non-interactive runs (scripts, CI); prompted for otherwise.
  SOVEREIGN_PASSPHRASE
                   Passphrase of a workspace that is encrypted at rest, for
                   runs with no terminal to ask at (a service, Docker, an MCP
                   client); prompted for otherwise. Also the passphrase to
                   set in a non-interactive "vault on".
  SOVEREIGN_NEW_PASSPHRASE
                   The new passphrase in a non-interactive "vault passphrase".
`;

try {
  switch (command) {
    case 'start': {
      const flags = parseStartFlags(args);
      if (flags.help) console.log(HELP);
      else await start(flags);
      break;
    }
    case 'init':
      if (wantsHelp(args)) console.log(HELP);
      else {
        assertNoArgs('init', args);
        init();
      }
      break;
    case 'doctor': {
      const flags = parseDoctorFlags(args);
      if (flags.help) console.log(HELP);
      else await doctor(flags);
      break;
    }
    case 'mcp': {
      if (wantsHelp(args)) {
        console.log(HELP);
        break;
      }
      assertNoArgs('mcp', args);
      // stdin and stdout are the protocol here, so there is nowhere to ask.
      const vault = await unlockWorkspace({
        canPrompt: false,
        lockedMessage:
          'This workspace is encrypted at rest, and the MCP server speaks its protocol on stdin and stdout, so it cannot ask for the passphrase. ' +
          'Set SOVEREIGN_PASSPHRASE in the "env" block of this server\'s entry in your MCP client\'s configuration.',
      });
      const { runMcpServer } = await import('../src/mcp.js');
      await runMcpServer(rootDir, { vault });
      break;
    }
    case 'export': {
      if (wantsHelp(args)) console.log(HELP);
      else {
        const encrypt = args.includes('--encrypt');
        const rest = args.filter((arg) => arg !== '--encrypt');
        await exportData(singlePathArg('export', rest, { required: false }), { encrypt });
      }
      break;
    }
    case 'verify': {
      if (wantsHelp(args)) console.log(HELP);
      else await verifyCommand(singlePathArg('verify', args, { required: true }));
      break;
    }
    case 'audit': {
      if (wantsHelp(args)) console.log(HELP);
      else await auditCommand(args);
      break;
    }
    case 'portfolio': {
      if (wantsHelp(args)) console.log(HELP);
      else await portfolioCommand(singlePathArg('portfolio', args, { required: false }));
      break;
    }
    case 'distill': {
      if (wantsHelp(args)) console.log(HELP);
      else await distillCommand(args);
      break;
    }
    case 'import-email': {
      if (wantsHelp(args)) console.log(HELP);
      else await importEmailCommand(args);
      break;
    }
    case 'eval': {
      if (wantsHelp(args)) console.log(HELP);
      else await evalCommand(args);
      break;
    }
    case 'search': {
      if (wantsHelp(args)) console.log(HELP);
      else await searchCommand(args);
      break;
    }
    case 'vault': {
      if (wantsHelp(args)) console.log(HELP);
      else await vaultCommand(args);
      break;
    }
    case 'byoc': {
      const { runByoc } = await import('../src/byoc/cli.js');
      await runByoc(rootDir, args);
      break;
    }
    case 'import': {
      if (wantsHelp(args)) console.log(HELP);
      else await importData(singlePathArg('import', args, { required: true }));
      break;
    }
    case 'import-chat': {
      if (wantsHelp(args)) console.log(HELP);
      else await importChatCommand(args);
      break;
    }
    case 'help':
    case '--help':
    case '-h':
      assertNoArgs(command, args);
      console.log(HELP);
      break;
    case 'version':
    case '--version':
    case '-V':
      assertNoArgs(command, args);
      console.log(VERSION);
      break;
    default:
      throw new CliError(`Unknown command: ${command}`);
  }
} catch (err) {
  console.error(`Error: ${err.message}`);
  if (err instanceof CliError) console.error('Run "sovereign help" for usage.');
  process.exitCode = 1;
}

async function start(flags) {
  fs.mkdirSync(rootDir, { recursive: true });
  if (flags.lan) {
    // LAN/tailnet mode: bind all interfaces, require a bearer token for remote clients
    const config = loadConfig(rootDir);
    if (!config.authToken) {
      const persisted = scrubPersistedEnvironmentSecrets(loadConfig(rootDir, { env: {} }), process.env);
      persisted.authToken = crypto.randomBytes(24).toString('base64url');
      saveConfig(rootDir, persisted);
    }
    flags.host = '0.0.0.0';
  }

  // Asked for before the server module loads and before anything listens: a
  // workspace that is encrypted at rest does not start without its passphrase.
  const vault = await unlockWorkspace();
  const { startServer } = await import('../src/server.js');
  const { host, port, config } = await startServer(rootDir, {
    host: flags.host,
    port: flags.port,
    vault,
  });
  const localHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  const localUrlHost = urlHost(localHost);
  // URL fragments are never sent to HTTP servers or tunnels, keeping the token out of access logs.
  const browserToken = config.authToken ? `#token=${encodeURIComponent(config.authToken)}` : '';
  console.log(`
  ⬡ SovereignAI v${VERSION} — "${config.name}"
    Web UI    http://${localUrlHost}:${port}/${browserToken}
    API       http://${localUrlHost}:${port}/api/status
    Home      ${rootDir}
    Data      ${dataDir}${vault ? ' (encrypted at rest)' : ''}`);
  if (flags.lan) {
    const addresses = Object.values(os.networkInterfaces())
      .flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal)
      .map((i) => i.address);
    console.log(`
    LAN mode  open on another device:
              ${addresses.map((a) => `http://${a}:${port}/#token=${encodeURIComponent(config.authToken)}`).join('\n              ') || '(no LAN interfaces found)'}
              (the token is remembered by the browser after first visit;
               API clients send it as  Authorization: Bearer <token>)`);
  } else if (config.authToken) {
    console.log('\n    Access     bearer token required; use the authenticated Web UI URL above');
  }
  console.log('\n  Your models. Your memory. Your machine.\n');
}

function init() {
  fs.mkdirSync(rootDir, { recursive: true });
  const file = configPath(rootDir);
  if (fs.existsSync(file)) {
    console.log(`Config already exists: ${file}`);
    return;
  }
  saveConfig(rootDir, DEFAULT_CONFIG);
  console.log(
    `Created ${file}\nHome: ${rootDir}\nEdit it (or use the web UI Settings) to configure providers, then run: sovereign start`
  );
}

async function exportData(file, { encrypt = false } = {}) {
  const { createApp } = await import('../src/server.js');
  const { buildExport, encryptExport, recordExport } = await import('../src/portability.js');
  const { store } = createApp(rootDir, { vault: await unlockWorkspace() });
  try {
    const out = buildExport(store, VERSION);
    let payload = JSON.stringify(out, null, 2);
    if (encrypt) {
      const passphrase = await exportPassphrase({ confirm: true });
      payload = JSON.stringify(encryptExport(payload, passphrase), null, 2);
    }
    const target = file ?? `sovereign-export-${new Date().toISOString().slice(0, 10)}.json`;
    fs.writeFileSync(target, payload, { mode: 0o600 });
    try {
      fs.chmodSync(target, 0o600);
    } catch (err) {
      if (err.code !== 'EPERM' && err.code !== 'ENOSYS') throw err;
    }
    recordExport(store, out, { encrypted: encrypt });
    const tables = Object.values(out.manifest.tables).reduce((sum, table) => sum + table.rows, 0);
    console.log(`Exported ${tables} rows to ${target}${encrypt ? ' (encrypted: aes-256-gcm, scrypt-derived key)' : ''}`);
    console.log(`Archive digest sha256:${out.manifest.sha256}`);
    console.log(`Verify anytime with: sovereign verify ${target}`);
  } finally {
    store.close();
  }
}

/** Parse an export file from disk, transparently decrypting the encrypted envelope. */
async function readExportFile(file) {
  const { isEncryptedExport, decryptExport } = await import('../src/portability.js');
  let parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  let encrypted = false;
  if (isEncryptedExport(parsed)) {
    encrypted = true;
    const passphrase = await exportPassphrase({ confirm: false });
    parsed = JSON.parse(decryptExport(parsed, passphrase));
  }
  return { parsed, encrypted };
}

async function importData(file) {
  const { createApp } = await import('../src/server.js');
  const { shouldReplaceSeedPersonas } = await import('../src/personas.js');
  const { verifyExportManifest } = await import('../src/portability.js');
  const { parsed, encrypted } = await readExportFile(file);
  if (!parsed.data) throw new Error('Not a SovereignAI export file');
  if (encrypted) console.log('Decrypted archive.');
  const verification = verifyExportManifest(parsed);
  if (verification.status === 'mismatch') {
    for (const m of verification.mismatches) console.error(`  ✗ ${m.table}: ${m.detail}`);
    throw new Error(
      'Export failed checksum verification — the file changed after it was written (corruption, truncation, or an edit). ' +
        'If you edited it on purpose, delete its "manifest" field and import again.'
    );
  }
  console.log(
    verification.status === 'verified'
      ? 'Checksums verified.'
      : 'No manifest (export predates v0.5); importing without verification.'
  );
  const { store } = createApp(rootDir, { vault: await unlockWorkspace() });
  try {
    const counts = store.importAll(parsed.data, {
      replacePersonas: shouldReplaceSeedPersonas(store, parsed.data),
      digest: verification.digest,
    });
    console.log('Imported:', counts);
    if (counts.ledger) {
      console.log(
        `The archive's activity ledger (${counts.ledger} entr${counts.ledger === 1 ? 'y' : 'ies'}) was filed beside this workspace's own, not merged into it: two histories cannot be one chain.`
      );
    }
  } finally {
    store.close();
  }
}

async function verifyCommand(file) {
  const { verifyExportManifest } = await import('../src/portability.js');
  const { parsed, encrypted } = await readExportFile(file);
  if (encrypted) console.log('Decrypted archive (the auth tag already proves an encrypted archive is intact).');
  const verification = verifyExportManifest(parsed);
  if (verification.status === 'absent') {
    console.log('No manifest: this export predates v0.5 and cannot be verified, only inspected.');
    return;
  }
  for (const [name, table] of Object.entries(parsed.manifest.tables ?? {})) {
    const bad = verification.mismatches.find((m) => m.table === name);
    console.log(`  ${bad ? '✗' : '✓'} ${name}: ${table.rows} row${table.rows === 1 ? '' : 's'}${bad ? ` — ${bad.detail}` : ''}`);
  }
  for (const m of verification.mismatches.filter((m) => !(m.table in (parsed.manifest.tables ?? {})))) {
    console.log(`  ✗ ${m.table}: ${m.detail}`);
  }
  if (verification.status === 'verified') {
    console.log(`Result: verified. Archive digest sha256:${parsed.manifest.sha256}`);
  } else {
    console.log('Result: FAILED verification.');
    process.exitCode = 1;
  }
}

/**
 * The activity ledger from the terminal (ADR-30): read it, check it, and
 * sign a checkpoint to keep elsewhere. Options are parsed before the
 * database is opened, so a mistyped flag touches nothing.
 */
async function auditCommand(argv) {
  const named = argv[0] !== undefined && !argv[0].startsWith('--');
  const action = named ? argv[0] : 'show';
  const rest = named ? argv.slice(1) : argv;
  if (!['show', 'verify', 'checkpoint'].includes(action)) {
    throw new CliError(`Unknown audit action: ${action} (expected show, verify, or checkpoint)`);
  }
  const ledger = await import('../src/ledger.js');
  const run =
    action === 'show'
      ? auditShow.bind(null, parseAuditShowFlags(rest, ledger.LEDGER_KINDS))
      : action === 'verify'
        ? auditVerify.bind(null, parseAuditVerifyFlags(rest))
        : auditCheckpoint.bind(null, singlePathArg('audit checkpoint', rest, { required: false }));
  const { openDb } = await import('../src/db.js');
  const config = loadConfig(rootDir);
  // The ledger itself is not sealed (it holds no content), but a workspace
  // that is encrypted at rest is one database, opened one way.
  const store = openDb(dataDir, { vault: await unlockWorkspace() });
  store.ledgerEnabled = config.ledger.enabled;
  try {
    run({ store, config, ledger });
  } finally {
    store.close();
  }
}

function parseAuditShowFlags(argv, kinds) {
  const flags = { limit: 50, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') flags.json = true;
    else if (arg === '--limit') {
      const value = argv[++i];
      if (!/^\d+$/.test(value ?? '') || Number(value) < 1) throw new CliError('--limit requires a positive integer');
      flags.limit = Number(value);
    } else if (arg === '--kind') {
      const value = argv[++i];
      if (!kinds.has(value)) throw new CliError(`--kind requires one of: ${[...kinds].join(', ')}`);
      flags.kind = value;
    } else throw new CliError(`Unknown audit option: ${arg}`);
  }
  return flags;
}

function parseAuditVerifyFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--checkpoint') throw new CliError(`Unknown audit verify option: ${argv[i]}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new CliError('--checkpoint requires a file');
    if (!fs.existsSync(value)) throw new CliError(`File not found: ${value}`);
    setOnce(flags, 'checkpoint', value);
  }
  return flags;
}

function auditShow({ limit, kind, json }, { store, config, ledger }) {
  // On stderr, so --json output stays one parseable entry per line.
  if (!config.ledger.enabled) console.error('The ledger is off (ledger.enabled is false): nothing new is being recorded.');
  const entries = ledger.listLedger(store, { limit, kind, newestFirst: false });
  if (json) {
    for (const entry of entries) console.log(JSON.stringify(entry));
    return;
  }
  if (!entries.length) {
    console.log(kind ? `No "${kind}" entries recorded.` : 'Nothing recorded yet.');
    return;
  }
  for (const entry of entries) {
    console.log(`#${entry.seq}  ${entry.at}  ${entry.kind}  ${ledger.canonicalJson(entry.data)}  ${entry.hash.slice(0, 12)}`);
  }
}

function auditVerify({ checkpoint: checkpointFile }, { store, ledger }) {
  const chain = ledger.verifyLedger(store);
  let failed = !chain.ok;
  console.log(`Activity ledger: ${chain.entries} entr${chain.entries === 1 ? 'y' : 'ies'}, head #${chain.head.seq} sha256:${chain.head.hash}`);
  console.log(
    chain.ok
      ? '  ✓ chain intact: every entry follows from the one before it'
      : `  ✗ chain broken at entry #${chain.brokenAt}: ${chain.reason}`
  );
  for (const parked of ledger.verifyImportedLedgers(store)) {
    const label = `imported ledger ${parked.digest.slice(0, 12)}: ${parked.entries} entr${parked.entries === 1 ? 'y' : 'ies'}`;
    console.log(parked.ok ? `  ✓ ${label}, chain intact` : `  ✗ ${label}, broken at entry #${parked.brokenAt}: ${parked.reason}`);
    if (!parked.ok) failed = true;
  }
  if (checkpointFile) {
    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'));
    } catch {
      // Reported below as "not a checkpoint", in the same place as every other refusal.
    }
    const result = ledger.verifyCheckpoint(store, parsed, { home: rootDir });
    if (result.signatureValid && result.signedBy !== 'other') {
      const whose = result.signedBy === 'workspace' ? "this workspace's key" : 'this home holds no signing key to compare it with';
      console.log(`  ✓ checkpoint signature valid: key ${ledger.keyFingerprint(parsed.publicKey)} (${whose})`);
    }
    if (result.entryMatches && (chain.ok || chain.brokenAt > parsed.seq)) {
      console.log(`  ✓ entry #${parsed.seq} still has the hash signed on ${oneLine(parsed.at)} for "${oneLine(parsed.origin)}"`);
    }
    if (!result.ok && result.reason !== chain.reason) console.log(`  ✗ checkpoint: ${result.reason}`);
    if (!result.ok) failed = true;
  } else if (!failed) {
    console.log('  No checkpoint given: this shows the record agrees with itself, nothing more.');
    console.log('  Make one with "sovereign audit checkpoint" and check against it with --checkpoint.');
  }
  console.log(failed ? 'Result: FAILED verification.' : 'Result: verified.');
  console.log(`Limit: ${ledger.LEDGER_LIMIT}`);
  if (failed) process.exitCode = 1;
}

function auditCheckpoint(file, { store, config, ledger }) {
  const checkpoint = ledger.createCheckpoint(store, { home: rootDir, origin: config.name });
  const target = path.resolve(file ?? `sovereign-ledger-checkpoint-${checkpoint.seq}.json`);
  fs.writeFileSync(target, JSON.stringify(checkpoint, null, 2) + '\n');
  console.log(`Checkpoint of entry #${checkpoint.seq} (sha256:${checkpoint.hash}) written to ${target}`);
  console.log(`Signed with key ${ledger.keyFingerprint(checkpoint.publicKey)}; its private half is ${path.join(rootDir, 'ledger-signing.key')}`);
  console.log(
    'Keep a copy of this file somewhere that is not this machine: it is the one thing "sovereign audit verify --checkpoint" can check the ledger against that this machine cannot rewrite.'
  );
}

async function portfolioCommand(file) {
  const { createApp } = await import('../src/server.js');
  const { buildPortfolio } = await import('../src/portfolio.js');
  const { loadConfig } = await import('../src/config.js');
  const { store } = createApp(rootDir, { vault: await unlockWorkspace() });
  try {
    const { markdown, counts } = buildPortfolio(store, loadConfig(rootDir), VERSION);
    const target = file ?? `sovereign-portfolio-${new Date().toISOString().slice(0, 10)}.md`;
    fs.writeFileSync(target, markdown, { mode: 0o600 });
    try {
      fs.chmodSync(target, 0o600);
    } catch (err) {
      if (err.code !== 'EPERM' && err.code !== 'ENOSYS') throw err;
    }
    console.log(`Portfolio written to ${target}`);
    console.log(`  ${counts.memories} memories · ${counts.personas} personas · ${counts.documents} documents inventoried`);
    console.log('  It contains personal context — treat it like a diary, not a config file.');
  } finally {
    store.close();
  }
}

async function distillCommand(argv) {
  const flags = { redo: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--redo') flags.redo = true;
    else if (arg === '--limit') {
      const value = argv[++i];
      if (!/^\d+$/.test(value ?? '') || Number(value) < 1) throw new CliError('--limit requires a positive integer');
      flags.limit = Number(value);
    } else throw new CliError(`Unknown distill option: ${arg}`);
  }
  const { createApp } = await import('../src/server.js');
  const { store, config } = createApp(rootDir, { vault: await unlockWorkspace() });
  try {
    await runDistillation(store, config, flags);
  } finally {
    store.close();
  }
}

/**
 * One model call per conversation, sequential on purpose: progress stays
 * readable, a failure stops before burning more calls, and local providers
 * aren't flooded. Conversations are marked distilled even when nothing
 * durable was found, so re-runs never re-bill the same history.
 */
async function runDistillation(store, config, { limit, redo = false } = {}) {
  const { distillConversationMemories } = await import('../src/memory-extract.js');
  let conversations = store.listDistillableConversations({ redo });
  if (limit) conversations = conversations.slice(0, limit);
  if (!conversations.length) {
    console.log(redo ? 'No imported conversations to distill.' : 'Nothing to distill: every imported conversation has already been swept (use --redo to sweep again).');
    return;
  }
  console.log(`Distilling durable memories from ${conversations.length} imported conversation${conversations.length === 1 ? '' : 's'} using ${config.defaults.provider}/${config.defaults.model || 'provider default'}.`);
  console.log('This makes one model call per conversation, and a second when a new fact may replace a note already held.');
  let added = 0;
  let done = 0;
  for (const conversation of conversations) {
    const label = conversation.title?.slice(0, 60) || conversation.id;
    let facts;
    try {
      facts = await distillConversationMemories({
        store,
        config,
        conversation,
        messages: store.listMessages(conversation.id),
      });
    } catch (err) {
      console.error(`  ✗ ${label} — ${err.message}`);
      console.error(`Stopped after ${done} of ${conversations.length}; already-swept conversations stay marked. Fix the provider and re-run.`);
      process.exitCode = 1;
      return;
    }
    store.markConversationDistilled(conversation.id);
    done++;
    added += facts.length;
    console.log(`  ✓ [${done}/${conversations.length}] ${label} — ${facts.length ? `${facts.length} new memor${facts.length === 1 ? 'y' : 'ies'}` : 'nothing durable'}`);
  }
  console.log(`Done: ${added} new memor${added === 1 ? 'y' : 'ies'} distilled from ${done} conversation${done === 1 ? '' : 's'}. Review them in the Memory view.`);
}

/**
 * The harness lives in src/eval/ so it can be tested without spawning a
 * process; this only maps its usage errors onto the CLI's own, so a mistyped
 * flag gets the same "Run sovereign help" hint as every other command.
 */
async function evalCommand(argv) {
  const { runEvalCli, EvalUsageError } = await import('../src/eval/cli.js');
  try {
    await runEvalCli(rootDir, argv, { unlock: unlockWorkspace });
  } catch (err) {
    if (err instanceof EvalUsageError) throw new CliError(err.message);
    throw err;
  }
}

async function searchCommand(argv) {
  const { searchConversations, MAX_RESULT_LIMIT, MAX_QUERY_CHARS } = await import('../src/conversation-search.js');
  const usage = 'Usage: sovereign search <query> [--limit N] [--json]';
  const flags = { _: [], json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') flags.json = true;
    else if (arg === '--limit') {
      const value = argv[++i];
      if (!/^\d+$/.test(value ?? '') || Number(value) < 1 || Number(value) > MAX_RESULT_LIMIT) {
        throw new CliError(`--limit requires an integer from 1 to ${MAX_RESULT_LIMIT}`);
      }
      flags.limit = Number(value);
    } else if (arg.startsWith('--')) throw new CliError(`Unknown search option: ${arg}`);
    else flags._.push(arg);
  }
  const query = flags._.join(' ').trim();
  if (!query) throw new CliError(usage);
  if (query.length > MAX_QUERY_CHARS) throw new CliError(`The query is too long: at most ${MAX_QUERY_CHARS} characters`);

  // Its own connection and its own index, built for this one run: nothing is
  // kept between invocations, so on a very large history each search waits
  // for the build (the running server keeps its index; this command cannot
  // borrow it).
  const { openDb } = await import('../src/db.js');
  const store = openDb(dataDir, { vault: await unlockWorkspace() });
  try {
    const result = searchConversations({ store, query, limit: flags.limit });
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else printConversationSearch(result);
  } finally {
    store.close();
  }
}

// Titles and excerpts are text from past chats and imports, so they go
// through oneLine: a stored escape sequence must not repaint the terminal.
function printConversationSearch({ query, terms, searched, truncated, results }) {
  if (!terms.length) {
    console.log('Nothing to search for: use at least one word of three letters or more.');
    return;
  }
  const bound = truncated ? ` Only the ${searched} most recent messages were searched; older history was not.` : '';
  if (!results.length) {
    console.log(`No conversation matches "${oneLine(query)}" (${searched} message${searched === 1 ? '' : 's'} searched).${bound}`);
    return;
  }
  console.log(`${results.length} conversation${results.length === 1 ? '' : 's'} match${results.length === 1 ? 'es' : ''} "${oneLine(query)}" (${searched} message${searched === 1 ? '' : 's'} searched).${bound}`);
  for (const group of results) {
    const origin = group.sourcePlatform ? `  ·  imported from ${oneLine(group.sourcePlatform)}` : '';
    console.log(`\n${oneLine(group.title) || 'Untitled conversation'}  ·  ${String(group.updatedAt ?? '').slice(0, 10)}${origin}`);
    if (!group.hits.length) console.log('  (the title matches; no message does)');
    for (const hit of group.hits) {
      console.log(`  ${oneLine(hit.role)} (${String(hit.createdAt ?? '').slice(0, 10)}): ${oneLine(hit.focus)}`);
    }
  }
}

async function importEmailCommand(argv) {
  const flags = { _: [], dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') flags.dryRun = true;
    else if (arg === '--limit') {
      const value = argv[++i];
      if (!/^\d+$/.test(value ?? '') || Number(value) < 1) throw new CliError('--limit requires a positive integer');
      flags.limit = Number(value);
    } else if (arg.startsWith('--')) throw new CliError(`Unknown import-email option: ${arg}`);
    else flags._.push(arg);
  }
  if (flags._.length !== 1) throw new CliError('Usage: sovereign import-email <file.mbox> [--limit N] [--dry-run]');
  const file = flags._[0];
  if (!fs.existsSync(file)) throw new CliError(`File not found: ${file}`);

  const { createApp } = await import('../src/server.js');
  const { importEmailExport } = await import('../src/life/email-scan.js');
  const { store } = createApp(rootDir, { vault: await unlockWorkspace() });
  try {
    console.log(`Scanning ${file} for life records — pattern matching only, on this machine; email bodies are not stored.`);
    if (flags.dryRun) console.log('Dry run: nothing will be written.');
    const totals = await importEmailExport(store, fs.createReadStream(file), {
      limit: flags.limit,
      dryRun: flags.dryRun,
      onProgress: (progress) => console.log(`  …${progress.scanned} messages scanned, ${progress.added} records so far`),
    });
    const kinds = Object.entries(totals.byKind).map(([kind, count]) => `${count} ${kind}${count === 1 ? '' : 's'}`).join(', ') || 'none';
    console.log(`Scanned ${totals.scanned} messages: ${kinds}${flags.dryRun ? ' (dry run — not stored)' : ''}.`);
    if (totals.skipped) console.log(`Skipped ${totals.skipped} record${totals.skipped === 1 ? '' : 's'} already imported.`);
    if (!flags.dryRun && totals.added) {
      console.log('Review them in the Mind view: subscription audit and renewals radar are live. Heuristics can be wrong — every record shows its evidence.');
    }
  } finally {
    store.close();
  }
}

/**
 * The opened vault of this home's workspace, or null when it is not encrypted
 * at rest (ADR-32). Every command that opens the workspace calls this first,
 * so a wrong or missing passphrase stops it before anything is read or
 * written: one line, exit code 1.
 *
 * The passphrase comes from SOVEREIGN_PASSPHRASE when it is set, else from a
 * hidden prompt when there is a terminal (three attempts), else the command
 * is refused with how to supply it. The variable is removed from this
 * process's environment once read, so the programs it starts do not inherit
 * it. LIMIT: an environment variable is still visible, while the process
 * runs, to anything running as the same user and to the administrator.
 */
async function unlockWorkspace(options = {}) {
  const { readVaultRow } = await import('../src/db.js');
  const row = readVaultRow(dataDir);
  return row ? (await unlockRow(row, options)).vault : null;
}

async function unlockRow(row, { canPrompt = true, lockedMessage } = {}) {
  const { openVault, PASSPHRASE_ENV, VaultLockedError, VaultPassphraseError } = await import('../src/vault.js');
  const fromEnv = process.env[PASSPHRASE_ENV];
  if (fromEnv) {
    delete process.env[PASSPHRASE_ENV];
    return { vault: openVault(row, fromEnv), passphrase: fromEnv };
  }
  if (!canPrompt || !process.stdin.isTTY) {
    throw new VaultLockedError(
      lockedMessage ??
        `This workspace is encrypted at rest and there is no terminal to ask for its passphrase at. Set ${PASSPHRASE_ENV} in the environment of this command.`
    );
  }
  for (let attempt = 1; ; attempt++) {
    const passphrase = await promptHidden('Workspace passphrase: ');
    try {
      return { vault: openVault(row, passphrase), passphrase };
    } catch (err) {
      if (!(err instanceof VaultPassphraseError) || attempt === 3) throw err;
      console.error('Wrong passphrase. Try again.');
    }
  }
}

/** A passphrase to put a vault under: from `envName` when set, else typed twice at a terminal. */
async function newVaultPassphrase(envName) {
  const { MIN_VAULT_PASSPHRASE } = await import('../src/vault.js');
  const tooShort = `must be at least ${MIN_VAULT_PASSPHRASE} characters: a short one can be guessed by anyone who holds a copy of the database`;
  const fromEnv = process.env[envName];
  if (fromEnv) {
    delete process.env[envName];
    if (fromEnv.length < MIN_VAULT_PASSPHRASE) throw new Error(`${envName} ${tooShort}`);
    return fromEnv;
  }
  if (!process.stdin.isTTY) throw new Error(`There is no terminal to ask for a new passphrase at. Set ${envName} in the environment of this command.`);
  const passphrase = await promptHidden(`New passphrase (min ${MIN_VAULT_PASSPHRASE} chars): `);
  if (passphrase.length < MIN_VAULT_PASSPHRASE) throw new Error(`The passphrase ${tooShort}. Nothing was changed.`);
  if ((await promptHidden('Type it again: ')) !== passphrase) throw new Error('The two passphrases did not match. Nothing was changed.');
  return passphrase;
}

/**
 * "sovereign vault": encryption at rest from the terminal (ADR-32). There is
 * no web route for any of this, on purpose: a passphrase is typed here or
 * set in the environment, never sent over HTTP.
 */
async function vaultCommand(argv) {
  const [action = 'status', ...rest] = argv;
  const actions = { status: vaultStatusCommand, on: vaultOn, seal: vaultSeal, off: vaultOff, passphrase: vaultPassphrase };
  if (!Object.hasOwn(actions, action)) {
    throw new CliError(`Unknown vault action: ${action} (expected status, on, seal, off, or passphrase)`);
  }
  if (rest.length) throw new CliError(`vault ${action} does not accept arguments: ${rest.join(' ')}`);
  await actions[action]();
}

async function vaultStatusCommand() {
  const { vaultStatus } = await import('../src/vault-admin.js');
  const status = vaultStatus(dataDir);
  if (!status.on) {
    console.log('Encryption at rest: off');
    console.log('  A copy of the data folder (a backup, a synced folder, a discarded disk) can be read by whoever holds it.');
    console.log('  "sovereign vault on" seals what you wrote, inside the database, under a passphrase only you hold.');
    return;
  }
  console.log('Encryption at rest: on');
  console.log(`  Cipher      ${oneLine(status.cipher)}, one random key for the workspace, a new IV for every value`);
  console.log(`  Key         wrapped under your passphrase with ${oneLine(status.kdf.name)} (N=${status.kdf.N}, r=${status.kdf.r}, p=${status.kdf.p})`);
  console.log(`  Turned on   ${oneLine(status.since)}`);
  console.log(`  Passphrase  ${status.rewrappedAt ? `last changed ${oneLine(status.rewrappedAt)}` : 'not changed since'}`);
  console.log(`  Sealed      ${status.sealed} protected value${status.sealed === 1 ? '' : 's'}`);
  console.log(`  Not sealed  ${status.unsealed}`);
  if (status.unsealed) {
    console.log(
      `  ! ${status.unsealed} protected value${status.unsealed === 1 ? ' is' : 's are'} stored unsealed: a "vault on" was interrupted, or a version from before the vault wrote ${status.unsealed === 1 ? 'it' : 'them'}. Run "sovereign vault seal".`
    );
  }
  console.log('  Not covered: the config file (API keys, mask terms), the activity ledger and its signing key, and the shape of your data. See "Encryption at rest" in docs/OPERATIONS.md.');
}

async function vaultOn() {
  const { openDb, readVaultRow } = await import('../src/db.js');
  const { createVault, PASSPHRASE_ENV, VAULT_CIPHER, VAULT_LIMITS } = await import('../src/vault.js');
  const { turnVaultOn } = await import('../src/vault-admin.js');
  const config = loadConfig(rootDir);
  await refuseWhileServerAnswers(config, 'a process that is still running would keep writing unsealed rows');
  const existing = readVaultRow(dataDir);
  if (existing) {
    console.log(`Encryption at rest is already on (since ${oneLine(existing.created_at)}). Nothing was changed.`);
    return;
  }
  const passphrase = await newVaultPassphrase(PASSPHRASE_ENV);
  const created = createVault(passphrase);
  const store = openDb(dataDir);
  store.ledgerEnabled = config.ledger.enabled;
  try {
    const { sealed, cleared } = turnVaultOn(store, created);
    console.log(`Encryption at rest is on: ${sealed} value${sealed === 1 ? '' : 's'} sealed with ${VAULT_CIPHER}, under a key that only your passphrase unwraps.`);
    reportOldPages(cleared);
    console.log('');
    for (const limit of VAULT_LIMITS) console.log(`  - ${limit}`);
    console.log('');
    console.log(`From now on every command that opens this workspace needs the passphrase: it is asked for at a terminal, or read from ${PASSPHRASE_ENV} (a service, Docker, an MCP client).`);
  } finally {
    store.close();
  }
}

async function vaultSeal() {
  const { openDb, readVaultRow } = await import('../src/db.js');
  const { sealRemaining } = await import('../src/vault-admin.js');
  const row = readVaultRow(dataDir);
  if (!row) throw new Error('Encryption at rest is off, so there is nothing to seal. "sovereign vault on" turns it on.');
  const { vault } = await unlockRow(row);
  const store = openDb(dataDir, { vault });
  try {
    const { sealed, cleared } = sealRemaining(store);
    console.log(sealed ? `Sealed ${sealed} value${sealed === 1 ? '' : 's'} that ${sealed === 1 ? 'was' : 'were'} stored unsealed.` : 'Nothing was stored unsealed.');
    reportOldPages(cleared);
  } finally {
    store.close();
  }
}

async function vaultOff() {
  const { openDb, readVaultRow } = await import('../src/db.js');
  const { turnVaultOff } = await import('../src/vault-admin.js');
  const config = loadConfig(rootDir);
  // More than tidiness: a process left running would go on sealing new rows
  // under a key that, once the vault is off, exists nowhere else.
  await refuseWhileServerAnswers(config, 'a process that is still running would keep sealing new rows under a key that no longer exists');
  const row = readVaultRow(dataDir);
  if (!row) {
    console.log('Encryption at rest is already off. Nothing was changed.');
    return;
  }
  const { vault } = await unlockRow(row);
  const store = openDb(dataDir, { vault });
  store.ledgerEnabled = config.ledger.enabled;
  try {
    const { opened, cleared } = turnVaultOff(store);
    console.log(`Encryption at rest is off: ${opened} value${opened === 1 ? '' : 's'} decrypted in place and the vault removed.`);
    reportOldPages(cleared);
    console.log('A copy of the data folder can now be read by whoever holds it. Operating-system disk encryption is the protection that remains.');
  } finally {
    store.close();
  }
}

async function vaultPassphrase() {
  const { openDb, readVaultRow } = await import('../src/db.js');
  const { rewrap } = await import('../src/vault.js');
  const { storeRewrappedVault } = await import('../src/vault-admin.js');
  const config = loadConfig(rootDir);
  const row = readVaultRow(dataDir);
  if (!row) throw new Error('Encryption at rest is off, so there is no passphrase to change. "sovereign vault on" turns it on.');
  const { vault, passphrase } = await unlockRow(row);
  const next = await newVaultPassphrase('SOVEREIGN_NEW_PASSPHRASE');
  const store = openDb(dataDir, { vault });
  store.ledgerEnabled = config.ledger.enabled;
  try {
    const { cleared } = storeRewrappedVault(store, rewrap(row, passphrase, next));
    console.log('The passphrase was changed. The data was not rewritten: the same key is now wrapped under the new passphrase.');
    reportOldPages(cleared);
    console.log(
      'The old passphrase still opens any copy of the database made before now, and the key inside such a copy is the key in use today. ' +
        'If the old passphrase may be known to someone else, run "sovereign vault off" and then "sovereign vault on": that makes a new key.'
    );
  } finally {
    store.close();
  }
}

function reportOldPages(cleared) {
  if (cleared) return;
  console.log(
    'The change is saved, but the old pages inside the database file could not be cleared because another program has the database open. ' +
      'Stop it and run "sovereign vault seal".'
  );
}

/**
 * "vault on" and "vault off" must not run beside a server for this home. The
 * check asks the configured host and port for /api/status and recognises this
 * program's answer (or its refusal). LIMIT: it finds a server only where the
 * config says one listens; a server started with another --port, or an MCP
 * bridge, is not seen here. Those are stopped by the store itself, which
 * refuses to go on once the vault has changed under it (see
 * assertVaultUnchanged in src/db.js).
 */
async function refuseWhileServerAnswers(config, why) {
  const host = ['0.0.0.0', '::', ''].includes(String(config.host ?? '')) ? '127.0.0.1' : String(config.host);
  const url = `http://${urlHost(host)}:${config.port}`;
  let ours = false;
  try {
    const response = await fetch(`${url}/api/status`, { signal: AbortSignal.timeout(1500), redirect: 'manual' });
    const body = await response.json().catch(() => null);
    ours =
      body !== null && typeof body === 'object' &&
      (response.ok ? 'version' in body && 'counts' in body : [401, 403].includes(response.status) && typeof body.error === 'string');
  } catch {
    // Nothing listening there, or nothing that answers in time.
  }
  if (ours) throw new Error(`A SovereignAI server is answering at ${url}. Stop it first: ${why}. Nothing was changed.`);
}

async function exportPassphrase({ confirm }) {
  const fromEnv = process.env.SOVEREIGN_EXPORT_PASSPHRASE;
  if (fromEnv !== undefined) {
    if (fromEnv.length < 12) throw new CliError('SOVEREIGN_EXPORT_PASSPHRASE must be at least 12 characters');
    return fromEnv;
  }
  if (!process.stdin.isTTY) {
    throw new CliError('No terminal available to prompt for a passphrase; set SOVEREIGN_EXPORT_PASSPHRASE');
  }
  const passphrase = await promptHidden('Passphrase (min 12 chars): ');
  if (passphrase.length < 12) throw new CliError('Passphrase must be at least 12 characters');
  if (confirm) {
    const again = await promptHidden('Confirm passphrase: ');
    if (again !== passphrase) throw new CliError('Passphrases did not match');
  }
  return passphrase;
}

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(question);
    stdin.resume();
    stdin.setRawMode(true);
    let value = '';
    const onData = (chunk) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\r' || char === '\n') {
          cleanup();
          process.stderr.write('\n');
          return resolve(value);
        }
        if (char === '\u0003') {
          cleanup();
          process.stderr.write('\n');
          return reject(new CliError('Cancelled'));
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
    };
    stdin.on('data', onData);
  });
}

async function importChatCommand(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--from') flags.from = argv[++i];
    else if (arg === '--persona') flags.persona = argv[++i];
    else if (arg === '--distill') flags.distill = true;
    else if (arg.startsWith('--')) throw new CliError(`Unknown option ${arg}\nRun "sovereign help" for usage.`);
    else flags._.push(arg);
  }
  if (flags._.length !== 1) {
    throw new CliError('Usage: sovereign import-chat <file> [--from chatgpt|claude|gemini|generic] [--persona id] [--distill]');
  }
  const file = flags._[0];
  if (!fs.existsSync(file)) throw new CliError(`File not found: ${file}`);

  const { createApp } = await import('../src/server.js');
  const { importChatExport, supportedPlatforms } = await import('../src/chat-import/index.js');
  if (flags.from && !supportedPlatforms().includes(flags.from)) {
    throw new CliError(`Unknown --from "${flags.from}". Supported: ${supportedPlatforms().join(', ')}`);
  }
  const { store, config } = createApp(rootDir, { vault: await unlockWorkspace() });
  try {
    if (flags.persona && !store.getPersona(flags.persona)) {
      throw new CliError(`No persona with id "${flags.persona}". See the Personas list in settings, or omit --persona.`);
    }
    const buffer = fs.readFileSync(file);
    const result = importChatExport(store, buffer, { platform: flags.from, personaId: flags.persona ?? null });
    console.log(`Detected platform: ${result.platform}`);
    console.log(
      `Imported ${result.imported} conversation${result.imported === 1 ? '' : 's'}, skipped ${result.skipped} already imported (of ${result.totalParsed} parsed).`
    );
    for (const warning of result.warnings) console.log(`  ! ${warning}`);
    if (flags.distill) {
      if (result.imported === 0) console.log('Nothing new to distill.');
      else {
        console.log('');
        await runDistillation(store, config, {});
      }
    }
  } finally {
    store.close();
  }
}

async function doctor({ network }) {
  const result = { failures: 0, warnings: 0, actions: [] };
  // Levels: ok / skip say nothing further; warn / fail count toward the Result
  // line and exit code; info is a detection ("X is running but not enabled") —
  // it suggests a next step without ever changing the verdict.
  const report = (level, label, detail, action) => {
    console.log(`  [${level}] ${label}${detail ? ` — ${oneLine(detail)}` : ''}`);
    if (level === 'fail') result.failures++;
    if (level === 'warn') result.warnings++;
    if ((level === 'fail' || level === 'warn' || level === 'info') && action && !result.actions.includes(action)) result.actions.push(action);
  };

  console.log(`SovereignAI doctor v${VERSION}\n`);
  console.log(`  Home     ${rootDir}`);
  console.log(`  Config   ${configPath(rootDir)}`);
  console.log(`  Database ${path.join(rootDir, 'data', 'sovereign.db')}\n`);

  const [major, minor] = process.versions.node.split('.').map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 5);
  report(nodeOk ? 'ok' : 'fail', 'Runtime', `Node ${process.versions.node}`, 'Install Node.js 22.5 or newer.');
  inspectHome(rootDir, report);

  let config;
  const file = configPath(rootDir);
  if (!fs.existsSync(file)) {
    report('warn', 'Config', 'not created; defaults and environment overrides are active', 'Run "sovereign init" or "sovereign start" and finish the setup wizard.');
  }
  try {
    config = loadConfig(rootDir);
    if (fs.existsSync(file)) report('ok', 'Config', 'valid JSON');
  } catch {
    report('fail', 'Config', 'cannot be parsed', `Fix or replace ${file}; doctor intentionally did not print its contents.`);
    finishDoctor(result);
    return;
  }

  if (config.setupComplete) report('ok', 'Setup', `complete for "${oneLine(config.name)}"`);
  else report('warn', 'Setup', 'first-run setup is not complete', 'Run "sovereign start", open the printed URL, and finish the setup wizard.');

  const configuredHost = String(config.host ?? '127.0.0.1');
  if (config.authToken) report('ok', 'Access token', 'configured (secret not shown)');
  else if (isLoopbackHost(configuredHost)) report('ok', 'Access', `local-only on ${configuredHost}`);
  else report('warn', 'Access token', `not configured for host ${oneLine(configuredHost)}`, 'Use "sovereign start --lan" to generate a remote-access token safely.');

  await inspectDatabase(path.join(dataDir, 'sovereign.db'), report);
  await inspectProviders(config, { network, report });
  finishDoctor(result);
}

function inspectHome(home, report) {
  let target = home;
  while (!fs.existsSync(target)) {
    const parent = path.dirname(target);
    if (parent === target) break;
    target = parent;
  }
  try {
    fs.accessSync(target, fs.constants.R_OK | fs.constants.W_OK);
    report('ok', 'Home directory', fs.existsSync(home) ? 'readable and writable' : `will be created under ${target}`);
  } catch {
    report('fail', 'Home directory', `not writable: ${target}`, 'Choose a writable SOVEREIGN_HOME directory.');
  }
}

async function inspectDatabase(file, report) {
  if (!fs.existsSync(file)) {
    report('warn', 'Database', 'not created yet', 'Run "sovereign start" once to initialize local data.');
    return;
  }

  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    const quickCheck = Object.values(db.prepare('PRAGMA quick_check').get() ?? {})[0];
    if (quickCheck !== 'ok') throw new Error('SQLite quick_check did not return ok');
    const tables = ['personas', 'conversations', 'messages', 'memories', 'documents', 'chunks'];
    const counts = [];
    for (const table of tables) {
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
      if (exists) counts.push(`${table}=${db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n}`);
    }
    const size = formatBytes(fs.statSync(file).size);
    report('ok', 'Database', `healthy, ${size}${counts.length ? `; ${counts.join(', ')}` : ''}`);
  } catch {
    report('fail', 'Database', 'could not be opened or failed its integrity check', 'Restore a known-good export or back up the data directory before repairing the database.');
    return;
  } finally {
    db?.close();
  }
  await inspectVault(report);
}

/**
 * One line on encryption at rest (ADR-32). The doctor reads no protected
 * value, so it never asks for the passphrase; when SOVEREIGN_PASSPHRASE is
 * set it checks that it opens the workspace, which is the question a service
 * or a container that will not start needs answered.
 */
async function inspectVault(report) {
  const { vaultStatus } = await import('../src/vault-admin.js');
  const { readVaultRow } = await import('../src/db.js');
  const { openVault, PASSPHRASE_ENV } = await import('../src/vault.js');
  let status;
  try {
    status = vaultStatus(dataDir);
  } catch {
    report('warn', 'Encryption at rest', 'could not be read', 'Run "sovereign vault status".');
    return;
  }
  if (!status.on) {
    report('skip', 'Encryption at rest', 'off; a copy of the data folder is readable by whoever holds it ("sovereign vault on" seals it under a passphrase)');
    return;
  }
  const how = `on (${status.cipher}, key wrapped with ${status.kdf.name} N=${status.kdf.N} r=${status.kdf.r} p=${status.kdf.p})`;
  if (process.env[PASSPHRASE_ENV]) {
    try {
      openVault(readVaultRow(dataDir), process.env[PASSPHRASE_ENV]);
    } catch {
      report('fail', 'Encryption at rest', `${how}, but ${PASSPHRASE_ENV} is set and does not open it`, `Correct ${PASSPHRASE_ENV}, or unset it to be asked for the passphrase at a terminal.`);
      return;
    }
  }
  if (status.unsealed) {
    report('warn', 'Encryption at rest', `${how}, but ${status.unsealed} protected value(s) are stored unsealed`, 'Run "sovereign vault seal".');
    return;
  }
  report(
    'ok',
    'Encryption at rest',
    `${how}; ${process.env[PASSPHRASE_ENV] ? `${PASSPHRASE_ENV} is set and opens it` : `${PASSPHRASE_ENV} is not set, so commands ask for the passphrase at a terminal`}`
  );
}

async function inspectProviders(config, { network, report }) {
  const { providers } = await import('../src/providers/index.js');
  const defaultProvider = config.defaults?.provider;
  const defaultModel = config.defaults?.model;
  const embeddingProvider = config.embeddings?.provider;
  const embeddingModel = config.embeddings?.model;

  if (!providers[defaultProvider]) {
    report('fail', 'Default provider', `unknown provider "${oneLine(defaultProvider ?? '')}"`, 'Choose a supported default provider in Settings.');
  } else if (!defaultModel && defaultProvider !== 'anthropic') {
    report('fail', 'Default model', 'none selected', 'Choose a default model in Settings.');
  } else {
    report('ok', 'Default model', defaultModel ? `${defaultProvider}/${oneLine(defaultModel)}` : `${defaultProvider}/provider default`);
    await reportModelFit(config, { defaultProvider, defaultModel, report });
  }
  reportContextWindow(config, { defaultProvider, report });

  const checks = Object.values(providers).map(async (provider) => {
    const cfg = config.providers?.[provider.id] ?? {};
    const isDefault = provider.id === defaultProvider;
    const hints = providerHints(provider.id, { defaultModel, embeddingModel });
    if (!cfg.enabled) {
      // FreeToken is off by default, so a running engine goes unnoticed unless
      // doctor looks. A detection is informational only: nothing about the
      // verdict changes, the user just learns there is a model to switch on.
      if (provider.id === 'freetoken' && !isDefault && network) {
        const running = await detectFreeToken(cfg.baseUrl || 'http://127.0.0.1:1919');
        if (running) {
          const served = running.model ? ` (${scrubSecrets(oneLine(String(running.model)), config)})` : '';
          report('info', provider.label, `running at ${safeEndpoint(running.url)}${served} but not enabled`, 'Enable FreeToken in Settings → Providers to chat with the model it is serving.');
          return;
        }
      }
      report(isDefault ? 'fail' : 'skip', provider.label, 'disabled', isDefault ? 'Enable the default provider or choose another one in Settings.' : undefined);
      return;
    }
    if (!provider.isConfigured(cfg)) {
      report(isDefault ? 'fail' : 'warn', provider.label, 'enabled but incomplete', provider.id === 'anthropic' ? 'Add the Anthropic API key in Settings or ANTHROPIC_API_KEY.' : 'Complete this provider configuration in Settings.');
      return;
    }
    if (!network) {
      report('skip', provider.label, `configured at ${safeEndpoint(cfg.baseUrl)}; live check skipped`);
      return;
    }

    try {
      const health = await provider.health(cfg);
      report('ok', provider.label, `${safeEndpoint(cfg.baseUrl)}; ${scrubSecrets(health.detail ?? 'reachable', config)}`);

      let models = [];
      try {
        models = await provider.listModels(cfg);
      } catch (err) {
        report('warn', `${provider.label} models`, scrubSecrets(err.message, config), 'The provider is reachable but its model-list endpoint failed; enter the model name manually if needed.');
        return;
      }
      const ids = new Set(models.map((model) => model.id));
      if (isDefault && defaultModel) {
        if (ids.has(defaultModel)) report('ok', 'Default model availability', `${oneLine(defaultModel)} is available`);
        else report('fail', 'Default model availability', `${oneLine(defaultModel)} was not returned by ${provider.label}`, hints.defaultModelMissing);
      }
      if (provider.id === embeddingProvider && embeddingModel) {
        if (ids.has(embeddingModel)) report('ok', 'Embedding model availability', `${oneLine(embeddingModel)} is available`);
        else report('warn', 'Embedding model availability', `${oneLine(embeddingModel)} was not returned by ${provider.label}; search will use keywords`, hints.embeddingModelMissing);
      }
    } catch (err) {
      report(isDefault ? 'fail' : 'warn', provider.label, scrubSecrets(err.message, config), hints.unreachable(err));
    }
  });

  await Promise.all(checks);
}

/**
 * Whether the default model fits this machine — the question the doctor was
 * missing between "a model is configured" and "the endpoint returns it".
 * Informational only: it never changes the verdict, because a tight fit is a
 * slow machine, not a broken install.
 *
 * Silent in three cases, each of them honest: a remote endpoint (the model
 * does not run here, so this machine's RAM is not the constraint), a model
 * that is not on the starter shelf (its parameter count is unknown, and
 * guessing from a name is how sizing advice becomes fiction), and a machine
 * whose memory could not be read.
 */
async function reportModelFit(config, { defaultProvider, defaultModel, report }) {
  if (!defaultModel) return;
  const { isLocalProviderEndpoint } = await import('../src/providers/index.js');
  if (!isLocalProviderEndpoint(defaultProvider, config.providers?.[defaultProvider] ?? {})) return;
  const { shelfFit } = await import('../src/model-shelf.js');
  const fit = shelfFit(defaultModel, { totalMemoryBytes: os.totalmem() });
  if (!fit) return;
  const detail = `~${fit.needGB} GB at Q4 against ~${fit.budgetGB} GB of usable RAM — ${fit.label}`;
  const roomier = fit.fit === 'fits' ? '' : `; comfortable from ~${fit.comfortableFromGB} GB`;
  report(
    'info',
    'Model fit',
    `${oneLine(fit.base)}: ${detail}${roomier}`,
    fit.fit === 'too-big'
      ? 'Pick a smaller model from the starter shelf in Model Studio, or add RAM — this one will swap or fail to load.'
      : fit.fit === 'tight'
        ? 'It should load, but expect little headroom for context. The starter shelf in Model Studio shows what fits comfortably.'
        : undefined
  );
}

/**
 * Says who chooses the context window when SovereignAI does not. Informational
 * only, never a warning: an engine default is not a fault, it is a fact worth
 * knowing before a long conversation loses its memory notes. Silent when a
 * window is configured, and when the default provider is not Ollama (the key
 * applies to nothing else).
 *
 * The numbers are Ollama's documentation as read on 2026-12-28
 * (docs.ollama.com/context-length; its FAQ page still gives a flat 4096), not
 * a measurement: what the engine on this machine actually loaded is the
 * CONTEXT column of "ollama ps". The line fits the 240 characters a doctor
 * detail is cut to.
 */
function reportContextWindow(config, { defaultProvider, report }) {
  if (defaultProvider !== 'ollama' || config.limits?.contextTokens !== 0) return;
  report(
    'info',
    'Context window',
    'chosen by Ollama (limits.contextTokens is 0). Its docs give the default as 4k tokens under 24 GiB of VRAM, 32k from 24 to 48 GiB, 256k above, unless OLLAMA_CONTEXT_LENGTH or the model sets one; "ollama ps" shows the one in use'
  );
}

/** Next-step wording per provider. Generic fallbacks apply to everything not listed. */
function providerHints(providerId, { defaultModel, embeddingModel }) {
  const hints = {
    defaultModelMissing: 'Choose an available model in Settings.',
    // Only Ollama serves embeddings; the others fall back to keyword search.
    embeddingModelMissing: 'Choose an available embedding model.',
    unreachable: () => 'Check the provider URL/key and network access.',
  };
  if (providerId === 'ollama') {
    hints.defaultModelMissing = `Run "ollama pull ${oneLine(defaultModel)}".`;
    hints.embeddingModelMissing = `Run "ollama pull ${oneLine(embeddingModel)}" for semantic search.`;
    hints.unreachable = () => 'Start Ollama ("ollama serve") and verify OLLAMA_BASE_URL, or use "sovereign doctor --no-network" for local-only checks.';
  } else if (providerId === 'freetoken') {
    hints.defaultModelMissing = 'FreeToken serves one model per process — set the default model to the id it reports (GET /v1/models or "ft ctl health").';
    hints.unreachable = (err) => {
      // The health error says which it is: not yet serving, broken, not FreeToken, or not there.
      const message = err?.message ?? '';
      if (/still loading|not serving right now \((rebuilding|stopping)\)/.test(message)) return 'Wait for FreeToken to finish (check "ft ctl health"), then run doctor again.';
      if (/engine error|not serving right now \(failed\)/.test(message)) return 'FreeToken reported a failure — check its log, then restart it ("ft serve --model <checkpoint>").';
      if (/unexpected shape|unknown status/.test(message)) return 'Something other than FreeToken answered at this URL — check the FreeToken Base URL in Settings.';
      return 'Start FreeToken ("ft serve --model <checkpoint>") so it listens on http://127.0.0.1:1919, or set its URL in Settings.';
    };
  }
  return hints;
}

/**
 * Is a FreeToken engine answering at this base URL? Returns { url, model } or
 * null. Any failure — refused, slow, wrong shape (some other server on the
 * port) — is null: the disabled line then reads exactly as it always did.
 */
/**
 * The doctor's view of a FreeToken engine nobody enabled. The detection
 * itself lives in src/providers/index.js so the first-run wizard and this
 * command cannot come to different conclusions about the same machine.
 */
async function detectFreeToken(baseUrl) {
  const { detectLocalFreeToken } = await import('../src/providers/index.js');
  return await detectLocalFreeToken({ baseUrl });
}

function finishDoctor(result) {
  console.log('');
  if (result.actions.length) {
    console.log('Next steps:');
    result.actions.forEach((action, index) => console.log(`  ${index + 1}. ${action}`));
    console.log('');
  }
  if (result.failures) {
    console.log(`Result: ${result.failures} failure(s), ${result.warnings} warning(s).`);
    process.exitCode = 1;
  } else if (result.warnings) {
    console.log(`Result: usable with ${result.warnings} warning(s).`);
  } else {
    console.log('Result: ready.');
  }
}

function parseStartFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '--lan') {
      setOnce(flags, 'lan', true);
      continue;
    }
    const match = arg.match(/^--(port|host)(?:=(.*))?$/);
    if (!match) {
      if (arg.startsWith('--')) throw new CliError(`Unknown start option: ${arg}`);
      throw new CliError(`Unexpected start argument: ${arg}`);
    }
    const key = match[1];
    let value = match[2];
    if (value === undefined) {
      value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new CliError(`--${key} requires a value`);
    }
    if (!value) throw new CliError(`--${key} requires a value`);
    setOnce(flags, key, key === 'port' ? parsePort(value) : parseHost(value));
  }
  if (flags.lan && flags.host) throw new CliError('--lan and --host cannot be used together; --lan binds 0.0.0.0');
  return flags;
}

function parseDoctorFlags(argv) {
  const flags = { network: true };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') flags.help = true;
    else if (arg === '--no-network') flags.network = false;
    else if (arg.startsWith('--')) throw new CliError(`Unknown doctor option: ${arg}`);
    else throw new CliError(`Unexpected doctor argument: ${arg}`);
  }
  return flags;
}

function parsePort(value) {
  if (!/^\d+$/.test(value)) throw new CliError(`Invalid port "${value}": expected an integer from 1 to 65535`);
  const port = Number(value);
  if (port < 1 || port > 65535) throw new CliError(`Invalid port "${value}": expected an integer from 1 to 65535`);
  return port;
}

function parseHost(value) {
  if (value !== value.trim()) throw new CliError('Invalid host: leading or trailing whitespace is not allowed');
  if (net.isIP(value)) return value;
  const hostname = value.endsWith('.') ? value.slice(0, -1) : value;
  const valid =
    hostname.length > 0 &&
    hostname.length <= 253 &&
    hostname.split('.').every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label));
  if (!valid) throw new CliError(`Invalid host "${value}": use an IP address or hostname (without http:// or a path)`);
  return value;
}

function setOnce(target, key, value) {
  if (Object.hasOwn(target, key)) throw new CliError(`Option --${key} may only be provided once`);
  target[key] = value;
}

function wantsHelp(argv) {
  return argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h');
}

function assertNoArgs(commandName, argv) {
  if (argv.length) throw new CliError(`${commandName} does not accept arguments: ${argv.join(' ')}`);
}

function singlePathArg(commandName, argv, { required }) {
  if (argv.some((arg) => arg.startsWith('--'))) throw new CliError(`${commandName} does not accept options`);
  if (argv.length > 1) throw new CliError(`Usage: sovereign ${commandName}${required ? ' <file>' : ' [file]'}`);
  if (required && argv.length === 0) throw new CliError(`Usage: sovereign ${commandName} <file>`);
  return argv[0];
}

function urlHost(host) {
  return net.isIP(host) === 6 ? `[${host}]` : host;
}

function isLoopbackHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function safeEndpoint(value) {
  if (!value) return '(no endpoint)';
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    return '(configured endpoint)';
  }
}

function scrubSecrets(value, config) {
  let text = oneLine(value ?? 'unreachable');
  const secrets = [
    config.authToken,
    ...Object.values(config.providers ?? {}).map((provider) => provider?.apiKey),
  ].filter((secret) => typeof secret === 'string' && secret.length > 0);
  for (const secret of secrets) text = text.split(secret).join('[redacted]');
  text = text.replace(/https?:\/\/[^\s,;]+/gi, (url) => safeEndpoint(url));
  return text
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/(https?:\/\/)[^/@\s]+@/gi, '$1')
    .slice(0, 240);
}

function oneLine(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 240);
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
