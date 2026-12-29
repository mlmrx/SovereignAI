import fs from 'node:fs';
import process from 'node:process';
import { loadSuite, starterSuite, SuiteError } from './suite.js';
import { EvalUsageError, MAX_RUNS, planEval, runEval } from './runner.js';
import { buildReport, formatReport } from './report.js';

export { EvalUsageError };

const USAGE =
  'Usage: sovereign eval <suite.json> [--models a,b,…] [--persona name] [--runs N] [--json] [--allow-remote]\n' +
  '       sovereign eval init [file]';
const DEFAULT_STARTER_FILE = 'sovereign-eval.json';

/**
 * `sovereign eval`: score models on the person's own questions against their
 * own workspace. The report goes to `io.out` (stdout); progress and notices go
 * to `io.err` (stderr), so `--json` output stays parseable when piped.
 *
 * Resolves when the run completed, whatever the pass rate. Throws
 * EvalUsageError for a mistake in the invocation, the suite or the setup, and
 * a plain Error when the engine failed.
 *
 * `io.unlock`, when given, is awaited just before the workspace is opened and
 * returns the opened vault of a workspace that is encrypted at rest (or null):
 * that is where the CLI asks for the passphrase, after the suite has parsed.
 */
export async function runEvalCli(rootDir, argv, io = {}) {
  const out = io.out ?? ((text) => process.stdout.write(`${text}\n`));
  const err = io.err ?? ((text) => process.stderr.write(`${text}\n`));

  if (argv[0] === 'init') return writeStarterSuite(argv.slice(1), out);
  const flags = parseFlags(argv);

  // The suite is read before the workspace is opened: a typo in the file
  // should not be the thing that creates a database in a fresh home.
  let suite;
  try {
    suite = loadSuite(flags.file);
  } catch (error) {
    if (error instanceof SuiteError) throw new EvalUsageError(error.message);
    throw error;
  }

  const { createApp } = await import('../server.js');
  const vault = io.unlock ? await io.unlock() : undefined;
  const { store, config } = createApp(rootDir, { ...(io.env ? { env: io.env } : {}), ...(vault ? { vault } : {}) });
  try {
    const plan = planEval({ store, config, suite, models: flags.models, personaName: flags.persona, runs: flags.runs });

    if (plan.leaving.length) {
      const leaving = plan.leaving.map(describeLeaving).join(' and ');
      if (!flags.allowRemote) {
        // In the web UI a send to a remote provider shows exactly what leaves
        // and waits for approval. An eval is many sends with no dialog, so the
        // approval has to be given once, up front, on the command line.
        throw new EvalUsageError(
          `Refusing to run: this eval would send ${leaving}, which is not on this machine. ` +
            'The questions go with the memory and document excerpts a chat would attach, and no per-send approval is shown. ' +
            'Add --allow-remote to send them anyway, or switch the default provider to a local one.'
        );
      }
      err(`Leaving this machine (--allow-remote): ${leaving}.`);
    }

    err(
      `Evaluating ${plan.models.length} model${plan.models.length === 1 ? '' : 's'} on "${suite.name}": ` +
        `${suite.cases.length} case${suite.cases.length === 1 ? '' : 's'} × ${plan.runs} run${plan.runs === 1 ? '' : 's'}, ` +
        `${plan.chatRequests} request${plan.chatRequests === 1 ? '' : 's'} to ${plan.provider.id}. Nothing is written to the workspace.`
    );
    const results = await runEval({
      store,
      config,
      suite,
      plan,
      onProgress: ({ model, caseId, caseIndex, caseCount, run, runs, passed }) =>
        err(`  ${model} [${caseIndex + 1}/${caseCount}] ${caseId}${runs > 1 ? ` (run ${run}/${runs})` : ''}: ${passed ? 'pass' : 'fail'}`),
    });
    const report = buildReport({ suite, plan, results });
    out(flags.json ? JSON.stringify(report, null, 2) : formatReport(report));
  } finally {
    store.close();
  }
}

function describeLeaving({ what, requests, host }) {
  return what === 'chat'
    ? `${requests} chat request${requests === 1 ? '' : 's'} to ${host}`
    : `up to ${requests} question${requests === 1 ? '' : 's'} for retrieval embeddings to ${host}`;
}

function parseFlags(argv) {
  const flags = { json: false, allowRemote: false, runs: 1 };
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') flags.json = true;
    else if (arg === '--allow-remote') flags.allowRemote = true;
    else if (arg === '--models' || arg === '--persona' || arg === '--runs') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new EvalUsageError(`${arg} requires a value\n${USAGE}`);
      if (arg === '--models') flags.models = parseModels(value);
      else if (arg === '--persona') flags.persona = value.trim();
      else flags.runs = parseRuns(value);
    } else if (arg.startsWith('--')) throw new EvalUsageError(`Unknown eval option: ${arg}\n${USAGE}`);
    else files.push(arg);
  }
  if (files.length !== 1) throw new EvalUsageError(USAGE);
  if (flags.persona === '') throw new EvalUsageError('--persona requires a persona name or id');
  flags.file = files[0];
  return flags;
}

function parseModels(value) {
  const models = [...new Set(value.split(',').map((model) => model.trim()).filter(Boolean))];
  if (!models.length) throw new EvalUsageError('--models requires at least one model name, separated by commas');
  const bad = models.find((model) => model.length > 500 || /[\u0000-\u001f\u007f]/.test(model));
  if (bad !== undefined) throw new EvalUsageError('--models: each model name must be a single line of at most 500 characters');
  return models;
}

function parseRuns(value) {
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > MAX_RUNS) {
    throw new EvalUsageError(`--runs requires a whole number from 1 to ${MAX_RUNS}`);
  }
  return Number(value);
}

function writeStarterSuite(argv, out) {
  if (argv.some((arg) => arg.startsWith('--')) || argv.length > 1) throw new EvalUsageError('Usage: sovereign eval init [file]');
  const file = argv[0] ?? DEFAULT_STARTER_FILE;
  try {
    // 'wx': a suite is hand-written work; never overwrite one.
    fs.writeFileSync(file, `${JSON.stringify(starterSuite(), null, 2)}\n`, { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') throw new EvalUsageError(`${file} already exists and was left untouched. Choose another file name.`);
    throw error;
  }
  out(`Wrote a starter suite to ${file}`);
  out('Its cases are invented examples. Replace them with questions about your own memory and documents, then run:');
  out(`  sovereign eval ${file}`);
}
