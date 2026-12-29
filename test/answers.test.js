// The answers engine publishes to the live site on a cadence, from a reviewed
// bank. This file is the review for the machinery: the bank is real questions
// with sourced answers, the rendered page is safe and citable, the wiring is
// idempotent, and the schedule stops rather than pads when the bank runs dry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ANSWERS, BANK_CURATED_AT } from '../src/answers/bank.js';
import { renderAnswerPage, renderProse, toPlain, answerFile, answerRoute, escapeHtml } from '../src/answers/render.js';
import { addRoute, addToIgnore, addToSitemap, addToIndex, touchSitemap } from '../src/answers/wire.js';

const root = path.resolve(import.meta.dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

// ---------------------------------------------------------------- the bank

test('every answer is a real question with a sourced, reviewable answer', () => {
  const slugs = new Set();
  const internalRoutes = new Set(['/']);
  // Routes the answers may link to: the curated pages plus other answers.
  for (const rule of JSON.parse(read('vercel.json')).rewrites) internalRoutes.add(rule.source);
  for (const a of ANSWERS) internalRoutes.add(answerRoute(a.slug));

  for (const a of ANSWERS) {
    assert.ok(a.slug && /^[a-z0-9-]+$/.test(a.slug), `${a.slug}: slug is url-safe`);
    assert.ok(!slugs.has(a.slug), `duplicate slug ${a.slug}`);
    slugs.add(a.slug);
    assert.ok(a.question?.endsWith('?'), `${a.slug}: the question is a question`);
    assert.ok(a.summary?.length >= 80, `${a.slug}: summary is a real description`);
    assert.ok(a.lead && toPlain(a.lead).length >= 40, `${a.slug}: a direct one-sentence answer`);
    assert.ok(Array.isArray(a.body) && a.body.length >= 1, `${a.slug}: a body`);
    assert.equal(typeof a.reviewed, 'boolean', `${a.slug}: reviewed is an explicit gate`);
    assert.match(a.written, /^\d{4}-\d{2}-\d{2}$/, `${a.slug}: a written date`);
    assert.ok(a.keywords?.length > 10, `${a.slug}: keywords for discovery`);
    assert.ok(Array.isArray(a.related) && a.related.length >= 1, `${a.slug}: links to read further`);

    // Every internal link in the prose and the related list resolves to a real
    // route — an answer that links a 404 fails its own promise to be sourced.
    const links = [...`${a.lead} ${a.body.join(' ')}`.matchAll(/\]\((\/[A-Za-z0-9/_-]*)\)/g)].map((m) => m[1]);
    for (const [href] of a.related) links.push(href);
    for (const href of links) {
      if (href.startsWith('http')) continue;
      assert.ok(internalRoutes.has(href), `${a.slug}: links ${href}, which no route serves`);
    }
    // External sources are https and carry a label.
    for (const [href, label] of a.sources ?? []) {
      assert.match(href, /^https:\/\//, `${a.slug}: a source must be a real URL`);
      assert.ok(label?.length > 2, `${a.slug}: a source needs a label`);
    }
  }
  assert.match(BANK_CURATED_AT, /^\d{4}-\d{2}$/, 'the bank is dated');
  assert.ok(ANSWERS.some((a) => a.reviewed), 'at least one answer is ready to publish');
});

test('answers are honest: the ones about our own product state a limit somewhere', () => {
  // A whole library that only ever flatters us is marketing wearing a Q&A hat.
  const corpus = ANSWERS.map((a) => toPlain([a.lead, ...a.body].join(' '))).join(' ').toLowerCase();
  assert.ok(
    /not encrypted at rest|borrowed|someone else'?s artifact|not yet|honest caveat|linux x86_64 with an nvidia|depends on the model/.test(corpus),
    'the library must name real limits, not only wins'
  );
  // And it must not concede the model layer in the competitor's framing.
  assert.doesNotMatch(corpus, /rent the intelligence/i);
});

// ---------------------------------------------------------------- rendering

test('the rendered answer page is safe, citable, and shell-framed', () => {
  const page = renderAnswerPage(ANSWERS[0]);
  const a = ANSWERS[0];

  // Structured for extraction: a QAPage with the question and an accepted answer.
  const ld = JSON.parse(page.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(ld['@type'], 'QAPage');
  assert.equal(ld.mainEntity['@type'], 'Question');
  assert.equal(ld.mainEntity.acceptedAnswer['@type'], 'Answer');
  assert.ok(ld.mainEntity.acceptedAnswer.text.length > 100, 'the answer text is the real answer');
  assert.ok(!/[[\]]|\*\*/.test(ld.mainEntity.acceptedAnswer.text), 'the JSON answer is plain, not markup');

  assert.match(page, new RegExp(`<link rel="canonical" href="https://mysovereign\\.ai${answerRoute(a.slug)}"`));
  assert.match(page, /<meta name="description" content="[^"]{80,}"/, 'a substantial description');
  assert.match(page, /<h1 class="serif">/, 'the question is the h1');
  assert.match(page, /class="a-lead"/, 'the direct answer leads');
  assert.match(page, /Read further/, 'related links are shown to people, not only crawlers');

  // Shell-framed like every other page.
  assert.match(page, /<header class="shell-bar">/);
  assert.match(page, /<footer class="shell-foot">/);
  assert.match(page, /data-theme-mount/);
  assert.match(page, /href="\/three-questions"/, 'and points at the test we hold ourselves to');

  // CSP-safe: no inline script, no inline handlers.
  for (const [tag] of page.matchAll(/<script[^>]*>/g)) {
    assert.ok(/\ssrc=/.test(tag) || /application\/ld\+json/.test(tag), `inline script would be blocked: ${tag}`);
  }
  assert.doesNotMatch(page, /\son(click|load|error|submit)=/);
});

test('prose markup is applied only after escaping, so no answer can inject HTML', () => {
  // A hostile answer (there are none, but the renderer must not depend on that).
  const nasty = 'Break <img src=x onerror=alert(1)> out, **bold**, and a [link](/sovereignty) and [evil](javascript:alert(1)).';
  const out = renderProse(nasty);
  // "onerror=" surviving as text inside an escaped string is harmless — what
  // must never appear is an angle bracket that opens a tag.
  assert.doesNotMatch(out, /<img\b/i, 'no image tag can be conjured from the text');
  assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;/, 'it shows as text');
  assert.match(out, /<strong>bold<\/strong>/, 'bold works');
  assert.match(out, /<a href="\/sovereignty">link<\/a>/, 'an internal link works');
  assert.doesNotMatch(out, /href="javascript:/, 'a non-http, non-path link is left as text, not made clickable');
  // toPlain strips markup for the JSON body.
  assert.equal(toPlain('a **b** [c](/x) d'), 'a b c d');
  assert.equal(escapeHtml('<&">'), '&lt;&amp;&quot;&gt;');
});

// ---------------------------------------------------------------- wiring

test('wiring an answer is idempotent in all four places', () => {
  const slug = 'test-answer-slug';
  const route = answerRoute(slug);
  const file = answerFile(slug);

  const vercel = addRoute(read('vercel.json'), route, file);
  assert.match(vercel, /"source": "\/answers\/test-answer-slug"/);
  assert.equal(addRoute(vercel, route, file), vercel, 'twice is a no-op');
  assert.equal(JSON.parse(vercel).rewrites.filter((r) => r.source === route).length, 1);

  const ignore = addToIgnore(read('public/.vercelignore'), file);
  assert.ok(ignore.includes(`!${file}`));
  assert.equal(addToIgnore(ignore, file), ignore);

  const sitemap = addToSitemap(read('public/sitemap.xml'), route, '2026-09-01');
  assert.ok(sitemap.includes(`<loc>https://mysovereign.ai${route}</loc>`));
  assert.ok(sitemap.trimEnd().endsWith('</urlset>'), 'the document stays well-formed');
  assert.equal(addToSitemap(sitemap, route, '2026-09-01'), sitemap);

  const index = addToIndex(read('public/answers.html'), { route, question: 'A test question?', date: '2026-09-01' });
  assert.ok(index.includes(`href="${route}"`), 'an unlinked answer is an orphan');
  assert.equal(addToIndex(index, { route, question: 'A test question?', date: '2026-09-01' }), index);
  // Newest first: a later answer sits above this one.
  const two = addToIndex(index, { route: answerRoute('later'), question: 'Later?', date: '2026-09-02' });
  assert.ok(two.indexOf(answerRoute('later')) < two.indexOf(route));

  assert.throws(() => addToIndex('<html></html>', { route, question: 'q?', date: 'd' }), /list marker/);
  assert.throws(() => addToIgnore('nothing familiar', file), /robots\.txt anchor/);
});

// ---------------------------------------------------------------- the engine

test('the publish engine and its workflow publish reviewed answers, then stop rather than pad', () => {
  const script = read('scripts/answers-publish.js');
  assert.match(script, /--dry-run/, 'runnable without writing');
  assert.match(script, /a\.reviewed && !published/, 'only reviewed, only not-yet-published');
  assert.match(script, /reviewed answer bank is empty/, 'an empty bank is a real, named state');
  assert.match(script, /process\.env\.GITHUB_OUTPUT/, 'the verdict is handed to the workflow directly');
  assert.doesNotMatch(script, /require\('\.\.\/src\/answers\/bank/, 'ES modules, like the rest of the codebase');

  const wf = read('.github/workflows/answers.yml');
  assert.match(wf, /schedule:/, 'it runs on a cadence');
  assert.match(wf, /workflow_dispatch:/, 'and can be run by hand');
  assert.match(wf, /vars\.ANSWERS_ENABLED/, 'a repository variable can stop it without a commit');
  assert.match(wf, /npm test/, 'nothing is committed that has not passed the whole suite');
  assert.match(wf, /bank is empty/i, 'a dry bank asks for more instead of fabricating');
  // The deploy lesson from the watchtower: pushing deploys, so no deploy step.
  assert.doesNotMatch(wf, /vercel.*deploy --prod/, 'a deploy step would double-deploy the auto-deploying project');
  for (const line of wf.split('\n')) {
    if (/^\s*if:/.test(line)) assert.doesNotMatch(line, /secrets\./, 'secrets is not a context a step-level if can read');
  }
});

test('the answers section is discoverable: index page, footer link, llms, sitemap', () => {
  const index = read('public/answers.html');
  assert.match(index, /<!-- answers:list -->/, 'the list has a stable insertion marker');
  assert.match(index, /"@type": "CollectionPage"/, 'the index publishes structured data');

  // Linked from every marketing footer, so a crawler reaches the whole library.
  // The app surfaces (command center, playground interfaces) carry no
  // shell-foot marketing footer and are excluded — they are not crawl doors.
  for (const file of fs.readdirSync(path.join(root, 'public')).filter((f) => f.endsWith('.html'))) {
    const foot = read(`public/${file}`).match(/<footer class="shell-foot">([\s\S]*?)<\/footer>/)?.[1];
    if (!foot) continue;
    assert.match(foot, /href="\/answers"/, `${file} footer must reach the answers library`);
  }
  // And introduced to answer engines and crawlers.
  assert.match(read('public/llms.txt'), /## Answers/);
  assert.match(read('public/sitemap.xml'), /<loc>https:\/\/mysovereign\.ai\/answers<\/loc>/);
  // The future watchtower digests carry the footer link too.
  assert.match(read('src/watchtower/render.js'), /href="\/answers"/);
});

// A published answer that turns out wrong is corrected in the open. These pin
// the mechanics: the date and the note travel together, the page prints both
// above the answer, and what is on the site is exactly what the bank renders —
// so nobody can fix a live page by hand and leave the bank saying otherwise.
test('a correction is dated, printed above the answer, and moves dateModified', () => {
  for (const a of ANSWERS) {
    assert.equal(Boolean(a.updated), Boolean(a.correction), `${a.slug}: updated and correction go together`);
    if (!a.updated) continue;
    assert.match(a.updated, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(a.updated > a.written, `${a.slug}: a correction comes after the answer`);
    assert.ok(a.correction.length >= 60, `${a.slug}: the correction says what was wrong`);
    const page = renderAnswerPage(a);
    assert.ok(page.includes(`<strong>Corrected ${a.updated}.</strong>`), 'the note is on the page');
    assert.ok(page.indexOf('class="a-fix"') < page.indexOf('class="a-lead"'), 'above the answer, not under it');
    assert.ok(page.includes(`"dateModified": "${a.updated}"`));
    assert.ok(page.includes(`"datePublished": "${a.written}"`), 'the original date is kept');
    assert.ok(page.includes(`article:modified_time" content="${a.updated}"`));
  }
  const untouched = ANSWERS.find((a) => !a.updated);
  const plain = renderAnswerPage(untouched);
  assert.doesNotMatch(plain, /class="a-fix"|article:modified_time/, 'an uncorrected answer carries no correction furniture');
  assert.ok(plain.includes(`"dateModified": "${untouched.written}"`));
});

test('every published answer is exactly what the bank renders', () => {
  const lf = (s) => s.replace(/\r\n/g, '\n');
  let published = 0;
  for (const a of ANSWERS.filter((x) => x.reviewed)) {
    const file = path.join(root, 'public', answerFile(a.slug));
    if (!fs.existsSync(file)) continue;
    published++;
    assert.equal(lf(fs.readFileSync(file, 'utf8')), lf(renderAnswerPage(a)), `${a.slug}: run node scripts/answers-publish.js --refresh`);
    if (a.updated) {
      const sitemap = fs.readFileSync(path.join(root, 'public', 'sitemap.xml'), 'utf8');
      const at = sitemap.indexOf(`<loc>https://mysovereign.ai${answerRoute(a.slug)}</loc>`);
      assert.ok(at > 0 && sitemap.slice(at, sitemap.indexOf('</url>', at)).includes(`<lastmod>${a.updated}</lastmod>`), `${a.slug}: the sitemap carries the correction date`);
    }
  }
  assert.ok(published >= 9, 'the published answers are still on the site');
  const script = fs.readFileSync(path.join(root, 'scripts', 'answers-publish.js'), 'utf8');
  assert.match(script, /argv\.includes\('--refresh'\)/, 'the refresh path exists');
});

test('touching the sitemap moves one date and invents nothing', () => {
  const map = '<urlset>\n  <url>\n    <loc>https://mysovereign.ai/a</loc>\n    <lastmod>2026-01-01</lastmod>\n  </url>\n  <url>\n    <loc>https://mysovereign.ai/a/b</loc>\n    <lastmod>2026-01-01</lastmod>\n  </url>\n</urlset>';
  const next = touchSitemap(map, '/a', '2026-12-28');
  assert.equal((next.match(/2026-12-28/g) ?? []).length, 1, 'only the named route moves');
  assert.ok(next.indexOf('2026-12-28') < next.indexOf('/a/b'), 'and it is the right one');
  assert.equal(touchSitemap(map, '/missing', '2026-12-28'), map, 'an unlisted route is left alone');
  assert.equal(touchSitemap(next, '/a', '2026-12-28'), next, 'idempotent');
});
