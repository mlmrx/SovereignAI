import fs from 'node:fs';
import { normalizeText, regexProblem } from './checks.js';

// A suite is a file a person writes by hand, so validation is strict and every
// message names the case and the field: a typo in "includs" must stop the run,
// not turn a case into one that checks nothing and always passes.

export const SUITE_LIMITS = {
  cases: 1000,
  nameLength: 200,
  idLength: 80,
  // The same ceiling a chat message has (assembleChatRequest refuses more).
  askLength: 200_000,
  listItems: 50,
  itemLength: 500,
};
const MAX_PROBLEMS_SHOWN = 20;
const CONTEXTS = ['workspace', 'none'];
const LIST_EXPECTATIONS = ['includes', 'includesAny', 'excludes'];
const EXPECTATIONS = [...LIST_EXPECTATIONS, 'regex', 'abstains'];

export class SuiteError extends Error {
  constructor(problems, message = listProblems(problems)) {
    super(message);
    this.name = 'SuiteError';
    this.problems = problems;
  }
}

function listProblems(problems) {
  const shown = problems.slice(0, MAX_PROBLEMS_SHOWN).map((problem) => `  - ${problem}`);
  if (problems.length > MAX_PROBLEMS_SHOWN) shown.push(`  …and ${problems.length - MAX_PROBLEMS_SHOWN} more`);
  return `The suite has ${problems.length} problem${problems.length === 1 ? '' : 's'}; nothing was run:\n${shown.join('\n')}`;
}

/** Read and validate a suite file. Throws SuiteError with every problem found. */
export function loadSuite(file) {
  let text;
  try {
    // Editors on Windows still write a byte-order mark; JSON.parse rejects one.
    text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'EISDIR') throw err;
    const problem = `Suite file not found: ${file}. Write a starter with "sovereign eval init ${file}".`;
    throw new SuiteError([problem], problem);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const problem = `${file} is not valid JSON: ${err.message}`;
    throw new SuiteError([problem], problem);
  }
  return validateSuite(parsed);
}

/**
 * Validate a parsed suite and return it in normal form (defaults filled in,
 * note fields dropped). Fields whose name starts with an underscore are notes
 * to the person editing the file (JSON has no comments) and are ignored, as
 * long as they hold a string.
 */
export function validateSuite(raw) {
  const problems = [];
  if (!isPlainObject(raw)) throw new SuiteError(['the suite must be a JSON object with "name" and "cases"']);

  checkKeys(raw, ['name', 'cases'], 'suite', problems);
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) problems.push('suite: name must be a non-empty string');
  else if (name.length > SUITE_LIMITS.nameLength) problems.push(`suite: name must be at most ${SUITE_LIMITS.nameLength} characters`);

  const cases = [];
  if (!Array.isArray(raw.cases) || raw.cases.length === 0) {
    problems.push('suite: cases must be a non-empty array');
  } else if (raw.cases.length > SUITE_LIMITS.cases) {
    problems.push(`suite: cases holds ${raw.cases.length} entries; the limit is ${SUITE_LIMITS.cases}`);
  } else {
    const seen = new Map();
    raw.cases.forEach((entry, index) => {
      const validated = validateCase(entry, index, problems);
      if (!validated) return;
      if (seen.has(validated.id)) {
        problems.push(`cases[${index}] ("${validated.id}"): id is already used by cases[${seen.get(validated.id)}]; ids must be unique`);
        return;
      }
      seen.set(validated.id, index);
      cases.push(validated);
    });
  }

  if (problems.length) throw new SuiteError(problems);
  return { name, cases };
}

function validateCase(entry, index, problems) {
  if (!isPlainObject(entry)) {
    problems.push(`cases[${index}]: must be an object with "id", "ask" and "expect"`);
    return null;
  }
  const before = problems.length;
  const idOk = typeof entry.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(entry.id) && entry.id.length <= SUITE_LIMITS.idLength;
  const label = idOk ? `cases[${index}] ("${entry.id}")` : `cases[${index}]`;
  if (!idOk) {
    problems.push(`${label}: id must be 1-${SUITE_LIMITS.idLength} letters, digits, dots, dashes or underscores, starting with a letter or digit`);
  }
  checkKeys(entry, ['id', 'ask', 'context', 'expect'], label, problems);

  const ask = typeof entry.ask === 'string' ? entry.ask.trim() : '';
  if (!ask) problems.push(`${label}: ask must be a non-empty string (the question to put to the model)`);
  else if (ask.length > SUITE_LIMITS.askLength) problems.push(`${label}: ask must be at most ${SUITE_LIMITS.askLength.toLocaleString('en-US')} characters`);

  const context = entry.context === undefined ? 'workspace' : entry.context;
  if (!CONTEXTS.includes(context)) problems.push(`${label}: context must be "workspace" or "none"`);

  const expect = validateExpect(entry.expect, label, problems);
  return problems.length === before ? { id: entry.id, ask, context, expect } : null;
}

function validateExpect(raw, label, problems) {
  if (!isPlainObject(raw)) {
    problems.push(`${label}: expect must be an object with at least one of ${EXPECTATIONS.join(', ')}`);
    return null;
  }
  checkKeys(raw, EXPECTATIONS, `${label}: expect`, problems, { separator: '.' });
  const expect = {};
  for (const key of LIST_EXPECTATIONS) {
    if (raw[key] === undefined) continue;
    const list = raw[key];
    const valid =
      Array.isArray(list) &&
      list.length > 0 &&
      list.length <= SUITE_LIMITS.listItems &&
      list.every((item) => typeof item === 'string' && normalizeText(item) && item.length <= SUITE_LIMITS.itemLength);
    if (!valid) {
      problems.push(
        `${label}: expect.${key} must be an array of 1-${SUITE_LIMITS.listItems} non-empty strings, each at most ${SUITE_LIMITS.itemLength} characters`
      );
    } else expect[key] = [...list];
  }
  if (raw.regex !== undefined) {
    const problem = regexProblem(raw.regex);
    if (problem) problems.push(`${label}: expect.regex ${problem}`);
    else expect.regex = raw.regex;
  }
  if (raw.abstains !== undefined) {
    if (typeof raw.abstains !== 'boolean') problems.push(`${label}: expect.abstains must be true or false`);
    else expect.abstains = raw.abstains;
  }

  if (!EXPECTATIONS.some((key) => raw[key] !== undefined)) {
    problems.push(`${label}: expect must hold at least one of ${EXPECTATIONS.join(', ')}; a case that checks nothing would always pass`);
  }
  // A string that must be present and must be absent can never pass.
  const required = new Set((expect.includes ?? []).map(normalizeText));
  const contradiction = (expect.excludes ?? []).find((item) => required.has(normalizeText(item)));
  if (contradiction !== undefined) {
    problems.push(`${label}: ${JSON.stringify(contradiction)} is in both expect.includes and expect.excludes, so the case could never pass`);
  }
  return expect;
}

function checkKeys(object, allowed, label, problems, { separator = ': ' } = {}) {
  for (const [key, value] of Object.entries(object)) {
    if (key.startsWith('_')) {
      if (typeof value !== 'string') problems.push(`${label}${separator}${key} is a note field (its name starts with "_") and must hold a string`);
    } else if (!allowed.includes(key)) {
      problems.push(`${label}${separator}${key} is not a known field (known: ${allowed.join(', ')})`);
    }
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The suite `sovereign eval init` writes. Every case is a shape worth copying:
 * recall, an updated fact, abstention (the three abilities LongMemEval,
 * arXiv:2410.10813, found worth testing in a memory system), a document
 * answer with more than one accepted phrasing, a format check, and one case
 * with no workspace context as a baseline. The facts in it are invented, so
 * it will mostly fail until the person replaces them with their own.
 */
export function starterSuite() {
  return {
    _readme:
      'Starter suite for "sovereign eval". Replace these invented cases with questions about YOUR memory and documents whose right answer you know. ' +
      'Each case asks one question and checks the answer in code; no model grades another. ' +
      'expect.includes: every string must appear. expect.includesAny: at least one must appear. expect.excludes: none may appear. ' +
      'expect.regex: a JavaScript regular expression, run with flags "iu". expect.abstains: true passes when the answer says it does not know. ' +
      'String checks ignore case and extra whitespace, and they match text rather than meaning: "12" is found inside "120". ' +
      'context "workspace" (the default) builds the prompt exactly as a chat would, with your memory and knowledge; "none" sends only the question. ' +
      'Fields starting with an underscore, like this one, are notes and are ignored. ' +
      'Aim for 30 or more cases: with fewer, only large differences between models can be established.',
    name: 'My questions',
    cases: [
      {
        id: 'recall-city',
        _note: 'Recall: something you asked it to remember.',
        ask: 'Which city do I live in?',
        expect: { includes: ['Lisbon'] },
      },
      {
        id: 'updated-employer',
        _note: 'Updated fact: the current value must appear and the old one must not.',
        ask: 'Where do I work now?',
        expect: { includes: ['Northwind'], excludes: ['Contoso'] },
      },
      {
        id: 'abstain-garage-code',
        _note: 'Abstention: ask for something your workspace does not hold. Add "excludes" with the values a guess would give.',
        ask: 'What is the door code for my garage?',
        expect: { abstains: true },
      },
      {
        id: 'document-lease-renewal',
        _note: 'From a document, where more than one phrasing is right.',
        ask: 'On what date does my studio lease renew?',
        expect: { includesAny: ['1 March', 'March 1', '1st of March'] },
      },
      {
        id: 'format-invoice-number',
        _note: 'A format check. Backslashes are doubled because this is JSON.',
        ask: 'What is the number of my most recent invoice?',
        expect: { regex: '\\bINV-\\d{4}\\b' },
      },
      {
        id: 'baseline-arithmetic',
        _note: 'context "none": no memory, no documents. A baseline that does not depend on your workspace.',
        ask: 'What is 17 times 6? Reply with the number only.',
        context: 'none',
        expect: { regex: '\\b102\\b' },
      },
    ],
  };
}
