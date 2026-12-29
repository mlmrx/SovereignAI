import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { SHELF_CURATED_AT, shelfFit } from '../src/model-shelf.js';
import { isPublicUiPath } from '../scripts/sea/manifest.mjs';

const root = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'land.html'), 'utf8');
const script = fs.readFileSync(path.join(root, 'public', 'land.js'), 'utf8');

test('the landing page parses, has unique ids, and resolves every selector it uses', () => {
  assert.doesNotThrow(() => new vm.Script(script, { filename: 'public/land.html' }));
  const ids = [...html.matchAll(/\bid="([A-Za-z][\w:-]*)"/g)].map((m) => m[1]);
  const duplicates = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  assert.deepEqual(duplicates, [], `duplicate ids: ${duplicates.join(', ')}`);
  const referenced = [...script.matchAll(/\$\(['"]#([A-Za-z][\w-]*)['"]\)/g)].map((m) => m[1]);
  const missing = [...new Set(referenced.filter((id) => !ids.includes(id)))];
  assert.deepEqual(missing, [], `selectors missing from land.html: ${missing.join(', ')}`);
});

test('the landing page is a public, dataless marketing surface (no token, no workspace calls)', () => {
  // It must NOT read the auth token or hit any private workspace API — this is the one page safe to expose publicly.
  assert.doesNotMatch(script, /sovereign-token/, 'landing page must not touch the auth token');
  assert.doesNotMatch(script, /\/api\/(status|chat|memories|documents|config|personas|model-recipes)/, 'landing page must not call private workspace APIs');
});

test('the open trial is real and un-gated: one command, token required, exit printed beside it', () => {
  assert.match(html, /btn-primary" href="#install"/, 'the hero primary CTA leads to the trial, not a form');
  assert.match(
    html,
    /docker run -d --name sovereign[^<]*-e SOVEREIGN_TOKEN=[^<]*ghcr\.io\/mlmrx\/sovereignai:latest/,
    'the one-command trial is on the page, with the token the container requires for any outside access'
  );
  assert.match(html, /#token=/, 'the post-run URL carries the token in the hash, where proxies and logs never see it');
  assert.match(html, /docker rm -f sovereign/, 'the teardown is printed next to the invitation — the exit before the door');
  assert.match(script, /#run-copy/, 'the command is copyable in one click');
});

test('the door is GitHub: source, pull requests, issues, releases — and the managed edition keeps a human', () => {
  const REPO = 'https://github.com/mlmrx/SovereignAI';
  assert.match(html, new RegExp(`class="btn-github" href="${REPO}"`), 'the hero carries the GitHub button beside the trial');
  assert.match(html, /btn-primary" href="#install"[\s\S]*class="btn-github"/, 'the trial stays the primary call; GitHub follows it');
  assert.match(html, /id="access"/, 'the band keeps its anchor so every footer link still lands');
  const band = html.slice(html.indexOf('id="access"'), html.indexOf('<footer class="shell-foot">'));
  for (const href of [REPO, `${REPO}/compare`, `${REPO}/issues/new`, `${REPO}/releases`]) {
    assert.ok(band.includes(`href="${href}"`), `the band must link ${href}`);
  }
  assert.match(band, /mailto:hello@mysovereign\.ai/, 'the managed edition keeps a human door');
  assert.match(band, /Developer\s+Certificate of Origin/, 'contribution terms are stated where the pull-request button is');
  assert.match(html, /<footer class="shell-foot">[\s\S]*href="\/#access">GitHub</, 'the footer names the door for what it is');
  // The gate is retired: no form, no work-email validation, no lead pipeline on the client.
  assert.doesNotMatch(html, /id="wl-form"|waitlist-endpoint|access grant|Request access/);
  assert.doesNotMatch(script, /WAITLIST_ENDPOINT|FREE_MAIL|access-request/);
  assert.doesNotMatch(html + script, /sovereignai\.app/, 'never point anyone at a domain we do not own');
});

test('the arrival can be heard: a retro om, synthesized in-page, only ever behind a click', () => {
  assert.match(html, /id="om-btn"/, 'the hero offers the om behind an explicit button');
  assert.match(script, /window\.AudioContext \|\| window\.webkitAudioContext/, 'the om is Web Audio synthesis, WebKit included');
  assert.doesNotMatch(html + script, /<audio|\.mp3|\.wav|\.ogg|\.m4a/, 'no audio asset — the sound is source code, zero requests');
  assert.match(script, /INTRO_MS \/ 1000/, 'the om is scheduled from the same constants that time the animation');
  assert.match(script, /finishIntro\(\); omDuck\(\);/, 'skipping the arrival also hushes the om');
  assert.match(script, /createWaveShaper/, 'the retro comes from a bitcrusher, not a sample');
  // No autoplay, no stored preference: the om exists only behind the click.
  assert.doesNotMatch(script, /sovereign-om/, 'no sound preference is stored — every om is freshly asked for');
});

// The landing page carries one film. The rules it lives under: it is fetched
// and heard only after a press, it works as a plain link with scripts off, it
// says what in it is invented, and its megabytes ship with the website only.
test('the film: one MP4 behind a press, captioned, and never inside the product', () => {
  const hero = html.slice(html.indexOf('<section class="hero">'), html.indexOf('id="why"'));
  assert.match(hero, /id="film-poster" href="\/media\/take-it-back\.mp4"/, 'with scripts off the poster is a plain link to the file');
  assert.doesNotMatch(html, /<video|<audio|<source|\sautoplay\b|preload=/i, 'no player in the markup: nothing is fetched or started before a press');
  const film = script.slice(script.indexOf('the film: nothing is fetched'));
  assert.ok(film.length > 200 && film.length < 3000, 'the film script is the last, small block of land.js');
  assert.match(film, /poster\.addEventListener\('click'/, 'the player is built only on a click');
  assert.doesNotMatch(script, /autoplay|\.muted\s*=|\.volume\s*=/, 'the film is never started, muted or turned up for the reader');
  assert.match(film, /track\.kind = 'captions'/, 'the player carries captions');
  assert.doesNotMatch(film, /localStorage|sessionStorage|fetch\(|sendBeacon|XMLHttpRequest/, 'nothing records that it was watched');
  assert.match(film, /still\.addEventListener\('error', drop\)/, 'an instance without the media folder shows no broken film');

  // What the caption owes the viewer.
  assert.match(hero, /invented and stands for no real product/, 'the system in the opening is declared fiction');
  assert.match(hero, /its voice is synthetic/, 'the voice is declared synthetic');
  assert.match(hero, /The film is not downloaded until you press play/);
  assert.match(hero, /<summary>Read it instead<\/summary>/, 'the film has a written version');
  for (const line of ['Tell us everything.', 'Can you see what it sends out?', 'Your AI should answer to you.']) {
    assert.ok(hero.includes(line), `the written version carries: ${line}`);
  }

  // The files are there, deployed, small enough to stream, and the captions hold the spoken lines.
  const media = (file) => path.join(root, 'public', 'media', file);
  const allow = fs.readFileSync(path.join(root, 'public', '.vercelignore'), 'utf8');
  for (const file of ['take-it-back.mp4', 'take-it-back-poster.jpg', 'take-it-back.vtt']) {
    assert.ok(fs.existsSync(media(file)), `public/media/${file} exists`);
    assert.ok(allow.includes(`!media/${file}`), `media/${file} is on the deploy allowlist`);
  }
  assert.ok(fs.statSync(media('take-it-back.mp4')).size < 12 * 1024 * 1024, 'the film stays under 12 MB');
  assert.ok(fs.statSync(media('take-it-back-poster.jpg')).size < 150 * 1024, 'the poster stays under 150 KB');
  const mp4 = fs.readFileSync(media('take-it-back.mp4'));
  assert.ok(mp4.indexOf('moov') < mp4.indexOf('mdat'), 'the index sits before the frames, so playback starts without the whole file');
  const vtt = fs.readFileSync(media('take-it-back.vtt'), 'utf8');
  assert.match(vtt, /^WEBVTT\r?\n/);
  for (const line of ['Tell us everything.', 'We will remember it, for you.', 'Trust us.']) {
    assert.ok(vtt.includes(line), `the captions carry the spoken line: ${line}`);
  }

  // Search engines are told the same facts the page shows.
  assert.match(html, /"@type": "VideoObject"[\s\S]{0,700}"contentUrl": "https:\/\/mysovereign\.ai\/media\/take-it-back\.mp4"/);
  assert.match(html, /"duration": "PT1M8S"/);

  // Megabytes of video belong on the website, not in a binary or an image.
  assert.equal(isPublicUiPath('media/take-it-back.mp4'), false, 'the single binary does not embed the film');
  assert.match(fs.readFileSync(path.join(root, '.dockerignore'), 'utf8'), /^public\/media$/m, 'the image does not carry the film');
});

test('the repossession story: exactly ten moments, each visual and each backed by a shipped receipt', () => {
  // The frame is acquisition copy, not an onboarding diary: the reader takes
  // themselves back, and the headline says so.
  assert.match(html, /Take <em>yourself<\/em> back\./, 'the band leads with the repossession');
  assert.match(html, /Seven days · one repossession/i, 'the eyebrow frames the week as a recovery');
  assert.doesNotMatch(html, /The first week it's actually yours/, 'the diary headline stays retired');
  assert.match(html, /id="week"/, 'the story band exists');
  assert.equal((html.match(/class="moment"/g) ?? []).length, 10, 'the story tells exactly ten unlocks');
  assert.equal((html.match(/class="m-ic"/g) ?? []).length, 10, 'every moment carries a pictogram');
  assert.equal((html.match(/class="m-receipt"/g) ?? []).length, 10, 'every moment names its shipped mechanism');
  // Receipts must name real, shipped mechanisms — the credibility contract of the band.
  for (const receipt of [
    'import-chat --distill', 'import-email', 'secure_delete',
    'sovereign export --encrypt', 'sovereign verify', 'sovereign mcp',
    'cognition stays home', 'weight-digest receipts', 'BM25',
  ]) {
    assert.ok(html.includes(receipt), `a receipt must name: ${receipt}`);
  }
  // Reveal is opt-in: no JS or reduced motion must leave the story fully readable.
  assert.match(script, /story-anim/, 'reveal styles are gated behind a JS-added class');
  assert.match(script, /IntersectionObserver/, 'moments reveal as the reader reaches them');
  assert.match(script, /REDUCE\.matches[\s\S]{0,80}return/, 'reduced motion must skip the reveal entirely');
});

test('the ownership map is drawn, not just listed: twelve districts around one owner', () => {
  assert.match(html, /id="estate-map"/, 'the estate map exists');
  assert.equal((html.match(/class="estate-cell/g) ?? []).length, 12, 'twelve districts on the map');
  assert.equal((html.match(/data-own="/g) ?? []).length, 24, 'each district pairs with exactly one legend row');
  assert.match(html, /estate-core/, 'the owner sits at the center');
  assert.match(html, /estate-boat/, 'the boat waits off the coast — the exit is drawn, not promised');
  assert.match(html, /id="estate-caption"/, 'the caption narrates the hovered district');
  for (const label of ['>hardware<', '>runtime<', '>identity<', '>cognition<', '>exit<']) {
    assert.ok(html.includes(label), `district label ${label} on the map`);
  }
  assert.match(script, /estate-map/, 'cross-highlighting is wired');
  assert.match(script, /dataset\.own/, 'district and legend light together');
});

test('the landing page carries the brand and both themes', () => {
  assert.match(html, /%23d97757/, 'favicon uses the terracotta brand mark');
  assert.match(html, /prefers-color-scheme: dark/);
  assert.match(html, /data-theme="dark"/);
  assert.match(html, /prefers-reduced-motion/);
  // Named themes: viewer-chosen, one virtue each, legacy values still honored.
  // The landing defines the looks; the shell offers them, on every page.
  const shell = fs.readFileSync(path.join(root, 'public', 'shell.js'), 'utf8');
  for (const theme of ['cielo', 'bottega', 'notte']) {
    assert.match(html, new RegExp(`data-theme="${theme}"`), `missing ${theme} token block`);
    assert.match(shell, new RegExp(`'${theme}'`), `the shared picker must offer ${theme}`);
  }
  assert.match(shell, /LEGACY = \{ dark: 'notte', light: 'bottega' \}/, 'stored legacy themes must migrate, not reset');
  assert.match(html, /remembered on your device and nowhere else/i, 'the picker must state its privacy');
  // value props and the exit-path moat are the strategic spine of the page
  assert.match(html, /sovereignty ledger|What you get/i);
  assert.match(html, /exit path/i);
  assert.match(script, /const PROPS =/, 'value props are enumerated');
});

test('the supported-today shelf promotes only what ships: dated, six groups, caveats on the chip', () => {
  assert.match(html, /id="latest"/, 'the shelf exists');
  assert.match(html, /Supported today · shelf dated (January|February|March|April|May|June|July|August|September|October|November|December) 20\d\d/, 'the shelf carries its date');
  assert.match(html, /class="hero-new" href="#latest"/, 'the hero points at the shelf');
  const band = html.slice(html.indexOf('id="latest"'), html.indexOf('id="week"'));
  assert.equal((band.match(/class="today-group/g) ?? []).length, 6, 'six groups on the shelf');
  // Every chip names a thing that ships — these are the ones the copy elsewhere also claims.
  for (const chip of ['Ollama', 'FreeToken', 'Claude', 'gpt-oss-120b', 'Qwen4-35B-A3B', 'Gemma 4 26B-A4B', 'gpt-oss-20b', 'Nemotron 3.5 Lightning', 'Qwen3.8-27B',
    'ChatGPT export', 'Claude export', 'Your inbox', 'MCP', 'VS Code', 'JetBrains', 'Browser extension',
    'Docker', 'Single binary', 'Any box over SSH', 'Provenance on every memory', 'Verified export', 'Reasoning shown live']) {
    assert.ok(band.includes(`<b>${chip}`), `the shelf must carry ${chip}`);
  }
  // Caveats ride on the chip itself, never only in a footnote.
  assert.match(band, /class="chip pre"[^<]*<b>[^<]*<\/b><small>[^<]*preview/, 'a preview says so on its chip');
  assert.match(band, /class="chip exp"[^<]*<b>[^<]*<\/b><small>[^<]*experimental/, 'an experimental item says so on its chip');
  // Promotion never outruns the build: no unshipped platforms, no futures, no "open source".
  assert.doesNotMatch(band, /roadmap|coming soon|planned|Firefox|Safari|iOS|Android/i, 'nothing unshipped on the shelf');
  assert.doesNotMatch(band, /open source/i, 'the core is fair source');
  assert.match(band, /href="\/sovereignty"/, 'the shelf points at the audit that backs it');
  // Channels their vendors ended or renamed are not promoted under the old name.
  assert.doesNotMatch(band, /Custom GPT<|Windsurf/, 'retired and renamed channels are off the shelf');
});

// The chip is marketing; the shelf is code. In August the two disagreed — a
// chip promised Nemotron 3.5 Lightning on 32 GB while its download was 25 GB.
// Now every chip that names a RAM figure is tied to the shelf entry it
// describes, and the figure is computed, not remembered.
test('a model chip names the RAM the shelf computes, and the date the shelf carries', () => {
  const band = html.slice(html.indexOf('id="latest"'), html.indexOf('id="week"'));
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const [year, month] = SHELF_CURATED_AT.split('-').map(Number);
  assert.ok(band.includes(`shelf dated ${months[month - 1]} ${year}`), 'the band is dated like the shelf it describes');
  const common = [8, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512];
  const chips = [...band.matchAll(/data-shelf="([^"]+)"><b>[^<]+<\/b><small>([^<]+)<\/small>/g)];
  assert.ok(chips.length >= 9, 'the large models carry a RAM figure');
  for (const [, id, text] of chips) {
    const runsFrom = common.find((gb) => shelfFit(id, { totalMemoryBytes: gb * 1024 ** 3 })?.fit !== 'too-big');
    assert.ok(shelfFit(id, { totalMemoryBytes: 1024 ** 3 }), `${id} is on the shelf`);
    assert.ok(text.includes(`from ${runsFrom} GB RAM`), `${id}: the chip says "${text}", the shelf says from ${runsFrom} GB`);
  }
  assert.match(band, /smallest common size at which the shelf stops saying <i>needs more RAM<\/i>/, 'the figure is defined where it is used');
});

// The reviewer take that prompted this: the pages that convinced a skeptic
// were the honest ones, and none of them led the homepage — it went from the
// argument straight to the promo shelf. The test now sits between them, and
// the trial teaches the exit as day-one homework.
test('the test leads and the exit is homework: three questions above the shelf, first export in the trial', () => {
  assert.ok(html.indexOf('id="test"') > html.indexOf('id="why"'), 'the test follows the argument');
  assert.ok(html.indexOf('id="test"') < html.indexOf('id="latest"'), 'and comes before the promo shelf — convince, then sell');
  assert.match(html, /Can I read every line that runs\?/);
  assert.match(html, /Can I take everything out, verified, in a documented format\?/);
  assert.match(html, /When something isn't private, does the product tell me at that moment\?/);
  assert.ok((html.match(/href="\/three-questions"/g) || []).length >= 4, 'every card and the note are doors to the citable page');
  assert.match(html, /answers\s+we can't give yet/, 'the homepage admits the scorecard has gaps, in the same breath as the wins');

  // Day one, step three: the export, before the AI knows anything worth
  // keeping — the reviewer's advice, adopted as our own instruction.
  const runbox = html.slice(html.indexOf('class="runbox"'), html.indexOf('class="tiers"'));
  assert.match(runbox, /Step three, same day: take your first export/);
  assert.match(runbox, /sovereign export --encrypt/);
  assert.match(runbox, /someday stalls/, 'the honest reason is stated: projects can die, and you should not be trapped');
  assert.match(runbox, /way out before asking you to stay/);
});
