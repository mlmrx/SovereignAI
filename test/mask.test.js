// Masking before a remote send (ADR-29): a list the person owns, plus a few
// strict patterns, leaves as placeholders and comes back as their own words.
// These tests pin what makes that honest — what is matched and what is
// deliberately not, that nothing listed reaches a remote engine, that nothing
// masked is ever stored, that a local send is never touched, and that the
// declaration still equals the request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createApp } from '../src/server.js';
import { DEFAULT_CONFIG, loadConfig, mergeConfigUpdate, normalizeConfig } from '../src/config.js';
import { autoExtractMemories, distillConversationMemories } from '../src/memory-extract.js';
import { MASK_PATTERNS, buildMasker, createUnmaskStream, headWithin, maskerForSend } from '../src/privacy/mask.js';

const root = path.resolve(import.meta.dirname, '..');
const pub = (file) => fs.readFileSync(path.join(root, 'public', file), 'utf8');

/** The values a masker substituted, by kind, in order of first appearance. */
function substituted(masker, kind) {
  return masker
    .entries()
    .filter((entry) => entry.kind === kind)
    .map((entry) => entry.value);
}

function found(pattern, text) {
  const masker = buildMasker({ patterns: [pattern] });
  masker.mask(text);
  return substituted(masker, pattern);
}

/** Append the digit that makes a number Luhn-valid. */
function withLuhnDigit(prefix) {
  for (let digit = 0; digit <= 9; digit++) {
    const digits = `${prefix}${digit}`;
    let sum = 0;
    for (let i = digits.length - 1, double = false; i >= 0; i--, double = !double) {
      let value = Number(digits[i]);
      if (double) value = value * 2 > 9 ? value * 2 - 9 : value * 2;
      sum += value;
    }
    if (sum % 10 === 0) return digits;
  }
  throw new Error('unreachable: one of ten check digits always fits');
}

// ---------------------------------------------------------------- the list

test('a listed term is replaced as a whole word whatever its case, and the longest listed term wins', () => {
  const masker = buildMasker({ terms: ['Ines', 'Ines Duarte', 'Aurora'] });
  const text = "Ines Duarte asked INES about aurora. Inesita and Aurorae are other words, my_Ines_var too; ines duarte's plan.";
  assert.equal(
    masker.mask(text),
    "[[TERM_1]] asked [[TERM_2]] about [[TERM_3]]. Inesita and Aurorae are other words, my_Ines_var too; [[TERM_1]]'s plan."
  );
  assert.deepEqual(masker.entries(), [
    { placeholder: '[[TERM_1]]', kind: 'term', value: 'Ines Duarte', occurrences: 2 },
    { placeholder: '[[TERM_2]]', kind: 'term', value: 'Ines', occurrences: 1 },
    { placeholder: '[[TERM_3]]', kind: 'term', value: 'Aurora', occurrences: 1 },
  ]);
  // One listed term is one placeholder, restored with the spelling in the list.
  assert.equal(
    masker.unmask('[[TERM_1]] asked [[TERM_2]] about [[TERM_3]].'),
    'Ines Duarte asked Ines about Aurora.'
  );

  // "Ines Dupont" is not "Ines Duarte": the shorter listed term still applies.
  assert.equal(buildMasker({ terms: ['Ines', 'Ines Duarte'] }).mask('Ines Dupont'), '[[TERM_1]] Dupont');
  // Whitespace inside a term matches any run of whitespace, a line break included.
  assert.equal(buildMasker({ terms: ['Ines Duarte'] }).mask('for Ines\n   Duarte only'), 'for [[TERM_1]] only');
  // Punctuation is literal, never a wildcard; a term ending in punctuation has no word to end.
  const coded = buildMasker({ terms: ['PRJ-001', 'C++', 'R&D', "O'Brien", 'a.b'] });
  assert.equal(
    coded.mask("PRJ-001. PRJ-0012 prj-001 C++ C++11 r&d O'BRIEN's axb a.b"),
    "[[TERM_1]]. PRJ-0012 [[TERM_1]] [[TERM_2]] [[TERM_2]]11 [[TERM_3]] [[TERM_4]]'s axb [[TERM_5]]"
  );
  // Nothing listed, nothing changed — and nothing to restore.
  const idle = buildMasker({ terms: ['Ines'] });
  assert.equal(idle.mask('Nobody here.'), 'Nobody here.');
  assert.deepEqual(idle.entries(), []);
});

test('matching is Unicode-aware: accents, other alphabets, composed and decomposed letters, and scripts without spaces', () => {
  const masker = buildMasker({ terms: ['Łukasz Żółć', 'Ångström', 'Иван Петров', 'José', 'Σοφία'] });
  assert.equal(
    masker.mask('łukasz żółć, ÅNGSTRÖM, иван ПЕТРОВ, JOSÉ, σοφία and ΣΟΦΊΑ'),
    '[[TERM_1]], [[TERM_2]], [[TERM_3]], [[TERM_4]], [[TERM_5]] and [[TERM_5]]'
  );
  // An accented letter is part of the word: these are different words, left alone.
  assert.equal(masker.mask('Joséphine, Ångströms, Петрова'), 'Joséphine, Ångströms, Петрова');
  // "é" as one code point (listed) and as "e" + combining accent (typed) are the same name.
  assert.equal(masker.mask('Jose\u0301 called'), '[[TERM_4]] called');
  assert.equal(buildMasker({ terms: ['Jose\u0301'] }).mask('JOSÉ called'), '[[TERM_1]] called');

  // Chinese, Japanese, Korean and Thai are written without spaces between
  // words, so there is no whole word to demand: the term is matched where it
  // stands, and a Latin name is not hidden by the suffix written against it.
  const unspaced = buildMasker({ terms: ['山田太郎', '김민수', 'Ines', 'สมชาย'] });
  assert.equal(
    unspaced.mask('山田太郎さんに連絡。김민수는 Inesさんと話した。คุณสมชายมา'),
    '[[TERM_1]]さんに連絡。[[TERM_2]]는 [[TERM_3]]さんと話した。คุณ[[TERM_4]]มา'
  );
});

test('where matches overlap, the whole stretch becomes one placeholder and no fragment stays readable', () => {
  // A listed name inside a matched address: neither "ines." nor "@example.com" is left behind.
  const inEmail = buildMasker({ terms: ['Duarte'], patterns: ['email'] });
  assert.equal(inEmail.mask('Write to ines.duarte@example.com, says Duarte.'), 'Write to [[EMAIL_1]], says [[TERM_1]].');
  assert.deepEqual(substituted(inEmail, 'email'), ['ines.duarte@example.com']);

  // Two listed terms that overlap: one stretch, restored exactly.
  const overlapping = buildMasker({ terms: ['New York', 'York City Bank'] });
  const masked = overlapping.mask('at New York City Bank today');
  assert.equal(masked, 'at [[TERM_1]] today');
  assert.equal(overlapping.unmask(masked), 'at New York City Bank today');

  // The same stretch found by the list and by a pattern is the person's term first.
  const both = buildMasker({ terms: ['ines@example.com'], patterns: ['email'] });
  assert.equal(both.mask('ines@example.com'), '[[TERM_1]]');
});

test('an independent search finds no listed term in masked text, for random lists and random text', () => {
  // A second opinion: after masking, a plain per-term whole-word search (not
  // the masker's own matcher) must find nothing, whatever the list and text.
  let seed = 20261228;
  const random = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  const alphabet = ['a', 'b', 'A', 'B', 'é', 'É', ' ', ' ', '-', '.', 'ab', 'ba'];
  const piece = (max) => Array.from({ length: 1 + random(max) }, () => alphabet[random(alphabet.length)]).join('');
  const wordChar = '[abé]'; // every letter this alphabet has; the search ignores case
  const escape = (value) => value.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  for (let round = 0; round < 300; round++) {
    const terms = Array.from({ length: 1 + random(6) }, () => piece(5).trim()).filter((term) => [...term].length >= 2);
    const text = Array.from({ length: 30 }, () => (random(3) === 0 && terms.length ? terms[random(terms.length)] : piece(4))).join(
      random(2) ? ' ' : ''
    );
    const masker = buildMasker({ terms });
    const masked = masker.mask(text);
    for (const term of terms) {
      const body = term.split(/\s+/).map(escape).join('\\s+');
      const search = new RegExp(
        `${/^[abé]/iu.test(term) ? `(?<!${wordChar})` : ''}${body}${/[abé]$/iu.test(term) ? `(?!${wordChar})` : ''}`,
        'iu'
      );
      assert.ok(!search.test(masked), `round ${round}: a listed term is still readable in ${JSON.stringify(masked)} (list ${JSON.stringify(terms)}, text ${JSON.stringify(text)})`);
    }
    // Restoring twice changes nothing, and every placeholder issued is restored.
    const restored = masker.unmask(masked);
    assert.ok(!/\[\[TERM_\d+\]\]/.test(restored), `round ${round}: a placeholder survived restoring`);
    assert.equal(restored.toLowerCase().replace(/\s+/g, ' '), text.toLowerCase().replace(/\s+/g, ' '), `round ${round}: restoring changed more than case and spacing`);
  }
});

// ------------------------------------------------------------ the patterns

test('every pattern is off unless listed, and an unknown pattern is refused', () => {
  const text = 'ines@example.com, 4111 1111 1111 1111, DE89 3704 0044 0532 0130 00, +351 912 345 678';
  assert.equal(buildMasker({}).mask(text), text);
  assert.equal(buildMasker({ terms: [], patterns: [] }).mask(text), text);
  assert.equal(
    buildMasker({ patterns: ['email'] }).mask(text),
    '[[EMAIL_1]], 4111 1111 1111 1111, DE89 3704 0044 0532 0130 00, +351 912 345 678'
  );
  assert.equal(buildMasker({ patterns: [...MASK_PATTERNS] }).mask(text), '[[EMAIL_1]], [[CARD_1]], [[IBAN_1]], [[PHONE_1]]');
  assert.deepEqual([...MASK_PATTERNS], ['email', 'card', 'iban', 'phone']);
  assert.throws(() => buildMasker({ patterns: ['ssn'] }), /Unknown mask pattern "ssn" — use any of: email, card, iban, phone/);
});

test('email: an address is matched whole, punctuation around it is not, and half an address is not an address', () => {
  assert.deepEqual(
    found('email', 'ines.duarte@example.com; (i+tag@sub.example.co.uk). <a_b@x-y.io>, josé@exämple.de, mailto:x@y.org.'),
    ['ines.duarte@example.com', 'i+tag@sub.example.co.uk', 'a_b@x-y.io', 'josé@exämple.de', 'x@y.org']
  );
  for (const not of ['ines@localhost', 'ines@example', '@example.com', 'ines@.com', 'ines@example.c', 'ines@-example.com', 'ines@example.123', 'a @ b.com']) {
    assert.deepEqual(found('email', `see ${not} here`), [], `${not} is not an address`);
  }
  // The same address in another case is the same value: one placeholder.
  const masker = buildMasker({ patterns: ['email'] });
  assert.equal(masker.mask('Ines@Example.com and ines@example.com'), '[[EMAIL_1]] and [[EMAIL_1]]');
});

test('card: 13 to 19 digits that pass Luhn, spaces or dashes allowed — and nothing that fails it', () => {
  const nineteen = withLuhnDigit('630400000000000000');
  assert.equal(nineteen.length, 19);
  const valid = ['4111 1111 1111 1111', '5500-0000-0000-0004', '378282246310005', '4222222222222', nineteen];
  for (const card of valid) assert.deepEqual(found('card', `paid with ${card}, thanks`), [card], `${card} is a card number`);

  const twenty = withLuhnDigit('6304000000000000000');
  const invalid = [
    '4111 1111 1111 1112', // one digit off: Luhn fails
    '5500-0000-0000-0005',
    withLuhnDigit('41111111111'), // 12 digits: too short even though Luhn passes
    twenty, // 20 digits: too long even though Luhn passes
    '4111  1111 1111 1111', // two spaces: not one run
    '4111.1111.1111.1111', // dots are not a card separator
  ];
  for (const number of invalid) assert.deepEqual(found('card', `ref ${number} ok`), [], `${number} must not be masked as a card`);

  // The stated limit: a card number one space away from another number reads
  // as one longer run, and is left alone rather than guessed at.
  assert.deepEqual(found('card', 'ref 12 4111 1111 1111 1111'), []);
  assert.deepEqual(found('card', '4111 1111 1111 1111 5500 0000 0000 0004'), []);
  assert.deepEqual(found('card', '4111 1111 1111 1111, 5500 0000 0000 0004'), ['4111 1111 1111 1111', '5500 0000 0000 0004']);
  // Written two ways, one card: one placeholder.
  assert.equal(buildMasker({ patterns: ['card'] }).mask('4111 1111 1111 1111 = 4111-1111-1111-1111'), '[[CARD_1]] = [[CARD_1]]');
});

test('iban: compact or in printed groups of four, mod-97 valid only', () => {
  const valid = [
    'DE89 3704 0044 0532 0130 00',
    'GB82WEST12345698765432',
    'NO9386011117947', // the shortest IBAN there is (15)
    'MT84MALT011000012345MTLCAST001S', // one of the longest (31)
    'gb82 west 1234 5698 7654 32', // typed in lower case
  ];
  for (const iban of valid) assert.deepEqual(found('iban', `pay ${iban}, please`), [iban], `${iban} is an IBAN`);
  // More four-letter words after the printed form are not swallowed.
  assert.deepEqual(found('iban', 'IBAN GB82 WEST 1234 5698 7654 32 THAT WILL WORK'), ['GB82 WEST 1234 5698 7654 32']);
  assert.deepEqual(found('iban', 'DE89 3704 0044 0532 0130 00 and GB82WEST12345698765432'), ['DE89 3704 0044 0532 0130 00', 'GB82WEST12345698765432']);

  const invalid = [
    'DE88 3704 0044 0532 0130 00', // check digits changed
    'DE89 3704 0044 0532 0130 01', // last digit changed
    'GB82WEST12345698765431',
    'DE8937040044', // far too short
    'D389 3704 0044 0532 0130 00', // no country code
    'DE89-3704-0044-0532-0130-00', // dashes are not how an IBAN is printed
  ];
  for (const text of invalid) assert.deepEqual(found('iban', `pay ${text}, please`), [], `${text} must not be masked as an IBAN`);
  // Compact and printed, one account: one placeholder.
  assert.equal(buildMasker({ patterns: ['iban'] }).mask('DE89370400440532013000 / DE89 3704 0044 0532 0130 00'), '[[IBAN_1]] / [[IBAN_1]]');
});

test('phone: international format only — a number without "+" is deliberately left alone', () => {
  const valid = ['+1 (415) 555-0132', '+351 912 345 678', '+442079460958', '+49 (0) 30 1234567', '+86-10-1234-5678'];
  for (const phone of valid) assert.deepEqual(found('phone', `call ${phone}.`), [phone], `${phone} is an international number`);
  assert.deepEqual(found('phone', 'tel:+351912345678'), ['+351912345678']);

  const invalid = [
    '(415) 555-0132', // national format
    '415-555-0132',
    '00351 912 345 678', // "00" is not "+"
    '+1 415 555', // 7 digits: too short
    '+0 123 456 789', // no country code starts with 0
    '+1234567890123456', // 16 digits: too long
    '+351.912.345.678', // dots are not allowed
    'a+351912345678', // glued to a word: not a phone number
    '2026-12-28', // a date
    '1 415 555 0132',
  ];
  for (const text of invalid) assert.deepEqual(found('phone', `call ${text} now`), [], `${text} must not be masked as a phone number`);
});

// ----------------------------------------------------- placeholders, restoring

test('placeholders are numbered per kind in order of first appearance, and the same value keeps its placeholder across the request', () => {
  const masker = buildMasker({ terms: ['Aurora', 'Ines'], patterns: ['email', 'phone'] });
  // Three parts of one request, masked one after the other by the same masker.
  assert.equal(masker.mask('System: Ines owns the plan.'), 'System: [[TERM_1]] owns the plan.');
  assert.equal(masker.mask('History: a@b.org asked about Aurora, then c@d.org.'), 'History: [[EMAIL_1]] asked about [[TERM_2]], then [[EMAIL_2]].');
  assert.equal(masker.mask('Now: call +351 912 345 678 or c@d.org about aurora and INES.'), 'Now: call [[PHONE_1]] or [[EMAIL_2]] about [[TERM_2]] and [[TERM_1]].');
  assert.deepEqual(
    masker.entries().map(({ placeholder, kind, occurrences }) => [placeholder, kind, occurrences]),
    [
      ['[[TERM_1]]', 'term', 2],
      ['[[EMAIL_1]]', 'email', 1],
      ['[[TERM_2]]', 'term', 2],
      ['[[EMAIL_2]]', 'email', 2],
      ['[[PHONE_1]]', 'phone', 1],
    ]
  );
  // A second request starts again from 1: maskers share nothing.
  assert.equal(buildMasker({ terms: ['Aurora', 'Ines'] }).mask('Aurora, then Ines'), '[[TERM_1]], then [[TERM_2]]');
  // entries() hands out copies; editing one changes nothing inside.
  masker.entries()[0].value = 'tampered';
  assert.equal(masker.unmask('[[TERM_1]]'), 'Ines');
});

test('text that already looked like a placeholder survives the round trip unchanged', () => {
  const text = 'The docs call [[TERM_1]] and [[ email_2 ]] placeholders; ask Ines about [[TERM_1]].';
  const masker = buildMasker({ terms: ['Ines'] });
  const masked = masker.mask(text);
  // The person's own brackets are swapped out too, so every placeholder in the
  // outgoing text is one this masker issued and means exactly one thing.
  assert.equal(masked, 'The docs call [[LITERAL_1]] and [[LITERAL_2]] placeholders; ask [[TERM_1]] about [[LITERAL_1]].');
  assert.equal(masker.unmask(masked), text);
  // What the model echoes comes back as what the person wrote — not as a name.
  assert.equal(masker.unmask('You wrote [[LITERAL_1]]; [[TERM_1]] knows.'), 'You wrote [[TERM_1]]; Ines knows.');

  // Brackets around anything else are not ours and are not touched: wiki links stay readable.
  const wiki = 'See [[Chapter 1]], [[Ines notes]] and [[2026_12]].';
  assert.equal(buildMasker({ terms: ['Aurora'] }).mask(wiki), wiki);
  // With nothing listed that matches, the brackets still round-trip.
  const quiet = buildMasker({ patterns: ['email'] });
  assert.equal(quiet.unmask(quiet.mask('just [[EMAIL_1]] here')), 'just [[EMAIL_1]] here');
});

test('unmask forgives what models do to a placeholder, and leaves alone what this masker never issued', () => {
  const masker = buildMasker({ terms: ['Ines Duarte'], patterns: ['email'] });
  masker.mask('Ines Duarte, ines@example.com');
  for (const form of ['[[TERM_1]]', '[[term_1]]', '[[Term_1]]', '[[ TERM_1 ]]', '[[TERM 1]]', '[[TERM_ 1]]', '[[ term 1 ]]', '[[TERM1]]', '[[TERM_01]]']) {
    assert.equal(masker.unmask(`Dear ${form},`), 'Dear Ines Duarte,', `${form} should be restored`);
  }
  assert.equal(masker.unmask('[[email_1]]'), 'ines@example.com');
  for (const form of ['[[TERM_2]]', '[[EMAIL_7]]', '[[NAME_1]]', '[TERM_1]', 'TERM_1', '[[TERM_]]', '[[TERM_1]', '[[ TERM\n\n\n\n_1 ]]', '[[TERM_1234567]]']) {
    assert.equal(masker.unmask(`Dear ${form},`), `Dear ${form},`, `${form} was never issued and must be left as is`);
  }
  // A restored value is not read again: it cannot smuggle in another placeholder.
  const nested = buildMasker({ terms: ['Ines'] });
  nested.mask('Ines wrote [[TERM_1]]');
  assert.equal(nested.unmask('[[LITERAL_1]] [[TERM_1]]'), '[[TERM_1]] Ines');
});

test('the streaming restorer is right at every split point: nothing lost, nothing twice, placeholders cut in half still restored', () => {
  const masker = buildMasker({ terms: ['Ines Duarte', 'Aurora'], patterns: ['email'] });
  masker.mask('Ines Duarte runs Aurora; write to ines@example.com about [[TERM_9]].');
  const answer = 'Dear [[TERM_1]], [[term_2]] ships [x] to [[ EMAIL_1 ]]. [[TERM_3]] a[[b]] [[[LITERAL_1]]] [[TERM_2]]![[TERM_1]][[TE';
  const expected = masker.unmask(answer);
  assert.equal(expected, 'Dear Ines Duarte, Aurora ships [x] to ines@example.com. [[TERM_3]] a[[b]] [[[TERM_9]]] Aurora!Ines Duarte[[TE');

  const run = (chunks) => {
    const stream = createUnmaskStream(masker);
    let out = '';
    for (const chunk of chunks) {
      out += stream.push(chunk);
      assert.ok(expected.startsWith(out), `emitted text must be a prefix of the answer: ${JSON.stringify(out)}`);
    }
    out += stream.flush();
    assert.equal(stream.flush(), '', 'flushing twice emits nothing more');
    return out;
  };

  assert.equal(run([answer]), expected, 'one chunk');
  assert.equal(run([...answer]), expected, 'one character at a time');
  for (let i = 0; i <= answer.length; i++) {
    assert.equal(run([answer.slice(0, i), answer.slice(i)]), expected, `split at ${i}`);
  }
  // Every pair of split points too, on a shorter answer (the count grows with the square).
  const short = 'A [[TERM_1]] b[[ term_2 ]][[EMAIL_1]] [c] [[T';
  const shortExpected = masker.unmask(short);
  for (let i = 0; i <= short.length; i++) {
    for (let j = i; j <= short.length; j++) {
      const stream = createUnmaskStream(masker);
      const out = stream.push(short.slice(0, i)) + stream.push(short.slice(i, j)) + stream.push(short.slice(j)) + stream.flush();
      assert.equal(out, shortExpected, `split at ${i} and ${j}`);
    }
  }
});

test('the streaming restorer holds back no more than an unfinished placeholder, and only while one could still form', () => {
  const masker = buildMasker({ terms: ['Ines'] });
  masker.mask('Ines');
  const stream = createUnmaskStream(masker);
  // Ordinary text passes straight through.
  assert.equal(stream.push('Hello there, '), 'Hello there, ');
  // An opening bracket could be a placeholder: wait for it…
  assert.equal(stream.push('see ['), 'see ');
  // …and release it the moment it cannot be one.
  assert.equal(stream.push('1] and [['), '[1] and ');
  assert.equal(stream.push('TERM_'), '');
  assert.equal(stream.push('1'), '');
  assert.equal(stream.push(']] next'), 'Ines next');
  assert.equal(stream.flush(), '');

  // Whatever arrives, at most 25 characters are ever withheld (the longest
  // tolerated placeholder is 26), so a long run of brackets cannot stall output.
  const noisy = createUnmaskStream(masker);
  let pushed = 0;
  let emitted = 0;
  for (const chunk of ['[[', '[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[', '[[ term', '   ', '_', '   12345', '6', '7', ' ]', '[[TERM_', '[[TERM_', 'x'.repeat(100), '[[   LITERAL___123456   ]']) {
    pushed += chunk.length;
    emitted += noisy.push(chunk).length;
    assert.ok(pushed - emitted <= 25, `withheld ${pushed - emitted} characters after ${JSON.stringify(chunk)}`);
  }
  emitted += noisy.flush().length;
  assert.equal(emitted, pushed, 'nothing was issued here, so everything comes out as it went in');
});

test('a budget cut is moved off a value that would be masked, so half a name is never left behind', () => {
  const masker = buildMasker({ terms: ['Ines Duarte'], patterns: ['email'] });
  const text = 'Ask Ines Duarte or ines@example.com today';
  const name = text.indexOf('Ines Duarte');
  const mail = text.indexOf('ines@example.com');
  // A cut that is clear of every value stays where it was.
  for (const index of [0, 2, name, name + 'Ines Duarte'.length, mail, text.length]) {
    assert.equal(masker.safeCut(text, index, 'head'), index);
    assert.equal(masker.safeCut(text, index, 'tail'), index);
  }
  // A cut inside one moves to its start (keeping the head) or its end (keeping the tail).
  for (let index = name + 1; index < name + 'Ines Duarte'.length; index++) {
    assert.equal(masker.safeCut(text, index, 'head'), name);
    assert.equal(masker.safeCut(text, index, 'tail'), name + 'Ines Duarte'.length);
  }
  assert.equal(masker.safeCut(text, mail + 4, 'head'), mail);
  assert.equal(masker.safeCut(text, mail + 4, 'tail'), mail + 'ines@example.com'.length);
  assert.deepEqual(masker.entries(), [], 'looking for a cut point records nothing');

  // The first N characters, the way a prompt budget takes them.
  assert.equal(headWithin(masker, text, 9), 'Ask ', 'not "Ask Ines "');
  assert.equal(headWithin(masker, text, 4), 'Ask ');
  assert.equal(headWithin(masker, text, 500), text);
  assert.equal(masker.mask(headWithin(masker, text, 30)), 'Ask [[TERM_1]] or ');
  // Without a masker it is exactly slice(0, max): a local send is cut as it always was.
  assert.equal(headWithin(null, text, 9), text.slice(0, 9));
});

// ------------------------------------------------------------------ config

test('masking applies only to a remote send with masking on and something to mask', () => {
  const on = { privacy: { mask: { enabled: true, terms: ['Ines'], patterns: [] } } };
  assert.equal(maskerForSend(on, { local: true }), null, 'a local endpoint is never altered');
  assert.equal(maskerForSend({ privacy: { mask: { enabled: false, terms: ['Ines'], patterns: ['email'] } } }, { local: false }), null);
  assert.equal(maskerForSend({ privacy: { mask: { enabled: true, terms: [], patterns: [] } } }, { local: false }), null, 'on, but nothing listed');
  assert.equal(maskerForSend({}, { local: false }), null, 'a config from before masking existed');
  assert.equal(maskerForSend(on, { local: false }).mask('Ines'), '[[TERM_1]]');
  assert.equal(maskerForSend({ privacy: { mask: { enabled: true, terms: [], patterns: ['email'] } } }, { local: false }).mask('a@b.org'), '[[EMAIL_1]]');
});

test('privacy.mask config: off by default, tidied on the way in, and bad input refused with a message that never quotes a term', () => {
  const off = { enabled: false, terms: [], patterns: [] };
  assert.deepEqual(DEFAULT_CONFIG.privacy.mask, off);
  assert.deepEqual(normalizeConfig(DEFAULT_CONFIG).privacy.mask, off);
  const current = structuredClone(DEFAULT_CONFIG);
  const update = (mask) => mergeConfigUpdate(current, { privacy: { mask } }).privacy.mask;

  assert.deepEqual(
    update({ enabled: true, terms: ['  Ines Duarte ', 'ines duarte', 'Projeto Âncora', '山田'], patterns: ['phone', 'email', 'email'] }),
    { enabled: true, terms: ['Ines Duarte', 'Projeto Âncora', '山田'], patterns: ['email', 'phone'] },
    'trimmed, case-insensitive duplicates dropped, patterns in their fixed order'
  );
  // A partial update keeps the rest, and the other privacy keys are untouched.
  const listed = mergeConfigUpdate(current, { privacy: { mask: { terms: ['Aurora'] } } });
  const switched = mergeConfigUpdate(listed, { privacy: { mask: { enabled: true } } });
  assert.deepEqual(switched.privacy, { outgoingPreview: 'ask', outgoingPreviewTrusted: [], mask: { enabled: true, terms: ['Aurora'], patterns: [] }, remoteMemory: 'relevant' });

  const secret = 'Q';
  assert.throws(
    () => update({ terms: ['Aurora', secret] }),
    (err) => {
      assert.match(err.message, /privacy\.mask\.terms\[1\] is too short: a term to mask needs at least 2 characters/);
      assert.ok(!err.message.includes(`"${secret}"`) && !/\bQ\b/.test(err.message), 'the message names the position, never the term');
      return true;
    }
  );
  assert.throws(() => update({ terms: ['   '] }), /terms\[0\] is too short/);
  assert.throws(() => update({ terms: ['😀'] }), /terms\[0\] is too short/, 'one character, however many code units it takes');
  assert.throws(() => update({ terms: ['x'.repeat(201)] }), /terms\[0\] is too long: a term to mask may be at most 200 characters/);
  assert.doesNotThrow(() => update({ terms: ['x'.repeat(200)] }));
  assert.throws(() => update({ terms: ['two\nlines'] }), /terms\[0\] must be a single line/);
  assert.throws(() => update({ terms: [42] }), /terms\[0\] must be a string/);
  assert.throws(() => update({ terms: 'Ines' }), /privacy\.mask\.terms must be an array of strings/);
  assert.throws(() => update({ terms: Array.from({ length: 501 }, (_, i) => `term ${i}`) }), /allows at most 500 terms; this list has 501/);
  assert.doesNotThrow(() => update({ terms: Array.from({ length: 500 }, (_, i) => `term ${i}`) }));
  assert.throws(() => update({ patterns: ['ssn'] }), /privacy\.mask\.patterns\[0\] must be one of: email, card, iban, phone/);
  assert.throws(() => update({ patterns: 'email' }), /privacy\.mask\.patterns must be an array/);
  assert.throws(() => update({ enabled: 'yes' }), /privacy\.mask\.enabled must be a boolean/);
  assert.throws(() => update({ surprise: true }), /privacy\.mask contains unknown field "surprise"/);
  assert.throws(() => mergeConfigUpdate(current, { privacy: { mask: [] } }), /privacy\.mask must be an object/);

  // A config file written before masking existed opens with masking off.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-mask-config-'));
  try {
    fs.writeFileSync(path.join(home, 'sovereign.config.json'), JSON.stringify({ privacy: { outgoingPreview: 'off' } }));
    assert.deepEqual(loadConfig(home).privacy, { outgoingPreview: 'off', outgoingPreviewTrusted: [], mask: off, remoteMemory: 'relevant' });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ------------------------------------------------- the real server, mock engines

// A host that reads as remote to isLocalProviderEndpoint and resolves to
// nothing: the stub answers it in-process (the pattern test/outgoing.test.js
// uses). The "model" here answers with whatever `reply(body)` returns, cut
// into three-character deltas so that placeholders arrive in pieces.
const REMOTE_HOST = 'remote-mask-mock.example';
const REMOTE_KEY = 'sk-test-mask-never-shown-0123456789';

function stubRemoteEngine(reply) {
  const requests = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (!url.startsWith(`https://${REMOTE_HOST}/`)) return original(input, init);
    const { pathname } = new URL(url);
    if (pathname === '/v1/models') {
      return new Response(JSON.stringify({ data: [{ id: 'mock-model' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const body = JSON.parse(init.body);
    requests.push({ pathname, raw: init.body, body });
    const { reasoning = '', answer } = reply(body);
    const pieces = (text) => text.match(/[\s\S]{1,3}/g) ?? [];
    const events = [
      ...pieces(reasoning).map((piece) => ({ choices: [{ delta: { reasoning_content: piece } }] })),
      ...pieces(answer).map((piece) => ({ choices: [{ delta: { content: piece } }] })),
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 30, completion_tokens: 12 } },
    ];
    const stream = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  return { requests, restore: () => { globalThis.fetch = original; } };
}

// A local engine: a real HTTP server on loopback speaking Ollama's protocol.
async function startLocalEngine(answer) {
  const bodies = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/api/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ version: '0.0.0-mock' }));
      }
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ models: [{ name: 'llama3', digest: 'sha256:abc123' }] }));
      }
      bodies.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(
        JSON.stringify({ message: { content: answer }, done: false }) + '\n' +
          JSON.stringify({ done: true, done_reason: 'stop', prompt_eval_count: 4, eval_count: 2 }) + '\n'
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    bodies,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function startTempApp(config) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-mask-'));
  fs.writeFileSync(path.join(home, 'sovereign.config.json'), JSON.stringify(config));
  const app = createApp(home, { env: {}, hardware: { detectGpu: async () => null } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return {
    app,
    home,
    async send(method, pathname, body) {
      const res = await fetch(base + pathname, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* SSE or empty */ }
      return { status: res.status, text, body: json };
    },
    async close() {
      await new Promise((resolve) => app.server.close(resolve));
      app.store.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

function parseSse(text) {
  return text
    .split('\n\n')
    .map((block) => {
      let event = 'message';
      const data = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      }
      return data.length ? { event, data: JSON.parse(data.join('\n')) } : null;
    })
    .filter(Boolean);
}

function flatten(parts) {
  return [
    ...(parts.system ? [{ role: 'system', content: parts.system }] : []),
    ...parts.history,
    { role: 'user', content: parts.message },
  ];
}

/** Everything written to the console while `work` runs. */
async function capturingConsole(work) {
  const lines = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug'];
  const originals = Object.fromEntries(methods.map((method) => [method, console[method]]));
  for (const method of methods) console[method] = (...args) => lines.push(args.map(String).join(' '));
  try {
    await work();
  } finally {
    for (const method of methods) console[method] = originals[method];
  }
  return lines.join('\n');
}

const TERMS = ['Ines Duarte', 'Projeto Âncora'];
const IBAN = 'DE89 3704 0044 0532 0130 00';
const EMAIL = 'ines.duarte@example.com';
// What must never be readable in a request to the remote engine, in any case.
const PRIVATE = ['ines duarte', 'duarte', 'projeto âncora', 'âncora', EMAIL, 'example.com', 'de89', '3704 0044'];

function assertNothingPrivate(raw, where) {
  const haystack = raw.toLowerCase();
  // The body is JSON, so non-ASCII letters may be escaped: check both spellings.
  const escaped = JSON.stringify(raw).toLowerCase();
  for (const secret of PRIVATE) {
    assert.ok(!haystack.includes(secret), `"${secret}" reached the remote engine in ${where}`);
    assert.ok(!escaped.includes(JSON.stringify(secret).slice(1, -1)), `"${secret}" reached the remote engine in ${where} (escaped)`);
  }
}

const remoteMaskedConfig = (extra = {}) => ({
  providers: { ollama: { enabled: false }, openai: { enabled: true, baseUrl: `https://${REMOTE_HOST}`, apiKey: REMOTE_KEY } },
  defaults: { provider: 'openai', model: 'mock-model' },
  embeddings: { model: '' },
  memory: { autoExtract: false, extractLocalOnly: false },
  privacy: { mask: { enabled: true, terms: TERMS, patterns: ['email', 'iban'] } },
  ...extra,
});

function seedPrivateWorkspace(store) {
  const persona = store.createPersona({
    name: 'Aide',
    system_prompt: 'You assist Ines Duarte. Cite sources by number.',
    use_memory: true,
    use_knowledge: true,
  });
  store.addMemory('Ines Duarte leads Projeto Âncora from Lisbon.');
  store.addDocument({
    name: 'Projeto Âncora.md',
    size: 80,
    chunks: [{ content: `The Projeto Âncora budget is held at ${IBAN}.`, embedding: null }],
    embedded: false,
  });
  return persona;
}

test('remote chat with masking on: the engine gets no listed term, the browser and the database get the real words, and the declaration is the request', async () => {
  const remote = stubRemoteEngine(() => ({
    reasoning: 'The user means [[TERM_1]] and the [[ term_2 ]] budget.',
    answer: 'Yes: [[TERM_1]] should write to [[EMAIL_1]] about [[term_2]] and quote [[IBAN_1]]. ([[TERM_7]] is not mine.)',
  }));
  const t = await startTempApp(remoteMaskedConfig());
  const question = `Should ines duarte write to ${EMAIL} about the projeto âncora budget?`;
  const restoredAnswer = `Yes: Ines Duarte should write to ${EMAIL} about Projeto Âncora and quote ${IBAN}. ([[TERM_7]] is not mine.)`;
  try {
    const persona = seedPrivateWorkspace(t.app.store);

    const logged = await capturingConsole(async () => {
      // The declaration first, exactly as the web UI asks for it.
      const preview = await t.send('POST', '/api/chat/preview', { message: question, personaId: persona.id });
      assert.equal(preview.status, 200, preview.text);
      const manifest = preview.body;
      assert.equal(manifest.provider.local, false);
      assert.equal(manifest.parts.message, 'Should [[TERM_1]] write to [[EMAIL_1]] about the [[TERM_2]] budget?');
      assert.match(manifest.parts.system, /^You assist \[\[TERM_1\]\]\./);
      assert.equal(manifest.parts.memories[0].content, '[[TERM_1]] leads [[TERM_2]] from Lisbon.');
      assert.equal(manifest.parts.sources[0].title, '[[TERM_2]].md', 'a document title leaves too, so it is masked too');
      assert.equal(manifest.parts.sources[0].excerpt, 'The [[TERM_2]] budget is held at [[IBAN_1]].');
      assertNothingPrivate(JSON.stringify(manifest.parts), 'the declared parts');
      assert.deepEqual(manifest.masked, [
        { placeholder: '[[TERM_1]]', kind: 'term', occurrences: 3 },
        { placeholder: '[[TERM_2]]', kind: 'term', occurrences: 4 },
        { placeholder: '[[IBAN_1]]', kind: 'iban', occurrences: 1 },
        { placeholder: '[[EMAIL_1]]', kind: 'email', occurrences: 1 },
      ]);
      assert.deepEqual(manifest.maskMap, [
        { placeholder: '[[TERM_1]]', value: 'Ines Duarte' },
        { placeholder: '[[TERM_2]]', value: 'Projeto Âncora' },
        { placeholder: '[[IBAN_1]]', value: IBAN },
        { placeholder: '[[EMAIL_1]]', value: EMAIL },
      ]);
      assert.equal(remote.requests.length, 0, 'a preview contacts no engine');

      // The send.
      const chat = await t.send('POST', '/api/chat', { message: question, personaId: persona.id });
      assert.equal(chat.status, 200);
      const events = parseSse(chat.text);
      const meta = events[0].data;
      assert.equal(remote.requests.length, 1);
      const sent = remote.requests[0];

      // 1. Nothing listed, in any case, anywhere in the body the engine received.
      assertNothingPrivate(sent.raw, 'the chat request');
      // 2. Byte for byte what the declaration showed, and occurrences counted from it.
      assert.equal(JSON.stringify(sent.body.messages), JSON.stringify(flatten(manifest.parts)));
      const wire = JSON.stringify(sent.body.messages);
      for (const { placeholder, occurrences } of manifest.masked) {
        assert.equal(wire.split(placeholder).length - 1, occurrences, `${placeholder} occurrences are counted from what left`);
      }
      assert.equal(meta.outgoing.bytes, manifest.totals.bytes);
      assert.equal(meta.outgoing.bytes, Buffer.byteLength(wire, 'utf8'));
      assert.equal(meta.outgoing.masked, 4, 'the receipt counts distinct placeholders');

      // 3. The browser stream carries the person's own words — restored across deltas that cut placeholders in half.
      const answer = events.filter((e) => e.event === 'delta').map((e) => e.data.text).join('');
      const reasoning = events.filter((e) => e.event === 'reasoning').map((e) => e.data.text).join('');
      assert.equal(answer, restoredAnswer);
      assert.equal(reasoning, 'The user means Ines Duarte and the Projeto Âncora budget.');
      assert.ok(events.filter((e) => e.event === 'delta').length > 5, 'the answer really did arrive in pieces');
      const done = events.find((e) => e.event === 'done').data;
      assert.equal(done.reasoningChars, reasoning.length, 'the count is of what was shown');
      assert.deepEqual(events.map((e) => e.event).filter((name, i, all) => name !== all[i - 1]), ['meta', 'reasoning', 'delta', 'done']);
      // The excerpts shown beside the answer are local, so they are real too.
      assert.match(meta.memories[0].excerpt, /Ines Duarte leads Projeto Âncora/);
      assert.equal(meta.sources[0].document, 'Projeto Âncora.md');

      // 4. The database holds the real message and the restored answer — never a placeholder.
      const stored = t.app.store.listMessages(meta.conversationId);
      assert.deepEqual(stored.map((m) => [m.role, m.content]), [['user', question], ['assistant', restoredAnswer]]);
      assert.equal(t.app.store.getConversation(meta.conversationId).title, question.slice(0, 64));

      // A headless channel is masked and restored the same way.
      const ask = await t.send('POST', '/api/ask', { message: `Can Ines Duarte use ${EMAIL} for the Projeto Âncora budget?`, persona: 'Aide' });
      assert.equal(ask.status, 200, ask.text);
      assert.equal(ask.body.answer, restoredAnswer);
      assertNothingPrivate(remote.requests[1].raw, 'the /api/ask request');
    });
    for (const secret of PRIVATE) assert.ok(!logged.toLowerCase().includes(secret), `"${secret}" was written to the console`);
  } finally {
    remote.restore();
    await t.close();
  }
});

test('a history cut that lands inside a listed term does not leave its tail on the wire', async () => {
  const remote = stubRemoteEngine(() => ({ answer: 'Thursday.' }));
  const tail = ' said the launch window is next Thursday';
  const earlier = `Remind me what Ines Duarte${tail}`;
  const reply = 'She said Thursday.';
  // A budget that cuts the oldest turn six characters before the end of the name: "Duarte said…".
  const t = await startTempApp(remoteMaskedConfig({ limits: { historyChars: reply.length + tail.length + 'Duarte'.length } }));
  try {
    const { store } = t.app;
    const persona = store.createPersona({ name: 'Plain', system_prompt: 'Be brief.', use_memory: false, use_knowledge: false });
    const conversation = store.createConversation({ persona_id: persona.id, title: 'launch' });
    store.addMessage({ conversation_id: conversation.id, role: 'user', content: earlier });
    store.addMessage({ conversation_id: conversation.id, role: 'assistant', content: reply });

    const body = { message: 'Which day again?', personaId: persona.id, conversationId: conversation.id };
    const preview = await t.send('POST', '/api/chat/preview', body);
    assert.equal(preview.status, 200, preview.text);
    assert.deepEqual(preview.body.parts.history, [
      { role: 'user', content: tail },
      { role: 'assistant', content: reply },
    ], 'the cut moved to the end of the name instead of through it');
    const chat = await t.send('POST', '/api/chat', body);
    assert.equal(chat.status, 200);
    assertNothingPrivate(remote.requests[0].raw, 'the request with a cut history');
    assert.equal(JSON.stringify(remote.requests[0].body.messages), JSON.stringify(flatten(preview.body.parts)), 'and the declaration is still the request');
    assert.equal(store.listMessages(conversation.id)[0].content, earlier, 'the stored turn is whole and untouched');
  } finally {
    remote.restore();
    await t.close();
  }
});

test('a local endpoint is never masked: the same settings, the real words on the wire, an empty mask list', async () => {
  const local = await startLocalEngine('Ines Duarte it is.');
  const t = await startTempApp({
    providers: { ollama: { enabled: true, baseUrl: local.baseUrl } },
    defaults: { provider: 'ollama', model: 'llama3' },
    embeddings: { model: '' },
    privacy: { mask: { enabled: true, terms: TERMS, patterns: ['email', 'iban'] } },
  });
  try {
    const question = `Ask Ines Duarte (${EMAIL}) about Projeto Âncora and [[TERM_1]].`;
    const preview = await t.send('POST', '/api/chat/preview', { message: question });
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.body.provider.local, true);
    assert.equal(preview.body.parts.message, question, 'shown exactly as written');
    assert.deepEqual(preview.body.masked, []);
    assert.deepEqual(preview.body.maskMap, []);

    const chat = await t.send('POST', '/api/chat', { message: question });
    assert.equal(chat.status, 200);
    const events = parseSse(chat.text);
    assert.equal(events[0].data.outgoing, null, 'nothing left, so there is no receipt and nothing to count');
    assert.equal(local.bodies.length, 1);
    const messages = JSON.parse(local.bodies[0]).messages;
    assert.equal(messages.at(-1).content, question, 'the local engine reads the real message, brackets and all');
    assert.ok(!local.bodies[0].includes('[[TERM_1]]"') || messages.at(-1).content.includes('[[TERM_1]]'), 'no placeholder was issued');
    assert.ok(!/\[\[(EMAIL|IBAN|LITERAL)_\d+\]\]/.test(local.bodies[0]));
    assert.equal(events.filter((e) => e.event === 'delta').map((e) => e.data.text).join(''), 'Ines Duarte it is.');
  } finally {
    await t.close();
    await local.close();
  }
});

test('memory written by a remote model: the prompt leaves masked and the stored facts are the real ones', async () => {
  // Writing memory is two calls when a proposed fact overlaps what is already
  // known (ADR-28): the extraction, then one reconcile call that quotes the
  // overlapping memories. Both leave for the same remote host.
  const isReconcile = (body) => body.messages.at(-1).content.startsWith('New fact 1:');
  const remote = stubRemoteEngine((body) => {
    if (isReconcile(body)) return { answer: '1: add\n' };
    return body.messages.at(-1).content.includes('Imported conversation')
      ? { answer: '- [[TERM_1]] is moving the [[TERM_2]] team to Porto\n' }
      : { answer: '- [[TERM_1]] moved [[TERM_2]] to Lisbon\n- [[TERM_1]] prefers trains to planes\n' };
  });
  const extractions = () => remote.requests.filter((request) => !isReconcile(request.body));
  const reconciles = () => remote.requests.filter((request) => isReconcile(request.body));
  const t = await startTempApp(remoteMaskedConfig());
  try {
    const { store, config } = t.app;
    store.addMemory('Ines Duarte prefers trains to planes');

    // After a chat exchange.
    await autoExtractMemories({
      store,
      config,
      providerId: 'openai',
      model: 'mock-model',
      userMessage: `Ines Duarte moved Projeto Âncora to Lisbon; confirm to ${EMAIL}.`,
      assistantReply: 'Noted for Ines Duarte.',
    });
    assert.equal(extractions().length, 1);
    assertNothingPrivate(extractions()[0].raw, 'the extraction request');
    // The new fact shares a name with a known note, so the note is quoted to
    // the writer a second time, for the verdict: masked there as well.
    assert.equal(reconciles().length, 1);
    assertNothingPrivate(reconciles()[0].raw, 'the reconcile request');
    assert.match(reconciles()[0].body.messages.at(-1).content, /^New fact 1: \[\[TERM_\d\]\] moved \[\[TERM_\d\]\] to Lisbon\nExisting memories for new fact 1:\n1\. \[\[TERM_\d\]\] prefers trains to planes$/);
    assert.match(extractions()[0].body.messages.at(-1).content, /Already known:\n- \[\[TERM_1\]\] prefers trains to planes\n\nExchange:\nUser: \[\[TERM_1\]\] moved \[\[TERM_2\]\] to Lisbon; confirm to \[\[EMAIL_1\]\]\./);
    const afterExtract = store.listMemories();
    assert.deepEqual(
      afterExtract.map((m) => m.content),
      ['Ines Duarte prefers trains to planes', 'Ines Duarte moved Projeto Âncora to Lisbon'],
      'restored before storing, and the fact already known is recognised as known once restored'
    );
    assert.equal(afterExtract[1].origin, 'extracted');
    assert.equal(afterExtract[1].author_provider, 'openai');

    // Distilling an imported conversation.
    const conversation = store.createConversation({ title: 'Ines Duarte / Projeto Âncora move' });
    store.addMessage({ conversation_id: conversation.id, role: 'user', content: 'Ines Duarte is moving the Projeto Âncora team to Porto.' });
    store.addMessage({ conversation_id: conversation.id, role: 'assistant', content: 'Understood.' });
    const added = await distillConversationMemories({ store, config, conversation, messages: store.listMessages(conversation.id) });
    assert.deepEqual(added, ['Ines Duarte is moving the Projeto Âncora team to Porto']);
    assertNothingPrivate(extractions()[1].raw, 'the distillation request');
    assert.match(extractions()[1].body.messages.at(-1).content, /Imported conversation "\[\[TERM_1\]\] \/ \[\[TERM_2\]\] move"/, 'the title leaves masked too');
    const all = store.listMemories().map((m) => m.content);
    assert.equal(all.at(-1), 'Ines Duarte is moving the Projeto Âncora team to Porto');
    assert.ok(all.every((content) => !content.includes('[[')), 'no placeholder is ever stored as memory');

    // The extraction prompt keeps the first 2,000 characters of the message.
    // A cut through a name must not leave the first half of it in the prompt.
    await autoExtractMemories({
      store,
      config,
      providerId: 'openai',
      model: 'mock-model',
      userMessage: `${'x'.repeat(1995)} Ines Duarte agreed.`,
      assistantReply: 'Noted.',
    });
    assertNothingPrivate(extractions()[2].raw, 'the extraction request with a cut message');
    assert.ok(!extractions()[2].raw.toLowerCase().includes('ines'), 'not even the first name the cut would have left');
    for (const request of remote.requests) assertNothingPrivate(request.raw, 'every request the writer received');
    assert.match(extractions()[2].body.messages.at(-1).content, /User: x{1995} \nAssistant \(context only, not a source of facts\): Noted\./);
  } finally {
    remote.restore();
    await t.close();
  }
});

test('memory written by a local model is untouched by masking: the real prompt goes in and the facts are stored as returned', async () => {
  const local = await startLocalEngine('- Ines Duarte moved Projeto Âncora to Lisbon\n');
  const t = await startTempApp({
    providers: { ollama: { enabled: true, baseUrl: local.baseUrl } },
    defaults: { provider: 'ollama', model: 'llama3' },
    embeddings: { model: '' },
    privacy: { mask: { enabled: true, terms: TERMS, patterns: ['email', 'iban'] } },
  });
  try {
    const { store, config } = t.app;
    await autoExtractMemories({ store, config, userMessage: 'Ines Duarte moved Projeto Âncora to Lisbon.', assistantReply: 'Noted.' });
    assert.equal(local.bodies.length, 1);
    const prompt = JSON.parse(local.bodies[0]).messages.at(-1).content;
    assert.match(prompt, /User: Ines Duarte moved Projeto Âncora to Lisbon\./);
    assert.ok(!prompt.includes('[['), 'nothing was substituted on the way to a local engine');
    assert.deepEqual(store.listMemories().map((m) => m.content), ['Ines Duarte moved Projeto Âncora to Lisbon']);
  } finally {
    await t.close();
    await local.close();
  }
});

test('GET /api/config still hides API keys and returns the terms; a refused update saves nothing', async () => {
  const t = await startTempApp({
    providers: { ollama: { enabled: true, baseUrl: 'http://localhost:11434' } },
    defaults: { provider: 'ollama', model: 'llama3' },
    embeddings: { model: '' },
  });
  try {
    const saved = await t.send('PUT', '/api/config', {
      providers: { anthropic: { enabled: true, apiKey: 'sk-ant-secret-0123456789' } },
      privacy: { mask: { enabled: true, terms: ['Ines Duarte', ' Projeto Âncora '], patterns: ['card', 'email'] } },
    });
    assert.equal(saved.status, 200, saved.text);
    const shown = await t.send('GET', '/api/config');
    assert.equal(shown.status, 200);
    assert.ok(!shown.text.includes('sk-ant-secret'), 'the key never reaches the browser');
    assert.ok(shown.body.providers.anthropic.apiKey.includes('••'));
    assert.deepEqual(shown.body.privacy.mask, { enabled: true, terms: ['Ines Duarte', 'Projeto Âncora'], patterns: ['email', 'card'] }, 'the list is shown as it is: Settings has to display it');

    // Saving the Settings form back — masked key and all — keeps both.
    const again = await t.send('PUT', '/api/config', { providers: { anthropic: shown.body.providers.anthropic }, privacy: shown.body.privacy });
    assert.equal(again.status, 200, again.text);
    assert.equal(t.app.config.providers.anthropic.apiKey, 'sk-ant-secret-0123456789');
    assert.deepEqual(t.app.config.privacy.mask.terms, ['Ines Duarte', 'Projeto Âncora']);

    // A bad list is refused whole, with its position, and nothing changes.
    const bad = await t.send('PUT', '/api/config', { privacy: { mask: { terms: ['Aurora', 'Z'] } } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /privacy\.mask\.terms\[1\] is too short/);
    const typo = await t.send('PUT', '/api/config', { privacy: { mask: { patterns: ['emails'] } } });
    assert.equal(typo.status, 400);
    assert.match(typo.body.error, /patterns\[0\] must be one of: email, card, iban, phone/);
    assert.deepEqual((await t.send('GET', '/api/config')).body.privacy.mask, { enabled: true, terms: ['Ines Duarte', 'Projeto Âncora'], patterns: ['email', 'card'] });

    // Where the list lives: the config file on this machine, as plain text, and nowhere in an export.
    assert.match(fs.readFileSync(path.join(t.home, 'sovereign.config.json'), 'utf8'), /"Projeto Âncora"/);
    const exported = await t.send('GET', '/api/export');
    assert.ok(!exported.text.includes('Projeto Âncora'), 'configuration, the list included, is not part of an export');
  } finally {
    await t.close();
  }
});

// ---------------------------------------------------------------------- UI

test('the web UI is wired: the settings block and its two sentences, the dialog disclosure, the receipt, the demo fixtures', () => {
  const appJs = pub('app.js');
  const html = pub('app.html');
  const css = pub('style.css');
  const demo = pub('demo-api.js');
  assert.doesNotThrow(() => new vm.Script(appJs, { filename: 'public/app.js' }));
  assert.doesNotThrow(() => new vm.Script(demo, { filename: 'public/demo-api.js' }));

  // Settings: switch, list, four patterns, and the two sentences — what it does, and what it is not.
  for (const id of ['mask-settings', 'cfg-mask-enabled', 'cfg-mask-terms', 'cfg-mask-email', 'cfg-mask-card', 'cfg-mask-iban', 'cfg-mask-phone', 'mask-what', 'mask-limit']) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  assert.ok(html.indexOf('id="outgoing-settings"') < html.indexOf('id="mask-settings"'), 'beside the outgoing-preview setting');
  assert.ok(html.indexOf('id="mask-settings"') < html.indexOf('id="export-btn"'), 'inside Data & privacy');
  assert.match(html, /<strong id="mask-heading">Mask private terms<\/strong>/);
  assert.match(html, /<label class="switch"><input type="checkbox" id="cfg-mask-enabled"/);
  assert.match(html, /<textarea id="cfg-mask-terms"/);
  for (const pattern of MASK_PATTERNS) assert.match(html, new RegExp(`data-mask-pattern="${pattern}"`), `a checkbox for ${pattern}`);
  assert.ok(html.includes(
    'Before a message goes to a remote provider, every term on this list and every match of a ticked pattern is replaced with a placeholder such as [[TERM_1]], and the placeholders in the answer are turned back into your words on this machine.'
  ));
  assert.ok(html.includes(
    'This is substitution of the listed terms and matched patterns only, not anonymisation: anything you have not listed still leaves as written, and the surrounding text can still identify a person.'
  ));
  assert.match(html, /A number written without \+ is not matched\./, 'the phone limit is said where it is ticked');
  // Never described as more than it is.
  const block = html.slice(html.indexOf('id="mask-settings"'), html.indexOf('id="export-btn"'));
  assert.doesNotMatch(block, /anonymi[sz]ed|anonymous|de-identif|redact|PII|guarantee/i);

  assert.match(appJs, /\$\('#cfg-mask-enabled'\)\.checked = Boolean\(mask\.enabled\)/);
  assert.match(appJs, /\$\('#cfg-mask-terms'\)\.value = \(mask\.terms \|\| \[\]\)\.join\('\\n'\)/);
  assert.match(appJs, /mask: maskSettingsFromForm\(\)/, 'saved with the rest of privacy');
  assert.match(appJs, /terms: \$\('#cfg-mask-terms'\)\.value\.split\('\\n'\)\.map\(\(line\) => line\.trim\(\)\)\.filter\(Boolean\)/, 'one term per line, blank lines dropped');

  // The dialog: the count, and the disclosure of placeholder → value, as text.
  for (const id of ['outgoing-masked', 'outgoing-masked-summary', 'outgoing-masked-list']) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, /<details id="outgoing-masked"[^>]*hidden>/, 'hidden until there is something to say');
  assert.ok(html.indexOf('id="outgoing-parts"') < html.indexOf('id="outgoing-masked"') && html.indexOf('id="outgoing-masked"') < html.indexOf('id="outgoing-send"'));
  assert.match(appJs, /renderOutgoingParts\(manifest\.parts \|\| \{\}, manifest\.memoryPolicy\);\s*renderOutgoingMasked\(manifest\);/);
  assert.match(appJs, /\$\{countLabel\(masked\.length, 'item'\)\} masked · the values stay on this machine/);
  assert.match(appJs, /: '0 items masked'/, 'with masking on and nothing matched, that is said');
  assert.match(appJs, /placeholder\.textContent = item\.placeholder/);
  assert.match(appJs, /value\.textContent = values\.has\(item\.placeholder\)/, 'values are rendered as text, never markup');
  const render = appJs.slice(appJs.indexOf('function renderOutgoingMasked'), appJs.indexOf('async function trustProvider'));
  assert.doesNotMatch(render, /innerHTML = [^']/, 'nothing user-controlled reaches innerHTML');
  // Approving and cancelling are untouched.
  assert.match(html, /<button id="outgoing-cancel"[^>]*value="cancel"/);
  assert.match(html, /<button id="outgoing-send"[^>]*value="send"/);

  // The receipt mentions the count only when there is one.
  assert.match(appJs, /if \(metadata\?\.outgoing\?\.masked > 0\) metaBits\.push\(`\$\{countLabel\(metadata\.outgoing\.masked, 'item'\)\} masked`\)/);

  assert.doesNotMatch(html, /\son[a-z]+="/i, 'CSP forbids inline handlers');
  assert.match(css, /\.outgoing-masked \{/);
  assert.match(css, /\.mask-patterns \{/);

  // The public demo answers with the same shapes.
  assert.match(demo, /mask: \{ enabled: false, terms: \[\], patterns: \[\] \}/);
  assert.match(demo, /masked: \[\],\s+maskMap: \[\],/);
});
