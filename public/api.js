import { getToken } from './auth.js';
import * as kv from './kv.js';

// Spotify Web API wrapper that stays under Spotify's rate limit:
//  - at most 4 requests in flight; background work ("low" priority) waits behind anything you tapped
//  - identical GETs share one request, and catalog lookups are cached for a while
//  - when Spotify says "slow down" (429), Lumen never freezes waiting: short waits are retried once,
//    long ones put Lumen in a cool-down where requests fail fast with a clear message
// Spotify's limit is shared by every copy of Lumen on your account (phone, PC, Mac), so each copy
// also keeps a steady pace: a burst allowance for opening pages, then about 1.5 requests a second.
// Taps always go first; "what's playing" checks and background work leave room for them.
const MAX_IN_FLIGHT = 4;
const BUCKET = 20;
let inFlight = 0, cooldownUntil = 0, tokens = BUCKET, refillAt = Date.now(), slowUntil = 0;
const RESERVE = { high: 0, poll: 3, low: 6 };
function refill() {
  const rate = Date.now() < slowUntil ? 0.6 : 1.5;     // after a "slow down", stay gentler for a while
  tokens = Math.min(BUCKET, tokens + (Date.now() - refillAt) / 1000 * rate);
  refillAt = Date.now();
}
async function takeToken(priority) {
  for (;;) {
    refill();
    if (tokens - 1 >= RESERVE[priority] - 1e-9 || (priority === 'high' && tokens >= 1)) { tokens -= 1; return; }
    await new Promise(r => setTimeout(r, priority === 'high' ? 150 : 400));
  }
}
const queue = { high: [], poll: [], low: [] };
const cache = new Map();      // url -> { at, ttl, data }
const pending = new Map();    // url -> promise (in-flight GETs)

// How long each kind of answer counts as fresh, and whether it's remembered on this device between visits.
// Remembered answers are shown instantly; once older than their time they're still shown, and refreshed
// quietly in the background (so a reload or a revisit costs Spotify little or nothing).
const TTL = [
  [/^\/me\/player\/recently-played/, 3 * 60e3, true],
  [/^\/me\/player/, 0, false],
  [/^\/me\/library\/contains/, 60e3, false],
  [/^\/me\/(tracks|playlists|albums)/, 2 * 60e3, true],
  [/^\/me\/top\//, 6 * 3600e3, true],
  [/^\/me\/following/, 6 * 3600e3, true],
  [/^\/me$/, 24 * 3600e3, true],
  [/^\/(artists|albums)\//, 12 * 3600e3, true],
  [/^\/search/, 60 * 60e3, true],
  [/^\/playlists\//, 5 * 60e3, true],
];
const ruleFor = path => TTL.find(([re]) => re.test(path)) || [null, 0, false];
const ttlFor = path => ruleFor(path)[1];
const KEEP = 7 * 864e5;       // remembered answers are thrown away after a week
const DISK = 'api:';
const revalidating = new Set();

// a small count of what's been asked of Spotify (shown in Customize → Advanced)
const sent = [];
export function requestStats() { const now = Date.now(); while (sent.length && now - sent[0] > 3600e3) sent.shift(); return { lastMinute: sent.filter(t => now - t < 60e3).length, lastHour: sent.length }; }

export const coolingDown = () => Math.max(0, cooldownUntil - Date.now());
export async function clearCache() { cache.clear(); for (const k of await kv.keys(DISK)) kv.del(k); }
// forget remembered library answers after you change something (likes, playlist edits…)
let libGen = 0;   // goes up with every change you make; answers asked for before a change aren't remembered
async function forgetLibrary() {
  libGen++;
  for (const k of [...pending.keys()]) if (/\/me\/|\/playlists\//.test(k)) pending.delete(k);
  for (const k of [...cache.keys()]) if (/\/me\/|\/playlists\//.test(k)) cache.delete(k);
  for (const k of await kv.keys(DISK)) if (/\/me\/|\/playlists\//.test(k) && !/\/me\/top\/|\/me$/.test(k)) kv.del(k);
}
// drop week-old remembered answers (once per start)
setTimeout(async () => { for (const k of await kv.keys(DISK)) { const v = await kv.get(k); if (!v || Date.now() - v.at > KEEP) kv.del(k); } }, 20000);

function slot(priority) {
  if (inFlight < MAX_IN_FLIGHT && !queue.high.length && (priority === 'high' || (!queue.poll.length && !queue.low.length))) { inFlight++; return Promise.resolve(); }
  return new Promise(res => queue[priority].push(res));
}
function release() {
  inFlight--;
  const next = queue.high.shift() || queue.poll.shift() || queue.low.shift();
  if (next) { inFlight++; next(); }
}

function slowDownError() {
  const s = Math.ceil(coolingDown() / 1000);
  const e = new Error(`Spotify asked Lumen to slow down for ${s >= 90 ? Math.ceil(s / 60) + ' min' : s + ' s'}. Music keeps playing; pages will load again after that.`);
  e.status = 429; e.rateLimited = true;
  return e;
}

export async function api(path, { method = 'GET', body, query, priority = 'high', fresh = false } = {}) {
  const url = new URL(path.startsWith('http') ? path : `https://api.spotify.com/v1${path}`);
  if (query) Object.entries(query).forEach(([k, v]) => v != null && url.searchParams.set(k, v));
  const key = url.toString();
  const apiPath = url.pathname.replace(/^\/v1/, '');
  const [, ttl, remember] = method === 'GET' ? ruleFor(apiPath) : [null, 0, false];
  if (method === 'GET' && !fresh) {
    const c = cache.get(key);
    if (c && Date.now() - c.at < c.ttl) return c.data;
    if (pending.has(key)) return pending.get(key);
    if (remember) {
      const d = await kv.get(DISK + key).catch(() => null);
      if (d && Date.now() - d.at < KEEP) {
        if (Date.now() - d.at < ttl) { cache.set(key, { at: d.at, ttl, data: d.data }); return d.data; }
        // older than its time: show it now, refresh it in the background
        if (!revalidating.has(key) && !coolingDown()) {
          revalidating.add(key);
          api(path, { method, query, priority: 'low', fresh: true }).catch(() => {}).finally(() => revalidating.delete(key));
        }
        return d.data;
      }
    }
  }
  // During a short Spotify pause, things you tapped simply wait it out; everything else backs off quietly
  if (coolingDown()) {
    if (priority === 'high' && coolingDown() <= 20000) await new Promise(r => setTimeout(r, coolingDown() + 200));
    else throw slowDownError();
  }
  const gen = libGen;
  const run = (async () => {
    await takeToken(priority);
    await slot(priority);
    try { return await send(url, method, body, true); }
    finally { release(); }
  })();
  if (method === 'GET') { pending.set(key, run); run.finally(() => pending.delete(key)).catch(() => {}); }
  const data = await run;
  const outdated = gen !== libGen && /\/me\/|\/playlists\//.test(key);
  if (ttl && method === 'GET' && !outdated) {
    cache.set(key, { at: Date.now(), ttl, data }); if (cache.size > 400) cache.delete(cache.keys().next().value);
    if (remember && data) kv.set(DISK + key, { at: Date.now(), data }).catch(() => {});
  }
  // anything you change makes the remembered copies of your library stale
  if (method !== 'GET') await forgetLibrary();
  return data;
}

async function send(url, method, body, retry) {
  if (coolingDown()) throw slowDownError();
  sent.push(Date.now());
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${await getToken()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && retry) { await getToken(true); return send(url, method, body, false); }
  if (res.status === 429) {
    const wait = Math.max(1, Number(res.headers.get('Retry-After')) || 2) * 1000;
    if (wait <= 5000 && retry) { await new Promise(r => setTimeout(r, wait)); return send(url, method, body, false); }
    cooldownUntil = Date.now() + wait;
    slowUntil = Date.now() + wait + 120e3;
    tokens = 0;
    window.dispatchEvent(new CustomEvent('lumen-ratelimit', { detail: { ms: wait } }));
    throw slowDownError();
  }
  if (res.status === 204 || res.status === 202) return null;
  const text = await res.text();
  const data = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Spotify error ${res.status}`);
    err.status = res.status; err.reason = data?.error?.reason;
    throw err;
  }
  return data;
}
