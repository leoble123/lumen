import { getToken } from './auth.js';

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

const TTL = [
  [/^\/me\/player/, 0],
  [/^\/me\/(library\/contains|tracks|playlists|albums)/, 15e3],
  [/^\/me\/top\//, 30 * 60e3],
  [/^\/me\/following/, 10 * 60e3],
  [/^\/me$/, 30 * 60e3],
  [/^\/(artists|albums)\//, 15 * 60e3],
  [/^\/search/, 5 * 60e3],
  [/^\/playlists\//, 60e3],
];
const ttlFor = path => (TTL.find(([re]) => re.test(path)) || [0, 0])[1];

export const coolingDown = () => Math.max(0, cooldownUntil - Date.now());
export function clearCache() { cache.clear(); }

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
  const ttl = method === 'GET' ? ttlFor(apiPath) : 0;
  if (method === 'GET' && !fresh) {
    const c = cache.get(key);
    if (c && Date.now() - c.at < c.ttl) return c.data;
    if (pending.has(key)) return pending.get(key);
  }
  // During a short Spotify pause, things you tapped simply wait it out; everything else backs off quietly
  if (coolingDown()) {
    if (priority === 'high' && coolingDown() <= 20000) await new Promise(r => setTimeout(r, coolingDown() + 200));
    else throw slowDownError();
  }
  const run = (async () => {
    await takeToken(priority);
    await slot(priority);
    try { return await send(url, method, body, true); }
    finally { release(); }
  })();
  if (method === 'GET') { pending.set(key, run); run.finally(() => pending.delete(key)).catch(() => {}); }
  const data = await run;
  if (ttl && method === 'GET') { cache.set(key, { at: Date.now(), ttl, data }); if (cache.size > 400) cache.delete(cache.keys().next().value); }
  // anything you change makes the cached copies of your library stale
  if (method !== 'GET') for (const k of [...cache.keys()]) if (/\/me\/|\/playlists\//.test(k)) cache.delete(k);
  return data;
}

async function send(url, method, body, retry) {
  if (coolingDown()) throw slowDownError();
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
