/**
 * Reversible substitution of private values before a remote send (ADR-29).
 *
 * A list the person owns, plus a few strict patterns, is replaced with
 * placeholders such as [[TERM_1]] on the way out and put back, on this
 * machine, in what the model answers. Pure and dependency-free: no I/O, no
 * model, nothing learned or guessed.
 *
 * What this is NOT, so nobody describes it as more:
 * - It is not anonymisation and not a PII detector. Only the listed terms and
 *   the matches of the ticked patterns are substituted. Anything else leaves
 *   as written, and the surrounding text can still identify a person.
 * - A listed term is matched as a whole word, ignoring case. A misspelling, an
 *   inflected form ("Duartes"), an abbreviation or a nickname is a different
 *   string and leaves as written unless it is listed too. (In scripts written
 *   without spaces between words — Chinese, Japanese, Korean, Thai, Lao,
 *   Khmer, Burmese — there is no word to be whole, so a listed term is
 *   matched wherever it occurs, which can also catch it inside a longer word.)
 * - Case is folded the way a `u`-flag regular expression folds it (simple
 *   folding): "ß" does not match "SS".
 * - The patterns are deliberately narrow (see each one below). A phone number
 *   written without "+", an IBAN with irregular spacing, or a card number
 *   split across lines is not matched.
 * - Text that was already cut before it got here keeps its cut. Knowledge is
 *   stored in chunks; a listed term that straddles two chunks is two
 *   fragments, and fragments are not matched. (Cuts made while assembling a
 *   request — history, notes, transcripts — are moved off a value: see
 *   `safeCut`.)
 * - A placeholder comes back only when the model reproduces it. One the model
 *   rewrites beyond the tolerated forms ("TERM 1" without brackets, say)
 *   stays a placeholder in the answer; the person sees it, nothing leaks.
 */

/** Pattern names accepted in `privacy.mask.patterns`; each is off unless listed. */
export const MASK_PATTERNS = Object.freeze(['email', 'card', 'iban', 'phone']);

// `literal` stands for text that already looked like one of our placeholders
// before masking. It is swapped out like any other value so that every
// placeholder-shaped token in the outgoing text is one this masker issued and
// restores to exactly one thing — the person's own "[[TERM_1]]" survives the
// round trip instead of being "restored" into somebody's name.
const KINDS = ['term', ...MASK_PATTERNS, 'literal'];
const KIND_NAMES = KINDS.map((kind) => kind.toUpperCase());

// The forms `unmask` accepts: the issued "[[TERM_1]]" plus what models do to
// it — changed case and a few spaces inside the brackets. Every quantifier is
// bounded so the streaming restorer knows the longest thing it may have to
// wait for.
const INNER_SPACE = 3;
const NUMBER_DIGITS = 6;
const PLACEHOLDER = new RegExp(
  `\\[\\[\\s{0,${INNER_SPACE}}(${KIND_NAMES.join('|')})[\\s_]{0,${INNER_SPACE}}(\\d{1,${NUMBER_DIGITS}})\\s{0,${INNER_SPACE}}\\]\\]`,
  'gi'
);
const LONGEST_KIND = Math.max(...KIND_NAMES.map((name) => name.length));
const MAX_PLACEHOLDER_LENGTH = 2 + INNER_SPACE + LONGEST_KIND + INNER_SPACE + NUMBER_DIGITS + INNER_SPACE + 2;

// Matches a string that could still grow into a placeholder: "[", "[[TE",
// "[[TERM_1", "[[term 1 ]" … and never a finished one.
const KIND_STARTS = [...new Set(KIND_NAMES.flatMap((name) => Array.from({ length: name.length - 1 }, (_, i) => name.slice(0, i + 1))))];
const PLACEHOLDER_PREFIX = new RegExp(
  `^\\[(?:\\[\\s{0,${INNER_SPACE}}(?:(?:${KIND_STARTS.join('|')})|(?:${KIND_NAMES.join('|')})[\\s_]{0,${INNER_SPACE}}(?:\\d{1,${NUMBER_DIGITS}}\\s{0,${INNER_SPACE}}\\]?)?)?)?$`,
  'i'
);

// Scripts that do not put spaces between words. A character from one of them
// never counts as "the rest of a word": 山田太郎 is matched inside 山田太郎さんに,
// and "Ines" is matched in "Inesさん". Requiring a word boundary there would
// silently skip nearly every occurrence. Written as code point ranges, not as
// \p{Script=…} classes, which were several times slower to compile and run.
const UNSPACED =
  '[' +
  '\\u0E00-\\u0EFF' + // Thai, Lao
  '\\u1000-\\u109F\\uA9E0-\\uA9FF\\uAA60-\\uAA7F' + // Myanmar
  '\\u1780-\\u17FF\\u19E0-\\u19FF' + // Khmer
  '\\u1100-\\u11FF\\u3130-\\u318F\\uA960-\\uA97F\\uAC00-\\uD7FF' + // Hangul
  '\\u3040-\\u30FF\\u31F0-\\u31FF\\uFF66-\\uFF9F' + // Hiragana, Katakana
  '\\u3100-\\u312F\\u31A0-\\u31BF' + // Bopomofo
  '\\u2E80-\\u2FDF\\u3005-\\u3007\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF\\u{20000}-\\u{3FFFF}' + // Han
  ']';
const spaced = (set) => `(?:(?!${UNSPACED})[${set}])`;
const WORD_CHAR = spaced('\\p{L}\\p{N}\\p{M}_');
const STARTS_WITH_WORD_CHAR = new RegExp(`^${WORD_CHAR}`, 'u');
const ENDS_WITH_WORD_CHAR = new RegExp(`${WORD_CHAR}$`, 'u');
// The two word-boundary tests, shared by every term (sticky: asked at one index).
const NOT_AFTER_WORD_CHAR = new RegExp(`(?<!${WORD_CHAR})`, 'yu');
const NOT_BEFORE_WORD_CHAR = new RegExp(`(?!${WORD_CHAR})`, 'yu');

const EMAIL_SHAPE = new RegExp(
  `(?<!${spaced('\\p{L}\\p{N}_%+-')})${spaced('\\p{L}\\p{N}_%+-')}${spaced('\\p{L}\\p{N}._%+-')}{0,63}@` +
    `(?:${spaced('\\p{L}\\p{N}')}(?:${spaced('\\p{L}\\p{N}-')}{0,61}${spaced('\\p{L}\\p{N}')})?\\.)+` +
    `${spaced('\\p{L}')}${spaced('\\p{L}\\p{N}-')}{0,61}${spaced('\\p{L}\\p{N}')}`,
  'gu'
);
const CARD_SHAPE = /(?<!\d[ -]?)\d(?:[ -]?\d){12,18}(?![ -]?\d)/g;
const IBAN_SHAPE =
  /(?<![A-Za-z0-9])[A-Za-z]{2}\d{2}(?:[A-Za-z0-9]{11,30}|(?: [A-Za-z0-9]{4}){2,7}(?: [A-Za-z0-9]{1,4})?)(?![A-Za-z0-9])/g;
const PHONE_SHAPE = new RegExp(`(?<!${WORD_CHAR}|\\+)\\+[1-9](?:[ ()-]{0,2}\\d){7,14}(?!\\d)`, 'gu');

/*
 * The patterns. Each finds candidates with a bounded regular expression (no
 * unbounded nesting, so a hostile paste cannot stall the event loop) and,
 * where the format has a checksum, keeps only the candidates that pass it.
 */
const PATTERN_FINDERS = {
  // local@domain.tld. No checksum exists for an address, so the shape is the
  // whole test: a local part of at most 64 characters, dot-separated domain
  // labels that neither start nor end with a hyphen, and a final label of two
  // or more characters that starts with a letter. Letters of any spaced
  // script count ("josé@…"), so an address is not cut at an accent.
  email(text) {
    return [...text.matchAll(EMAIL_SHAPE)].map((found) => ({
      start: found.index,
      end: found.index + found[0].length,
      key: found[0].toLowerCase(),
    }));
  },

  // 13 to 19 digits, single spaces or dashes allowed between them, not part of
  // a longer run of digits, and Luhn-valid. Two limits. One in ten random
  // numbers of that length passes Luhn, so a long order number or a
  // millisecond timestamp is occasionally masked as a card; that costs the
  // model a number it could have read, and it is restored in the answer like
  // any other value. And a card number written one space or dash away from
  // another number (two cards in a row, "ref 12 4111 1111…") reads as one
  // longer run and is NOT matched: guessing where a card starts inside a run
  // of digits would mask tables of ordinary numbers.
  card(text) {
    const spans = [];
    for (const found of text.matchAll(CARD_SHAPE)) {
      const digits = found[0].replace(/\D/g, '');
      if (luhnValid(digits)) spans.push({ start: found.index, end: found.index + found[0].length, key: digits });
    }
    return spans;
  },

  // Two letters, two check digits, then 11 to 30 letters or digits (15 to 34
  // characters in all), written without spaces or in the printed form — groups
  // of four separated by single spaces — and valid under ISO 13616 mod-97.
  // When the printed form is followed by more four-character words, the
  // longest valid reading wins and shorter ones are tried group by group.
  // Limit: there is no table of per-country lengths here, so a random
  // IBAN-shaped token passes with probability 1/97.
  iban(text) {
    const spans = [];
    for (const found of text.matchAll(IBAN_SHAPE)) {
      let candidate = found[0];
      while (candidate) {
        const compact = candidate.replace(/ /g, '').toUpperCase();
        if (compact.length < 15) break;
        if (compact.length <= 34 && mod97Valid(compact)) {
          spans.push({ start: found.index, end: found.index + candidate.length, key: compact });
          break;
        }
        const lastSpace = candidate.lastIndexOf(' ');
        candidate = lastSpace === -1 ? '' : candidate.slice(0, lastSpace);
      }
    }
    return spans;
  },

  // International format only: "+", a country code that does not start with
  // 0, 8 to 15 digits in all, with spaces, dashes and parentheses allowed
  // between them. Nothing looser: a national number such as "(415) 555-0132"
  // has no checksum and looks like any other number, so matching it would
  // mask dates, amounts and part numbers. It is left alone, and the person is
  // told so. Limit: a signed integer written "+12345678" matches.
  phone(text) {
    return [...text.matchAll(PHONE_SHAPE)].map((found) => ({
      start: found.index,
      end: found.index + found[0].length,
      key: `+${found[0].replace(/\D/g, '')}`,
    }));
  },
};

/**
 * One masker per outgoing request, shared by every part of that request, so
 * the same value gets the same placeholder in the system prompt, the history
 * and the new message.
 *
 * - `terms`: the person's own list. Whole-word (where the term starts and ends
 *   with a letter, digit or underscore), case-insensitive, longest first, and
 *   whitespace inside a term matches any run of whitespace. One listed term is
 *   one placeholder however the text capitalises it, so the model can tell it
 *   is one thing; the price is that it is restored with the spelling in the
 *   list, not the capitalisation of each occurrence.
 * - `patterns`: any of MASK_PATTERNS. A value written two ways ("4111 1111…"
 *   and "4111-1111…") is one placeholder too, restored the way it was written
 *   the first time it appeared in this request.
 *
 * Where a term and a pattern match (or two terms) overlap, the whole
 * overlapping stretch becomes one placeholder, so no fragment of either is
 * left readable ("duarte" listed and "ines.duarte@example.com" matched as an
 * email leaves neither "ines." nor "@example.com" behind).
 */
export function buildMasker({ terms = [], patterns = [] } = {}) {
  for (const name of patterns) {
    if (!MASK_PATTERNS.includes(name)) throw new Error(`Unknown mask pattern "${name}" — use any of: ${MASK_PATTERNS.join(', ')}`);
  }
  const termMatcher = prepareTerms(terms);
  const finders = MASK_PATTERNS.filter((name) => patterns.includes(name));

  const byKey = new Map(); // what a value is → its entry
  const byName = new Map(); // "TERM_1" → its entry
  const counters = {};

  function findRegions(text) {
    const candidates = [];
    for (const found of text.matchAll(PLACEHOLDER)) {
      candidates.push({ start: found.index, end: found.index + found[0].length, kind: 'literal', key: `literal\0${found[0]}` });
    }
    if (termMatcher) {
      for (const { start, end, termIndex } of findTerms(termMatcher, text)) {
        candidates.push({ start, end, kind: 'term', key: `term\0${termIndex}`, value: termMatcher.listed[termIndex] });
      }
    }
    for (const kind of finders) {
      for (const span of PATTERN_FINDERS[kind](text)) candidates.push({ ...span, kind, key: `${kind}\0${span.key}` });
    }
    return mergeOverlapping(candidates);
  }

  function placeholderFor(region, text) {
    // A stretch stitched from several overlapping matches is its own value.
    const key = region.key ?? `${region.kind}\0=${text}`;
    const value = region.value ?? text;
    let entry = byKey.get(key);
    if (!entry) {
      const number = (counters[region.kind] = (counters[region.kind] ?? 0) + 1);
      const name = `${region.kind.toUpperCase()}_${number}`;
      entry = { placeholder: `[[${name}]]`, kind: region.kind, value, occurrences: 0 };
      byKey.set(key, entry);
      byName.set(name, entry);
    }
    entry.occurrences += 1;
    return entry.placeholder;
  }

  return {
    /** The text as it may leave: every listed term and pattern match replaced by its placeholder. */
    mask(text) {
      const source = String(text ?? '');
      let out = '';
      let at = 0;
      for (const region of findRegions(source)) {
        out += source.slice(at, region.start) + placeholderFor(region, source.slice(region.start, region.end));
        at = region.end;
      }
      return out + source.slice(at);
    },

    /**
     * Put the values back. A placeholder this masker never issued — a number
     * the model invented, or brackets around something else — is left as is.
     */
    unmask(text) {
      return String(text ?? '').replace(PLACEHOLDER, (found, kind, number) => {
        const entry = byName.get(`${kind.toUpperCase()}_${Number(number)}`);
        return entry ? entry.value : found;
      });
    },

    /** Everything substituted so far, in order of first appearance: { placeholder, kind, value, occurrences }. */
    entries() {
      return [...byName.values()].map((entry) => ({ ...entry }));
    },

    /**
     * Text is cut to a budget before it is sent (history, notes, transcripts).
     * A cut that lands inside a value this masker would substitute leaves
     * half of it readable — "…es Duarte" — and half a value is not matched.
     * Given where a cut is intended, this returns where to cut instead: the
     * same place when it is clear of every value, otherwise the start of the
     * straddled value (`keep: 'head'`, for text.slice(0, cut)) or its end
     * (`keep: 'tail'`, for text.slice(cut)), so the whole value goes. Nothing
     * is recorded: this only looks.
     */
    safeCut(text, index, keep) {
      for (const region of findRegions(String(text ?? ''))) {
        if (region.start >= index) break;
        if (index < region.end) return keep === 'head' ? region.start : region.end;
      }
      return index;
    },
  };
}

/**
 * `text` cut to at most `max` characters from its start, the way a prompt
 * budget cuts it — and, when a masker is in play, never through the middle of
 * a value it would substitute. Without a masker this is text.slice(0, max).
 */
export function headWithin(masker, text, max) {
  if (text.length <= max) return text;
  return text.slice(0, masker ? masker.safeCut(text, max, 'head') : max);
}

/**
 * The masker for one send, or null when the send is not to be altered: the
 * endpoint is local (nothing leaves, so nothing is touched), masking is
 * switched off, or there is nothing listed and no pattern ticked.
 */
export function maskerForSend(config, { local }) {
  const settings = config?.privacy?.mask;
  if (local || !settings?.enabled) return null;
  const terms = settings.terms ?? [];
  const patterns = settings.patterns ?? [];
  if (terms.length === 0 && patterns.length === 0) return null;
  return buildMasker({ terms, patterns });
}

/**
 * Restore placeholders in a stream whose deltas may cut one in half.
 * `push(chunk)` returns the text that is safe to show now; `flush()` returns
 * whatever was still being held when the stream ended. Text is held back only
 * while its tail could still grow into a placeholder — never more than one
 * character short of the longest placeholder form `unmask` accepts — so
 * nothing is shown twice and nothing is dropped.
 */
export function createUnmaskStream(masker) {
  let held = '';
  return {
    push(chunk) {
      const buffer = held + String(chunk ?? '');
      const cut = heldFrom(buffer);
      held = buffer.slice(cut);
      return masker.unmask(buffer.slice(0, cut));
    },
    flush() {
      const rest = masker.unmask(held);
      held = '';
      return rest;
    },
  };
}

// Index of the first "[" in the tail from which the rest of the buffer is an
// unfinished placeholder, or the buffer's length when there is none.
function heldFrom(buffer) {
  const windowStart = Math.max(0, buffer.length - (MAX_PLACEHOLDER_LENGTH - 1));
  for (let at = buffer.indexOf('[', windowStart); at !== -1; at = buffer.indexOf('[', at + 1)) {
    if (PLACEHOLDER_PREFIX.test(buffer.slice(at))) return at;
  }
  return buffer.length;
}

// The person's list, prepared once per list (the config keeps the same array
// until Settings are saved). One regular expression holding 500 terms took
// seconds to compile, and trying terms one by one took seconds on a long
// conversation, so the list is walked as a prefix tree that is built only
// where the text leads: a state is "these terms, this far in", and the step
// from a state on a character is worked out the first time that character is
// met there and remembered.
//
// Whether a character continues a term is asked of the regular-expression
// engine (`iu` flags), never of toLowerCase(), so case is folded one way
// everywhere and no listed term is skipped over a folding disagreement.
//
// Each term is entered with its composed and decomposed Unicode spelling
// ("ê" can be one code point or two).
const WHITESPACE_RUN = '\\s+';
const STATE_LIMIT = 50_000;
const preparedTerms = new WeakMap();
function prepareTerms(terms) {
  if (preparedTerms.has(terms)) return preparedTerms.get(terms);
  const seen = new Set();
  const listed = [];
  const spellings = [];
  for (const raw of terms) {
    const term = String(raw ?? '').trim();
    const folded = term.toLowerCase().split(/\s+/).join(' ');
    if (!term || seen.has(folded)) continue;
    seen.add(folded);
    listed.push(term);
    for (const spelling of new Set([term, term.normalize('NFC'), term.normalize('NFD')])) {
      spellings.push({
        termIndex: listed.length - 1,
        tokens: termTokens(spelling),
        wordStart: STARTS_WITH_WORD_CHAR.test(spelling),
        wordEnd: ENDS_WITH_WORD_CHAR.test(spelling),
      });
    }
  }
  const prepared = spellings.length > 0 ? { listed, spellings, tokenTests: new Map(), states: 0, anywhere: null, afterBoundary: null } : null;
  if (prepared) resetStates(prepared);
  preparedTerms.set(terms, prepared);
  return prepared;
}

// Two starting points: every term (at a place where a word may start), and
// only the terms that do not begin with a word character (anywhere else).
function resetStates(prepared) {
  const fresh = (spellings) => makeState(spellings.map((spelling) => ({ spelling, matched: 0, inWhitespace: false })));
  prepared.states = 0;
  prepared.afterBoundary = fresh(prepared.spellings);
  prepared.anywhere = fresh(prepared.spellings.filter((spelling) => !spelling.wordStart));
}

function makeState(items) {
  return {
    items,
    // Spellings that end exactly here, the earliest-listed term first.
    complete: items
      .filter((item) => item.matched === item.spelling.tokens.length)
      .map((item) => item.spelling)
      .sort((a, b) => a.termIndex - b.termIndex),
    next: new Map(), // code point → the state after it, or null when no term goes on
  };
}

// A term as regular-expression pieces: one per character, with any run of
// whitespace inside the term standing for any run of whitespace in the text.
function termTokens(spelling) {
  return spelling
    .split(/(\s+)/)
    .flatMap((piece) => (/^\s+$/.test(piece) ? [WHITESPACE_RUN] : [...piece].map((char) => char.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'))));
}

function step(prepared, state, codePoint) {
  let next = state.next.get(codePoint);
  if (next === undefined) {
    const char = String.fromCodePoint(codePoint);
    const fits = (token) => {
      let test = prepared.tokenTests.get(token);
      if (!test) prepared.tokenTests.set(token, (test = new RegExp(`^(?:${token})$`, 'iu')));
      return test.test(char);
    };
    const items = [];
    for (const item of state.items) {
      if (item.inWhitespace && fits(WHITESPACE_RUN)) {
        items.push(item); // more of the same run of whitespace
        continue;
      }
      const token = item.spelling.tokens[item.matched];
      if (token !== undefined && fits(token)) {
        items.push({ spelling: item.spelling, matched: item.matched + 1, inWhitespace: token === WHITESPACE_RUN });
      }
    }
    next = items.length > 0 ? makeState(items) : null;
    state.next.set(codePoint, next);
    prepared.states += 1;
  }
  return next;
}

// Every place a listed term matches `text`, overlapping ones included ("New
// York" and "York City Bank" in "New York City Bank"): each character is a
// possible start, whatever was found before it. At one start the longest
// match wins, so "Ines Duarte" is taken before "Ines".
function findTerms(prepared, text) {
  // The person's own text decides how many states exist; a paste of noise
  // must not grow them without bound. Starting over costs time, not answers.
  if (prepared.states > STATE_LIMIT) resetStates(prepared);
  const found = [];
  for (let start = 0; start < text.length; ) {
    const first = text.codePointAt(start);
    const width = first > 0xffff ? 2 : 1;
    let state = step(prepared, prepared.afterBoundary, first);
    // Whole word: a term that starts with a word character must not continue one.
    if (state && !matchesAt(NOT_AFTER_WORD_CHAR, text, start)) state = step(prepared, prepared.anywhere, first);
    let end = -1;
    let termIndex = -1;
    for (let at = start + width; state; ) {
      for (const spelling of state.complete) {
        // …and one that ends with a word character must not be continued.
        if (spelling.wordEnd && !matchesAt(NOT_BEFORE_WORD_CHAR, text, at)) continue;
        end = at;
        termIndex = spelling.termIndex;
        break;
      }
      if (at >= text.length) break;
      const codePoint = text.codePointAt(at);
      state = step(prepared, state, codePoint);
      at += codePoint > 0xffff ? 2 : 1;
    }
    if (end !== -1) found.push({ start, end, termIndex });
    start += width;
  }
  return found;
}

function matchesAt(stickyRegex, text, index) {
  stickyRegex.lastIndex = index;
  return stickyRegex.test(text);
}

// Left to right, without overlaps. Matches that overlap are merged into one
// region named after the widest match in it; a region that is exactly one
// match keeps that match's identity (`key`), a stitched one loses it.
function mergeOverlapping(candidates) {
  candidates.sort((a, b) => a.start - b.start || b.end - a.end);
  const regions = [];
  for (const candidate of candidates) {
    const width = candidate.end - candidate.start;
    const last = regions.at(-1);
    if (last && candidate.start < last.end) {
      if (width > last.widest) {
        last.widest = width;
        last.kind = candidate.kind;
      }
      if (candidate.end > last.end) {
        last.end = candidate.end;
        last.key = null;
        last.value = null;
      }
      continue;
    }
    regions.push({ ...candidate, widest: width });
  }
  return regions;
}

function luhnValid(digits) {
  let sum = 0;
  for (let i = digits.length - 1, double = false; i >= 0; i--, double = !double) {
    let digit = digits.charCodeAt(i) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

// ISO 13616: move the first four characters to the end, read letters as
// 10..35, and the whole number must leave remainder 1 when divided by 97.
function mod97Valid(iban) {
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const char of rearranged) {
    const code = char.charCodeAt(0);
    const value = code >= 65 ? code - 55 : code - 48;
    remainder = (value > 9 ? remainder * 100 + value : remainder * 10 + value) % 97;
  }
  return remainder === 1;
}
