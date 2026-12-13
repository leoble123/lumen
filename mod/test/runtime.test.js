// Runtime tests: Lumen is loaded into a stand-in Spotify page exactly the way the launcher does it
// (DevTools protocol: bypass CSP, add a binding, run at document start), then checked feature by feature.
// Also loads it into the real open.spotify.com (logged out) to make sure the real hooks are found.
// Run: node mod/test/runtime.test.js   (REAL=0 skips the open.spotify.com check)
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0; const out = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, msg, t = 8000) { const end = Date.now() + t; let last; while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e.message; } await wait(100); } throw new Error('Timed out: ' + msg + (last ? ' (last: ' + JSON.stringify(last).slice(0, 200) + ')' : '')); }
async function test(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); pass++; out.push('PASS ' + name); } catch (e) { fail++; out.push('FAIL ' + name + '\n     ' + String(e.message).split('\n')[0]); } console.error(out[out.length - 1].split('\n')[0]); }

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!f.startsWith(ROOT) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': f.endsWith('.html') ? 'text/html' : 'text/plain' }); res.end(fs.readFileSync(f));
});
const LRC = '[00:00.50]<00:00.50>Neon <00:01.20>rivers <00:02.00>running <00:03.00>through\n[00:04.00]<00:04.00>Every <00:04.60>window <00:05.20>humming\n[00:08.00]Third line here\n[00:12.00]Fourth line here\n[00:16.00]Fifth line';

function bootScript(extra = {}) {
  const boot = { version: '2.0.0-test', css: fs.readFileSync(path.join(ROOT, 'runtime/lumen.css'), 'utf8'), kill: {}, ...extra };
  return `window.__LUMEN_BOOT=${JSON.stringify(boot)};\n` + fs.readFileSync(path.join(ROOT, 'runtime/lumen.js'), 'utf8');
}
async function open(browser, { url, boot = {}, viewport = { width: 1400, height: 900 } } = {}) {
  const context = await browser.newContext({ viewport });
  await context.route('https://lrclib.net/**', r => {
    const u = new URL(r.request().url());
    const name = u.searchParams.get('track_name');
    if (u.pathname === '/api/get' && name === 'Neon Rivers') return r.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ syncedLyrics: LRC, duration: 200 }) });
    r.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: '{}' });
  });
  const page = await context.newPage();
  const errors = [], hostMsgs = [];
  page.on('pageerror', e => errors.push(e.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  await cdp.send('Page.setBypassCSP', { enabled: true });
  await cdp.send('Runtime.addBinding', { name: '__lumenHost' });
  cdp.on('Runtime.bindingCalled', e => { if (e.name === '__lumenHost') hostMsgs.push(JSON.parse(e.payload)); });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: bootScript(boot) });
  await page.goto(url || `http://127.0.0.1:${server.address().port}/test/mock-xpui.html`);
  return { context, page, cdp, errors, hostMsgs };
}

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch();

  await test('Boots inside Spotify: reports health, theme on, buttons placed in the player bar and top bar', async () => {
    const { page, errors, hostMsgs, context } = await open(browser);
    await until(() => hostMsgs.find(m => m.type === 'boot' && m.ok), 'boot message to the launcher');
    await until(() => page.evaluate(() => document.documentElement.classList.contains('lumen-themed')), 'themed');
    assert(await page.evaluate(() => !!document.getElementById('lumen-bg')), 'backdrop');
    const bg = await page.evaluate(() => getComputedStyle(document.getElementById('Desktop_LeftSidebar_Id')).backgroundColor);
    assert(bg !== 'rgb(18, 18, 18)', 'Spotify colour tokens retuned: ' + bg);
    assert(await page.evaluate(() => !document.querySelector('.lumen-np, .lumen-np-btn')), 'no overlays or extra buttons');
    assert(await page.evaluate(() => !!document.querySelector('#global-nav-bar .lumen-menu-btn')), 'menu button in the top bar');
    await until(() => hostMsgs.find(m => m.type === 'health' && m.features.theme && m.features.lyrics), 'health report', 6000);
    await page.screenshot({ path: path.join(process.env.SHOTS || '/tmp', 'lumen-mod-home.png') });
    assert(!errors.length, errors.join('; '));
    await context.close();
  });

  await test('Player info from the player bar: song, cover, duration, position within a second, paused detection', async () => {
    const { page, context } = await open(browser);
    await until(() => page.evaluate(() => window.__lumen?.current?.title === 'Neon Rivers'), 'current song');
    const t = await page.evaluate(() => window.__lumen.current);
    assert(t.artist === 'The Testers' && t.uri === 'spotify:track:TRK0' && t.image.startsWith('data:'), JSON.stringify(t));
    assert(await page.evaluate(() => window.__lumen.player.duration()) === 200000, 'duration');
    await wait(2500);
    const d = await page.evaluate(() => Math.abs(window.__lumen.player.position() - window.fakePlayer.now()));
    assert(d < 150, 'position off by ' + d);
    assert(await page.evaluate(() => window.__lumen.player.source()) === 'player bar', 'source');
    await page.evaluate(() => document.querySelector('[data-testid=control-button-playpause]').click());
    await until(() => page.evaluate(() => window.__lumen.player.paused()), 'paused detected (clock stopped)', 4000);
    await context.close();
  });

  await test('Player info from Media Session (when Spotify publishes it) is precise to a few ms', async () => {
    const { page, context } = await open(browser, { url: `http://127.0.0.1:${server.address().port}/test/mock-xpui.html?media=1` });
    await until(() => page.evaluate(() => window.__lumen?.player.source() === 'media session'), 'media session used');
    await wait(1500);
    const d = await page.evaluate(() => Math.abs(window.__lumen.player.position() - window.fakePlayer.now()));
    assert(d < 120, 'position off by ' + d);
    await context.close();
  });

  for (const variant of ['', '?notestid']) await test(`Spotify's own lyrics page restyled in place: current/past/upcoming lines follow Spotify${variant ? ' (lines found without labels)' : ''}`, async () => {
    const { page, errors, context } = await open(browser, { url: `http://127.0.0.1:${server.address().port}/test/mock-xpui.html${variant}` });
    await until(() => page.evaluate(() => window.__lumen?.health.lyrics.active), 'lyrics feature on');
    await page.click('[data-testid=lyrics-button]');
    await until(() => page.evaluate(() => document.querySelector('[data-lumen-lyrics]') && document.querySelectorAll('[data-lumen-line]').length === 6), 'lines marked');
    await until(() => page.evaluate(() => document.querySelectorAll('[data-lumen-line]')[0].getAttribute('data-lumen-line') === 'active'), 'first line current');
    await page.evaluate(() => { window.fakePlayer.pos = 8500; window.fakePlayer.at = performance.now(); });
    await until(() => page.evaluate(() => [...document.querySelectorAll('[data-lumen-line]')].map(l => l.getAttribute('data-lumen-line')).join() === 'past,past,active,next,next,next'), 'states follow Spotify');
    const st = await page.evaluate(() => { const [p0, , a, n] = document.querySelectorAll('[data-lumen-line]'); const g = e => getComputedStyle(e); return { w: g(a).fontWeight, ao: g(a).opacity, no: g(n).opacity, nf: g(n).filter, bg: g(document.querySelector('[data-lumen-lyrics]')).backgroundColor, fill: g(a).webkitTextFillColor }; });
    assert(st.w === '800' && Number(st.no) < 0.5 && /blur/.test(st.nf) && st.bg === 'rgba(0, 0, 0, 0)' && st.fill === 'rgb(255, 255, 255)', JSON.stringify(st));
    await page.waitForTimeout(700);
    await page.screenshot({ path: path.join(process.env.SHOTS || '/tmp', `lumen-mod-lyrics${variant ? '-nolabel' : ''}.png`) });
    assert(!document_overlay_exists(await page.evaluate(() => !!document.querySelector('.lumen-np, .lumen-np-btn'))), 'no overlays');
    // switch to Spotify's own look and back
    await page.evaluate(() => window.__lumen.setSetting('lyricStyle', 'spotify'));
    await until(() => page.evaluate(() => !document.querySelector('[data-lumen-line]') && !document.documentElement.classList.contains('lumen-lyrics')), 'Spotify\'s own look restored');
    await page.evaluate(() => window.__lumen.setSetting('lyricStyle', 'apple'));
    await until(() => page.evaluate(() => document.querySelectorAll('[data-lumen-line]').length === 6), 'back');
    assert(!errors.length, errors.join('; '));
    await context.close();
  });
  function document_overlay_exists(v) { return v; }

  await test('Sticky headers get frosted glass; layout report describes the real screen', async () => {
    const { page, context } = await open(browser);
    await until(() => page.evaluate(() => document.querySelector('.h7x')?.hasAttribute('data-lumen-sticky')), 'sticky header found by behaviour');
    assert(/blur/.test(await page.evaluate(() => getComputedStyle(document.querySelector('.h7x')).backdropFilter)), 'frosted');
    const rep = JSON.parse(await page.evaluate(() => window.__lumen.layoutReport()));
    assert(rep.testids['now-playing-bar'] === 1 && rep.ids.includes('main-view') && rep.mainView.includes('main-view'), JSON.stringify(rep).slice(0, 300));
    await context.close();
  });

  await test('Self-healing: Spotify re-renders → Lumen puts itself back; Spotify layout vanishes → Lumen steps aside, then returns', async () => {
    const { page, errors, context } = await open(browser);
    await until(() => page.evaluate(() => !!document.querySelector('#global-nav-bar .lumen-menu-btn')), 'menu button');
    await page.evaluate(() => document.querySelector('.lumen-menu-btn').remove());
    await until(() => page.evaluate(() => !!document.querySelector('#global-nav-bar .lumen-menu-btn')), 'button back after re-render', 3000);
    await page.evaluate(() => { const r = document.querySelector('.Root'); window.__root = r; r.remove(); });
    await until(() => page.evaluate(() => window.__lumen.health.theme.active === false && !document.getElementById('lumen-bg')), 'steps aside', 7000);
    await page.evaluate(() => document.getElementById('main').appendChild(window.__root));
    await until(() => page.evaluate(() => window.__lumen.health.theme.active && !!document.getElementById('lumen-bg')), 'comes back', 7000);
    assert(!errors.filter(e => !/textContent|null/.test(e)).length, errors.join('; '));
    await context.close();
  });

  await test('A feature that keeps failing switches itself off; the rest of Lumen and Spotify keep working', async () => {
    const { page, errors, context } = await open(browser);
    await until(() => page.evaluate(() => window.__lumen?.health.theme.active), 'active');
    await page.evaluate(() => { window.__lumen.player.track = () => { throw new Error('Spotify changed'); }; });
    await until(() => page.evaluate(() => /errors/.test(window.__lumen.health.theme.reason) && !window.__lumen.health.theme.active), 'switched off after errors', 6000);
    assert(await page.evaluate(() => window.__lumen.health.lyrics.active && window.__lumen.health.menu.active), 'other features unaffected');
    assert(!errors.length, 'no uncaught errors: ' + errors.join('; '));
    await context.close();
  });

  await test('Remote kill switch and safe mode turn features off cleanly (plain Spotify), and back on', async () => {
    const a = await open(browser, { boot: { kill: { theme: true } } });
    await until(() => a.page.evaluate(() => window.__lumen?.health.theme.reason === 'switched off by a Lumen update'), 'killed');
    assert(!(await a.page.evaluate(() => document.documentElement.classList.contains('lumen-themed') || !!document.getElementById('lumen-bg'))), 'no theme left behind');
    await a.context.close();
    const { page, context } = await open(browser);
    await until(() => page.evaluate(() => !!document.querySelector('.lumen-menu-btn')), 'menu button');
    await page.click('.lumen-menu-btn');
    await until(() => page.evaluate(() => !!document.querySelector('.lumen-menu.show')), 'menu open');
    await page.screenshot({ path: path.join(process.env.SHOTS || '/tmp', 'lumen-mod-menu.png') });
    await page.click('.lumen-menu [data-x=safe]');
    await until(() => page.evaluate(() => !document.getElementById('lumen-bg') && !document.documentElement.classList.contains('lumen-lyrics')), 'paused: plain Spotify');
    assert(await page.evaluate(() => !!document.querySelector('.lumen-menu-btn')), 'menu stays so you can turn it back on');
    await page.click('.lumen-menu [data-x=safe]');
    await until(() => page.evaluate(() => !!document.getElementById('lumen-bg') && document.documentElement.classList.contains('lumen-lyrics')), 'back on');
    await page.click('.lumen-menu [data-k=glass][data-v=\'"frosted"\']');
    assert(await page.evaluate(() => document.documentElement.dataset.lumenGlass === 'frosted'), 'setting applies');
    await page.reload();
    await until(() => page.evaluate(() => document.documentElement.dataset.lumenGlass === 'frosted'), 'setting remembered');
    await context.close();
  });

  await test('Live update: a new version replaces the old one in place (no duplicates, no reload)', async () => {
    const { page, cdp, errors, context } = await open(browser);
    await until(() => page.evaluate(() => window.__lumen?.health.lyrics.active), 'active');
    await page.click('[data-testid=lyrics-button]');
    await cdp.send('Runtime.evaluate', { expression: bootScript({ version: '2.0.1-test' }) });
    await until(() => page.evaluate(() => window.__lumen.version === '2.0.1-test' && window.__lumen.health.lyrics.active && document.querySelectorAll('[data-lumen-line]').length === 6), 'new version running, lyrics still marked');
    const counts = await page.evaluate(() => ({ bg: document.querySelectorAll('#lumen-bg').length, menu: document.querySelectorAll('.lumen-menu-btn').length, style: document.querySelectorAll('style.lumen-style').length, swatch: document.querySelectorAll('body > i').length }));
    assert(counts.bg === 1 && counts.menu === 1 && counts.style === 1 && counts.swatch === 1, JSON.stringify(counts));
    assert(!errors.length, errors.join('; '));
    await context.close();
  });

  if (process.env.REAL !== '0') await test('Real open.spotify.com (logged out): Lumen finds Spotify\'s hooks, themes it, no errors', async () => {
    const { page, errors, context } = await open(browser, { url: 'https://open.spotify.com/' });
    await until(() => page.evaluate(() => window.__lumen?.health.theme.active), 'theme active on the real Spotify', 20000);
    await until(() => page.evaluate(() => !!document.querySelector('.lumen-menu-btn')), 'menu button placed');
    const h = await page.evaluate(() => JSON.parse(window.__lumen.report()));
    console.error('   real Spotify health:', JSON.stringify(h.health));
    const placed = await page.evaluate(() => ({ menuInNav: !!document.querySelector('#global-nav-bar .lumen-menu-btn'), sticky: document.querySelectorAll('[data-lumen-sticky]').length }));
    console.error('   placement:', JSON.stringify(placed));
    assert(placed.menuInNav, 'menu button sits in Spotify\'s top bar');
    await page.waitForTimeout(1000);
    await page.screenshot({ path: path.join(process.env.SHOTS || '/tmp', 'lumen-mod-real.png') });
    const ours = errors.filter(e => /lumen/i.test(e));
    assert(!ours.length, ours.join('; '));
    await context.close();
  });

  await browser.close(); server.close();
  console.log(out.join('\n')); console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
