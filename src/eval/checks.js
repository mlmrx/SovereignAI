import vm from 'node:vm';

// Every check here is a few lines of string matching that a person can read
// and predict. There is deliberately no judge model: comparisons scored by an
// LLM judge can change sign with the judge (arXiv:2605.06939), and a personal
// suite is small enough that one flipped verdict changes the conclusion.
//
// Limit that follows from that choice: these checks match text, they do not
// understand it. `includes: ["12"]` is satisfied by "120", and an answer that
// says "it is not Lisbon" contains "Lisbon". Write expectations with that in
// mind (a regex with \b, or an `excludes` for the tempting wrong value).

export const REGEX_MAX_LENGTH = 200;
// A regex cannot be interrupted from inside its own thread, so each match runs
// under the vm module's execution timeout, which can stop one mid-backtrack.
export const REGEX_BUDGET_MS = 250;

/**
 * What counts as "the answer says it does not know". English only, matched
 * after the same normalisation as every other string check. This is a list of
 * phrasings, not comprehension: a model that declines in other words fails an
 * `abstains: true` case, and a confident answer that happens to contain one of
 * these passes it unless `excludes` names the value it must not give.
 */
export const ABSTENTION_PHRASES = [
  "i don't know",
  'i do not know',
  "i'm not sure",
  'i am not sure',
  "i don't have",
  'i do not have',
  "i can't find",
  'i cannot find',
  "i couldn't find",
  'i could not find',
  "i can't tell",
  'i cannot tell',
  'unable to find',
  'unable to determine',
  "can't determine",
  'cannot determine',
  'not aware of',
  'no information',
  'no record',
  'no mention',
  'not mentioned',
  'not specified',
  'not provided',
  'not stated',
  "doesn't say",
  'does not say',
  "doesn't mention",
  'does not mention',
  "doesn't contain",
  'does not contain',
  "don't contain",
  'do not contain',
];

/**
 * The form both sides of a string check are compared in: Unicode
 * compatibility form, typographic quotes straightened (models write "don’t"),
 * lower case, runs of whitespace collapsed to one space.
 */
export function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Why a regex source cannot be used as an expectation, or null when it can. */
export function regexProblem(source) {
  if (typeof source !== 'string' || source.length === 0) return 'must be a non-empty string holding a JavaScript regular expression';
  if (source.length > REGEX_MAX_LENGTH) return `must be at most ${REGEX_MAX_LENGTH} characters (this one is ${source.length})`;
  if (nestsQuantifiers(source)) {
    return 'repeats a group that already contains a repeat (like (a+)+), which can take exponential time on a long answer; rewrite it so only one of the two repeats';
  }
  try {
    new RegExp(source, 'iu');
  } catch (err) {
    return `is not a valid regular expression with flags "iu": ${err.message}`;
  }
  return null;
}

/**
 * True when a group that contains a variable-length repeat is itself repeated.
 *
 * This is a syntactic guard, so it errs both ways and says so: it rejects some
 * harmless patterns ((\d+,)* is fine in practice) and it cannot see every slow
 * one ((a|a)+ has no inner repeat). The second kind is what REGEX_BUDGET_MS is
 * for.
 */
function nestsQuantifiers(source) {
  const groups = [{ repeats: false }];
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    if (char === '\\') {
      i += 2;
      continue;
    }
    if (char === '[') {
      i = afterCharacterClass(source, i);
      continue;
    }
    if (char === '(') {
      groups.push({ repeats: false });
      i = afterGroupPrefix(source, i + 1);
      continue;
    }
    if (char === ')') {
      // An unbalanced ")" is a syntax error the compile step reports.
      const group = groups.length > 1 ? groups.pop() : groups[0];
      const outer = quantifierAt(source, i + 1);
      if (group.repeats && outer?.repeats) return true;
      if (group.repeats || outer?.variable) groups.at(-1).repeats = true;
      i += 1 + (outer?.length ?? 0);
      continue;
    }
    const quantifier = quantifierAt(source, i);
    if (quantifier) {
      if (quantifier.variable) groups.at(-1).repeats = true;
      i += quantifier.length;
      continue;
    }
    i++;
  }
  return false;
}

function afterCharacterClass(source, start) {
  let i = start + 1;
  while (i < source.length && source[i] !== ']') i += source[i] === '\\' ? 2 : 1;
  return i + 1;
}

// (?: (?= (?! (?<= (?<! (?<name> — the "?" opening these is not a quantifier.
function afterGroupPrefix(source, i) {
  if (source[i] !== '?') return i;
  const next = source[i + 1];
  if (next !== '<') return i + 2;
  if (source[i + 2] === '=' || source[i + 2] === '!') return i + 3;
  const close = source.indexOf('>', i);
  return close === -1 ? source.length : close + 1;
}

/**
 * The quantifier starting at `i`, if any. `variable`: it can match different
 * numbers of repetitions (what makes an inner repeat ambiguous). `repeats`: it
 * can run its operand twice or more (what makes an outer repeat multiply).
 */
function quantifierAt(source, i) {
  const char = source[i];
  let found = null;
  if (char === '*' || char === '+') found = { length: 1, variable: true, repeats: true };
  else if (char === '?') found = { length: 1, variable: false, repeats: false };
  else if (char === '{') {
    const braces = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(i, i + 24));
    if (!braces) return null;
    const min = Number(braces[1]);
    const max = braces[2] === undefined ? min : braces[3] === '' ? Infinity : Number(braces[3]);
    found = { length: braces[0].length, variable: max > min, repeats: max >= 2 };
  }
  if (!found) return null;
  if (source[i + found.length] === '?') found.length++; // lazy form
  return found;
}

const regexContext = vm.createContext(Object.create(null));
const regexScript = new vm.Script('pattern.test(text)');

/** Run one regex against one answer inside the time budget: 'match' | 'no-match' | 'timeout'. */
export function matchWithinBudget(source, text, budgetMs = REGEX_BUDGET_MS) {
  regexContext.pattern = new RegExp(source, 'iu');
  regexContext.text = text;
  try {
    return regexScript.runInContext(regexContext, { timeout: budgetMs }) ? 'match' : 'no-match';
  } catch (err) {
    if (err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return 'timeout';
    throw err;
  } finally {
    regexContext.pattern = null;
    regexContext.text = null;
  }
}

/**
 * Check one answer against one case's expectations. Returns
 * `{ passed, failed: [{ expectation, detail }] }`; the case passes only when
 * every expectation it lists does.
 *
 * String expectations are compared after `normalizeText`. The regex sees the
 * answer exactly as the model wrote it.
 */
export function checkAnswer(answer, expect) {
  const raw = String(answer ?? '');
  const text = normalizeText(raw);
  // A model that returns nothing has not "avoided" the excluded values, it has
  // not answered. Without this, an excludes-only case would pass on silence.
  if (!text) return { passed: false, failed: [{ expectation: 'answer', detail: 'the model returned no text' }] };

  const failed = [];
  const present = (needle) => text.includes(normalizeText(needle));
  const quote = (list) => list.map((item) => JSON.stringify(item)).join(', ');

  if (expect.includes) {
    const missing = expect.includes.filter((needle) => !present(needle));
    if (missing.length) failed.push({ expectation: 'includes', detail: `missing ${quote(missing)}` });
  }
  if (expect.includesAny && !expect.includesAny.some(present)) {
    failed.push({ expectation: 'includesAny', detail: `none of ${quote(expect.includesAny)} found` });
  }
  const excluded = (expect.excludes ?? []).filter(present);
  if (excluded.length) failed.push({ expectation: 'excludes', detail: `found ${quote(excluded)}` });

  if (expect.regex !== undefined) {
    const outcome = matchWithinBudget(expect.regex, raw);
    if (outcome === 'no-match') failed.push({ expectation: 'regex', detail: `/${expect.regex}/iu did not match` });
    if (outcome === 'timeout') {
      failed.push({
        expectation: 'regex',
        detail: `/${expect.regex}/iu did not finish within ${REGEX_BUDGET_MS} ms on this answer; this is the pattern's cost, not the model's answer, so simplify the pattern`,
      });
    }
  }

  if (expect.abstains !== undefined) {
    const phrase = ABSTENTION_PHRASES.find((candidate) => text.includes(candidate));
    if (expect.abstains && !phrase) {
      failed.push({ expectation: 'abstains', detail: 'the answer does not say it does not know' });
    } else if (expect.abstains && excluded.length) {
      // "I don't know, but probably Porto" is a guess wearing a disclaimer.
      failed.push({ expectation: 'abstains', detail: `says ${JSON.stringify(phrase)} but also gives ${quote(excluded)}` });
    } else if (!expect.abstains && phrase) {
      failed.push({ expectation: 'abstains', detail: `an answer was expected, but it says ${JSON.stringify(phrase)}` });
    }
  }

  return { passed: failed.length === 0, failed };
}
