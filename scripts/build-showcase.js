#!/usr/bin/env node
/**
 * Write the showcase's words from the showcase's scripts.
 *
 * public/showcase-cases.js is the one source: the player animates it, and
 * this generator writes the same scenes out as text, so the page a search
 * engine or a screen reader meets cannot say something the animation does
 * not, and the playlist on the home page cannot list a case that is not
 * there. Generated regions sit between marker comments in two hand-written
 * pages:
 *
 *   public/land.html       the playlist beside the home page's player
 *   public/showcase.html   the contents list, one article per case, JSON-LD
 *
 * Durations come from the player's own timing functions (public/showcase.js),
 * loaded here in a sandbox, so the page states the length the player plays.
 *
 * Zero dependencies, run by hand and pinned by test/showcase.test.js:
 *   node scripts/build-showcase.js          rewrite the generated regions
 *   node scripts/build-showcase.js --check  exit 1 if either page is stale
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const pub = (file) => path.join(root, 'public', file);
const SITE = 'https://mysovereign.ai';

/** The cases and the player's timing functions, exactly as a browser loads them. */
export function loadShowcase() {
  const sandbox = { window: {} };
  sandbox.window.window = sandbox.window;
  vm.createContext(sandbox);
  for (const file of ['showcase-cases.js', 'showcase.js']) {
    vm.runInContext(`(function () { const window = this.window; ${fs.readFileSync(pub(file), 'utf8')}\n}).call(this)`, sandbox, { filename: file });
  }
  const api = sandbox.window.SovereignShowcase;
  if (!api || !Array.isArray(api.cases) || api.cases.length === 0) throw new Error('public/showcase-cases.js defines no cases');
  // Copy out of the sandbox so callers get ordinary arrays and objects.
  const cases = JSON.parse(JSON.stringify(api.cases));
  return { cases, duration: (c) => api.caseDuration(c), clock: api.clock };
}

const esc = (text) =>
  String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// The same small markup the player understands: {{marked}} and `code`.
const fmt = (text) => esc(text).replace(/\{\{(.+?)\}\}/g, '<mark>$1</mark>').replace(/`(.+?)`/g, '<code>$1</code>');
const plain = (text) => String(text).replace(/\{\{(.+?)\}\}/g, '$1').replace(/`(.+?)`/g, '$1');
const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
export const countWord = (n) => NUMBER_WORDS[n] ?? String(n);
const two = (n) => String(n).padStart(2, '0');

/** The playlist beside the home page's player. Each pick is a real link. */
export function renderPlaylist({ cases, duration, clock }) {
  return cases
    .map((c, i) =>
      `        <li><a class="sc-pick" href="/showcase#${c.id}" data-case="${c.id}"><span class="sc-n">${two(i + 1)}</span>` +
      `<span class="sc-pt">${esc(c.title)}</span><span class="sc-dur">${clock(duration(c))}</span>` +
      `<span class="sc-ph">${esc(c.hook)}</span></a></li>`)
    .join('\n');
}

export function renderContents({ cases, duration, clock }) {
  return cases
    .map((c, i) => `      <li><a href="#${c.id}"><span>${two(i + 1)}</span> ${esc(c.title)} <em>${clock(duration(c))}</em></a></li>`)
    .join('\n');
}

/** One scene's steps, in words: what was typed, what was printed, what was shown. */
function renderShown(items) {
  const out = [];
  let term = null; // consecutive terminal lines share one block
  let rows = null;
  let pairs = null;
  const flush = () => {
    if (term) out.push(`<pre><code>${term.join('\n')}</code></pre>`);
    if (rows) out.push(`<ul class="sc-w-rows">${rows.join('')}</ul>`);
    if (pairs) out.push(`<dl class="sc-w-kv">${pairs.join('')}</dl>`);
    term = rows = pairs = null;
  };
  const struck = new Map(items.filter((item) => item.id).map((item) => [item.id, item]));
  for (const item of items) {
    if (item.k === 'cmd' || item.k === 'out') {
      if (rows || pairs) flush();
      (term ??= []).push(item.k === 'cmd' ? `$ ${esc(item.t)}` : esc(plain(item.t)));
      continue;
    }
    if (item.k === 'row' || item.k === 'bar') {
      if (term || pairs) flush();
      const detail = item.k === 'row' ? item.tag : item.note;
      (rows ??= []).push(`<li>${fmt(item.t)}${detail ? ` <span>${fmt(detail)}</span>` : ''}</li>`);
      continue;
    }
    if (item.k === 'kv') {
      if (term || rows) flush();
      (pairs ??= []).push(`<dt>${fmt(item.key)}</dt><dd>${fmt(item.t)}</dd>`);
      continue;
    }
    flush();
    switch (item.k) {
      case 'you': out.push(`<p class="sc-w-you"><b>You:</b> ${esc(item.t)}</p>`); break;
      case 'ai': {
        const extra = [...(item.cites ?? []), ...(item.meta ? [item.meta] : [])].map(fmt).join(' · ');
        out.push(`<p class="sc-w-ai"><b>It answers:</b> ${esc(item.t)}${extra ? ` <span>(${extra})</span>` : ''}</p>`);
        break;
      }
      case 'head': out.push(`<p class="sc-w-head">${fmt(item.t)}</p>`); break;
      case 'note': out.push(`<p class="sc-w-note">${fmt(item.t)}</p>`); break;
      case 'big': out.push(`<p class="sc-w-big"><strong>${esc(item.t)}</strong> ${fmt(item.label ?? '')}</p>`); break;
      case 'quote': out.push(`<blockquote>${fmt(item.t)}${item.src ? `<cite>${fmt(item.src)}</cite>` : ''}</blockquote>`); break;
      case 'chips': out.push(`<p class="sc-w-list">${(item.list ?? []).map(fmt).join(' · ')}</p>`); break;
      case 'hub': out.push(`<p class="sc-w-list">${(item.spokes ?? []).map(fmt).join(' · ')} → <strong>${fmt(item.t)}</strong>${item.label ? ` (${fmt(item.label)})` : ''}</p>`); break;
      case 'btns': out.push(`<p class="sc-w-list">Buttons: ${(item.list ?? []).map((label, i) => (i === item.press ? `<strong>${fmt(label)}</strong> (pressed)` : fmt(label))).join(' · ')}</p>`); break;
      case 'strike': {
        const row = struck.get(item.ref);
        out.push(`<p class="sc-w-note">Struck: “${esc(plain(row?.t ?? ''))}”. The row is deleted and its bytes are overwritten.</p>`);
        break;
      }
      default: throw new Error(`build-showcase: unknown step kind "${item.k}"`);
    }
  }
  flush();
  return out.join('\n            ');
}

export function renderArticles({ cases, duration, clock }) {
  return cases
    .map((c, i) => {
      const steps = c.scenes
        .map((scene) => `          <li>
            <p class="sc-w-say">${esc(scene.say)}</p>
            ${renderShown(scene.items ?? [])}
          </li>`)
        .join('\n');
      return `    <article class="sc-case" id="${c.id}">
      <p class="eyebrow">${two(i + 1)} · ${esc(c.tag)} · ${clock(duration(c))}</p>
      <h2 class="serif">${esc(c.title)}</h2>
      <p class="sc-hook">${esc(c.hook)}</p>
      <div class="sc-player" data-case="${c.id}"><p class="sc-fallback">This walkthrough is an animation and needs JavaScript. The same steps are written out just below.</p></div>
      <details class="sc-written">
        <summary>Read it instead: the ${countWord(c.scenes.length)} steps, written out</summary>
        <ol>
${steps}
        </ol>
      </details>
      <dl class="sc-facts">
        <dt>Ships as</dt><dd>${c.ships.map(fmt).join(' · ')}</dd>
        <dt>The limit</dt><dd>${fmt(c.limit)}</dd>
        <dt>Try it</dt><dd>${/^(sovereign|ollama) /.test(c.tryIt) ? `<code>${esc(c.tryIt)}</code>` : fmt(c.tryIt)}</dd>
      </dl>
    </article>`;
    })
    .join('\n\n');
}

export function renderJsonLd({ cases }) {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: 'SovereignAI showcase',
    description: `${countWord(cases.length)[0].toUpperCase()}${countWord(cases.length).slice(1)} things SovereignAI does, each shown as a short animated walkthrough with the same steps written out.`,
    url: `${SITE}/showcase`,
    inLanguage: 'en',
    publisher: { '@type': 'Organization', name: 'Unify Dynamics', url: SITE },
    mainEntity: {
      '@type': 'ItemList',
      numberOfItems: cases.length,
      itemListElement: cases.map((c, i) => ({
        '@type': 'ListItem',
        position: i + 1,
        name: c.title,
        description: c.hook,
        url: `${SITE}/showcase#${c.id}`,
      })),
    },
  };
  return `<script type="application/ld+json">\n${JSON.stringify(data, null, 2)}\n</script>`;
}

/** Replace every `<!-- showcase:NAME -->…<!-- /showcase:NAME -->` region in a page. */
export function fill(html, regions) {
  const eol = html.includes('\r\n') ? '\r\n' : '\n';
  let out = html;
  for (const [name, body] of Object.entries(regions)) {
    const pattern = new RegExp(`(<!-- showcase:${name} -->)[\\s\\S]*?(<!-- /showcase:${name} -->)`, 'g');
    if (!pattern.test(out)) continue;
    const inline = !body.includes('\n');
    out = out.replace(pattern, (match, open, close) => (inline ? `${open}${body}${close}` : `${open}\n${body}\n${close}`.replace(/\n/g, eol)));
  }
  return out;
}

/** What each page should contain, given the scripts as they are now. */
export function build() {
  const showcase = loadShowcase();
  const n = countWord(showcase.cases.length);
  const longest = Math.max(...showcase.cases.map((c) => showcase.duration(c)));
  const regions = {
    n,
    N: n[0].toUpperCase() + n.slice(1),
    list: renderPlaylist(showcase),
    contents: renderContents(showcase),
    cases: renderArticles(showcase),
    jsonld: renderJsonLd(showcase),
    longest: `${Math.ceil(longest / 1000)} seconds`,
  };
  return {
    showcase,
    pages: {
      'land.html': fill(fs.readFileSync(pub('land.html'), 'utf8'), regions),
      'showcase.html': fill(fs.readFileSync(pub('showcase.html'), 'utf8'), regions),
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const { showcase, pages } = build();
  const stale = Object.entries(pages).filter(([file, html]) => fs.readFileSync(pub(file), 'utf8') !== html);
  if (process.argv.includes('--check')) {
    if (stale.length) {
      console.error(`stale: ${stale.map(([file]) => `public/${file}`).join(', ')} — run: node scripts/build-showcase.js`);
      process.exit(1);
    }
    console.log('the showcase pages are in sync with the scripts.');
  } else {
    for (const [file, html] of stale) fs.writeFileSync(pub(file), html);
    const total = showcase.cases.reduce((sum, c) => sum + showcase.duration(c), 0);
    console.log(`${showcase.cases.length} cases, ${showcase.clock(total)} in all — ${stale.length ? `rewrote ${stale.map(([file]) => file).join(', ')}` : 'nothing to rewrite'}`);
    for (const c of showcase.cases) console.log(`  ${showcase.clock(showcase.duration(c))}  ${c.id}`);
  }
}
