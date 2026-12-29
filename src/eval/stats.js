// Statistics for small suites. A personal suite has tens of cases, not
// thousands, and the usual "mean ± 1.96 standard errors" interval is too
// narrow at that size (arXiv:2503.01747). So the pass rate gets a Wilson score
// interval, which stays inside 0..1 and keeps close to its stated coverage for
// small n, and two models are compared with an exact sign test on the cases
// where they disagree, which assumes nothing about how the scores are
// distributed.

const Z_95 = 1.959963984540054;

/**
 * Wilson score interval for a pass rate, at 95%.
 *
 * Limit: it treats the cases as independent draws from the kind of question
 * the person cares about. A suite of ten rephrasings of one question is one
 * question, and the interval will not know that.
 */
export function wilsonInterval(passed, total) {
  if (!Number.isInteger(passed) || !Number.isInteger(total) || passed < 0 || total < 0 || passed > total) {
    throw new RangeError('wilsonInterval needs whole numbers with 0 <= passed <= total');
  }
  // Nothing was measured, so nothing is ruled out.
  if (total === 0) return { low: 0, high: 1 };
  const rate = passed / total;
  const z2 = Z_95 * Z_95;
  const denominator = 1 + z2 / total;
  const centre = (rate + z2 / (2 * total)) / denominator;
  const half = (Z_95 * Math.sqrt((rate * (1 - rate)) / total + z2 / (4 * total * total))) / denominator;
  // At 0 of n the lower bound is exactly 0, and at n of n the upper is exactly
  // 1; say so rather than print whatever the rounding error left behind.
  return {
    low: passed === 0 ? 0 : Math.max(0, centre - half),
    high: passed === total ? 1 : Math.min(1, centre + half),
  };
}

/**
 * Exact two-sided sign test. `onlyA` and `onlyB` are the discordant pairs:
 * cases one model passed and the other failed. Cases both passed or both
 * failed say nothing about which is better and are left out, which is the
 * whole point of pairing. Under "neither is better" each discordant case is a
 * fair coin, so p is twice the binomial tail at the smaller count, capped at 1.
 *
 * Limit: with few discordant cases the test cannot reach significance at all.
 * Five-nil gives p = 0.0625; six-nil is the first split under 0.05.
 */
export function signTestPValue(onlyA, onlyB) {
  if (!Number.isInteger(onlyA) || !Number.isInteger(onlyB) || onlyA < 0 || onlyB < 0) {
    throw new RangeError('signTestPValue needs two whole, non-negative counts');
  }
  const n = onlyA + onlyB;
  if (n === 0) return 1;
  const smaller = Math.min(onlyA, onlyB);
  // Summed in log space: C(n, k) / 2^n overflows a double long before n does.
  let logTerm = n * Math.log(0.5);
  let tail = Math.exp(logTerm);
  for (let k = 0; k < smaller; k++) {
    logTerm += Math.log(n - k) - Math.log(k + 1);
    tail += Math.exp(logTerm);
  }
  return Math.min(1, 2 * tail);
}

/** Median of the finite numbers in a list; null when there are none. */
export function median(values) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
