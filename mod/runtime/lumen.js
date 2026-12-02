// Lumen for Spotify: runs inside Spotify's own app (desktop or open.spotify.com), loaded by the Lumen launcher.
// Nothing in Spotify's files is changed. Design rules that keep it stable:
//  - Only "stable hooks" are used: Spotify's own data-testid labels, element ids, design-system colour
//    variables, plus the player info Spotify itself publishes (Media Session, live player updates).
//  - Every feature checks its hooks before it switches on, and is checked again every few seconds.
//    If Spotify changes something, that feature steps aside and Spotify looks and works as normal.
//  - A feature that throws errors is switched off for the session. Features can also be switched off
//    remotely (the launcher passes "kill" switches from Lumen's update manifest).
//  - The whole thing can be replaced while Spotify runs (teardown + boot), which is how updates apply.
(function () {
  'use strict';
  const BOOT = window.__LUMEN_BOOT || {};
  if (window.__lumen && window.__lumen.teardown) { try { window.__lumen.teardown(); } catch (e) {} }

  /* ===================== probe: installed once, survives runtime updates =====================
     Runs at document start (before Spotify's own code) when the launcher injects us, so it can listen
     to the player info Spotify publishes. It only listens; it never changes what Spotify sends. */
  if (!window.__lumenProbe) {
    const P = window.__lumenProbe = { ms: {}, dealer: null, subs: new Set(), emit(t) { P.subs.forEach(f => { try { f(t); } catch (e) {} }); } };
    try {
      const ms = navigator.mediaSession;
      if (ms) {
        const proto = Object.getPrototypeOf(ms);
        const md = Object.getOwnPropertyDescriptor(proto, 'metadata');
        if (md && md.set) Object.defineProperty(ms, 'metadata', {
          configurable: true, enumerable: true, get() { return md.get.call(ms); },
          set(v) {
            md.set.call(ms, v);
            try { P.ms.meta = v ? { title: v.title, artist: v.artist, album: v.album, art: [...(v.artwork || [])].map(a => ({ src: a.src, sizes: a.sizes || '' })) } : null; P.ms.metaAt = performance.now(); P.emit('meta'); } catch (e) {}
          },
        });
        const pb = Object.getOwnPropertyDescriptor(proto, 'playbackState');
        if (pb && pb.set) Object.defineProperty(ms, 'playbackState', {
          configurable: true, enumerable: true, get() { return pb.get.call(ms); },
          set(v) { pb.set.call(ms, v); P.ms.state = v; P.ms.stateAt = performance.now(); P.emit('state'); },
        });
        if (typeof ms.setPositionState === 'function') {
          const sp = ms.setPositionState.bind(ms);
          ms.setPositionState = s => { sp(s); try { P.ms.pos = s ? { duration: s.duration, position: s.position, rate: s.playbackRate ?? 1, at: performance.now() } : null; P.emit('pos'); } catch (e) {} };
        }
      }
    } catch (e) {}
    try {
      // Spotify's live player updates (the same ones it uses to keep your devices in sync)
      const WS = window.WebSocket;
      window.WebSocket = new Proxy(WS, {
        construct(T, args) {
          const ws = Reflect.construct(T, args);
          try {
            if (/dealer/i.test(String(args[0]))) ws.addEventListener('message', ev => {
              try {
                const m = JSON.parse(ev.data);
                if (!m || !/connect-state\/v1\/cluster/.test(m.uri || '')) return;
                for (const p of m.payloads || []) {
                  const ps = p && p.cluster && p.cluster.player_state;
                  if (!ps) continue;
                  P.dealer = {
                    uri: ps.track && ps.track.uri, meta: (ps.track && ps.track.metadata) || {},
                    position: Number(ps.position_as_of_timestamp || 0), timestamp: Number(ps.timestamp || Date.now()),
                    duration: Number(ps.duration || 0), paused: !!ps.is_paused || ps.is_playing === false, at: Date.now(),
                    device: p.cluster.active_device_id,
                  };
                  P.emit('dealer');
                }
              } catch (e) {}
            });
          } catch (e) {}
          return ws;
        },
      });
    } catch (e) {}
  }
  const probe = window.__lumenProbe;

  /* ===================== basics ===================== */
  const VERSION = BOOT.version || 'dev';
  const KILL = BOOT.kill || {};
  const disposers = [];
  let dead = false;   // set when a newer copy of Lumen replaces this one: nothing scheduled may run after that
  const on = (t, ev, f, o) => { t.addEventListener(ev, f, o); disposers.push(() => t.removeEventListener(ev, f, o)); };
  const every = (ms, f) => { const id = setInterval(f, ms); disposers.push(() => clearInterval(id)); };
  const $ = (s, r = document) => r.querySelector(s);
  const tid = (id, r = document) => r.querySelector(`[data-testid="${id}"]`);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const host = msg => { try { if (typeof window.__lumenHost === 'function') window.__lumenHost(JSON.stringify(msg)); } catch (e) {} };
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const nodes = [];   // everything Lumen adds to the page (removed on teardown)
  const add = (parent, node, before) => { before ? parent.insertBefore(node, before) : parent.appendChild(node); nodes.push(node); return node; };

  /* ===================== settings ===================== */
  const DEFAULTS = {
    theme: true, glass: 'liquid', background: 'art', bgBlur: 70, bgDim: 45, accent: 'album',
    lyricSize: 40, lyricStyle: 'word', lyricAlign: 'left', autoLyrics: false,
  };
  const store = {
    get(k, d) { try { const v = localStorage.getItem('lumen:' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('lumen:' + k, JSON.stringify(v)); } catch (e) {} },
  };
  const settings = Object.assign({}, DEFAULTS, store.get('settings', {}));
  const setSetting = (k, v) => { settings[k] = v; store.set('settings', settings); applySettings(k); };

  /* ===================== health: every feature checks itself ===================== */
  const health = {};     // name -> { ok, active, reason, errors }
  const features = [];
  function feature(name, def) { features.push({ name, ...def }); health[name] = { ok: false, active: false, reason: 'starting', errors: 0 }; }
  function guard(name, fn) {
    return (...a) => {
      try { return fn(...a); }
      catch (e) {
        const h = health[name]; h.errors++; h.reason = 'error: ' + (e && e.message || e);
        if (h.errors >= 3) stopFeature(features.find(f => f.name === name), 'turned off after errors');
        host({ type: 'error', feature: name, message: String(e && e.message || e), version: VERSION });
      }
    };
  }
  function startFeature(f) {
    if (dead) return;
    const h = health[f.name];
    if (h.active || h.errors >= 3) return;
    try { f.start(); h.active = true; h.ok = true; h.reason = ''; }
    catch (e) { h.ok = false; h.reason = 'start failed: ' + e.message; try { f.stop(); } catch (x) {} }
  }
  function stopFeature(f, reason) {
    if (!f) return;
    const h = health[f.name];
    if (h.active) { try { f.stop(); } catch (e) {} }
    h.active = false; h.ok = false; h.reason = reason;
  }
  const safeMode = () => !!BOOT.safe || store.get('safe', false);
  function checkAll() {
    if (dead) return;
    for (const f of features) {
      const h = health[f.name];
      if (KILL[f.name]) { stopFeature(f, 'switched off by a Lumen update'); continue; }
      if (safeMode() && f.name !== 'menu') { stopFeature(f, 'safe mode'); continue; }
      if (f.wanted && !f.wanted()) { stopFeature(f, 'off in settings'); continue; }
      let ok = false, why = '';
      try { const r = f.test(); ok = r === true; why = r === true ? '' : (r || 'hooks not found'); } catch (e) { why = 'check failed: ' + e.message; }
      if (ok) startFeature(f); else stopFeature(f, why);
    }
    document.documentElement.classList.toggle('lumen-themed', !!health.theme?.active);
  }

  /* ===================== the player: what's playing, from the best source available ===================== */
  const parseTime = s => { const p = String(s || '').trim().split(':').map(Number); if (!p.length || p.some(isNaN)) return null; return p.reduce((a, b) => a * 60 + b, 0) * 1000; };
  const bigImage = u => String(u || '').replace(/ab67616d0000(4851|1e02)/, 'ab67616d0000b273');
  const dom = { posText: null, posChangedAt: 0, lastTickPos: null };
  const player = {
    get bar() { return tid('now-playing-bar'); },
    track() {
      const bar = this.bar; const w = bar && (tid('now-playing-widget', bar) || bar);
      const meta = probe.ms.meta;
      let title = '', artists = [], image = '', uri = '';
      if (w) {
        const t = tid('context-item-link', w) || tid('context-item-info-title', w);
        title = t ? t.textContent.trim() : '';
        artists = [...w.querySelectorAll('[data-testid="context-item-info-artist"], a[href*="/artist/"]')].map(a => a.textContent.trim()).filter(Boolean);
        const img = tid('cover-art-image', w) || w.querySelector('img');
        image = img ? img.currentSrc || img.src : '';
        const link = t && t.closest('a') || t;
        const m = link && /spotify:track:([A-Za-z0-9]+)|\/track\/([A-Za-z0-9]+)/.exec(decodeURIComponent(link.getAttribute('href') || ''));
        if (m) uri = 'spotify:track:' + (m[1] || m[2]);
      }
      if (meta && (!title || meta.title)) {
        title = meta.title || title; if (meta.artist) artists = String(meta.artist).split(/,\s*/);
        const art = [...meta.art].sort((a, b) => parseInt(b.sizes) - parseInt(a.sizes))[0];
        if (art && !image) image = art.src;
      }
      const d = probe.dealer;
      if (d && d.uri && !uri) uri = d.uri;
      if (!title) return null;
      return { title, artists: [...new Set(artists)], artist: [...new Set(artists)].join(', '), image: bigImage(image), uri: uri || 'title:' + title + '|' + artists.join(',') };
    },
    duration() {
      const d = probe.dealer; if (d && d.duration && Date.now() - d.at < 6e5) return d.duration;
      const p = probe.ms.pos; if (p && p.duration) return p.duration * 1000;
      const t = parseTime(tid('playback-duration')?.textContent); if (t != null) return t;
      return 0;
    },
    // position in ms, accurate to a few ms with live updates; otherwise locked to the second ticks of Spotify's clock
    position() {
      const d = probe.dealer;
      if (d && Date.now() - d.at < 6e5) return Math.min(d.position + (d.paused ? 0 : Date.now() - d.timestamp), d.duration || Infinity);
      const p = probe.ms.pos;
      if (p && p.position != null && performance.now() - p.at < 3e4) return (p.position + (this.paused() ? 0 : (performance.now() - p.at) / 1000 * (p.rate || 1))) * 1000;
      const txt = tid('playback-position')?.textContent;
      const sec = parseTime(txt);
      if (sec == null) return 0;
      if (txt !== dom.posText) { dom.posText = txt; dom.posChangedAt = performance.now(); }
      return sec + (this.paused() ? 0 : Math.min(999, performance.now() - dom.posChangedAt));
    },
    paused() {
      const d = probe.dealer; if (d && Date.now() - d.at < 6e5) return d.paused;
      if (probe.ms.state && performance.now() - (probe.ms.stateAt || 0) < 6e5 && probe.ms.state !== 'none') return probe.ms.state !== 'playing';
      // the position clock stops moving when paused (works in every language, unlike button labels)
      tid('playback-position'); this._touch();
      return performance.now() - dom.posChangedAt > 1600;
    },
    _touch() { const txt = tid('playback-position')?.textContent; if (txt !== dom.posText) { dom.posText = txt; dom.posChangedAt = performance.now(); } },
    click(id) { const b = tid(id); if (!b) return false; b.click(); return true; },
    toggle() { return this.click('control-button-playpause'); },
    next() { return this.click('control-button-skip-forward'); },
    prev() { return this.click('control-button-skip-back'); },
    seek(ms) {
      const dur = this.duration(); if (!dur) return false;
      const frac = Math.max(0, Math.min(1, ms / dur));
      const bar = tid('playback-progressbar') || tid('progress-bar');
      const input = bar && bar.querySelector('input[type=range]');
      if (input) {
        const max = Number(input.max) || dur;
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        set.call(input, String(Math.round(frac * max)));
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
      const target = tid('progress-bar') || bar;
      if (!target) return false;
      const r = target.getBoundingClientRect(), x = r.left + r.width * frac, y = r.top + r.height / 2;
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])
        target.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 1, isPrimary: true }));
      return true;
    },
    source() { return probe.dealer && Date.now() - probe.dealer.at < 6e5 ? 'live updates' : probe.ms.pos ? 'media session' : tid('playback-position') ? 'player bar' : 'none'; },
  };

  /* ===================== colours from the cover ===================== */
  const lum = ([r, g, b]) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
  const hex = c => '#' + c.map(x => Math.round(Math.max(0, Math.min(255, x))).toString(16).padStart(2, '0')).join('');
  function coverColors(img) {
    const N = 48, c = document.createElement('canvas'); c.width = c.height = N;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0, N, N);
    const d = x.getImageData(0, 0, N, N).data, total = N * N, buckets = new Map();
    let colorful = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      if (mx - mn > 48 && mx > 50) colorful++;
      const k = (r >> 5) << 6 | (g >> 5) << 3 | (b >> 5); const o = buckets.get(k) || { n: 0, r: 0, g: 0, b: 0 };
      o.n++; o.r += r; o.g += g; o.b += b; buckets.set(k, o);
    }
    const neutral = colorful / total < 0.08;
    const cols = [...buckets.values()].map(o => { const rgb = [o.r / o.n, o.g / o.n, o.b / o.n], mx = Math.max(...rgb), mn = Math.min(...rgb), sat = mx ? (mx - mn) / mx : 0, share = o.n / total; return { rgb, sat, share, score: share * (neutral ? 1 : 1 + (share > 0.02 ? sat * 1.2 : 0)) }; }).sort((a, b) => b.score - a.score);
    const picked = [];
    for (const c2 of cols) { if (c2.share < 0.01 && picked.length) continue; if (picked.every(p => Math.hypot(...p.rgb.map((v, i) => v - c2.rgb[i])) > 42)) picked.push(c2); if (picked.length === 3) break; }
    while (picked.length < 3) picked.push({ rgb: [40, 40, 46], sat: 0, share: 0 });
    const tone = rgb => { let v = neutral ? mix(rgb, [lum(rgb) * 255, lum(rgb) * 255, lum(rgb) * 255], 0.6) : rgb; if (lum(v) < 0.09) v = mix(v, [60, 60, 68], 0.45); return hex(v.map(q => q * 0.9)); };
    const strong = cols.filter(c2 => c2.share >= 0.03 && c2.sat > 0.3 && lum(c2.rgb) > 0.15).sort((a, b) => b.sat * b.share - a.sat * a.share)[0];
    const acc = neutral || !strong ? [222, 222, 228] : (lum(strong.rgb) < 0.3 ? mix(strong.rgb, [255, 255, 255], 0.35) : strong.rgb);
    return { bg: picked.map(p => tone(p.rgb)), accent: hex(acc), accentText: lum(acc) > 0.6 ? '#000' : '#fff' };
  }

  /* ===================== now playing watcher (one cheap loop for everything) ===================== */
  let current = null;                 // { title, artist, image, uri }
  const trackSubs = new Set();
  let palette = null;
  function watchTrack() {
    if (dead) return;
    const t = player.track();
    const key = t && t.uri + '|' + t.image;
    if (key === (current && current.uri + '|' + current.image)) return;
    const changedSong = !current || !t || t.uri !== current.uri;
    current = t;
    if (t && t.image) {
      const img = new Image(); img.crossOrigin = 'anonymous';
      img.onload = () => { if (current !== t || dead) return; try { palette = coverColors(img); } catch (e) { palette = null; } trackSubs.forEach(f => f(t, changedSong)); };
      img.onerror = () => { palette = null; trackSubs.forEach(f => f(t, changedSong)); };
      img.src = t.image;
    } else trackSubs.forEach(f => f(t, changedSong));
  }

  /* ===================== feature: theme ===================== */
  let styleEl = null, bgEl = null;
  function paintBackground() {
    if (!bgEl) return;
    const r = document.documentElement.style;
    const p = palette || { bg: ['#2a2238', '#1c2436', '#311f2a'], accent: '#e8e8ee', accentText: '#000' };
    r.setProperty('--lumen-c1', p.bg[0]); r.setProperty('--lumen-c2', p.bg[1]); r.setProperty('--lumen-c3', p.bg[2]);
    r.setProperty('--lumen-accent', settings.accent === 'album' ? p.accent : '#1ed760');
    r.setProperty('--lumen-accent-text', settings.accent === 'album' ? p.accentText : '#000');
    const art = bgEl.querySelector('.lumen-bg-art');
    const next = settings.background === 'art' && current?.image ? `url("${current.image}")` : 'none';
    if (art.dataset.src !== next) {
      // cross-fade to the new cover
      const fresh = el('div', 'lumen-bg-art'); fresh.style.backgroundImage = next; fresh.dataset.src = next; fresh.style.opacity = '0';
      bgEl.insertBefore(fresh, art.nextSibling);
      requestAnimationFrame(() => requestAnimationFrame(() => { fresh.style.opacity = ''; art.style.opacity = '0'; setTimeout(() => art.remove(), 900); }));
    }
  }
  function applySettings(changed) {
    const r = document.documentElement;
    r.dataset.lumenGlass = settings.glass;
    r.dataset.lumenBg = settings.background;
    r.style.setProperty('--lumen-blur', settings.bgBlur + 'px');
    r.style.setProperty('--lumen-dim', settings.bgDim / 100);
    r.style.setProperty('--lumen-lyric-size', settings.lyricSize + 'px');
    r.dataset.lumenAlign = settings.lyricAlign;
    checkAll();
    paintBackground();
    if (changed === 'lyricStyle') np.relayout?.();
    if (changed === 'lyricSize' || changed === 'lyricAlign') np.layout?.();
    if (menuPanel && menuPanel.isConnected) renderMenu();
  }
  // The wrappers between Spotify's panels and the page have generated names that change between versions,
  // so instead of naming them, walk up from the stable ids and make those wrappers see-through.
  const PANELS = ['#main-view', '#Desktop_LeftSidebar_Id', '#Desktop_PanelContainer_Id', '[data-testid="now-playing-bar"]', '#global-nav-bar'];
  function clearWrappers() {
    const root = $('.Root') || document.getElementById('main');
    if (!root) return;
    for (const sel of PANELS) {
      let e = $(sel); e = e && e.parentElement;
      while (e && e !== root && e !== document.body) { if (!e.hasAttribute('data-lumen-clear')) e.setAttribute('data-lumen-clear', ''); e = e.parentElement; }
    }
  }
  const unclear = () => document.querySelectorAll('[data-lumen-clear]').forEach(e => e.removeAttribute('data-lumen-clear'));
  feature('theme', {
    wanted: () => settings.theme,
    test: () => (document.getElementById('main') && (tid('root') || $('.Root'))) ? true : 'Spotify layout not found',
    start() {
      styleEl = add(document.head, el('style', 'lumen-style')); styleEl.textContent = BOOT.css || '';
      bgEl = add(document.body, el('div', '', '<div class="lumen-bg-art"></div><div class="lumen-bg-tint"></div>'), document.body.firstChild);
      bgEl.id = 'lumen-bg';
      trackSubs.add(paintBackground);
      paintBackground();
      clearWrappers();
    },
    stop() {
      unclear();
      trackSubs.delete(paintBackground);
      styleEl?.remove(); bgEl?.remove(); styleEl = bgEl = null;
    },
  });

  /* ===================== lyrics (LRCLIB, free community lyrics) ===================== */
  const lyr = (() => {
    const WORD = /<(\d+):(\d+(?:\.\d+)?)>/g, toMs = (m, s) => (Number(m) * 60 + Number(s)) * 1000;
    function parseLRC(lrc) {
      const out = [];
      for (const raw of lrc.split(/\r?\n/)) {
        const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)]; if (!stamps.length) continue;
        const body = raw.replace(/\[[^\]]*\]/g, ''); let words = null;
        if (/<\d+:\d+(?:\.\d+)?>/.test(body)) {
          words = []; let at = null;
          for (const part of body.split(/(<\d+:\d+(?:\.\d+)?>)/)) { const m = part.match(/^<(\d+):(\d+(?:\.\d+)?)>$/); if (m) { at = toMs(m[1], m[2]); continue; } if (!part.trim() || at == null) continue; for (const w of part.trim().split(/\s+/)) words.push({ t: at, text: w }); }
          if (!words.length) words = null;
        }
        const text = body.replace(WORD, '').replace(/\s+/g, ' ').trim();
        for (const s of stamps) out.push({ time: toMs(s[1], s[2]), text, words });
      }
      return out.sort((a, b) => a.time - b.time);
    }
    const clean = n => String(n || '').replace(/\s*[([](feat\.?|ft\.?|with)\s[^)\]]*[)\]]/gi, '').replace(/\s+-\s+(\d{4}\s+)?(remaster(ed)?|radio edit|single version|album version|mono|stereo|bonus track|edit)(\s+\d{4})?.*$/i, '').trim();
    const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9぀-ヿ一-鿿가-힯]+/g, '');
    const j = u => fetch(u).then(r => r.ok ? r.json() : null).catch(() => null);
    const res = hit => !hit ? null : hit.instrumental ? { type: 'instrumental' } : hit.syncedLyrics ? { type: 'synced', lines: parseLRC(hit.syncedLyrics) } : hit.plainLyrics ? { type: 'plain', lines: hit.plainLyrics.split('\n').map(text => ({ time: -1, text })) } : null;
    async function lookup(t, durMs) {
      const artist = t.artists[0] || t.artist, dur = Math.round(durMs / 1000), name = clean(t.title);
      const tries = [{ track_name: t.title, artist_name: artist, duration: dur }, name !== t.title && { track_name: name, artist_name: artist, duration: dur }, { track_name: name, artist_name: artist }].filter(Boolean);
      let plain = null;
      for (const q of tries) { const r = res(await j('https://lrclib.net/api/get?' + new URLSearchParams(q))); if (r && r.type !== 'plain') return r; plain = plain || r; }
      const list = await j('https://lrclib.net/api/search?' + new URLSearchParams({ track_name: name, artist_name: artist })) || [];
      const a = norm(artist), tn = norm(name);
      const best = list.map(x => { let s = 0; if (norm(x.artistName).includes(a) || a.includes(norm(x.artistName))) s += 4; if (norm(clean(x.trackName)) === tn) s += 3; const dd = Math.abs((x.duration || 0) - dur); s += dur ? (dd <= 2 ? 3 : dd <= 6 ? 2 : dd <= 12 ? 0 : -3) : 0; if (x.syncedLyrics) s += 2; return { x, s }; }).filter(o => o.s >= 5).sort((p, q) => q.s - p.s)[0];
      return res(best && best.x) || plain || { type: 'none' };
    }
    const mem = new Map();
    return {
      get(t, durMs) {
        if (mem.has(t.uri)) return mem.get(t.uri);
        const p = (async () => {
          const saved = store.get('lyr:' + t.uri, null);
          if (saved && (saved.r.type !== 'none' || Date.now() - saved.at < 3 * 864e5)) return saved.r;
          const r = await lookup(t, durMs);
          try { store.set('lyr:' + t.uri, { at: Date.now(), r }); } catch (e) {}
          return r;
        })();
        mem.set(t.uri, p); p.catch(() => mem.delete(t.uri));
        return p;
      },
      timeWords(line) {
        const sung = Math.min(line.end - line.time, Math.max(1200, line.text.length * 80 + 300));
        if (line.words) return line.words.map((w, i) => ({ text: w.text, t: w.t, d: Math.max(120, (line.words[i + 1] ? line.words[i + 1].t : Math.min(line.end, line.time + sung + 400)) - w.t) }));
        const ws = line.text.split(/\s+/).filter(Boolean), wt = w => 1 + w.replace(/[^a-zÀ-￿]/gi, '').length + ((w.match(/[aeiouy]/gi) || []).length) * 0.5;
        const total = ws.reduce((s, w) => s + wt(w), 0) || 1; let at = line.time;
        return ws.map(w => { const d = sung * wt(w) / total; const o = { text: w, t: at, d }; at += d; return o; });
      },
    };
  })();

  /* ===================== feature: Lumen Now Playing (full-window view with lyrics) ===================== */
  const icon = {
    play: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M7.2 4.3v15.4c0 .9 1 1.5 1.8 1l12.4-7.7c.7-.5.7-1.5 0-2L9 3.3c-.8-.5-1.8.1-1.8 1z"/></svg>',
    pause: '<svg viewBox="0 0 24 24"><rect fill="currentColor" x="5.5" y="3.5" width="4.6" height="17" rx="1.6"/><rect fill="currentColor" x="13.9" y="3.5" width="4.6" height="17" rx="1.6"/></svg>',
    next: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M2.5 6.6v10.8c0 .8.9 1.3 1.6.8L11.5 13v4.4c0 .8.9 1.3 1.6.8l8.3-5.4c.6-.4.6-1.2 0-1.6l-8.3-5.4c-.7-.5-1.6 0-1.6.8V11L4.1 5.8c-.7-.5-1.6 0-1.6.8z"/></svg>',
    prev: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M21.5 6.6v10.8c0 .8-.9 1.3-1.6.8L12.5 13v4.4c0 .8-.9 1.3-1.6.8l-8.3-5.4c-.6-.4-.6-1.2 0-1.6l8.3-5.4c.7-.5 1.6 0 1.6.8V11l7.4-5.2c.7-.5 1.6 0 1.6.8z"/></svg>',
    close: '<svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" d="M6 6l12 12M18 6L6 18"/></svg>',
    lumen: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 2.5l1.9 5.6 5.6 1.9-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.9z"/><path fill="currentColor" opacity=".6" d="M18.5 15l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9z"/></svg>',
    gear: '<svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2.2" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="10" cy="17" r="2.2" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  };
  const np = {};
  (() => {
    let root = null, lines = [], lineEls = [], tops = [], active = -2, synced = false, raf = 0, shownFor = null, lastLyricsKey = '', manual = 0, manualTimer;
    const fmt = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
    function build() {
      root = el('div', 'lumen-np', `
        <div class="lumen-np-bg"><div class="lumen-np-art-bg"></div><div class="lumen-np-tint"></div></div>
        <button class="lumen-np-close lumen-glass" title="Close (Esc)">${icon.close}</button>
        <div class="lumen-np-left">
          <div class="lumen-np-cover"><img alt=""></div>
          <div class="lumen-np-meta"><div class="lumen-np-title"></div><div class="lumen-np-artist"></div></div>
          <div class="lumen-np-progress"><div class="lumen-np-bar"><i></i></div><div class="lumen-np-times"><span class="cur">0:00</span><span class="dur">0:00</span></div></div>
          <div class="lumen-np-controls">
            <button class="lumen-glass" data-a="prev" title="Previous">${icon.prev}</button>
            <button class="lumen-glass big" data-a="toggle" title="Play/Pause">${icon.pause}</button>
            <button class="lumen-glass" data-a="next" title="Next">${icon.next}</button>
          </div>
        </div>
        <div class="lumen-np-lyrics"><div class="lumen-np-lines"></div></div>`);
      root.querySelector('.lumen-np-close').onclick = () => np.close();
      root.querySelectorAll('[data-a]').forEach(b => b.onclick = () => { player[b.dataset.a](); });
      root.querySelector('.lumen-np-bar').onclick = e => { const r = e.currentTarget.getBoundingClientRect(); player.seek((e.clientX - r.left) / r.width * player.duration()); };
      const box = root.querySelector('.lumen-np-lyrics');
      box.addEventListener('wheel', e => {
        if (!lineEls.length) return; e.preventDefault();
        manual = Math.max(-(tops[tops.length - 1] || 0), Math.min(box.clientHeight * 0.5, manual - e.deltaY));
        position(true); clearTimeout(manualTimer); manualTimer = setTimeout(() => { manual = 0; position(); }, 2500);
      }, { passive: false });
      add(document.body, root);
      new ResizeObserver(() => layout()).observe(box);
    }
    function show(t) {
      if (!root) return;
      root.querySelector('.lumen-np-title').textContent = t ? t.title : 'Nothing playing';
      root.querySelector('.lumen-np-artist').textContent = t ? t.artist : '';
      const img = root.querySelector('.lumen-np-cover img');
      if (t && t.image && img.src !== t.image) { img.src = t.image; root.querySelector('.lumen-np-art-bg').style.backgroundImage = `url("${t.image}")`; }
      const p = palette; if (p) { root.style.setProperty('--np-c1', p.bg[0]); root.style.setProperty('--np-c2', p.bg[1]); root.style.setProperty('--np-c3', p.bg[2]); }
      if (t && t.uri !== shownFor) { shownFor = t.uri; loadLyrics(t); }
    }
    function message(a, b) {
      lines = []; lineEls = []; synced = false;
      root.querySelector('.lumen-np-lines').innerHTML = `<div class="lumen-np-msg"><b>${esc(a)}</b>${b ? `<span>${esc(b)}</span>` : ''}</div>`;
    }
    async function loadLyrics(t) {
      message('Looking for lyrics…');
      let dur = player.duration();
      for (let i = 0; i < 10 && !dur; i++) { await new Promise(r => setTimeout(r, 300)); dur = player.duration(); }
      const r = await lyr.get(t, dur).catch(() => ({ type: 'none' }));
      if (!current || current.uri !== t.uri || !root) return;
      if (r.type === 'none') return message('No lyrics for this song', 'Lyrics come from lrclib.net, a free community library.');
      if (r.type === 'instrumental') return message('♪ Instrumental');
      synced = r.type === 'synced';
      lines = synced ? r.lines.filter((l, i, a) => l.text || (a[i + 1] && a[i + 1].time - l.time > 2500)).map(l => ({ ...l, gap: !l.text })) : r.lines.filter(l => l.text);
      if (synced && lines.length && lines[0].time > 5000) lines.unshift({ time: 0, text: '', gap: true });
      lines.forEach((l, i) => { l.end = lines[i + 1] ? lines[i + 1].time : dur; });
      const wrap = root.querySelector('.lumen-np-lines'); wrap.innerHTML = '';
      const byWord = synced && settings.lyricStyle === 'word';
      lineEls = lines.map(l => {
        const e = el('div', 'lumen-line' + (l.gap ? ' gap' : '') + (synced ? '' : ' plain'));
        if (l.gap) e.innerHTML = '<span class="dots"><i></i><i></i><i></i></span>';
        else if (byWord) { l.timed = lyr.timeWords(l); e.innerHTML = l.timed.map(w => `<span class="w">${esc(w.text)}</span>`).join(' '); l.wordEls = [...e.querySelectorAll('.w')]; }
        else e.innerHTML = `<span class="fill">${esc(l.text)}</span>`;
        if (synced) e.onclick = () => player.seek(l.time + 10);
        wrap.appendChild(e); return e;
      });
      active = -2; manual = 0; layout();
    }
    function layout() {
      if (!root || !lineEls.length) return;
      const gap = settings.lyricSize * 0.5; let y = 0;
      tops = lineEls.map(e => { const t = y; y += e.offsetHeight + gap; return t; });
      lineEls.forEach(e => { e.style.transition = 'none'; }); position(true); void root.offsetHeight; lineEls.forEach(e => { e.style.transition = ''; });
    }
    np.layout = () => layout();
    np.relayout = () => { if (shownFor && current) { lyr.get(current, player.duration()).then(() => { shownFor = null; show(current); }); } };
    function position(instant) {
      const box = root.querySelector('.lumen-np-lyrics');
      const a = Math.max(0, active), anchor = box.clientHeight * (synced ? 0.32 : 0.12), base = synced ? anchor - (tops[a] || 0) : anchor;
      lineEls.forEach((e, i) => {
        const isA = synced && i === active;
        e.style.transitionDelay = instant || manual ? '0ms' : `${Math.min(Math.max(i - a + 1, 0), 8) * 45}ms`;
        e.style.transform = `translate3d(0,${(base + tops[i] + manual).toFixed(1)}px,0) scale(${isA || !synced ? 1 : 0.955})`;
        e.style.filter = synced && !isA && !manual ? `blur(${Math.min(Math.abs(i - active), 4) * 0.7}px)` : 'none';
        e.classList.toggle('active', isA); e.classList.toggle('past', synced && i < active);
      });
    }
    let lastLine = null;
    function frame() {
      raf = requestAnimationFrame(frame);
      if (document.hidden || !root) return;
      const pos = player.position(), dur = player.duration(), paused = player.paused();
      root.querySelector('.lumen-np-bar i').style.transform = `scaleX(${dur ? Math.min(1, pos / dur).toFixed(4) : 0})`;
      const s = Math.floor(pos / 1000);
      if (s !== frame.s) { frame.s = s; root.querySelector('.cur').textContent = fmt(pos); root.querySelector('.dur').textContent = fmt(dur); }
      if (paused !== frame.p) { frame.p = paused; root.querySelector('[data-a=toggle]').innerHTML = paused ? icon.play : icon.pause; root.classList.toggle('paused', paused); }
      if (!synced || !lines.length) return;
      let idx = -1; for (let i = 0; i < lines.length; i++) { if (lines[i].time <= pos + 150) idx = i; else break; }
      if (idx !== active) { if (lastLine && lastLine.wordEls) lastLine.wordEls.forEach(w => { w.style.setProperty('--wp', '115%'); }); active = idx; position(); }
      const l = lines[idx], e = lineEls[idx];
      if (!l || !e || l.gap) return;
      if (l.wordEls) { lastLine = l; const t = pos + 60; l.timed.forEach((w, i) => { const p = Math.max(0, Math.min(1, (t - w.t) / w.d)); l.wordEls[i].style.setProperty('--wp', `${(p * 125 - 15).toFixed(1)}%`); l.wordEls[i].classList.toggle('on', p > 0); }); }
      else if (e.firstChild && e.firstChild.style) { const len = Math.min(l.end - l.time, Math.max(1400, l.text.length * 85)); e.firstChild.style.setProperty('--p', `${(Math.max(0, Math.min(1, (pos - l.time) / len)) * 112 - 10).toFixed(1)}%`); }
    }
    const onTrack = t => { if (root) show(t); };
    np.open = () => { if (!health.nowplaying?.active) return; if (!root) build(); shownFor = null; show(current); requestAnimationFrame(() => root.classList.add('show')); document.documentElement.classList.add('lumen-np-open'); if (!raf) raf = requestAnimationFrame(frame); };
    np.close = () => { if (!root) return; root.classList.remove('show'); document.documentElement.classList.remove('lumen-np-open'); cancelAnimationFrame(raf); raf = 0; };
    np.isOpen = () => !!(root && root.classList.contains('show'));
    np.start = () => { trackSubs.add(onTrack); };
    np.stop = () => { np.close(); trackSubs.delete(onTrack); root?.remove(); root = null; lines = []; lineEls = []; shownFor = null; };
  })();
  let npButton = null;
  // a button in Spotify's player bar (next to the volume), or floating in the corner if that spot moved
  function placeNpButton() {
    if (!npButton) return;
    const vol = tid('volume-bar');
    const spot = vol && vol.parentElement && vol.parentElement.parentElement;
    npButton.classList.toggle('floating', !spot);
    if (spot) spot.insertBefore(npButton, spot.firstChild); else document.body.appendChild(npButton);
    if (!nodes.includes(npButton)) nodes.push(npButton);
  }
  feature('nowplaying', {
    test: () => (tid('now-playing-bar') && tid('control-button-playpause')) ? true : 'player bar not found',
    start() {
      np.start();
      npButton = el('button', 'lumen-np-btn', icon.lumen); npButton.title = 'Lumen Now Playing (Alt+L)';
      npButton.onclick = () => np.isOpen() ? np.close() : np.open();
      placeNpButton();
    },
    stop() { np.stop(); npButton?.remove(); npButton = null; },
  });
  on(window, 'keydown', e => {
    if (e.altKey && (e.key === 'l' || e.key === 'L')) { e.preventDefault(); np.isOpen() ? np.close() : np.open(); }
    else if (e.key === 'Escape' && np.isOpen()) np.close();
  }, true);

  /* ===================== liquid glass lens for Lumen's own buttons and panels ===================== */
  const glass = (() => {
    const NS = 'http://www.w3.org/2000/svg'; let svg = null, n = 0; const maps = new Map();
    function lens(w, h, r, bezel) {
      const k = `${w}x${h}x${r}x${bezel}`; if (maps.has(k)) return maps.get(k);
      const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d'); const img = x.createImageData(w, h), d = img.data;
      for (let y = 0; y < h; y++) for (let X = 0; X < w; X++) {
        const px = X + .5, py = y + .5, cx = Math.min(Math.max(px, r), w - r), cy = Math.min(Math.max(py, r), h - r);
        let dx = px - cx, dy = py - cy, dc = Math.hypot(dx, dy), dist, nx = 0, ny = 0;
        if (dc > 1e-4) { dist = r - dc; nx = dx / dc; ny = dy / dc; } else { const m = Math.min(px, w - px, py, h - py); dist = Math.max(m, r); if (m === px) nx = -1; else if (m === w - px) nx = 1; else if (m === py) ny = -1; else ny = 1; }
        const i = (y * w + X) * 4; let mag = 0; if (dist >= 0 && dist < bezel) mag = Math.pow(1 - dist / bezel, 2.4);
        d[i] = 128 - nx * mag * 127; d[i + 1] = 128 - ny * mag * 127; d[i + 2] = 128; d[i + 3] = 255;
      }
      x.putImageData(img, 0, 0); const u = c.toDataURL(); maps.set(k, u); return u;
    }
    function apply(e) {
      if (settings.glass !== 'liquid') { e.style.backdropFilter = ''; return; }
      const w = Math.round(e.offsetWidth), h = Math.round(e.offsetHeight); if (!w || !h) return;
      if (!svg) { svg = document.createElementNS(NS, 'svg'); svg.setAttribute('width', 0); svg.setAttribute('height', 0); svg.style.position = 'absolute'; add(document.body, svg); }
      const r = Math.max(1, Math.min(parseFloat(getComputedStyle(e).borderTopLeftRadius) || 0, w / 2, h / 2)), bezel = Math.round(Math.min(Math.max(r * .8, 8), Math.min(w, h) / 2, 30));
      const id = e.dataset.lumenLens || (e.dataset.lumenLens = 'lumenlens' + n++);
      let f = svg.querySelector('#' + id); if (!f) { f = document.createElementNS(NS, 'filter'); f.id = id; svg.appendChild(f); }
      f.setAttribute('x', 0); f.setAttribute('y', 0); f.setAttribute('width', w); f.setAttribute('height', h); f.setAttribute('filterUnits', 'userSpaceOnUse'); f.setAttribute('primitiveUnits', 'userSpaceOnUse'); f.setAttribute('color-interpolation-filters', 'sRGB');
      f.innerHTML = `<feImage href="${lens(w, h, Math.round(r), bezel)}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="m"/><feDisplacementMap in="SourceGraphic" in2="m" scale="${Math.min(40, 10 + bezel * .8)}" xChannelSelector="R" yChannelSelector="G"/>`;
      e.style.backdropFilter = `url(#${id}) blur(6px) saturate(1.8) brightness(1.05)`;
    }
    return { apply, all(root = document) { root.querySelectorAll('.lumen-glass').forEach(apply); } };
  })();

  /* ===================== feature: menu (settings + health), always available, even in safe mode ===================== */
  let menuBtn = null, menuPanel = null;
  const OPTIONS = [
    ['theme', 'Lumen look', [[true, 'On'], [false, 'Off']]],
    ['glass', 'Glass', [['liquid', 'Liquid'], ['frosted', 'Frosted'], ['solid', 'Solid']]],
    ['background', 'Background', [['art', 'Album art'], ['colors', 'Colours'], ['off', 'Off']]],
    ['accent', 'Accent colour', [['album', 'From the album'], ['spotify', 'Spotify green']]],
    ['bgBlur', 'Background blur', 'range', 20, 120],
    ['bgDim', 'Background darkness', 'range', 10, 80],
    ['lyricStyle', 'Lyrics', [['word', 'Word by word'], ['line', 'Line by line']]],
    ['lyricAlign', 'Lyrics alignment', [['left', 'Left'], ['center', 'Centre']]],
    ['lyricSize', 'Lyrics size', 'range', 26, 64],
  ];
  function renderMenu() {
    const rows = OPTIONS.map(([k, label, opts, min, max]) => opts === 'range'
      ? `<label class="lumen-row"><span>${label}</span><input type="range" min="${min}" max="${max}" value="${settings[k]}" data-k="${k}"></label>`
      : `<div class="lumen-row"><span>${label}</span><div class="lumen-seg">${opts.map(([v, l]) => `<button data-k="${k}" data-v='${JSON.stringify(v)}' class="${settings[k] === v ? 'on' : ''}">${l}</button>`).join('')}</div></div>`).join('');
    const hs = Object.entries(health).map(([n, h]) => `<li class="${h.active ? 'ok' : 'off'}"><b>${({ theme: 'Look', nowplaying: 'Now Playing & lyrics', menu: 'Menu' })[n] || n}</b><span>${h.active ? 'working' : esc(h.reason || 'off')}</span></li>`).join('');
    menuPanel.innerHTML = `<div class="lumen-menu-head"><b>Lumen</b><span>${esc(VERSION)}</span></div>
      <div class="lumen-menu-body">${rows}
        <div class="lumen-sec">Health</div><ul class="lumen-health">${hs}<li class="${player.source() !== 'none' ? 'ok' : 'off'}"><b>Player info</b><span>${esc(player.source())}</span></li></ul>
        <div class="lumen-actions"><button data-x="np">Open Now Playing</button><button data-x="copy">Copy report</button><button data-x="safe">${safeMode() ? 'Turn Lumen back on' : 'Pause Lumen (plain Spotify)'}</button><button data-x="reset">Reset settings</button></div>
      </div>`;
    menuPanel.querySelectorAll('[data-v]').forEach(b => b.onclick = () => setSetting(b.dataset.k, JSON.parse(b.dataset.v)));
    menuPanel.querySelectorAll('input[type=range]').forEach(i => i.oninput = () => { settings[i.dataset.k] = Number(i.value); store.set('settings', settings); applySettings(i.dataset.k); });
    menuPanel.querySelector('[data-x=np]').onclick = () => { closeMenu(); np.open(); };
    menuPanel.querySelector('[data-x=copy]').onclick = () => { navigator.clipboard?.writeText(report()).catch(() => {}); menuPanel.querySelector('[data-x=copy]').textContent = 'Copied'; };
    menuPanel.querySelector('[data-x=safe]').onclick = () => { store.set('safe', !safeMode()); checkAll(); renderMenu(); };
    menuPanel.querySelector('[data-x=reset]').onclick = () => { Object.assign(settings, DEFAULTS); store.set('settings', settings); applySettings(); };
    glass.apply(menuPanel);
  }
  function openMenu() { if (!menuPanel) { menuPanel = add(document.body, el('div', 'lumen-menu lumen-glass')); } renderMenu(); requestAnimationFrame(() => menuPanel.classList.add('show')); }
  function closeMenu() { menuPanel?.classList.remove('show'); }
  on(document, 'pointerdown', e => { if (menuPanel && menuPanel.classList.contains('show') && !menuPanel.contains(e.target) && !(menuBtn && menuBtn.contains(e.target))) closeMenu(); }, true);
  function placeMenuButton() {
    if (!menuBtn) return;
    const nav = tid('global-nav-bar') || document.getElementById('global-nav-bar');
    const right = nav && nav.lastElementChild;
    menuBtn.classList.toggle('floating', !right);
    if (right) right.insertBefore(menuBtn, right.firstChild); else document.body.appendChild(menuBtn);
    if (!nodes.includes(menuBtn)) nodes.push(menuBtn);
  }
  feature('menu', {
    test: () => !!document.body,
    start() {
      menuBtn = el('button', 'lumen-menu-btn', icon.gear); menuBtn.title = 'Lumen settings';
      menuBtn.onclick = () => menuPanel && menuPanel.classList.contains('show') ? closeMenu() : openMenu();
      placeMenuButton();
    },
    stop() { menuBtn?.remove(); menuPanel?.remove(); menuBtn = menuPanel = null; },
  });

  function report() {
    return JSON.stringify({ lumen: VERSION, spotify: (navigator.userAgent.match(/Spotify\/([\d.]+)/) || [])[1] || 'web', page: location.host, safe: safeMode(), kill: KILL,
      health, player: { source: player.source(), track: !!current, duration: player.duration() } }, null, 1);
  }

  /* ===================== boot ===================== */
  function boot() {
    applySettings();          // runs checkAll()
    watchTrack(); watchClock();
    every(500, guard('nowplaying', watchTrack));
    every(4000, () => { checkAll(); host({ type: 'health', version: VERSION, ok: true, features: Object.fromEntries(Object.entries(health).map(([k, v]) => [k, v.active])), source: player.source() }); });
    // Spotify re-renders parts of its UI: put Lumen's buttons back if they were removed
    let queued = false;
    const mo = new MutationObserver(() => {
      if (queued) return; queued = true;
      requestAnimationFrame(() => {
        queued = false;
        if (dead) return;
        // put Lumen's buttons back if Spotify re-rendered, and move them into place once Spotify's bars appear
        if (npButton && health.nowplaying.active && (!npButton.isConnected || (npButton.classList.contains('floating') && tid('volume-bar')))) placeNpButton();
        if (menuBtn && health.menu.active && (!menuBtn.isConnected || (menuBtn.classList.contains('floating') && tid('global-nav-bar')))) placeMenuButton();
        if (features.some(f => !health[f.name].active && health[f.name].reason !== 'off in settings')) soonCheck();
        watchClock();
        if (health.theme.active) clearWrappers();
        if (bgEl && !bgEl.isConnected) document.body.insertBefore(bgEl, document.body.firstChild);
      });
    });
    mo.observe(document.body, { childList: true, subtree: true });
    disposers.push(() => mo.disconnect());
    probe.subs.add(onProbe); disposers.push(() => probe.subs.delete(onProbe));
    host({ type: 'boot', version: VERSION, ok: true });
  }
  function onProbe() { watchTrack(); }
  let checkTimer = 0;
  const soonCheck = () => { if (!checkTimer && !dead) checkTimer = setTimeout(() => { checkTimer = 0; checkAll(); }, 300); };
  disposers.push(() => clearTimeout(checkTimer));
  // note the exact moment Spotify's clock display changes (that's when the second ticks over)
  let clockEl = null, clockMo = null;
  function watchClock() {
    const c = tid('playback-position');
    if (c === clockEl) return;
    clockMo?.disconnect(); clockEl = c;
    if (!c) return;
    clockMo = new MutationObserver(() => { const txt = c.textContent; if (txt !== dom.posText) { dom.posText = txt; dom.posChangedAt = performance.now(); } });
    clockMo.observe(c, { childList: true, characterData: true, subtree: true });
  }
  disposers.push(() => clockMo?.disconnect());

  window.__lumen = {
    version: VERSION, health, settings, player, np, report, setSetting,
    get current() { return current; },
    teardown() {
      dead = true;
      features.forEach(f => stopFeature(f, 'updating'));
      disposers.splice(0).forEach(d => { try { d(); } catch (e) {} });
      nodes.splice(0).forEach(n => n.remove());
      document.documentElement.classList.remove('lumen-themed', 'lumen-np-open');
    },
  };
  const go = () => { try { boot(); } catch (e) { host({ type: 'boot', version: VERSION, ok: false, message: String(e && e.message || e) }); } };
  if (document.body) go(); else document.addEventListener('DOMContentLoaded', go, { once: true });
})();
