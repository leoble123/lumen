// Three interchangeable ways to drive playback. They all report the same state shape:
// { track: {id,name,artist,album,image,durationMs,uri}, positionMs, paused, at, shuffle, repeat }
import { api, coolingDown } from './api.js';
import { getToken } from './auth.js';

const REPEAT = ['off', 'context', 'track'];

const idFromUri = uri => uri ? uri.split(':').pop() : null;

function fromApiItem(item) {
  if (!item) return null;
  return {
    id: item.id, uri: item.uri, name: item.name,
    artistList: (item.artists || []).map(a => ({ id: a.id || idFromUri(a.uri), name: a.name })),
    albumId: item.album?.id || idFromUri(item.album?.uri),
    artist: (item.artists || item.show && [item.show] || []).map(a => a.name).join(', '),
    album: item.album?.name || '',
    image: (item.album?.images || item.images || [])[0]?.url || '',
    durationMs: item.duration_ms,
  };
}

const fromApiState = s => ({
  track: fromApiItem(s.item), positionMs: s.progress_ms || 0, paused: !s.is_playing, at: performance.now(),
  shuffle: s.shuffle_state, repeat: s.repeat_state, volume: s.device?.volume_percent, deviceName: s.device?.name,
});

// How long until the next "what's playing?" check (only needed while following ANOTHER device: when music plays
// in Lumen itself or through the phone's Spotify app, updates arrive by themselves at no cost).
// Every copy of Lumen on your account shares Spotify's limit, so this is relaxed but smart: it checks right
// when the song should end, right when you come back to Lumen, shortly after you change something, and
// otherwise every 10 s while you're looking, once a minute in the background (more often if the mini player is open).
function nextCheck(st, base = 10000) {
  if (document.hidden) return window.__lumenPipOpen ? 10000 : 60000;
  if (!st?.track) return 15000;
  if (st.paused) return 15000;
  const left = (st.track.durationMs || 0) - (st.positionMs + performance.now() - st.at);
  return Math.max(1200, Math.min(base, left + 800));
}

// Coming back to Lumen (opening the app, clicking into the window) checks right away: no stale song
function onReturn(fn) {
  let lastAt = 0;
  const go = () => { if (!document.hidden && Date.now() - lastAt > 1500) { lastAt = Date.now(); fn(); } };
  addEventListener('focus', go);
  document.addEventListener('visibilitychange', go);
  return () => { removeEventListener('focus', go); document.removeEventListener('visibilitychange', go); };
}

/* Sync: while this device isn't the one playing, follow whatever your account is playing elsewhere
   (phone, computer, speaker…) so every Lumen shows the same song, lyrics and progress.
   Controls then go to that device. Polls gently (4 s, 15 s in the background) to stay under Spotify's limits. */
function follower({ onState, localActive, isMine }) {
  let timer, stopped = false, remote = null;
  async function poll() {
    if (stopped) return;
    let next = document.hidden ? 60000 : 10000;
    try {
      if (await localActive()) remote = null;
      else {
        const s = await api('/me/player', { query: { additional_types: 'track,episode' }, priority: 'poll' });
        if (s?.item && s.device && !isMine(s.device)) { remote = fromApiState(s); onState(remote); next = nextCheck(remote); }
        else remote = null;
      }
    } catch (e) { if (e.rateLimited) next = Math.max(next, coolingDown() + 1000); }
    if (!stopped) timer = setTimeout(poll, next);
  }
  const call = (p, opts) => api(p, opts).then(() => { clearTimeout(timer); timer = setTimeout(poll, 900); });
  let off = null;
  return {
    start() { timer = setTimeout(poll, 1500); off = onReturn(() => { clearTimeout(timer); poll(); }); },
    stop() { stopped = true; clearTimeout(timer); off?.(); },
    get remote() { return remote; },
    // controls for the device that's playing elsewhere
    toggle: () => call(remote && !remote.paused ? '/me/player/pause' : '/me/player/play', { method: 'PUT' }),
    next: () => call('/me/player/next', { method: 'POST' }),
    prev: () => call('/me/player/previous', { method: 'POST' }),
    seek: ms => call('/me/player/seek', { method: 'PUT', query: { position_ms: Math.round(ms) } }),
    shuffle: on => call('/me/player/shuffle', { method: 'PUT', query: { state: on } }),
    repeat: mode => call('/me/player/repeat', { method: 'PUT', query: { state: mode } }),
    setVolume: v => call('/me/player/volume', { method: 'PUT', query: { volume_percent: Math.round(v * 100) } }),
    play: body => call('/me/player/play', { method: 'PUT', body }),
  };
}

// Each computer shows up under its own name in Spotify's device list (no two "Lumen"s to mix up)
function deviceLabel() {
  const p = (navigator.userAgentData?.platform || navigator.platform || '').toLowerCase();
  return p.includes('mac') ? 'Lumen (Mac)' : p.includes('win') ? 'Lumen (PC)' : p.includes('linux') ? 'Lumen (Linux)' : 'Lumen';
}

/* 1) Play inside Lumen with the Spotify Web Playback SDK */
export function sdkSource({ onState, onError, volume }) {
  let player, deviceId, last = null;
  const fol = follower({ onState: s => onState(s), isMine: d => d.id === deviceId,
    localActive: async () => { const st = await player?.getCurrentState?.().catch(() => null); return !!st && !st.paused; } });
  const self = {
    name: 'Playing in Lumen',
    label: deviceLabel(),
    get deviceId() { return deviceId; },
    async start() {
      await new Promise((resolve, reject) => {
        window.onSpotifyWebPlaybackSDKReady = resolve;
        const s = document.createElement('script');
        s.src = 'https://sdk.scdn.co/spotify-player.js';
        s.onerror = () => reject(new Error('Could not load the Spotify player'));
        document.head.appendChild(s);
      });
      player = new window.Spotify.Player({ name: deviceLabel(), getOAuthToken: cb => getToken().then(cb), volume });
      player.addListener('initialization_error', e => onError('init', e.message));
      player.addListener('authentication_error', e => onError('auth', e.message));
      player.addListener('account_error', () => onError('account', 'Spotify Premium is required to play music in Lumen.'));
      player.addListener('playback_error', e => onError('playback', e.message));
      player.addListener('player_state_changed', s => {
        if (!s) return;
        const t = s.track_window.current_track;
        last = {
          track: t && { id: t.id, uri: t.uri, name: t.name, artist: t.artists.map(a => a.name).join(', '),
            artistList: t.artists.map(a => ({ id: idFromUri(a.uri), name: a.name })), albumId: idFromUri(t.album.uri),
            album: t.album.name, image: t.album.images.sort((a, b) => b.width - a.width)[0]?.url, durationMs: s.duration },
          positionMs: s.position, paused: s.paused, at: performance.now(), deviceName: 'this computer',
          shuffle: s.shuffle, repeat: REPEAT[s.repeat_mode] || 'off',
        };
        onState(last);
      });
      const ready = new Promise((resolve, reject) => {
        player.addListener('ready', ({ device_id }) => { deviceId = device_id; resolve(); });
        setTimeout(() => reject(new Error('Spotify player timed out')), 15000);
      });
      const ok = await player.connect();
      if (!ok) throw new Error('Spotify player could not connect');
      await ready;
      // Move playback to Lumen
      // Lumen never grabs playback by itself (that's what made devices fight): it follows what's playing,
      // and only plays here when you press play with nothing playing elsewhere, or pick it in Devices.
      fol.start();
    },
    toggle: async () => {
      if (fol.remote) return fol.toggle();
      player.activateElement?.();
      const st = await player.getCurrentState().catch(() => null);
      if (st) return player.togglePlay();
      // nothing playing anywhere: bring your last session here and resume it
      return api('/me/player', { method: 'PUT', body: { device_ids: [deviceId], play: true } });
    },
    next: () => fol.remote ? fol.next() : player.nextTrack(),
    prev: () => fol.remote ? fol.prev() : player.previousTrack(),
    seek: ms => fol.remote ? fol.seek(ms) : player.seek(Math.round(ms)),
    setVolume: v => fol.remote ? fol.setVolume(v) : player.setVolume(v),
    shuffle: on => fol.remote ? fol.shuffle(on) : api('/me/player/shuffle', { method: 'PUT', query: { state: on, device_id: deviceId } }),
    repeat: mode => fol.remote ? fol.repeat(mode) : api('/me/player/repeat', { method: 'PUT', query: { state: mode, device_id: deviceId } }),
    play: body => {
      if (fol.remote && !fol.remote.paused) return fol.play(body);   // something's playing elsewhere: play there (like Spotify Connect)
      player.activateElement?.(); return api('/me/player/play', { method: 'PUT', query: { device_id: deviceId }, body });
    },
    stop: () => { fol.stop(); player?.disconnect(); },
  };
  return self;
}

/* 2) Remote-control the official Spotify app (or your phone/speaker) */
export function remoteSource({ onState, onError }) {
  let timer, stopped = false, offReturn = null;
  async function poll() {
    if (stopped) return;
    try {
      const s = await api('/me/player', { query: { additional_types: 'track,episode' }, priority: 'poll' });
      const st = s ? fromApiState(s) : { track: null, positionMs: 0, paused: true, at: performance.now() };
      onState(st);
      timer = setTimeout(poll, nextCheck(st));
    } catch (e) { onError('poll', e.message); timer = setTimeout(poll, Math.max(document.hidden ? 60000 : 10000, coolingDown() + 1000)); }
  }
  const refresh = () => { clearTimeout(timer); timer = setTimeout(poll, 900); };
  const call = (p, opts) => api(p, opts).then(refresh).catch(e => {
    const err = new Error(e.reason === 'NO_ACTIVE_DEVICE' || (e.status === 404 && p.startsWith('/me/player'))
      ? 'Open Spotify on any device and play something first.'
      : e.status === 403 && !/scope/i.test(e.message) ? 'Spotify Premium is required for playback controls.' : e.message);
    err.status = e.status;
    throw err;
  });
  let paused = true;
  const wrapState = onState;
  onState = s => { paused = s.paused; wrapState(s); };
  return {
    name: 'Controlling Spotify',
    start: async () => { poll(); offReturn = onReturn(() => { clearTimeout(timer); poll(); }); },
    toggle: () => call(paused ? '/me/player/play' : '/me/player/pause', { method: 'PUT' }),
    next: () => call('/me/player/next', { method: 'POST' }),
    prev: () => call('/me/player/previous', { method: 'POST' }),
    seek: ms => call('/me/player/seek', { method: 'PUT', query: { position_ms: Math.round(ms) } }),
    setVolume: v => call('/me/player/volume', { method: 'PUT', query: { volume_percent: Math.round(v * 100) } }),
    shuffle: on => call('/me/player/shuffle', { method: 'PUT', query: { state: on } }),
    repeat: mode => call('/me/player/repeat', { method: 'PUT', query: { state: mode } }),
    play: body => call('/me/player/play', { method: 'PUT', body }),
    stop: () => { stopped = true; clearTimeout(timer); offReturn?.(); },
  };
}

/* 3) Demo: no account needed, shows off the lyrics view */
export const DEMO_LRC = `[00:00.00]
[00:04.20]Neon rivers running through the city
[00:08.10]Every window humming like a choir
[00:12.30]I've been counting headlights on the ceiling
[00:16.40]Waiting for the static to catch fire
[00:20.60]
[00:26.00]So turn it up, let the night roll over
[00:29.80]We're glowing brighter than the screens
[00:33.60]Hold on tight, it's a little bit closer
[00:37.50]To everything we never said we mean
[00:41.80]
[00:47.20]Paper planes across the satellite
[00:51.00]Writing all our names in borrowed light
[00:55.20]And if the morning comes too soon
[00:59.00]We'll dance across the dark side of the moon
[01:04.50]`;

export function demoSource({ onState }) {
  const DUR = 70000;
  let pos = 0, paused = false, at = performance.now(), timer;
  const art = 'data:image/svg+xml;utf8,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff3d77"/><stop offset=".55" stop-color="#7a2cff"/><stop offset="1" stop-color="#0d1b6e"/></linearGradient></defs>
    <rect width="400" height="400" fill="url(#g)"/><circle cx="290" cy="120" r="70" fill="#ffd36e" opacity=".9"/>
    <path d="M0 300 Q100 240 200 290 T400 270 V400 H0Z" fill="#000" opacity=".35"/>
    <text x="28" y="370" font-family="Helvetica, Arial" font-weight="800" font-size="34" fill="#fff">NEON RIVERS</text></svg>`);
  const track = { id: 'demo', uri: 'demo', name: 'Neon Rivers', artist: 'Lumen Demo', album: 'Night Signals', image: art, durationMs: DUR,
    demoColors: ['#7a2cff', '#ff3d77', '#0d1b6e', '#3a1060'] };
  const cur = () => paused ? pos : (pos + performance.now() - at) % DUR;
  const emit = () => { pos = cur(); at = performance.now(); onState({ track, positionMs: pos, paused, at, shuffle: false, repeat: 'context' }); };
  return {
    name: 'Demo',
    demoLyrics: DEMO_LRC,
    start: async () => { emit(); timer = setInterval(() => { if (!paused && cur() < 400) emit(); }, 300); },
    toggle: () => { pos = cur(); paused = !paused; at = performance.now(); emit(); },
    next: () => { pos = 0; at = performance.now(); emit(); },
    prev: () => { pos = 0; at = performance.now(); emit(); },
    seek: ms => { pos = ms; at = performance.now(); emit(); },
    setVolume: () => {}, shuffle: () => {}, repeat: () => {}, play: () => {},
    stop: () => clearInterval(timer),
  };
}

/* 4) Android: play on THIS phone through the Spotify app (Spotify App Remote, via the Lumen app).
      Live player updates come straight from Spotify — no polling. Bigger requests (play this album
      from song 5, play a list of songs) go through the Web API, aimed at this phone's Spotify. */
export function phoneSource({ onState, onError, clientId, deviceName, nativeCall }) {
  let deviceId = null, last = null, stopped = false;
  const fol = follower({ onState: s => !stopped && onState(s), isMine: d => d.name === deviceName || (deviceId && d.id === deviceId),
    localActive: async () => !!last?.track && !last.paused });
  const imageUrl = raw => raw && raw.startsWith('spotify:image:') ? `https://i.scdn.co/image/${raw.split(':').pop()}` : '';
  window.__lumenNative.playerState = json => {
    if (stopped) return;
    let s; try { s = JSON.parse(json); } catch { return; }
    const t = s.track;
    last = {
      track: t && t.uri ? {
        id: idFromUri(t.uri), uri: t.uri, name: t.name,
        artist: (t.artists || []).map(a => a.name).join(', '),
        artistList: (t.artists || []).map(a => ({ id: idFromUri(a.uri), name: a.name })),
        album: t.album?.name || '', albumId: idFromUri(t.album?.uri), image: imageUrl(t.image), durationMs: t.duration,
      } : null,
      positionMs: s.position, paused: s.paused, at: performance.now(), shuffle: s.shuffle, repeat: s.repeat, deviceName: 'this phone',
    };
    if (fol.remote && !fol.remote.paused && last.paused) return;   // following another device: a paused phone doesn't override it
    onState(last);
  };
  const cmd = (c, arg = '') => nativeCall('phoneCommand', c, String(arg));
  // This phone as Spotify sees it (for Web API requests)
  async function findDevice() {
    const r = await api('/me/player/devices').catch(() => null);
    const list = r?.devices || [];
    const mine = list.find(d => d.name === deviceName) || list.find(d => d.is_active && /smartphone|tablet/i.test(d.type)) || list.find(d => /smartphone|tablet/i.test(d.type));
    deviceId = mine?.id || null;
    return deviceId;
  }
  return {
    name: 'Playing on this phone',
    get deviceId() { return deviceId; },
    async start() {
      fol.start();                                  // show what's playing elsewhere even before the phone connects
      await nativeCall('phoneConnect', clientId);
      findDevice();
    },
    toggle: () => fol.remote ? fol.toggle() : cmd(last && !last.paused ? 'pause' : 'resume'),
    next: () => fol.remote ? fol.next() : cmd('next'),
    prev: () => fol.remote ? fol.prev() : cmd('prev'),
    seek: ms => fol.remote ? fol.seek(ms) : cmd('seek', Math.max(0, Math.round(ms))),
    shuffle: on => fol.remote ? fol.shuffle(on) : cmd('shuffle', !!on),
    repeat: mode => fol.remote ? fol.repeat(mode) : cmd('repeat', mode),
    setVolume: v => fol.remote ? fol.setVolume(v) : window.LumenAndroid.setVolume(v),
    async play(body) {
      if (fol.remote && !fol.remote.paused) return fol.play(body);   // playing on another device: play there
      // simple cases go straight to the Spotify app (instant, and wakes it up if needed)
      if (body.context_uri && !body.offset) return cmd('play', body.context_uri);
      if (body.uris?.length === 1) return cmd('play', body.uris[0]);
      if (!deviceId) await findDevice();
      if (!deviceId) { await cmd('resume').catch(() => {}); await new Promise(r => setTimeout(r, 1200)); await findDevice(); }
      if (deviceId) {
        try { return await api('/me/player/play', { method: 'PUT', query: { device_id: deviceId }, body }); }
        catch { /* Spotify's web service said no (busy / rate limit): fall back to the app directly */ }
      }
      // last resort: the chosen song straight in the Spotify app, else the album/playlist
      return cmd('play', body.offset?.uri || body.uris?.[0] || body.context_uri);
    },
    stop: () => { stopped = true; fol.stop(); },
  };
}
