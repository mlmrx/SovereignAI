// The showcase is the part of the site that says "watch it work", so it is
// held to what the product is: every walkthrough is generated into the pages
// from one script, every command a scene types is a command the CLI accepts,
// and the pages cannot drift from the scripts without this file failing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build, loadShowcase, countWord } from '../scripts/build-showcase.js';

const root = path.resolve(import.meta.dirname, '..');
const pub = (file) => fs.readFileSync(path.join(root, 'public', file), 'utf8');
const { cases, duration } = loadShowcase();
const steps = (c) => c.scenes.flatMap((scene) => scene.items ?? []);
const KINDS = new Set(['cmd', 'out', 'you', 'ai', 'row', 'kv', 'head', 'note', 'big', 'bar', 'quote', 'chips', 'hub', 'btns', 'strike']);

test('the showcase carries at least ten walkthroughs, each complete', () => {
  assert.ok(cases.length >= 10, `the showcase promises at least ten use cases, found ${cases.length}`);
  const ids = new Set();
  for (const c of cases) {
    assert.match(c.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${c.id}: the id is a URL fragment`);
    assert.ok(!ids.has(c.id), `${c.id}: ids are unique`);
    ids.add(c.id);
    for (const field of ['tag', 'title', 'hook', 'limit', 'tryIt']) {
      assert.ok(typeof c[field] === 'string' && c[field].trim().length > 0, `${c.id}: ${field} is required`);
    }
    // A use case with no stated limit is an advertisement.
    assert.ok(c.limit.length >= 60, `${c.id}: the limit is a real sentence, not a gesture`);
    assert.ok(Array.isArray(c.ships) && c.ships.length > 0, `${c.id}: says what it ships as`);
    assert.ok(c.scenes.length >= 3, `${c.id}: a walkthrough has at least three scenes`);
    for (const scene of c.scenes) {
      assert.ok(scene.say && scene.say.length <= 190, `${c.id}: every scene has a caption that fits two lines`);
      assert.ok(['term', 'app', 'dialog'].includes(scene.win), `${c.id}: unknown window "${scene.win}"`);
      assert.ok((scene.items ?? []).length > 0, `${c.id}: a scene shows something`);
      for (const item of scene.items) assert.ok(KINDS.has(item.k), `${c.id}: unknown step kind "${item.k}"`);
    }
    for (const strike of steps(c).filter((item) => item.k === 'strike')) {
      assert.ok(steps(c).some((item) => item.id === strike.ref), `${c.id}: a strike names a row that exists`);
    }
    const seconds = duration(c) / 1000;
    assert.ok(seconds >= 15 && seconds <= 90, `${c.id}: plays for ${seconds.toFixed(0)}s — long enough to show something, short enough to finish`);
  }
});

test('every command a walkthrough types is a command the product accepts', () => {
  const cli = fs.readFileSync(path.join(root, 'bin', 'sovereign.js'), 'utf8');
  const typed = cases.flatMap((c) => [
    ...steps(c).filter((item) => item.k === 'cmd').map((item) => [c.id, item.t]),
    ...(c.tryIt.startsWith('sovereign ') ? c.tryIt.split(' && ').map((t) => [c.id, t]) : []),
  ]);
  assert.ok(typed.length > 0);
  for (const [id, line] of typed) {
    // Other programs appear in a terminal too (ollama, docker, curl); only
    // our own command line is ours to vouch for.
    if (!line.startsWith('sovereign')) continue;
    const [, command = 'start', ...rest] = line.split(/\s+/);
    if (command.startsWith('--')) rest.unshift(command);
    else assert.ok(cli.includes(`case '${command}'`), `${id}: "sovereign ${command}" is not a command`);
    for (const flag of rest.filter((word) => word.startsWith('--'))) {
      assert.ok(cli.includes(flag.split('=')[0]), `${id}: ${flag} is not mentioned anywhere in the command line`);
    }
  }
});

test('the showcase says what the product is, in the words the site allows', () => {
  const words = JSON.stringify(cases);
  assert.doesNotMatch(words, /open[- ]source/i, 'the core is fair source');
  assert.doesNotMatch(words, /rent the intelligence/i, 'never concede the model layer in copy');
  assert.doesNotMatch(words, /coming soon|roadmap|will soon|planned for/i, 'a walkthrough shows what ships, not what is planned');
  assert.doesNotMatch(words, /zero-knowledge|SOC ?2|HIPAA|military-grade|unhackable/i, 'no claim the controls do not support');
  // Example hosts only: no real address, token or personal path in a scene.
  assert.doesNotMatch(words, /C:\\\\Users|\/Users\/|\/home\//, 'no personal path in a scene');
  for (const match of words.matchAll(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g)) {
    const [a, b] = [Number(match[1]), Number(match[2])];
    const example = a === 127 || a === 0 || (a === 192 && b === 168) || (a === 192 && b === 0) || a === 10 || (a === 198 && b === 51) || (a === 203 && b === 0);
    assert.ok(example, `${match[0]} is not a loopback, private or documentation address`);
  }
});

test('the home page and /showcase are generated from the scripts and in sync', () => {
  const { pages } = build();
  for (const [file, html] of Object.entries(pages)) {
    assert.equal(pub(file), html, `public/${file} is stale — run: node scripts/build-showcase.js`);
  }
  const land = pub('land.html');
  const page = pub('showcase.html');
  for (const c of cases) {
    assert.ok(land.includes(`href="/showcase#${c.id}" data-case="${c.id}"`), `the home playlist links ${c.id}`);
    assert.ok(page.includes(`<article class="sc-case" id="${c.id}">`), `/showcase has an article for ${c.id}`);
    // The written cut: a reader without the animation gets the same words.
    for (const scene of c.scenes) assert.ok(page.includes(scene.say.replace(/&/g, '&amp;')), `${c.id}: every caption is on the page as text`);
  }
  assert.ok(land.includes(`<!-- showcase:n -->${countWord(cases.length)}<!-- /showcase:n -->`), 'the home page states the real count');
  // The band sits between the argument and the three questions.
  const at = (id) => land.indexOf(`id="${id}"`);
  assert.ok(at('why') < at('showcase') && at('showcase') < at('test'), 'the showcase follows the argument and precedes the test');
});

test('the showcase is honest about being an animation, and plays within the site rules', () => {
  const land = pub('land.html');
  const page = pub('showcase.html');
  const player = pub('showcase.js');
  for (const html of [land, page]) {
    assert.match(html, /not\s+(a\s+)?screen\s+recordings?/, 'the page says the walkthroughs are animations, not recordings');
    assert.match(html, /invented\s+resident/, 'the page says whose files these are');
    assert.ok(html.includes('<script src="/showcase-cases.js"></script>') && html.includes('<script src="/showcase.js"></script>'));
    assert.ok(html.includes('href="/showcase.css"'));
    assert.match(html, /class="sc-fallback"/, 'without JavaScript the player says where the words are');
  }
  // The walkthroughs are drawn, never filmed. The landing page carries one
  // launch film outside the showcase, tested in landing.test.js; nothing
  // inside the showcase band or on the showcase page may be a media file.
  const band = land.slice(land.indexOf('id="showcase"'), land.indexOf('id="test"'));
  assert.ok(band.length > 1000, 'the landing showcase band is where it was');
  assert.doesNotMatch(page + band + player, /<video|<audio|\.mp4|\.webm/i, 'no walkthrough is a media file');
  assert.match(player, /prefers-reduced-motion/, 'the player respects reduced motion');
  assert.doesNotMatch(player, /AudioContext|new Audio|\.play\(\)\.catch/, 'the showcase makes no sound');
  assert.doesNotMatch(player, /innerHTML\s*=\s*[^'"`]*\b(location|document\.cookie)/, 'nothing from the address bar is written into the page');
  // Deployed, routed, and bundled into the single binary like every other page.
  const allow = pub('.vercelignore');
  for (const file of ['showcase.html', 'showcase.css', 'showcase.js', 'showcase-cases.js']) {
    assert.ok(allow.includes(`!${file}`), `${file} is in the deploy allowlist`);
  }
});
