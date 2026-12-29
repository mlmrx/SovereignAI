/**
 * Word matching between a message and a note (ADR-31): the rule that decides
 * which notes a remote provider is shown. It is word matching, not
 * understanding, and it is used wherever a note could leave this machine:
 * a chat request (chat.js) and a memory-writing request (memory-extract.js).
 */
// Words that say nothing about what a message is about. English only: in
// another language the rule below falls back to any shared word of three
// letters or more, which holds back less.
const COMMON_WORDS = new Set(
  ('a about above after again all also am an and any are as at be because been before being below between both but by can ' +
    'could did do does doing done down during each few for from further had has have having he her here hers him his how i ' +
    'if in into is it its just know let like make me more most much my need no nor not now of off on once one only or other ' +
    'our out over own please same say she should so some such tell than that the their them then there these they thing ' +
    'things this those through to too under until up us use very want was we were what when where which while who whom ' +
    'why will with would you your yours').split(' ')
);

// A run of letters and digits, with a possessive ending kept so it can be
// dropped: "five-year" is two words, "Dana's" is one.
const WORD = /[\p{L}\p{N}]+(?:['’]s)?/gu;

// "invoices" and "invoice's" count as "invoice"; nothing cleverer than that.
function wordKey(word) {
  const base = word.toLowerCase().replace(/['’]s$/u, '');
  return base.length > 3 && base.endsWith('s') && !base.endsWith('ss') ? base.slice(0, -1) : base;
}

/** The words of a message that can tie it to a note: three letters or more, not a common word, at most `max` of them. */
export function contentWords(text, max) {
  const words = new Set();
  for (const match of String(text).matchAll(WORD)) {
    const key = wordKey(match[0]);
    if (key.length < 3 || COMMON_WORDS.has(key)) continue;
    words.add(key);
    if (words.size >= max) break;
  }
  return words;
}

export function sharesWord(content, words) {
  if (words.size === 0) return false;
  for (const match of String(content).matchAll(WORD)) {
    if (words.has(wordKey(match[0]))) return true;
  }
  return false;
}
