// Launcher end-to-end: a real Chromium with its DevTools port stands in for Spotify's app, a local web
// server stands in for GitHub. The launcher (real binary) must: load Lumen, keep it loaded across reloads,
// apply updates live, roll back a broken update, refuse a tampered one, and apply remote switches.
// Run: node mod/test/launcher.test.js <path to a built launcher for this machine>
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { spawn } = require('child_process');
const BIN = process.argv[2];
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0; const out = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, msg, t = 15000) { const end = Date.now() + t; let last; while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e.message; } await wait(200); } throw new Error('Timed out: ' + msg + (last ? ' (last: ' + JSON.stringify(last).slice(0, 300) + ')' : '')); }
async function test(name, fn) { try { await fn(); pass++; out.push('PASS ' + name); } catch (e) { fail++; out.push('FAIL ' + name + '\n     ' + String(e.message).split('\n')[0]); } console.error(out[out.length - 1].split('\n')[0]); }
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

// "GitHub": serves rel/mod/runtime/*, plus the stand-in Spotify page at /xpui/index.html
const REL = fs.mkdtempSync(path.join(os.tmpdir(), 'lumen-rel-'));
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lumen-home-'));
const served = [];
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/xpui/index.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(fs.readFileSync(path.join(ROOT, 'test/mock-xpui.html'))); }
  served.push(u.pathname);
  const f = path.join(REL, u.pathname);
  if (!f.startsWith(REL) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('404'); }
  res.writeHead(200, { 'content-type': 'text/plain' }); res.end(fs.readFileSync(f));
});
function publish(version, { js, css, kill, tamper } = {}) {
  const dir = path.join(REL, 'mod/runtime'); fs.mkdirSync(dir, { recursive: true });
  const J = js ?? fs.readFileSync(path.join(ROOT, 'runtime/lumen.js'), 'utf8');
  const C = css ?? fs.readFileSync(path.join(ROOT, 'runtime/lumen.css'), 'utf8') + `\n/* build ${version} */`;
  fs.writeFileSync(path.join(dir, 'lumen.js'), J); fs.writeFileSync(path.join(dir, 'lumen.css'), C);
  const files = { 'lumen.js': sha(J), 'lumen.css': sha(C) };
  if (tamper) fs.writeFileSync(path.join(dir, 'lumen.js'), J + '\n/* changed after release */');
  fs.writeFileSync(path.join(dir, 'version.json'), JSON.stringify({ version, notes: 'test', files, kill: kill || {}, launcher: { version: '0.0.1', files: {} } }));
}

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const SRV = `http://127.0.0.1:${server.address().port}`;
  const DEVTOOLS = 9500 + Math.floor(Math.random() * 300), CONTROL = 47900 + Math.floor(Math.random() * 90);
  const browser = await chromium.launch({ args: [`--remote-debugging-port=${DEVTOOLS}`] });
  const context = await browser.newContext({ viewport: { width: 1300, height: 850 } });
  await context.route('https://lrclib.net/**', r => r.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: '{}' }));
  let page = await context.newPage();
  await page.goto(`${SRV}/xpui/index.html`);
  const env = { ...process.env, LUMEN_HOME: HOME, LUMEN_BASE: SRV + '/', LUMEN_TARGET: '/xpui/', LUMEN_CONTROL_PORT: String(CONTROL), LUMEN_UPDATE_EVERY: '2', LUMEN_TRIAL_SECS: '6' };
  const logs = [];
  const proc = spawn(BIN, ['--attach', String(DEVTOOLS)], { env });
  proc.stderr.on('data', d => logs.push(String(d)));
  const status = () => fetch(`http://127.0.0.1:${CONTROL}/status`).then(r => r.json());
  const ver = () => page.evaluate(() => window.__lumen && window.__lumen.version);

  await test('No release online yet: Lumen loads its built-in copy into the open page, and is attached', async () => {
    await until(() => ver().then(v => v === '2.0.0'), 'built-in Lumen running in the page');
    await until(() => page.evaluate(() => window.__lumen.health.theme.active && window.__lumen.health.nowplaying.active), 'features on');
    const s = await until(() => status().then(s => s.attached && s), 'status says attached');
    assert(s.runtime === '2.0.0', JSON.stringify(s));
  });

  await test('Spotify reloads its page: Lumen is there again from the very first moment', async () => {
    await page.reload();
    await until(() => page.evaluate(() => !!window.__lumenProbe && window.__lumen?.version === '2.0.0'), 'back after reload');
    assert(await page.evaluate(() => document.querySelectorAll('#lumen-bg').length) === 1, 'exactly one copy');
  });

  await test('A new release is downloaded, verified and applied live (no reload, no restart)', async () => {
    publish('2.0.1');
    await until(() => ver().then(v => v === '2.0.1'), 'page runs 2.0.1');
    await until(() => status().then(s => s.current === '2.0.1' && !s.trial), 'marked current after a healthy start');
    assert(await page.evaluate(() => document.querySelectorAll('.lumen-np-btn').length) === 1, 'no duplicates');
    assert(fs.existsSync(path.join(HOME, 'runtime/2.0.1/lumen.js')), 'stored on disk');
  });

  await test('A broken release is rolled back automatically and never tried again', async () => {
    publish('2.0.2', { js: 'throw new Error("broken build")' });
    await until(() => status().then(s => (s.bad || []).includes('2.0.2')), 'marked bad', 25000);
    await until(() => ver().then(v => v === '2.0.1'), 'back on 2.0.1');
    assert(await page.evaluate(() => window.__lumen.health.theme.active), 'working again');
    const n = served.filter(p => p.endsWith('lumen.js')).length;
    await wait(5000);
    assert(served.filter(p => p.endsWith('lumen.js')).length === n, 'not downloaded again');
  });

  await test('A tampered release (file doesn\'t match its checksum) is refused', async () => {
    publish('2.0.3', { tamper: true });
    await wait(6000);
    assert(await ver() === '2.0.1', 'still 2.0.1');
    assert(!fs.existsSync(path.join(HOME, 'runtime/2.0.3')), 'nothing stored');
    assert(logs.join('').includes('integrity'), 'logged the integrity failure');
  });

  await test('Remote switch: a feature can be turned off for everyone without a new version', async () => {
    publish('2.0.1', { kill: { theme: true } });   // same version, new switches
    await until(() => page.evaluate(() => window.__lumen.health.theme.reason === 'switched off by a Lumen update' && !document.getElementById('lumen-bg') || JSON.stringify({ n: document.querySelectorAll('#lumen-bg').length, st: document.querySelectorAll('.lumen-style').length, themed: document.documentElement.className, btn: document.querySelectorAll('.lumen-np-btn').length })).then(v => v === true), 'theme switched off', 20000);
    assert(await page.evaluate(() => window.__lumen.health.nowplaying.active && document.querySelectorAll('.lumen-np-btn').length === 1), 'the rest still on, one copy');
    const loads = logs.join('').split('Lumen 2.0.1 loaded').length;
    await wait(5000);
    assert(logs.join('').split('Lumen 2.0.1 loaded').length === loads, 'not reloaded again while nothing changes');
    publish('2.0.1', { kill: {} });
    await until(() => page.evaluate(() => window.__lumen.health.theme.active), 'back on', 20000);
  });

  await test('Spotify restarts (page closes and a new one opens): the launcher re-attaches by itself', async () => {
    await page.close();
    await wait(2500);
    page = await context.newPage();
    await page.goto(`${SRV}/xpui/index.html`);
    await until(() => ver().then(v => v === '2.0.1'), 're-attached and loaded', 20000);
  });

  await test('Only one helper runs: a second start hands over and exits', async () => {
    const second = spawn(BIN, ['--attach', String(DEVTOOLS)], { env });
    const code = await new Promise(r => second.on('exit', r));
    assert(code === 0, 'second instance exited cleanly');
    assert((await status()).attached, 'first one still in charge');
  });

  proc.kill();
  await browser.close(); server.close();
  if (fail) console.error('\nlauncher log:\n' + logs.join('').split('\n').slice(-40).join('\n'));
  console.log(out.join('\n')); console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
