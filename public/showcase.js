'use strict';
/* The showcase player.

   Each use case is a short animated walkthrough, drawn in the browser from a
   script in showcase-cases.js. There is no video file, no request and no
   sound: the "film" is a timeline of small steps (a command being typed, a
   line of output, a row appearing) and the state of the screen at any moment
   is a pure function of the time, which is what makes the scrubber work.

   External file because the site's content policy refuses inline script. The
   timing functions are exported so the build script and the tests measure a
   case with the same arithmetic the player uses. */
(function (root) {
  const CASES = root.SHOWCASE_CASES || [];

  // ---- timing: how long each kind of step takes, in milliseconds ----------
  const words = (text) => String(text).trim().split(/\s+/).filter(Boolean);
  function itemDuration(item) {
    if (Number.isFinite(item.d)) return item.d;
    switch (item.k) {
      case 'cmd': return 350 + String(item.t).length * 34 + 450;
      case 'you': return 300 + String(item.t).length * 24 + 350;
      case 'ai': return 350 + words(item.t).length * 75 + (item.cites ? 600 : 0) + 400;
      case 'out': return 300;
      case 'row': return 520;
      case 'kv': return 380;
      case 'head': return 420;
      case 'note': return 650;
      case 'big': return 1250;
      case 'bar': return 680;
      case 'quote': return 1500;
      case 'chips': return 350 + (item.list || []).length * 280;
      case 'hub': return 700 + (item.spokes || []).length * 340;
      case 'btns': return 1500;
      case 'strike': return 1700;
      default: return 400;
    }
  }
  const LEAD = 350; // a breath before the first step of a scene
  function sceneDuration(scene) {
    const steps = (scene.items || []).reduce((sum, item) => sum + itemDuration(item), 0);
    return LEAD + steps + (Number.isFinite(scene.hold) ? scene.hold : 1900);
  }
  function caseDuration(c) {
    return c.scenes.reduce((sum, scene) => sum + sceneDuration(scene), 0);
  }
  /** Start offsets for every scene and step of a case. */
  function layout(c) {
    let at = 0;
    return c.scenes.map((scene) => {
      const start = at;
      let cursor = LEAD;
      const items = (scene.items || []).map((item) => {
        const dur = itemDuration(item);
        const placed = { item, start: cursor, dur };
        cursor += dur;
        return placed;
      });
      const dur = sceneDuration(scene);
      at += dur;
      return { scene, start, dur, items };
    });
  }
  function clock(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }

  root.SovereignShowcase = { itemDuration, sceneDuration, caseDuration, layout, clock, cases: CASES };
  if (typeof document === 'undefined') return;

  // ---- drawing -------------------------------------------------------------
  const REDUCED = root.matchMedia ? root.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  // The scripts may mark a phrase {{like this}} or name a `command`. Escaped
  // first, so nothing in a script can become markup by accident.
  const fmt = (s) => esc(s).replace(/\{\{(.+?)\}\}/g, '<mark>$1</mark>').replace(/`(.+?)`/g, '<code>$1</code>');
  const el = (tag, cls, html) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (html !== undefined) node.innerHTML = html;
    return node;
  };
  const clamp01 = (n) => Math.max(0, Math.min(1, n));

  const NAV = ['Mind', 'Chat', 'Memory', 'Knowledge', 'Models', 'Settings'];

  function buildScene(placed) {
    const { scene } = placed;
    const kind = scene.win || 'term';
    const win = el('div', `sc-win sc-win-${kind}`);
    const bar = el('div', 'sc-bar');
    bar.appendChild(el('span', 'sc-dots', '<i></i><i></i><i></i>'));
    bar.appendChild(el('span', 'sc-wt', esc(scene.title || (kind === 'term' ? 'terminal' : 'SovereignAI · 127.0.0.1:4321'))));
    win.appendChild(bar);
    if (kind === 'app' || kind === 'dialog') {
      const nav = el('div', 'sc-nav');
      for (const name of NAV) nav.appendChild(el('span', name === scene.nav ? 'on' : '', esc(name)));
      win.appendChild(nav);
    }
    const body = el('div', 'sc-body');
    const stage = kind === 'dialog' ? el('div', 'sc-modal') : body;
    if (kind === 'dialog') {
      if (scene.heading) stage.appendChild(el('p', 'sc-modal-h', esc(scene.heading)));
      body.appendChild(stage);
    }
    win.appendChild(body);

    const parts = placed.items.map((p) => {
      const { item } = p;
      const part = { ...p, node: null };
      switch (item.k) {
        case 'cmd': {
          part.node = el('div', 'sc-i sc-cmd', '<span class="sc-ps">$</span> <span class="sc-ty"></span><span class="sc-caret"></span>');
          part.typed = part.node.querySelector('.sc-ty');
          break;
        }
        case 'you': {
          part.node = el('div', 'sc-i sc-you', '<span class="sc-ty"></span>');
          part.typed = part.node.querySelector('.sc-ty');
          break;
        }
        case 'ai': {
          part.node = el('div', 'sc-i sc-ai', '<span class="sc-ty"></span>');
          part.typed = part.node.querySelector('.sc-ty');
          part.words = words(item.t);
          if (item.cites) {
            part.cites = el('div', 'sc-cites');
            for (const cite of item.cites) part.cites.appendChild(el('span', 'sc-cite', fmt(cite)));
            part.node.appendChild(part.cites);
          }
          if (item.meta) {
            part.meta = el('div', 'sc-meta', fmt(item.meta));
            part.node.appendChild(part.meta);
          }
          break;
        }
        case 'out': part.node = el('div', `sc-i sc-out${item.tone ? ` sc-t-${item.tone}` : ''}`, fmt(item.t)); break;
        case 'row': {
          part.node = el('div', `sc-i sc-row${item.hit ? ' sc-hit' : ''}`);
          part.text = el('span', 'sc-rt', fmt(item.t));
          part.node.appendChild(part.text);
          if (item.tag) part.node.appendChild(el('span', 'sc-tag', fmt(item.tag)));
          part.orig = part.text.innerHTML;
          part.plain = part.text.textContent;
          break;
        }
        case 'kv': part.node = el('div', 'sc-i sc-kv', `<span>${fmt(item.key)}</span><b>${fmt(item.t)}</b>`); break;
        case 'head': part.node = el('div', 'sc-i sc-head', fmt(item.t)); break;
        case 'note': part.node = el('div', `sc-i sc-note${item.tone ? ` sc-t-${item.tone}` : ''}`, fmt(item.t)); break;
        case 'big': {
          part.node = el('div', 'sc-i sc-big', `<b></b><span>${fmt(item.label || '')}</span>`);
          part.figure = part.node.querySelector('b');
          part.count = /^([^\d]*)([\d,]+(?:\.\d+)?)(.*)$/.exec(String(item.t));
          break;
        }
        case 'bar': {
          part.node = el('div', `sc-i sc-bar-row sc-fit-${item.fit || 'fits'}`,
            `<span class="sc-bl">${fmt(item.t)}</span><span class="sc-bt"><i></i></span><span class="sc-bn">${fmt(item.note || '')}</span>`);
          part.node.querySelector('i').style.setProperty('--w', `${Math.max(2, Math.min(100, item.pct))}%`);
          break;
        }
        case 'quote': part.node = el('div', 'sc-i sc-quote', `<span class="sc-qsrc">${fmt(item.src || '')}</span><p>${fmt(item.t)}</p>`); break;
        case 'chips': {
          part.node = el('div', 'sc-i sc-chips');
          part.kids = (item.list || []).map((label) => part.node.appendChild(el('span', 'sc-chip', fmt(label))));
          break;
        }
        case 'hub': {
          part.node = el('div', 'sc-i sc-hub');
          const spokes = el('div', 'sc-hub-s');
          part.kids = (item.spokes || []).map((label) => spokes.appendChild(el('span', 'sc-chip', fmt(label))));
          part.node.appendChild(spokes);
          part.node.appendChild(el('div', 'sc-hub-bus'));
          part.node.appendChild(el('div', 'sc-hub-c', `<b>⬡ ${fmt(item.t)}</b><span>${fmt(item.label || '')}</span>`));
          break;
        }
        case 'btns': {
          part.node = el('div', 'sc-i sc-btns');
          part.kids = (item.list || []).map((label, i) => part.node.appendChild(el('span', `sc-btn${i === item.press ? ' sc-go' : ''}`, fmt(label))));
          break;
        }
        case 'strike': break; // an effect on an earlier row; draws nothing itself
        default: part.node = el('div', 'sc-i sc-out', fmt(item.t || ''));
      }
      if (part.node) stage.appendChild(part.node);
      return part;
    });
    // A strike names the row it erases by that row's `id`.
    for (const part of parts) {
      if (part.item.k === 'strike') part.target = parts.find((other) => other.item.id && other.item.id === part.item.ref) || null;
    }
    return { win, body, parts };
  }

  function drawScene(built, local) {
    for (const part of built.parts) {
      const { item, node } = part;
      const t = local - part.start;
      const on = t >= 0;
      if (node) node.classList.toggle('on', on);
      const p = clamp01(t / part.dur);
      if (item.k === 'cmd' || item.k === 'you') {
        const text = String(item.t);
        const per = item.k === 'cmd' ? 34 : 24;
        const lead = item.k === 'cmd' ? 350 : 300;
        const n = Math.max(0, Math.min(text.length, Math.floor((t - lead) / per)));
        const shown = on ? text.slice(0, n) : '';
        if (part.typed.textContent !== shown) part.typed.textContent = shown;
        node.classList.toggle('typing', on && n < text.length);
      } else if (item.k === 'ai') {
        const n = Math.max(0, Math.min(part.words.length, Math.floor((t - 350) / 75)));
        const shown = on ? part.words.slice(0, n).join(' ') : '';
        if (part.typed.textContent !== shown) part.typed.textContent = shown;
        const done = on && n >= part.words.length;
        node.classList.toggle('typing', on && !done);
        if (part.cites) part.cites.classList.toggle('on', done);
        if (part.meta) part.meta.classList.toggle('on', done);
      } else if (item.k === 'chips' || item.k === 'hub') {
        const lead = item.k === 'hub' ? 500 : 250;
        const step = item.k === 'hub' ? 340 : 280;
        part.kids.forEach((kid, i) => kid.classList.toggle('on', t >= lead + i * step));
        if (item.k === 'hub') node.classList.toggle('lit', t >= lead + part.kids.length * step);
      } else if (item.k === 'btns') {
        part.kids.forEach((kid, i) => kid.classList.toggle('pressed', i === item.press && p >= 0.62));
      } else if (item.k === 'big' && part.count) {
        const [, pre, num, post] = part.count;
        const target = Number(num.replace(/,/g, ''));
        const decimals = (num.split('.')[1] || '').length;
        const eased = 1 - Math.pow(1 - clamp01((t - 150) / 800), 3);
        const value = on ? target * eased : 0;
        const shown = pre + value.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) + post;
        if (part.figure.textContent !== shown) part.figure.textContent = shown;
      } else if (item.k === 'big') {
        part.figure.textContent = String(item.t);
      }
    }
    // Second pass: strikes rewrite an earlier row, so they run after it.
    for (const part of built.parts) {
      if (part.item.k !== 'strike' || !part.target) continue;
      const row = part.target;
      const t = local - part.start;
      const p = clamp01(t / part.dur);
      row.node.classList.toggle('striking', t >= 0 && p < 0.8);
      row.node.classList.toggle('gone', p >= 0.8);
      if (t < 0) {
        if (row.text.innerHTML !== row.orig) row.text.innerHTML = row.orig;
      } else {
        // The bytes zero out left to right, the way the page's own proof does.
        const zeroed = Math.floor(row.plain.length * clamp01(p / 0.7));
        const shown = row.plain.slice(0, zeroed).replace(/\S/g, '0') + row.plain.slice(zeroed);
        if (row.text.textContent !== shown) row.text.textContent = shown;
      }
    }
    built.body.scrollTop = built.body.scrollHeight;
  }

  // ---- the player ------------------------------------------------------------
  function mount(host) {
    const autoplay = host.hasAttribute('data-autoplay');
    const reel = host.hasAttribute('data-reel');
    host.textContent = '';
    host.classList.add('sc-ready');

    const screen = el('div', 'sc-screen');
    screen.setAttribute('role', 'img');
    const stage = el('div', 'sc-stage');
    const big = el('button', 'sc-bigplay', '<span aria-hidden="true">▶</span>');
    big.type = 'button';
    screen.append(stage, big);

    const say = el('p', 'sc-say');
    const ctl = el('div', 'sc-ctl');
    const pp = el('button', 'sc-pp');
    pp.type = 'button';
    const track = el('div', 'sc-track');
    const time = el('span', 'sc-time');
    ctl.append(pp, track, time);
    host.append(screen, say, ctl);

    const state = { c: null, plan: [], total: 0, t: 0, playing: false, started: false, scene: -1, built: null, raf: 0, last: 0, segs: [], reelTimer: 0, touched: false };

    function load(id, { keepPoster = true } = {}) {
      const c = CASES.find((entry) => entry.id === id) || CASES[0];
      if (!c) return;
      stop();
      state.c = c;
      state.plan = layout(c);
      state.total = caseDuration(c);
      state.scene = -1;
      state.started = false;
      host.dataset.case = c.id;
      screen.setAttribute('aria-label', `Animated walkthrough: ${c.title}. The same steps are written out on the showcase page.`);
      big.setAttribute('aria-label', `Play: ${c.title}`);
      track.textContent = '';
      state.segs = state.plan.map((placed, i) => {
        const seg = el('button', 'sc-seg', '<i></i>');
        seg.type = 'button';
        seg.style.flexGrow = String(placed.dur);
        seg.setAttribute('aria-label', `Step ${i + 1} of ${state.plan.length}: ${placed.scene.say}`);
        seg.title = placed.scene.say;
        seg.addEventListener('click', () => { state.touched = true; seek(placed.start + 1); if (!REDUCED.matches) play(); });
        track.appendChild(seg);
        return seg;
      });
      // The poster is the end of the first scene: something real to look at.
      state.t = keepPoster ? Math.max(0, state.plan[0].dur - 1) : 0;
      host.classList.add('sc-poster');
      draw();
      host.dispatchEvent(new CustomEvent('sc:load', { bubbles: true, detail: { id: c.id } }));
    }

    function draw() {
      const { plan } = state;
      let i = plan.findIndex((placed) => state.t < placed.start + placed.dur);
      if (i < 0) i = plan.length - 1;
      const placed = plan[i];
      if (i !== state.scene) {
        state.scene = i;
        state.built = buildScene(placed);
        stage.replaceChildren(state.built.win);
        say.textContent = placed.scene.say;
      }
      drawScene(state.built, state.t - placed.start);
      state.segs.forEach((seg, n) => {
        const each = plan[n];
        const fill = clamp01((state.t - each.start) / each.dur);
        seg.firstChild.style.width = `${fill * 100}%`;
        seg.classList.toggle('now', n === i);
      });
      time.textContent = `${clock(state.t)} / ${clock(state.total)}`;
      const ended = state.t >= state.total;
      pp.textContent = state.playing ? '❚❚' : ended ? '↻' : '▶';
      pp.setAttribute('aria-label', state.playing ? 'Pause' : ended ? 'Play again' : REDUCED.matches ? 'Next step' : 'Play');
    }

    function tick(now) {
      if (!state.playing) return;
      // A background tab can hand back a very late frame; never jump past it.
      state.t += Math.min(100, now - state.last);
      state.last = now;
      if (state.t >= state.total) {
        state.t = state.total;
        state.playing = false;
        draw();
        host.classList.add('sc-ended');
        if (reel && !state.touched) scheduleNext();
        return;
      }
      draw();
      state.raf = requestAnimationFrame(tick);
    }

    function play() {
      clearTimeout(state.reelTimer);
      host.classList.remove('sc-poster', 'sc-ended');
      const fresh = !state.started || state.t >= state.total;
      if (fresh) { state.t = 0; state.started = true; }
      if (REDUCED.matches) {
        // No motion: each press shows the next step complete, then the end.
        const ends = state.plan.map((placed) => placed.start + placed.dur - 1);
        const next = fresh ? ends[0] : ends.find((end) => end > state.t + 1);
        state.t = next === undefined ? state.total : next;
        if (state.t >= state.total) host.classList.add('sc-ended');
        draw();
        return;
      }
      if (state.playing) return;
      state.playing = true;
      state.last = performance.now();
      state.raf = requestAnimationFrame(tick);
      draw();
    }
    function stop() {
      state.playing = false;
      cancelAnimationFrame(state.raf);
      clearTimeout(state.reelTimer);
    }
    function pause() { stop(); draw(); }
    function seek(t) {
      state.started = true;
      host.classList.remove('sc-poster', 'sc-ended');
      state.t = Math.max(0, Math.min(state.total, t));
      draw();
    }
    function toggle() { state.touched = true; if (state.playing) pause(); else play(); }
    function scheduleNext() {
      const i = CASES.indexOf(state.c);
      if (i < 0 || i + 1 >= CASES.length) return; // the reel runs once, then rests
      state.reelTimer = setTimeout(() => {
        if (!visible) return;
        load(CASES[i + 1].id, { keepPoster: false });
        play();
      }, 2600);
    }

    pp.addEventListener('click', toggle);
    big.addEventListener('click', toggle);
    screen.addEventListener('click', (event) => { if (event.target !== big && !big.contains(event.target)) toggle(); });
    host.addEventListener('keydown', (event) => {
      if (event.target instanceof HTMLButtonElement && (event.key === ' ' || event.key === 'Enter')) return;
      if (event.key === ' ' || event.key === 'k') { event.preventDefault(); toggle(); }
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        state.touched = true;
        const step = event.key === 'ArrowRight' ? 1 : -1;
        const target = state.plan[Math.max(0, Math.min(state.plan.length - 1, state.scene + step))];
        seek(REDUCED.matches ? target.start + target.dur - 1 : target.start + 1);
      }
    });

    // Never animate what nobody is looking at.
    let visible = true;
    let autoplayed = false;
    if ('IntersectionObserver' in root) {
      new IntersectionObserver((entries) => {
        visible = entries[0].isIntersecting && entries[0].intersectionRatio >= 0.5;
        if (!visible && state.playing) pause();
        if (visible && autoplay && !autoplayed && !REDUCED.matches && !state.touched) { autoplayed = true; play(); }
      }, { threshold: [0, 0.5, 1] }).observe(screen);
    }
    document.addEventListener('visibilitychange', () => { if (document.hidden && state.playing) pause(); });

    load(host.dataset.case);
    return { load, play, pause, seek, state };
  }

  function wire() {
    const players = new Map();
    for (const host of document.querySelectorAll('.sc-player')) players.set(host, mount(host));

    // The playlist beside the home page's theater: a pick loads that case into
    // the one stage and plays it. Without script each pick is an ordinary link
    // to the written walkthrough, which is where it still points.
    const theater = document.querySelector('.sc-theater');
    if (theater) {
      const main = theater.querySelector('.sc-player');
      const api = players.get(main);
      const picks = [...theater.querySelectorAll('.sc-pick')];
      const mark = (id) => picks.forEach((pick) => {
        const on = pick.dataset.case === id;
        pick.classList.toggle('on', on);
        if (on) pick.setAttribute('aria-current', 'true'); else pick.removeAttribute('aria-current');
        if (on && pick.scrollIntoView && pick.parentElement.scrollWidth > pick.parentElement.clientWidth) {
          pick.parentElement.scrollLeft = pick.offsetLeft - 12;
        }
      });
      main.addEventListener('sc:load', (event) => mark(event.detail.id));
      mark(main.dataset.case);
      for (const pick of picks) {
        pick.addEventListener('click', (event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          api.state.touched = true;
          api.load(pick.dataset.case, { keepPoster: false });
          api.play();
          const box = main.getBoundingClientRect();
          if (box.top < 60 || box.top > root.innerHeight * 0.6) main.scrollIntoView({ behavior: REDUCED.matches ? 'auto' : 'smooth', block: 'center' });
        });
      }
      // A link elsewhere on the page can ask for a case: <a data-sc-play="id">.
      document.addEventListener('click', (event) => {
        const link = event.target.closest && event.target.closest('[data-sc-play]');
        if (!link) return;
        event.preventDefault();
        api.state.touched = true;
        api.load(link.dataset.scPlay, { keepPoster: false });
        main.scrollIntoView({ behavior: REDUCED.matches ? 'auto' : 'smooth', block: 'center' });
        api.play();
      });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
})(typeof window !== 'undefined' ? window : globalThis);
