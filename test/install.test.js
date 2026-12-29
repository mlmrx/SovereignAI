// Install to the home screen: a web app manifest and its icons, served by the
// person's own instance. What is pinned here is that the pieces a browser
// needs are all present, consistent, and shipped everywhere the app is — and
// that the thing stays a shortcut to a running server, with no offline layer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createApp } from '../src/server.js';
import { collectSeaAssets } from '../scripts/sea/manifest.mjs';

const root = path.resolve(import.meta.dirname, '..');
const pub = (file) => fs.readFileSync(path.join(root, 'public', file));
const manifest = JSON.parse(pub('manifest.webmanifest').toString('utf8'));
const appHtml = pub('app.html').toString('utf8');

// Width and height as the PNG itself declares them: the IHDR chunk is always
// first, so they sit at fixed offsets after the 8-byte signature.
function pngSize(buffer) {
  assert.equal(buffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'must be a PNG');
  assert.equal(buffer.subarray(12, 16).toString('ascii'), 'IHDR');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

test('the manifest describes one standalone app rooted at this origin, in the app\'s own colours', () => {
  assert.equal(manifest.name, 'SovereignAI');
  assert.equal(manifest.short_name, 'SovereignAI');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.scope, '/');
  // /app.html is the app on an instance AND on the public demo site, where /
  // is the landing page; the identity stays "/" so a later change of start
  // address does not make browsers treat it as a different app.
  assert.equal(manifest.start_url, '/app.html');
  assert.equal(manifest.id, '/');
  const ground = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8').match(/--bg:\s*(#[0-9a-f]{6})/i)[1];
  assert.equal(manifest.background_color, ground, 'the launch screen is the app\'s ground colour');
  // The page's own theme-color wins once it loads; a different value here
  // would flash a second colour in the title bar on every launch.
  const pageTheme = appHtml.match(/<meta name="theme-color" content="(#[0-9a-f]{6})"/i)[1];
  assert.equal(manifest.theme_color, pageTheme);
});

test('every icon the manifest names exists at the size it claims, and every home-screen icon is named', () => {
  const sizes = manifest.icons.map((icon) => `${icon.sizes}/${icon.purpose}`).sort();
  assert.deepEqual(sizes, ['192x192/any', '512x512/any', '512x512/maskable'], '192 and 512 are what browsers ask for; maskable is separate so the plain icon is never cropped');
  for (const icon of manifest.icons) {
    assert.equal(icon.type, 'image/png');
    assert.match(icon.src, /^\/icon-[a-z0-9-]+\.png$/, 'root-relative, same origin: the policy allows nothing else');
    const { width, height } = pngSize(pub(icon.src.slice(1)));
    assert.equal(`${width}x${height}`, icon.sizes, `${icon.src} must really be ${icon.sizes}`);
  }
  const onDisk = fs.readdirSync(path.join(root, 'public')).filter((file) => /^icon-.*\.png$/.test(file)).sort();
  assert.deepEqual(manifest.icons.map((icon) => icon.src.slice(1)).sort(), onDisk, 'no generated icon may sit in public/ unnamed');
});

test('the maskable icon is opaque to its corners and keeps the mark inside the safe zone', () => {
  // Decoded with the same zlib the generator uses (filter type 0 on every row).
  const png = pub('icon-maskable-512.png');
  const idat = png.subarray(png.indexOf('IDAT') + 4, png.lastIndexOf('IEND') - 8);
  const raw = zlib.inflateSync(idat);
  const stride = 512 * 4 + 1;
  const pixel = (x, y) => [...raw.subarray(y * stride + 1 + x * 4, y * stride + 5 + x * 4)];
  assert.deepEqual(pixel(0, 0), [0x1f, 0x1e, 0x1d, 0xff], 'a device that crops to a square shows ground, not a hole');
  assert.deepEqual(pixel(256, 256).slice(3), [0xff]);
  // Nothing but ground outside the centred circle of 40% radius that every
  // mask is promised to keep.
  for (let y = 0; y < 512; y += 4) {
    for (let x = 0; x < 512; x += 4) {
      if (Math.hypot(x + 0.5 - 256, y + 0.5 - 256) <= 0.4 * 512) continue;
      assert.deepEqual(pixel(x, y), [0x1f, 0x1e, 0x1d, 0xff], `the mark reaches outside the safe zone at ${x},${y}`);
    }
  }
});

test('the app page links the manifest and an opaque touch icon, and registers no service worker', () => {
  assert.match(appHtml, /<link rel="manifest" href="\/manifest\.webmanifest" \/>/);
  const touch = appHtml.match(/<link rel="apple-touch-icon" href="\/([^"]+)" \/>/);
  assert.ok(touch, 'iOS takes its home-screen icon from this link, not from the manifest');
  assert.equal(touch[1], 'icon-maskable-512.png', 'the opaque one: iOS paints transparent pixels black');
  // An installed shortcut to a running server, not an offline app: a cached
  // interface against a newer server is the bug this refuses.
  for (const file of fs.readdirSync(path.join(root, 'public')).filter((name) => /\.(js|html)$/.test(name))) {
    assert.doesNotMatch(pub(file).toString('utf8'), /serviceWorker\s*\.\s*register|caches\.open\(/, `${file} must not add an offline layer`);
  }
  assert.match(appHtml, /no\s+service worker and no offline copy/, 'the page says so where the link is');
});

test('a running instance serves the manifest and icons with their real types, under a policy that admits them', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-install-'));
  fs.writeFileSync(
    path.join(rootDir, 'sovereign.config.json'),
    JSON.stringify({ embeddings: { provider: 'ollama', model: '' }, providers: { ollama: { enabled: false } } })
  );
  const app = createApp(rootDir, { env: {}, hardware: { detectGpu: async () => null } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const served = await fetch(`${base}/manifest.webmanifest`);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'application/manifest+json');
    assert.deepEqual(await served.json(), manifest, 'the manifest itself, not the app page the fallback would send');

    // No manifest-src and no worker-src of its own: both fall back to
    // default-src 'self', which admits a same-origin manifest.
    const policy = served.headers.get('content-security-policy');
    assert.match(policy, /(^|;\s*)default-src 'self'(;|$)/);
    assert.doesNotMatch(policy, /manifest-src/);
    assert.match(policy, /img-src 'self'/, 'icons are same-origin images');

    for (const icon of manifest.icons) {
      const res = await fetch(base + icon.src);
      assert.equal(res.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), pub(icon.src.slice(1)), `${icon.src} must arrive byte for byte`);
    }

    // The start address is the app on an instance, same as /.
    const start = await fetch(base + manifest.start_url);
    assert.match(start.headers.get('content-type'), /^text\/html/);
    assert.equal(await start.text(), await (await fetch(`${base}/`)).text());
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
    app.store.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('the single binary and the public demo both ship the manifest and every icon', () => {
  const { assets } = collectSeaAssets(root);
  const allowlist = pub('.vercelignore').toString('utf8').split(/\r?\n/);
  for (const file of ['manifest.webmanifest', ...manifest.icons.map((icon) => icon.src.slice(1))]) {
    assert.ok(assets[`public/${file}`], `${file} must be embedded in the single binary`);
    assert.ok(allowlist.includes(`!${file}`), `${file} must be on the public deploy allowlist`);
  }
  // The public site's policy is set in vercel.json; it must admit the manifest
  // the same way the instance's does.
  const site = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  const policy = site.headers.find((entry) => entry.source === '/(.*)').headers.find((header) => header.key === 'Content-Security-Policy').value;
  assert.match(policy, /(^|;\s*)default-src 'self'(;|$)/);
  assert.doesNotMatch(policy, /manifest-src/);
});
