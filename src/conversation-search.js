/**
 * Search across every conversation — typed here or imported from another
 * assistant — offline: no model, no embedding, no network.
 *
 * BM25 over message contents, ranked by the signals the document retriever
 * uses (ADR-27): how many of the person's terms a message covers comes first,
 * then its score, with a small nod when the conversation's own title covers a
 * term. Coverage is strictly first here, where the retriever adds it to the
 * score: chat messages are short, and a one-line message repeating one word
 * would otherwise outscore the message that mentions everything asked for.
 * Results are grouped by conversation, best conversation first.
 *
 * What it is not: it matches words, not meaning. A term is a word of three
 * letters or more that is not on the retriever's short English filler list,
 * so "AI" or "Go" alone searches nothing. A term finds itself and its prefix
 * forms ("renew" finds "renews" and "renewal", from four letters up), never a
 * synonym or a misspelling. Words are matched one by one: quotes do not make
 * a phrase search. Text without spaces between words (Chinese, Japanese,
 * Thai) is indexed as whole runs, so only a whole run or its prefix is found
 * there. Only what is stored is searched: a model's live reasoning is not.
 */
import { Bm25Index, MAX_QUERY_TERMS } from './rag/bm25.js';
import { coverageTerms, covers, focusWindow } from './rag/retriever.js';

// The index lives in memory, so it is bounded: at most this many messages, the
// newest by their own timestamp (see Store.listRecentMessages for what that
// means for imported history). A workspace with more is still searched — the
// result says `truncated: true` and how many messages were searched, so a
// miss in older history is never mistaken for "it was never said".
export const MAX_INDEXED_MESSAGES = 50_000;
export const DEFAULT_RESULT_LIMIT = 20;
export const MAX_RESULT_LIMIT = 50;
export const MAX_QUERY_CHARS = 2000;

// A group shows its best matches, not all of them: further matching messages
// in the same conversation are neither listed nor counted.
const MAX_HITS_PER_CONVERSATION = 3;
// A question, not a document: every term costs one pass over the vocabulary,
// so a pasted page is cut to its first terms. The result's `terms` lists the
// ones actually searched.
const MAX_TERMS = 32;
const TITLE_BONUS = 0.15;
const FOCUS_WIDTH = 240;

const indexCache = new WeakMap();

/**
 * @returns {{ query: string, terms: string[], searched: number, truncated: boolean, results: object[] }}
 *   `results` is one group per conversation: `{ conversationId, title,
 *   updatedAt, personaId, sourcePlatform?, hits }`, each hit `{ messageId,
 *   role, createdAt, focus, terms }`. A conversation found by its title alone
 *   has no hits. A query with no meaningful term (three letters or more, not a
 *   filler word) searches nothing and returns no results.
 */
export function searchConversations({ store, query, limit = DEFAULT_RESULT_LIMIT, maxMessages = MAX_INDEXED_MESSAGES }) {
  const text = String(query ?? '').trim();
  const terms = coverageTerms(text).slice(0, MAX_TERMS);
  if (!terms.length) return { query: text, terms, searched: 0, truncated: false, results: [] };

  const index = loadIndex(store, maxMessages);
  const groups = rankConversations(index, terms).slice(0, limit);
  const results = groups.map((group) => {
    const conversation = index.conversations.get(group.conversationId);
    return {
      conversationId: group.conversationId,
      title: conversation.title,
      updatedAt: conversation.updatedAt,
      personaId: conversation.personaId,
      ...(conversation.sourcePlatform ? { sourcePlatform: conversation.sourcePlatform } : {}),
      hits: group.hits.map((hit) => presentHit(store, hit, terms)).filter(Boolean),
    };
  });
  return { query: text, terms, searched: index.searched, truncated: index.truncated, results };
}

// Building the index reads and tokenizes every indexed message, so it is done
// once and kept until a conversation or a message changes. The rebuild is
// whole, not incremental, and it runs on the server's one thread: the first
// search after any write pays for it and nothing else is answered meanwhile;
// every search until the next write is a lookup. Measured on one desktop with
// 180-word messages: about 1.5 s and 45 MB for 10,000 messages, about 12 s and
// 180 MB at the 50,000 bound.
function loadIndex(store, maxMessages) {
  // Read the version before the data: a write that lands mid-build then shows
  // up as a newer version on the next search instead of being missed.
  const version = store.getConversationVersion?.() ?? null;
  const cached = version === null ? null : indexCache.get(store);
  if (cached && cached.version === version && cached.maxMessages === maxMessages) return cached;
  const built = { version, maxMessages, ...buildIndex(store, maxMessages) };
  if (version !== null) indexCache.set(store, built);
  return built;
}

// Message bodies are not kept: the index holds postings and each message's
// conversation, role and date. The few bodies a result shows are read back
// from the database by id.
function buildIndex(store, maxMessages) {
  const conversations = new Map(
    store.listConversations().map((row) => [
      row.id,
      { title: row.title ?? '', updatedAt: row.updated_at, personaId: row.persona_id ?? null, sourcePlatform: row.source_platform ?? null },
    ])
  );
  const messages = new Map();
  const documents = [];
  for (const row of store.listRecentMessages(maxMessages)) {
    if (!conversations.has(row.conversation_id)) continue; // a message with no conversation has nowhere to open
    messages.set(row.id, { conversationId: row.conversation_id, role: row.role, createdAt: row.created_at });
    documents.push({ id: row.id, text: row.content });
  }
  return {
    conversations,
    messages,
    messageIndex: new Bm25Index(documents),
    titleIndex: new Bm25Index([...conversations].map(([id, conversation]) => ({ id, text: conversation.title }))),
    searched: documents.length,
    truncated: store.countMessages() > maxMessages,
  };
}

/**
 * Every indexed document that covers one term, with its BM25 score for it.
 * The term is widened to the vocabulary's own forms of it first (the same
 * prefix rule coverage uses), so "what was covered" and "what was scored" are
 * one set — no second pass over message text is needed to rank by coverage.
 */
function matchTerm(index, term) {
  const forms = [];
  for (const token of index.postings.keys()) if (covers(token, term)) forms.push(token);
  const scores = new Map();
  // Bm25Index reads at most MAX_QUERY_TERMS terms per query; BM25 is a sum
  // over terms, so asking in batches and adding up is the same score.
  for (let at = 0; at < forms.length; at += MAX_QUERY_TERMS) {
    for (const hit of index.search(forms.slice(at, at + MAX_QUERY_TERMS).join(' '), Infinity)) {
      scores.set(hit.id, (scores.get(hit.id) ?? 0) + hit.score);
    }
  }
  return scores;
}

function rankConversations(index, terms) {
  const matched = new Map(); // message id -> { id, score, terms }
  const titled = new Map(); // conversation id -> terms its title covers
  for (const term of terms) {
    for (const [id, score] of matchTerm(index.messageIndex, term)) {
      const entry = matched.get(id) ?? { id, score: 0, terms: [] };
      entry.score += score;
      entry.terms.push(term);
      matched.set(id, entry);
    }
    for (const id of matchTerm(index.titleIndex, term).keys()) {
      titled.set(id, [...(titled.get(id) ?? []), term]);
    }
  }

  let top = 0;
  for (const entry of matched.values()) top = Math.max(top, entry.score);
  const ranked = [...matched.values()].map((entry) => {
    const message = index.messages.get(entry.id);
    // `covered` decides; `weight` only orders messages that cover equally
    // many terms: the score against the best score, plus the title's nod.
    const weight = entry.score / top + (titled.has(message.conversationId) ? TITLE_BONUS : 0);
    return { ...entry, ...message, covered: entry.terms.length, weight };
  });
  ranked.sort((a, b) => byCoverageThenWeight(a, b) || compareNewestFirst(a.createdAt, b.createdAt));

  // A conversation stands where its best message stands.
  const groups = new Map();
  for (const hit of ranked) {
    const group = groups.get(hit.conversationId) ?? { conversationId: hit.conversationId, covered: hit.covered, weight: hit.weight, hits: [] };
    if (group.hits.length < MAX_HITS_PER_CONVERSATION) group.hits.push(hit);
    groups.set(hit.conversationId, group);
  }
  // A conversation whose title covers a term but whose indexed messages do not
  // is still a find — people remember what a chat was called. It has no
  // score, so it sits below any message that covers as many terms.
  for (const [conversationId, covered] of titled) {
    if (!groups.has(conversationId)) groups.set(conversationId, { conversationId, covered: covered.length, weight: 0, hits: [] });
  }
  return [...groups.values()].sort(
    (a, b) =>
      byCoverageThenWeight(a, b) ||
      compareNewestFirst(index.conversations.get(a.conversationId).updatedAt, index.conversations.get(b.conversationId).updatedAt)
  );
}

function byCoverageThenWeight(a, b) {
  return b.covered - a.covered || b.weight - a.weight;
}

function presentHit(store, hit, terms) {
  const row = store.getMessage(hit.id);
  if (!row) return null; // deleted by another process since the index was built
  return {
    messageId: hit.id,
    role: hit.role,
    createdAt: hit.createdAt,
    focus: focusWindow(row.content, terms, FOCUS_WIDTH),
    terms: hit.terms,
  };
}

// Timestamps are ISO 8601 strings, which order as text.
function compareNewestFirst(a, b) {
  if (a === b) return 0;
  return String(a ?? '') < String(b ?? '') ? 1 : -1;
}
