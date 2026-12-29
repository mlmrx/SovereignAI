import { median, signTestPValue, wilsonInterval } from './stats.js';

const ANSWER_EXCERPT_CHARS = 160;
// Below this many cases the report always says how little a suite this size
// can establish, whatever the p-value came out as.
const SMALL_SUITE_CASES = 30;
const SIGNIFICANCE = 0.05;

/**
 * Turn raw run results into the report: the same object `--json` prints and
 * `formatReport` renders, so the two can never disagree.
 *
 * A case counts as passed for a model when it passed in a strict majority of
 * runs (1 of 2 is not a majority). Cases with mixed results are listed as
 * flaky whichever way the majority went.
 */
export function buildReport({ suite, plan, results }) {
  const models = results.map((result) => summarizeModel(result, plan.runs));
  const comparisons = [];
  for (let a = 0; a < models.length; a++) {
    for (let b = a + 1; b < models.length; b++) comparisons.push(compare(models[a], models[b], suite.cases.length));
  }
  const notes = [...plan.notes];
  if (comparisons.length > 1) {
    // Each pair is tested at 0.05 on its own. Nothing is corrected, so say so.
    notes.push(
      `${comparisons.length} pairs of models were compared and the p-values are not corrected for that; ` +
        'the more pairs, the more likely one of them looks better by chance.'
    );
  }
  return {
    suite: { name: suite.name, cases: suite.cases.length },
    persona: { id: plan.persona.id, name: plan.persona.name },
    provider: { id: plan.provider.id, host: plan.host, local: plan.local },
    runs: plan.runs,
    settings: { temperature: plan.temperature, seed: plan.seed },
    notes,
    models,
    comparisons,
  };
}

function summarizeModel({ model, cases }, runsPerCase) {
  const summarized = cases.map((testCase) => {
    const passes = testCase.runs.filter((run) => run.passed).length;
    return {
      id: testCase.id,
      context: testCase.context,
      placed: testCase.placed,
      passed: passes * 2 > runsPerCase,
      passes,
      flaky: passes > 0 && passes < runsPerCase,
      runs: testCase.runs.map((run) => ({
        passed: run.passed,
        failed: run.failed,
        answer: run.answer,
        firstTokenMs: roundTo(run.firstTokenMs, 1),
        totalMs: roundTo(run.totalMs, 1),
        outputTokens: run.outputTokens,
        tokensPerSecond: roundTo(run.tokensPerSecond, 1),
        stopReason: run.stopReason,
      })),
    };
  });
  const passed = summarized.filter((testCase) => testCase.passed).length;
  const total = summarized.length;
  const interval = wilsonInterval(passed, total);
  const everyRun = summarized.flatMap((testCase) => testCase.runs);
  return {
    model,
    passed,
    total,
    passRate: roundTo(passed / total, 4),
    interval: { method: 'wilson', level: 0.95, low: roundTo(interval.low, 4), high: roundTo(interval.high, 4) },
    medianFirstTokenMs: roundTo(median(everyRun.map((run) => run.firstTokenMs)), 1),
    medianTokensPerSecond: roundTo(median(everyRun.map((run) => run.tokensPerSecond)), 1),
    failed: summarized
      .filter((testCase) => !testCase.passed)
      .map((testCase) => {
        // Show a run that actually failed; in a flaky case the first run may have passed.
        const failing = testCase.runs.find((run) => !run.passed);
        return {
          id: testCase.id,
          failed: failing.failed,
          answerStart: excerpt(failing.answer),
        };
      }),
    flaky: summarized.filter((testCase) => testCase.flaky).map((testCase) => testCase.id),
    cases: summarized,
  };
}

function compare(a, b, caseCount) {
  const passedB = new Map(b.cases.map((testCase) => [testCase.id, testCase.passed]));
  const onlyA = [];
  const onlyB = [];
  let both = 0;
  let neither = 0;
  for (const testCase of a.cases) {
    const other = passedB.get(testCase.id);
    if (testCase.passed && other) both++;
    else if (testCase.passed) onlyA.push(testCase.id);
    else if (other) onlyB.push(testCase.id);
    else neither++;
  }
  const p = signTestPValue(onlyA.length, onlyB.length);
  const better = p < SIGNIFICANCE ? (onlyA.length > onlyB.length ? a.model : b.model) : null;
  let verdict = better
    ? `${better} did better on this suite (${formatP(p)}).`
    : 'Not enough evidence that either is better on this suite.';
  if (caseCount < SMALL_SUITE_CASES) {
    verdict += ` With ${caseCount} case${caseCount === 1 ? '' : 's'}, only large differences can be established.`;
  }
  return { a: a.model, b: b.model, onlyA, onlyB, both, neither, discordant: onlyA.length + onlyB.length, p: Number(p.toPrecision(6)), better, verdict };
}

/** The plain-text report. */
export function formatReport(report) {
  const lines = [];
  const { suite, provider, settings } = report;
  lines.push(`Suite "${oneLine(suite.name)}": ${plural(suite.cases, 'case')}, ${plural(report.runs, 'run')} each`);
  lines.push(
    `Persona "${oneLine(report.persona.name)}" on ${provider.id}${provider.host ? ` at ${provider.host}` : ''} (${provider.local ? 'local' : 'remote'}); ` +
      `${settings.temperature === null ? 'temperature not set (this provider does not accept one)' : `temperature ${settings.temperature}`}, ` +
      `${settings.seed === null ? 'no fixed seed (only Ollama is sent one)' : `seed ${settings.seed}`}`
  );
  for (const note of report.notes) lines.push(`Note: ${note}`);

  for (const model of report.models) {
    lines.push('');
    lines.push(oneLine(model.model));
    lines.push(
      `  Passed ${model.passed} of ${model.total} (${percent(model.passRate)}; 95% Wilson interval ${percent(model.interval.low)} to ${percent(model.interval.high)})`
    );
    lines.push(
      `  Median time to first token ${model.medianFirstTokenMs === null ? 'not measured' : `${Math.round(model.medianFirstTokenMs)} ms`}; ` +
        `median tokens per second ${model.medianTokensPerSecond === null ? 'not available' : model.medianTokensPerSecond.toFixed(1)}`
    );
    if (model.failed.length) {
      lines.push('  Failed:');
      for (const failure of model.failed) {
        lines.push(`    ${failure.id} — ${failure.failed.map((item) => `${item.expectation}: ${oneLine(item.detail)}`).join('; ')}`);
        lines.push(`      answer: ${failure.answerStart ? JSON.stringify(failure.answerStart) : '(empty)'}`);
      }
    }
    if (model.flaky.length) lines.push(`  Flaky (passed in some runs and failed in others): ${model.flaky.join(', ')}`);
  }

  for (const comparison of report.comparisons) {
    const a = oneLine(comparison.a);
    const b = oneLine(comparison.b);
    lines.push('');
    lines.push(`${a} compared with ${b}`);
    lines.push(`  Only ${a} passed: ${countWithIds(comparison.onlyA)}`);
    lines.push(`  Only ${b} passed: ${countWithIds(comparison.onlyB)}`);
    lines.push(`  Both passed: ${comparison.both}; neither passed: ${comparison.neither}`);
    lines.push(`  Exact two-sided sign test on the ${plural(comparison.discordant, 'case')} where they differ: ${formatP(comparison.p)}`);
    lines.push(`  ${comparison.verdict}`);
  }
  return lines.join('\n');
}

function countWithIds(ids) {
  return ids.length ? `${ids.length} (${ids.join(', ')})` : '0';
}

function formatP(p) {
  if (p < 0.001) return 'p < 0.001';
  return `p = ${p < 0.1 ? p.toFixed(3) : p.toFixed(2)}`;
}

function percent(fraction) {
  return `${Math.round(fraction * 100)}%`;
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function roundTo(value, decimals) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

// A model's answer and a model's name both end up on a terminal line: no
// control characters (an answer can contain escape sequences), one line.
function oneLine(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
}

function excerpt(answer) {
  const text = oneLine(answer);
  return text.length > ANSWER_EXCERPT_CHARS ? `${text.slice(0, ANSWER_EXCERPT_CHARS)}…` : text;
}
