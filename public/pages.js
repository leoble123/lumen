// Detail pages (playlist / album / artist / liked songs), track lists, menus, queue and playlist editing.
import { api, coolingDown } from './api.js';
import { icons } from './icons.js';
import * as info from './info.js';
import * as stats from './stats.js';
import * as upcoming from './upcoming.js';
import * as genres from './genres.js';

let ctx;                 // { toast, play, showView, getState, getSource, refreshLibrary, needReconnect }
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = ms => { const s = Math.max(0, Math.floor((ms || 0) / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const idOf = uri => uri ? String(uri).split(':').pop() : '';
const run = async fn => { try { return await fn(); } catch (e) { report(e); } };
let busyNoteAt = 0;
function report(e) {
  if (e?.rateLimited) { if (Date.now() - busyNoteAt > 60000) { busyNoteAt = Date.now(); ctx.toast('Spotify is busy for a moment. Try that again shortly.'); } return; }
  if (e?.status === 403 && /scope/i.test(e.message)) { ctx.needReconnect(); return; }
  ctx.toast(e?.message || String(e));
}

/* ---------------- data helpers ---------------- */
export function pickImage(arr, small) {
  if (!arr?.length) return '';
  const s = [...arr].sort((a, b) => (a.width || 0) - (b.width || 0));
  return small ? (s.find(i => (i.width || 0) >= 60) || s.at(-1)).url : s.at(-1).url;
}
export function normTrack(t, album) {
  if (!t || !t.uri) return null;
  const alb = album || (t.album ? { id: t.album.id || idOf(t.album.uri), uri: t.album.uri, name: t.album.name, image: pickImage(t.album.images, true) } : null);
  return {
    uri: t.uri, id: t.id, name: t.name || 'Unknown', type: t.type || 'track',
    artists: (t.artists || (t.show ? [t.show] : [])).map(a => ({ id: a.id || idOf(a.uri), name: a.name })),
    album: alb, durationMs: t.duration_ms, image: alb?.image || pickImage(t.images, true),
  };
}
let me = null;
const getMe = async () => me || (me = await api('/me'));
async function allPages(first, map, onPage, max = 2000) {
  let page = first, out = [];
  while (page) {
    const items = (page.items || []).map(map).filter(Boolean);
    out = out.concat(items);
    onPage?.(out);
    if (!page.next || out.length >= max) break;
    page = await api(page.next);
  }
  return out;
}
let ownedCache = null;
async function myPlaylists(force) {
  if (ownedCache && !force) return ownedCache;
  const [user, first] = await Promise.all([getMe(), api('/me/playlists', { query: { limit: 50 } })]);
  const all = await allPages(first, p => p, null, 1000);
  ownedCache = all.filter(p => p.owner?.id === user.id || p.collaborative);
  return ownedCache;
}
const libraryContains = async uris => (await api('/me/library/contains', { query: { uris: uris.join(',') } })) || [];
const librarySave = (uri, on) => api('/me/library', { method: on ? 'PUT' : 'DELETE', query: { uris: uri } });

/* ---------------- track lists ---------------- */
const lists = new WeakMap();   // container element -> { tracks, playAt, removable, onRemove, reorder }

export function trackRow(t, i, o = {}) {
  const artists = t.artists.map(a => a.id ? `<span class="link" data-artist="${esc(a.id)}">${esc(a.name)}</span>` : esc(a.name)).join(', ');
  const lead = o.numbered ? `<b>${i + 1}</b>` : `<img src="${esc(t.image)}" loading="lazy" alt="">`;
  return `<div class="track${o.reorder ? ' reorderable' : ''}${o.numbered ? ' numbered' : ''}" data-i="${i}" data-uri="${esc(t.uri)}"${o.reorder ? ' draggable="true"' : ''}>
    ${o.reorder ? `<span class="grip" title="Drag to reorder">${icons.grip}</span>` : ''}
    <span class="lead">${lead}<span class="play-ic">${icons.play}</span><span class="eq"><i></i><i></i><i></i></span></span>
    <div class="ti"><div class="t">${esc(t.name)}</div><div class="s">${artists}</div></div>
    <div class="al">${o.showAlbum && t.album?.id ? `<span class="link" data-album="${esc(t.album.id)}">${esc(t.album.name)}</span>` : ''}</div>
    <span class="dur">${fmt(t.durationMs)}</span>
    <button class="more" aria-label="More options">${icons.more}</button>
  </div>`;
}

export function renderList(el, cfg) {
  lists.set(el, cfg);
  el.classList.add('tracklist');
  el.innerHTML = cfg.tracks.length ? cfg.tracks.map((t, i) => trackRow(t, i, cfg)).join('') : `<p class="empty">${cfg.emptyText || 'No songs here yet.'}</p>`;
  markPlaying();
}

/** Adds rows for more songs to a list that's already on screen (no redraw, no flashing). */
export function appendList(el, tracks) {
  const cfg = lists.get(el);
  if (!cfg || !el.querySelector('.track')) return false;
  const from = el.querySelectorAll('.track').length;
  cfg.tracks = tracks;
  el.insertAdjacentHTML('beforeend', tracks.slice(from).map((t, i) => trackRow(t, from + i, cfg)).join(''));
  el.querySelectorAll('.track').forEach((r, i) => { if (i >= from) r.classList.add('more-row'); });
  markPlaying();
  return true;
}

export function markPlaying() {
  const uri = ctx?.getState().track?.uri;
  document.querySelectorAll('.track').forEach(r => r.classList.toggle('playing', !!uri && r.dataset.uri === uri));
}

document.addEventListener('click', e => {
  const link = e.target.closest('.link[data-artist], .link[data-album]');
  if (link) { e.stopPropagation(); return link.dataset.artist ? openPage('artist', link.dataset.artist) : openPage('album', link.dataset.album); }
  const row = e.target.closest('.track');
  if (!row) return;
  const listEl = row.closest('.tracklist'); const cfg = listEl && lists.get(listEl);
  if (!cfg) return;
  const i = Number(row.dataset.i), t = cfg.tracks[i];
  if (e.target.closest('.more')) { e.stopPropagation(); return trackMenu(e.target.closest('.more'), t, i, cfg); }
  run(() => cfg.playAt(i));
});
document.addEventListener('contextmenu', e => {
  const row = e.target.closest('.track'); const listEl = row?.closest('.tracklist'); const cfg = listEl && lists.get(listEl);
  if (!cfg) return;
  e.preventDefault();
  const i = Number(row.dataset.i);
  trackMenu({ getBoundingClientRect: () => ({ left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY }) }, cfg.tracks[i], i, cfg);
});

/* ---- drag to reorder (owned playlists) ---- */
let dragFrom = null;
document.addEventListener('dragstart', e => {
  const row = e.target.closest?.('.track.reorderable'); if (!row) return;
  dragFrom = { el: row.closest('.tracklist'), i: Number(row.dataset.i) };
  row.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', row.dataset.uri);
});
document.addEventListener('dragover', e => {
  const row = e.target.closest?.('.track.reorderable'); if (!row || !dragFrom || row.closest('.tracklist') !== dragFrom.el) return;
  e.preventDefault();
  const r = row.getBoundingClientRect(), after = e.clientY > r.top + r.height / 2;
  document.querySelectorAll('.drop-before, .drop-after').forEach(x => x.classList.remove('drop-before', 'drop-after'));
  row.classList.add(after ? 'drop-after' : 'drop-before');
});
document.addEventListener('drop', e => {
  const row = e.target.closest?.('.track.reorderable'); if (!row || !dragFrom) return;
  e.preventDefault();
  const after = row.classList.contains('drop-after');
  const to = Number(row.dataset.i) + (after ? 1 : 0);
  const cfg = lists.get(dragFrom.el);
  if (to !== dragFrom.i && to !== dragFrom.i + 1) run(() => cfg.reorder(dragFrom.i, to));
});
document.addEventListener('dragend', () => {
  document.querySelectorAll('.dragging, .drop-before, .drop-after').forEach(x => x.classList.remove('dragging', 'drop-before', 'drop-after'));
  dragFrom = null;
});

/* ---------------- menus ---------------- */
const menuEl = document.createElement('div');
menuEl.id = 'menu'; menuEl.className = 'glass';
let menuItems = [];
export function openMenu(anchor, items) {
  try { window.LumenAndroid?.haptic ? window.LumenAndroid.haptic('long') : (matchMedia('(hover: none)').matches && navigator.vibrate?.(8)); } catch {}
  menuItems = items.filter(Boolean);
  menuEl.innerHTML = menuItems.map((it, i) => it === '-' ? '<div class="menu-sep"></div>'
    : `<button data-mi="${i}" class="${it.danger ? 'danger' : ''}"><span>${esc(it.label)}</span>${icons[it.icon] || ''}</button>`).join('');
  if (!menuEl.isConnected) document.body.appendChild(menuEl);
  window.__lumenGlass?.attach(menuEl);
  menuEl.classList.add('show');
  const a = anchor.getBoundingClientRect(), m = menuEl.getBoundingClientRect();
  let left = Math.min(a.right - m.width, innerWidth - m.width - 12); left = Math.max(12, left);
  let top = a.bottom + 6; if (top + m.height > innerHeight - 12) top = Math.max(12, a.top - m.height - 6);
  menuEl.style.left = left + 'px'; menuEl.style.top = top + 'px';
}
export function closeMenu() { menuEl.classList.remove('show'); }
menuEl.addEventListener('click', e => {
  const b = e.target.closest('button[data-mi]'); if (!b) return;
  const it = menuItems[Number(b.dataset.mi)]; closeMenu(); run(it.action);
});
document.addEventListener('pointerdown', e => { if (!menuEl.contains(e.target)) closeMenu(); }, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeMenu(); closeModal(); } });
window.addEventListener('blur', closeMenu);
document.addEventListener('scroll', closeMenu, true);

async function trackMenu(anchor, t, i, cfg) {
  let liked = null;
  if (t.type === 'track') liked = await libraryContains([t.uri]).then(r => r[0]).catch(() => null);
  openMenu(anchor, [
    { label: 'Add to queue', icon: 'queue', action: () => addToQueue(t) },
    { label: 'Add to playlist…', icon: 'listAdd', action: () => playlistPicker([t.uri]) },
    liked != null && { label: liked ? 'Remove from Liked Songs' : 'Save to Liked Songs', icon: liked ? 'heart' : 'heartLine', action: () => toggleLike(t.uri, !liked, cfg, i) },
    '-',
    t.type === 'track' && ctx.songInfo && { label: 'Song info & credits', icon: 'info', action: () => ctx.songInfo(t) },
    t.type === 'track' && { label: 'Open in Spotify', icon: 'external', action: () => openInSpotify(t.uri) },
    t.album?.id && !cfg.hideAlbumLink && { label: 'Go to album', icon: 'album', action: () => openPage('album', t.album.id) },
    t.artists[0]?.id && { label: `Go to ${t.artists[0].name}`, icon: 'person', action: () => openPage('artist', t.artists[0].id) },
    cfg.reorder && i > 0 && { label: 'Move up', icon: 'up', action: () => cfg.reorder(i, i - 1) },
    cfg.reorder && i < cfg.tracks.length - 1 && { label: 'Move down', icon: 'down', action: () => cfg.reorder(i, i + 2) },
    cfg.onRemove && '-',
    cfg.onRemove && { label: cfg.removeLabel || 'Remove from this playlist', icon: 'trash', danger: true, action: () => cfg.onRemove(i) },
  ]);
}

async function toggleLike(uri, on, cfg, i) {
  await librarySave(uri, on);
  ctx.toast(on ? 'Saved to Liked Songs' : 'Removed from Liked Songs');
  if (ctx.getState().track?.uri === uri) refreshLikeButton();
  if (!on && cfg?.kind === 'liked') cfg.onRemoveLocal?.(i);
}

/* ---------------- modals ---------------- */
let modalClose = null;
export function openModal(html, mount) {
  closeModal();
  const wrap = document.createElement('div');
  wrap.className = 'modal-wrap';
  wrap.innerHTML = `<div class="glass modal" data-glass-blur="22">${html}</div>`;
  document.body.appendChild(wrap);
  window.__lumenGlass?.attach(wrap.firstChild);
  requestAnimationFrame(() => wrap.classList.add('show'));
  wrap.addEventListener('pointerdown', e => { if (e.target === wrap) closeModal(); });
  const close = () => {
    // a closing dialog must not react to clicks while it fades out (they belong to whatever opens next)
    wrap.classList.remove('show'); wrap.inert = true; wrap.style.pointerEvents = 'none'; wrap.firstChild.classList.add('closing');
    setTimeout(() => wrap.remove(), 300);
    if (modalClose === close) modalClose = null;
  };
  modalClose = close;
  mount?.(wrap.firstChild);
  wrap.querySelector('input, textarea')?.focus();
  return modalClose;
}
export function closeModal() { modalClose?.(); }
const confirmBox = (title, text, okLabel) => new Promise(res => {
  openModal(`<h3>${esc(title)}</h3><p class="modal-text">${esc(text)}</p><div class="modal-actions"><button class="text-btn" data-x>Cancel</button><button class="primary small danger-btn" data-ok>${esc(okLabel)}</button></div>`, m => {
    m.querySelector('[data-x]').onclick = () => { closeModal(); res(false); };
    m.querySelector('[data-ok]').onclick = () => { closeModal(); res(true); };
  });
});

function playlistForm({ title, name = '', description = '', isPublic = false, submit, extra = '' }) {
  return new Promise(res => {
    openModal(`<h3>${esc(title)}</h3>
      <label class="field"><span>Name</span><input id="pl-name" maxlength="100" value="${esc(name)}" placeholder="My playlist"></label>
      <label class="field"><span>Description</span><textarea id="pl-desc" maxlength="300" rows="3" placeholder="Optional">${esc(description)}</textarea></label>
      <div class="field-row"><span>Show on my profile</span><button class="switch${isPublic ? ' on' : ''}" id="pl-public" role="switch"></button></div>
      <div class="modal-actions">${extra}<span style="flex:1"></span><button class="text-btn" data-x>Cancel</button><button class="primary small" data-ok>${esc(submit)}</button></div>`, m => {
      const sw = m.querySelector('#pl-public');
      sw.onclick = () => sw.classList.toggle('on');
      m.querySelector('[data-x]').onclick = () => { closeModal(); res(null); };
      const ok = () => {
        const n = m.querySelector('#pl-name').value.trim();
        if (!n) { m.querySelector('#pl-name').focus(); return; }
        closeModal(); res({ name: n, description: m.querySelector('#pl-desc').value.trim(), public: sw.classList.contains('on') });
      };
      m.querySelector('[data-ok]').onclick = ok;
      m.querySelector('#pl-name').addEventListener('keydown', e => { if (e.key === 'Enter') ok(); });
      m.querySelector('[data-delete]')?.addEventListener('click', () => { closeModal(); res('delete'); });
    });
  });
}

export async function createPlaylist(addUris, name = '') {
  const f = await playlistForm({ title: 'New playlist', submit: 'Create', name });
  if (!f) return null;
  const pl = await api('/me/playlists', { method: 'POST', body: f });
  for (let i = 0; i < (addUris?.length || 0); i += 100) await api(`/playlists/${pl.id}/items`, { method: 'POST', body: { uris: addUris.slice(i, i + 100) } });
  ownedCache = null; ctx.refreshLibrary();
  ctx.toast(addUris?.length ? `Added to ${pl.name}` : `Created “${pl.name}”`);
  return pl;
}

async function playlistPicker(uris) {
  let lists_;
  try { lists_ = await myPlaylists(); } catch (e) { return report(e); }
  openModal(`<h3>Add to playlist</h3><div class="picker">
      <button class="pick new" data-new>${icons.plus}<span>New playlist…</span></button>
      ${lists_.map(p => `<button class="pick" data-id="${esc(p.id)}"><img src="${esc(pickImage(p.images, true))}" alt=""><span>${esc(p.name)}</span></button>`).join('')}
    </div><div class="modal-actions"><span style="flex:1"></span><button class="text-btn" data-x>Cancel</button></div>`, m => {
    m.querySelector('[data-x]').onclick = closeModal;
    m.querySelector('[data-new]').onclick = () => { closeModal(); run(() => createPlaylist(uris)); };
    m.querySelectorAll('.pick[data-id]').forEach(b => b.onclick = () => run(async () => {
      closeModal();
      const p = lists_.find(x => x.id === b.dataset.id);
      await api(`/playlists/${p.id}/items`, { method: 'POST', body: { uris } });
      ctx.toast(`Added to ${p.name}`);
      if (page?.kind === 'playlist' && page.id === p.id) openPage('playlist', p.id, { replace: true });
    }));
  });
}

/* ---------------- queue ---------------- */
const removedFromQueue = new Map();   // uri -> how many upcoming plays to skip
async function addToQueue(t) {
  const src = ctx.getSource();
  await api('/me/player/queue', { method: 'POST', query: { uri: t.uri, device_id: src?.kind === 'app' ? src.deviceId : undefined } });
  ctx.toast(`Added “${t.name}” to the queue`);
  setTimeout(refreshQueue, 600);
}

export function openQueue() {
  document.querySelectorAll('.sheet.open').forEach(s => s.classList.remove('open'));
  $('#queue').classList.add('open');
  refreshQueue();
}
export function closeQueue() { $('#queue').classList.remove('open'); }
export function toggleQueue() { $('#queue').classList.contains('open') ? closeQueue() : openQueue(); }

let queueSeq = 0;
export async function refreshQueue() {
  if (!$('#queue').classList.contains('open')) return;
  const body = $('#queue-body'), seq = ++queueSeq;
  const src = ctx.getSource();
  if (!src || src.kind === 'demo') { body.innerHTML = '<p class="empty">Connect Spotify to see your queue.</p>'; return; }
  let q;
  try { q = await api('/me/player/queue'); } catch (e) { if (seq === queueSeq) body.innerHTML = `<p class="empty">${esc(e.message)}</p>`; return; }
  if (seq !== queueSeq) return;
  const cur = normTrack(q?.currently_playing);
  const skips = new Map(removedFromQueue);
  const upcoming = (q?.queue || []).map(t => normTrack(t)).filter(Boolean).filter(t => {
    const n = skips.get(t.uri) || 0;
    if (n > 0) { skips.set(t.uri, n - 1); return false; }
    return true;
  });
  body.innerHTML = `<div class="group-title">Now Playing</div><div id="q-now"></div>
    <div class="group-title">Up Next</div><div id="q-next"></div>
    <p class="set-hint q-note">Spotify doesn't let apps delete queue items, so songs you remove are skipped automatically while Lumen is open.</p>`;
  renderList($('#q-now'), { tracks: cur ? [cur] : [], emptyText: 'Nothing playing', playAt: () => {} });
  renderList($('#q-next'), {
    tracks: upcoming, emptyText: 'Your queue is empty. Use “Add to queue” on any song.',
    playAt: () => ctx.toast('Spotify can’t jump ahead in the queue — use Next, or remove songs before it.'),
    onRemove: i => removeFromQueue(upcoming[i]), removeLabel: 'Remove from queue',
  });
}
function removeFromQueue(t) {
  removedFromQueue.set(t.uri, (removedFromQueue.get(t.uri) || 0) + 1);
  ctx.toast(`Removed “${t.name}” from the queue`);
  refreshQueue();
}

/* called by app.js whenever the playing track changes */
export function onTrackChange(track) {
  markPlaying();
  refreshLikeButton();
  if (track && removedFromQueue.get(track.uri) > 0) {
    removedFromQueue.set(track.uri, removedFromQueue.get(track.uri) - 1);
    if (!removedFromQueue.get(track.uri)) removedFromQueue.delete(track.uri);
    run(() => ctx.getSource().next());
  }
  setTimeout(refreshQueue, 500);
}

/* ---------------- like button on Now Playing ---------------- */
let likeSeq = 0;
export async function refreshLikeButton() {
  const btn = $('#btn-like'), t = ctx.getState().track, seq = ++likeSeq;
  if (!t || t.id === 'demo' || !ctx.getSource() || ctx.getSource().kind === 'demo') { btn.classList.remove('on'); btn.innerHTML = icons.heartLine; return; }
  const [on] = await libraryContains([t.uri]).catch(() => [false]);
  if (seq !== likeSeq) return;
  btn.classList.toggle('on', !!on); btn.innerHTML = on ? icons.heart : icons.heartLine;
}
export async function toggleNowPlayingLike() {
  const t = ctx.getState().track;
  if (!t || t.id === 'demo') return ctx.toast('Connect Spotify to like songs.');
  const btn = $('#btn-like'), on = !btn.classList.contains('on');
  likeSeq++;   // the tap wins over any check that was already on its way
  btn.classList.toggle('on', on); btn.innerHTML = on ? icons.heart : icons.heartLine;
  await run(() => librarySave(t.uri, on).then(() => ctx.toast(on ? 'Saved to Liked Songs' : 'Removed from Liked Songs')));
  refreshLikeButton();
}

/* ---------------- detail pages ---------------- */
let page = null;            // current page { kind, id, ... }
const stack = [];           // history of { kind, id, scroll }
export const currentPage = () => page;

export function resetStack() { stack.length = 0; page = null; }

export async function openPage(kind, id, { replace = false } = {}) {
  closeMenu(); closeModal();
  const view = $('#view-detail');
  if (ctx.currentView() !== 'detail') resetStack();
  if (page && !replace && ctx.currentView() === 'detail') stack.push({ kind: page.kind, id: page.id, scroll: view.scrollTop });
  if (!page || ctx.currentView() !== 'detail') ctx.setDetailFrom(ctx.currentView());
  page = { kind, id };
  const my = page;
  ctx.showView('detail');
  if (!replace) view.scrollTop = 0;
  $('#detail-head').innerHTML = `<div class="hero"><div class="hero-art skeleton"></div><div class="hero-info"><div class="skeleton" style="height:18px;width:80px"></div><div class="skeleton" style="height:44px;width:60%;margin-top:12px"></div></div></div>`;
  $('#detail-body').innerHTML = Array(8).fill('<div class="skeleton" style="height:58px;margin-bottom:4px"></div>').join('');
  try {
    if (kind === 'album') await albumPage(my);
    else if (kind === 'playlist') await playlistPage(my);
    else if (kind === 'artist') await artistPage(my);
    else if (kind === 'liked') await likedPage(my);
  } catch (e) {
    if (page !== my) return;
    if (e?.rateLimited) {   // Spotify needs a breather: load it by itself as soon as that's over
      $('#detail-body').innerHTML = `<p class="empty">Spotify is busy for a moment. This page loads by itself in a few seconds…</p>`;
      setTimeout(() => { if (page === my) openPage(kind, id, { replace: true }); }, coolingDown() + 800);
      return;
    }
    $('#detail-head').innerHTML = '';
    $('#detail-body').innerHTML = `<p class="empty">Couldn't open this: ${esc(e.message)}</p>`;
    report(e);
  }
}

export function back() {
  const prev = stack.pop();
  if (!prev) { const from = ctx.detailFrom() || 'library'; resetStack(); ctx.showView(from); return; }
  openPage(prev.kind, prev.id, { replace: true }).then(() => { $('#view-detail').scrollTop = prev.scroll || 0; });
}

function hero({ image, round, label, title, sub, desc, actions }) {
  return `<div class="hero">
    <div class="hero-art${round ? ' round' : ''}">${image ? `<img src="${esc(image)}" alt="">` : `<div class="hero-ph">${icons.note}</div>`}</div>
    <div class="hero-info">
      <div class="hero-label">${label}</div>
      <h1 class="hero-title">${esc(title)}</h1>
      ${desc ? `<div class="hero-desc">${desc}</div>` : ''}
      <div class="hero-sub">${sub}</div>
      <div class="hero-actions">${actions}</div>
    </div></div>`;
}
const actionBtns = ({ like, edit, follow, download } = {}) => `
  <button class="primary pill" data-act="play">${icons.play}<span>Play</span></button>
  <button class="glass pill" data-act="shuffle">${icons.shuffle}<span>Shuffle</span></button>
  ${like != null ? `<button class="glass circle-btn hero-like${like ? ' on' : ''}" data-act="like" aria-label="Save">${like ? icons.heart : icons.heartLine}</button>` : ''}
  ${follow != null ? `<button class="glass pill" data-act="follow">${follow ? 'Following' : 'Follow'}</button>` : ''}
  ${edit ? `<button class="glass circle-btn" data-act="edit" aria-label="Edit playlist">${icons.pencil}</button>` : ''}
  ${download ? `<button class="glass circle-btn" data-act="download" aria-label="Download" title="Download (in the Spotify app)">${icons.download}</button>` : ''}`;

function wireHero(handlers) {
  const head = $('#detail-head');
  head.querySelectorAll('[data-act]').forEach(b => b.onclick = () => run(() => handlers[b.dataset.act]?.(b)));
  head.querySelectorAll('.glass').forEach(el => window.__lumenGlass?.attach(el));
}
const totalTime = tracks => { const m = Math.round(tracks.reduce((s, t) => s + (t.durationMs || 0), 0) / 60000); return m >= 60 ? `${Math.floor(m / 60)} hr ${m % 60} min` : `${m} min`; };
const playThenShuffle = async (body, shuffle) => {
  const src = ctx.getSource();
  await ctx.play(body);
  if (src) await src.shuffle(shuffle).catch(() => {});
};

async function albumPage(my) {
  const a = await api(`/albums/${my.id}`);
  if (page !== my) return;
  const albumInfo = { id: a.id, uri: a.uri, name: a.name, image: pickImage(a.images, true) };
  let tracks = (a.tracks?.items || []).map(t => normTrack(t, albumInfo)).filter(Boolean);
  const [liked] = await libraryContains([a.uri]).catch(() => [null]);
  const year = (a.release_date || '').slice(0, 4);
  const artists = (a.artists || []).map(x => `<span class="link" data-artist="${esc(x.id)}">${esc(x.name)}</span>`).join(', ');
  const render = () => {
    $('#detail-head').innerHTML = hero({ image: pickImage(a.images), label: `${a.album_type === 'single' ? 'Single' : 'Album'}${year ? ' · ' + year : ''}`, title: a.name,
      sub: `${artists} · ${tracks.length} songs · ${totalTime(tracks)}`, actions: actionBtns({ like: liked, download: true }) });
    wireHero({
      play: () => playThenShuffle({ context_uri: a.uri }, false),
      download: () => download(a.uri),
      shuffle: () => playThenShuffle({ context_uri: a.uri }, true),
      like: async b => { const on = !b.classList.contains('on'); await librarySave(a.uri, on); b.classList.toggle('on', on); b.innerHTML = on ? icons.heart : icons.heartLine; ctx.toast(on ? 'Album saved to your library' : 'Album removed from your library'); },
    });
    renderList($('#detail-body'), { kind: 'album', tracks, numbered: true, hideAlbumLink: true, playAt: i => ctx.play({ context_uri: a.uri, offset: { uri: tracks[i].uri } }) });
  };
  render();
  if (a.tracks?.next) { tracks = await allPages(await api(a.tracks.next), t => normTrack(t, albumInfo)).then(more => tracks.concat(more)); if (page === my) render(); }
}

async function playlistPage(my) {
  const [p, user] = await Promise.all([api(`/playlists/${my.id}`), getMe()]);
  if (page !== my) return;
  const owned = p.owner?.id === user.id, canEdit = owned || p.collaborative;
  const entryToTrack = e => normTrack(e?.item || e?.track);
  let tracks = [];
  let snapshot = p.snapshot_id;
  let following = null;
  if (!owned) following = await libraryContains([p.uri]).then(r => r[0]).catch(() => null);
  const desc = p.description ? esc(new DOMParser().parseFromString(p.description, 'text/html').body.textContent) : '';

  const render = () => {
    if (page !== my) return;
    const songs = p.items ? `${tracks.length} songs · ${totalTime(tracks)}` : '';
    $('#detail-head').innerHTML = hero({ image: pickImage(p.images), label: `Playlist${p.public === false ? ' · Private' : ''}`, title: p.name, desc,
      sub: `By ${esc(p.owner?.display_name || 'Spotify')}${songs ? ' · ' + songs : ''}`, actions: actionBtns({ edit: owned, follow: owned ? null : following, download: true }) });
    wireHero({
      play: () => playThenShuffle({ context_uri: p.uri }, false),
      download: () => download(p.uri),
      shuffle: () => playThenShuffle({ context_uri: p.uri }, true),
      edit: () => editPlaylist(p),
      follow: async () => { following = !following; await librarySave(p.uri, following); ctx.toast(following ? 'Added to your library' : 'Removed from your library'); ctx.refreshLibrary(); render(); },
    });
    if (!p.items) {
      $('#detail-body').innerHTML = `<div class="notice glass">${icons.note}<div><b>Songs aren't available for this playlist</b><span>Spotify only lets personal apps list the songs in playlists you own or collaborate on. You can still play or shuffle it.</span></div></div>`;
      window.__lumenGlass?.attach($('#detail-body .notice'));
      return;
    }
    renderList($('#detail-body'), {
      kind: 'playlist', tracks, showAlbum: true, reorder: canEdit,
      emptyText: canEdit ? 'This playlist is empty. Use “Add to playlist…” on any song to add it here.' : 'This playlist is empty.',
      playAt: i => ctx.play({ context_uri: p.uri, offset: { uri: tracks[i].uri } }),
      onRemove: canEdit ? async i => {
        const t = tracks[i];
        const r = await api(`/playlists/${p.id}/items`, { method: 'DELETE', body: { items: [{ uri: t.uri }], snapshot_id: snapshot } });
        snapshot = r?.snapshot_id || snapshot;
        tracks = tracks.filter(x => x.uri !== t.uri);
        ctx.toast(`Removed “${t.name}”`); render();
      } : null,
      reorder: canEdit ? async (from, to) => {
        const r = await api(`/playlists/${p.id}/items`, { method: 'PUT', body: { range_start: from, insert_before: to, range_length: 1, snapshot_id: snapshot } });
        snapshot = r?.snapshot_id || snapshot;
        const [moved] = tracks.splice(from, 1);
        tracks.splice(to > from ? to - 1 : to, 0, moved);
        render();
      } : null,
    });
  };
  // first 50 songs straight away, the rest are added underneath as they arrive (no redraws)
  if (p.items) {
    let first = true;
    await allPages(p.items, entryToTrack, list => {
      tracks = list;
      if (page !== my) return;
      if (first || !appendList($('#detail-body'), tracks)) { first = false; render(); }
      else { const sub = document.querySelector('#detail-head .hero-sub'); if (sub) sub.innerHTML = `By ${esc(p.owner?.display_name || 'Spotify')} · ${tracks.length} songs · ${totalTime(tracks)}`; }
    });
  } else render();
}

async function editPlaylist(p) {
  const f = await playlistForm({ title: 'Edit playlist', name: p.name, description: p.description ? new DOMParser().parseFromString(p.description, 'text/html').body.textContent : '',
    isPublic: !!p.public, submit: 'Save', extra: `<button class="text-btn danger-text" data-delete>${icons.trash}Delete</button>` });
  if (!f) return;
  if (f === 'delete') {
    if (!(await confirmBox('Delete playlist?', `“${p.name}” will be removed from your library.`, 'Delete'))) return;
    await api('/me/library', { method: 'DELETE', query: { uris: p.uri } });
    ownedCache = null; ctx.refreshLibrary(); ctx.toast(`Deleted “${p.name}”`);
    resetStack(); ctx.showView('library');
    return;
  }
  await api(`/playlists/${p.id}`, { method: 'PUT', body: f });
  ownedCache = null; ctx.refreshLibrary(); ctx.toast('Playlist updated');
  openPage('playlist', p.id, { replace: true });
}

// Spotify removed artist top-tracks, popularity and followers (Feb 2026), and caps lists at 10 per request,
// so the artist page is built from several sources: paged search, the full paged discography,
// your own listening (Spotify top tracks + plays counted on this device), and MusicBrainz announcements.
const byArtist = (t, id) => t?.artists?.some(x => (x.id || idOf(x.uri)) === id);
const baseTitle = s => String(s || '').toLowerCase().replace(/\s*[-–(\[].*?(remaster|live|version|edit|mix|mono|stereo|deluxe|acoustic|sped|slowed).*$/i, '').replace(/[^\p{L}\p{N}]+/gu, '');
async function popularSongs(a) {
  const q = `artist:"${a.name.replace(/"/g, '')}"`;
  const pages = await Promise.allSettled([0, 10, 20].map(offset => api('/search', { query: { q, type: 'track', limit: 10, offset } })));
  let items = pages.flatMap(p => p.value?.tracks?.items || []).filter(Boolean);
  if (items.filter(t => byArtist(t, a.id)).length < 5) {   // the field filter can come back empty; plain search instead
    const plain = await Promise.allSettled([0, 10].map(offset => api('/search', { query: { q: a.name, type: 'track', limit: 10, offset } })));
    items = items.concat(plain.flatMap(p => p.value?.tracks?.items || []).filter(Boolean));
  }
  const seen = new Set(), out = [];
  for (const t of items) {
    if (!byArtist(t, a.id)) continue;
    const k = baseTitle(t.name);
    if (seen.has(k) || seen.has(t.uri)) continue;
    seen.add(k); seen.add(t.uri);
    out.push(normTrack(t));
  }
  return out.filter(Boolean);
}
async function albumsOf(id, group, maxPages) {
  const out = [];
  for (let offset = 0, n = 0; n < maxPages; n++, offset += 10) {
    let r;
    try { r = await api(`/artists/${id}/albums`, { query: { include_groups: group, limit: 10, offset } }); }
    catch (e) { if (n === 0 && group !== 'album,single') throw e; break; }
    out.push(...(r?.items || []).filter(Boolean));
    if (!r?.next || !(r.items || []).length) break;
  }
  return out;
}
async function discography(id) {
  let [albums, singles, appears] = await Promise.all([
    albumsOf(id, 'album', 3).catch(() => null), albumsOf(id, 'single', 3).catch(() => null), albumsOf(id, 'appears_on', 1).catch(() => []),
  ]);
  const own = new Set([...(albums || []), ...(singles || [])].map(x => x.id));
  appears = appears.filter(x => !own.has(x.id));
  if (albums && singles) return { albums, singles, appears };
  // some accounts reject the per-group filter: get everything and sort it out by type
  const all = await albumsOf(id, 'album,single', 8).catch(() => []);
  return { albums: all.filter(x => x.album_type === 'album'), singles: all.filter(x => x.album_type !== 'album'), appears };
}
async function yourSongs(a) {
  const [local, top] = await Promise.all([
    stats.forArtist(a.id, a.name).catch(() => ({ ms: 0, tracks: [] })),
    Promise.allSettled(['short_term', 'long_term'].map(r => api('/me/top/tracks', { query: { time_range: r, limit: 50 } }))),
  ]);
  const out = new Map();
  for (const t of local.tracks.slice(0, 10)) out.set(t.uri, { uri: t.uri, id: idOf(t.uri), name: t.n, type: 'track', artists: [{ id: t.aid || a.id, name: t.a || a.name }],
    album: t.album ? { id: idOf(t.album), uri: t.album, name: '', image: t.img } : null, image: t.img, durationMs: 0 });
  for (const p of top) for (const t of p.value?.items || []) if (byArtist(t, a.id) && !out.has(t.uri)) out.set(t.uri, normTrack(t));
  return { ms: local.ms, tracks: [...out.values()].filter(Boolean).slice(0, 10) };
}
async function topRank(id) {
  for (const [range, label] of [['short_term', 'this month'], ['medium_term', 'lately'], ['long_term', 'of all time']]) {
    try { const r = await api('/me/top/artists', { query: { time_range: range, limit: 50 } }); const i = (r.items || []).findIndex(x => x?.id === id); if (i >= 0) return `Your #${i + 1} artist ${label}`; } catch {}
  }
  return '';
}
const albumDate = x => x.release_date || '';
const fmtListen = ms => { const m = Math.round(ms / 60000); return m >= 60 ? `${Math.floor(m / 60)} hr ${m % 60} min` : `${m} min`; };

async function artistPage(my) {
  const a = await api(`/artists/${my.id}`);
  if (page !== my) return;
  $('#detail-head').innerHTML = hero({ image: pickImage(a.images), round: true, label: 'Artist', title: a.name,
    sub: (a.genres || []).slice(0, 3).map(esc).join(' · '), actions: actionBtns() + `<button class="glass circle-btn" data-act="spotify" aria-label="Open in Spotify">${icons.external}</button>` });
  wireHero({
    play: () => playThenShuffle({ context_uri: a.uri }, false),
    shuffle: () => playThenShuffle({ context_uri: a.uri }, true),
    spotify: () => openInSpotify(a.uri),
  });
  $('#detail-body').innerHTML = `<div id="ar-soon"></div><div class="section-title">Popular</div><div id="artist-top">${Array(5).fill('<div class="skeleton" style="height:58px;margin-bottom:4px"></div>').join('')}</div><div id="ar-rest"></div>`;

  const [songs, disco, mine, rank] = await Promise.all([popularSongs(a).catch(() => []), discography(a.id), yourSongs(a), topRank(a.id)]);
  if (page !== my) return;
  const subBits = [rank, mine.ms >= 60000 ? `${fmtListen(mine.ms)} listened here` : '', ...(a.genres || []).slice(0, 2)].filter(Boolean);
  const sub = document.querySelector('#detail-head .hero-sub'); if (sub) sub.textContent = subBits.join(' · ');

  // Popular: 5 at first, "Show more" for the rest (like Spotify)
  let top = songs.length >= 3 ? songs : [...songs, ...mine.tracks.filter(t => !songs.some(s => s.uri === t.uri))];
  if (top.length < 3) {   // search found nothing: use the songs from their newest releases
    const recent = [...disco.albums, ...disco.singles].filter(x => (x.release_date || '') <= new Date().toISOString().slice(0, 10))
      .sort((p, q) => (q.release_date || '').localeCompare(p.release_date || '')).slice(0, 2);
    for (const al of await Promise.all(recent.map(x => api(`/albums/${x.id}`).catch(() => null)))) {
      if (!al) continue;
      const info = { id: al.id, uri: al.uri, name: al.name, image: pickImage(al.images, true) };
      for (const t of al.tracks?.items || []) { const n = normTrack(t, info); if (n && !top.some(x => x.uri === n.uri)) top.push(n); }
    }
    if (page !== my) return;
  }
  const topEl = $('#artist-top');
  let expanded = false;
  const drawTop = () => {
    renderList(topEl, { kind: 'artist', tracks: expanded ? top.slice(0, 20) : top.slice(0, 5), showAlbum: true, emptyText: 'No songs found.',
      playAt: i => ctx.play({ uris: [...top.slice(i), ...top.slice(0, i)].slice(0, 50).map(t => t.uri) }) });
    if (top.length > 5) topEl.insertAdjacentHTML('beforeend', `<button class="text-link show-more">${expanded ? 'Show less' : 'Show more'}</button>`);
    const b = topEl.querySelector('.show-more'); if (b) b.onclick = e => { e.stopPropagation(); expanded = !expanded; drawTop(); };
  };
  drawTop();

  const tile = x => `<div class="tile" data-kind="album" data-id="${esc(x.id)}" data-uri="${esc(x.uri)}">
      <div class="cover"><img src="${esc(pickImage(x.images))}" loading="lazy" alt=""><button class="tile-play" aria-label="Play">${icons.play}</button></div>
      <div class="t">${esc(x.name)}</div><div class="s">${esc(albumDate(x).slice(0, 4))}${x.album_type && x.album_type !== 'album' ? ' · ' + (x.album_type === 'single' ? 'Single' : esc(x.album_type)) : ''}</div></div>`;
  const today = new Date().toISOString().slice(0, 10);
  const released = l => l.filter(x => albumDate(x) <= today).sort((p, q) => albumDate(q).localeCompare(albumDate(p)));
  const albums = released(disco.albums), singles = released(disco.singles);
  const latest = [...albums, ...singles].sort((p, q) => albumDate(q).localeCompare(albumDate(p)))[0];
  // collaborators: who shows up on their songs and releases
  const collab = new Map();
  for (const t of [...top, ...mine.tracks]) for (const x of t.artists) if (x.id && x.id !== a.id) collab.set(x.id, { ...x, n: (collab.get(x.id)?.n || 0) + 1 });
  for (const al of disco.appears) for (const x of al.artists || []) if (x.id && x.id !== a.id && !/various/i.test(x.name)) collab.set(x.id, { id: x.id, name: x.name, n: (collab.get(x.id)?.n || 0) + 1 });
  const collabs = [...collab.values()].sort((p, q) => q.n - p.n).slice(0, 12);

  $('#ar-rest').innerHTML = `
    ${latest ? `<div class="section-title">Latest release</div>
      <div class="latest glass" data-kind="album" data-id="${esc(latest.id)}" data-uri="${esc(latest.uri)}">
        <img src="${esc(pickImage(latest.images))}" alt=""><div class="latest-info"><div class="latest-k">${latest.album_type === 'single' ? 'Single' : latest.album_type === 'compilation' ? 'Compilation' : 'Album'} · ${esc(new Date(albumDate(latest).length === 10 ? albumDate(latest) + 'T12:00' : albumDate(latest)).toLocaleDateString(undefined, albumDate(latest).length === 10 ? { month: 'short', day: 'numeric', year: 'numeric' } : { year: 'numeric' }))}</div>
        <div class="latest-t">${esc(latest.name)}</div><div class="latest-s">${latest.total_tracks ? `${latest.total_tracks} song${latest.total_tracks === 1 ? '' : 's'}` : ''}</div></div>
        <button class="primary circle-btn latest-play" aria-label="Play">${icons.play}</button></div>` : ''}
    ${mine.tracks.length ? `<div class="section-title">Your top songs</div><div id="artist-mine"></div>` : ''}
    ${albums.length ? `<div class="section-title">Albums <span class="count">${albums.length}</span></div><div class="row-scroll">${albums.map(tile).join('')}</div>` : ''}
    ${singles.length ? `<div class="section-title">Singles &amp; EPs <span class="count">${singles.length}</span></div><div class="row-scroll">${singles.map(tile).join('')}</div>` : ''}
    ${disco.appears.length ? `<div class="section-title">Appears on</div><div class="row-scroll">${disco.appears.map(tile).join('')}</div>` : ''}
    ${collabs.length ? `<div class="section-title">Works with</div><div class="collab">${collabs.map(c => `<button class="q-chip link" data-artist="${esc(c.id)}">${esc(c.name)}</button>`).join('')}</div>` : ''}
    <div id="ar-about"></div>`;
  const lt = $('#ar-rest .latest');
  if (lt) {
    window.__lumenGlass?.attach(lt);
    lt.onclick = e => { if (e.target.closest('.latest-play')) run(() => ctx.play({ context_uri: latest.uri })); else openPage('album', latest.id); };
  }
  if (mine.tracks.length) renderList($('#artist-mine'), { kind: 'artist', tracks: mine.tracks, showAlbum: true,
    playAt: i => ctx.play({ uris: [...mine.tracks.slice(i), ...mine.tracks.slice(0, i)].map(t => t.uri) }) });

  // Announced: future-dated releases on Spotify (pre-saves) + MusicBrainz
  const soonSpotify = [...disco.albums, ...disco.singles].filter(x => albumDate(x) > today)
    .map(x => ({ id: x.id, uri: x.uri, name: x.name, type: x.album_type, date: albumDate(x), artist: { id: a.id, name: a.name }, img: pickImage(x.images) }));
  const showSoon = list => {
    if (page !== my || !list.length) return;
    $('#ar-soon').innerHTML = list.slice(0, 2).map(u => `<div class="soon-hero glass"${u.uri ? ` data-album="${esc(u.id)}"` : ''}>
      <div class="soon-art">${u.img ? `<img src="${esc(u.img)}" alt="" onerror="this.remove()">` : ''}<span>${esc(a.name.slice(0, 1))}</span></div>
      <div class="soon-info"><div class="latest-k">Announced ${esc(u.type || 'release')}</div><div class="latest-t">${esc(u.name)}</div>${upcoming.countdownHtml(u.date, true)}</div></div>`).join('');
    $('#ar-soon').querySelectorAll('.soon-hero').forEach(el => { window.__lumenGlass?.attach(el); if (el.dataset.album) el.onclick = () => openPage('album', el.dataset.album); });
  };
  showSoon(soonSpotify);
  upcoming.forArtists([{ id: a.id, name: a.name }]).then(mb => showSoon(upcoming.dedupe([...soonSpotify, ...mb]))).catch(() => {});

  // A short bio from Wikipedia, when we can be sure it's the right artist
  info.artistAbout(a.name).then(v => {
    if (!v || page !== my) return;
    $('#ar-about').innerHTML = `<div class="section-title">About</div>${info.aboutHtml(v)}`;
    const box = document.querySelector('#ar-about .about');
    window.__lumenGlass?.attach(box);
    box.querySelector('.about-text').onclick = () => box.classList.toggle('open');
  });
}

/** Downloads: Spotify's songs are copy-protected and only its own app may save them for offline,
 *  so this hands the album/playlist to the Spotify app (with a one-time explanation). */
export function download(uri) {
  if (localStorage.getItem('lumen.dlExplained')) return openInSpotify(uri);
  openModal(`<h3>Download for offline</h3>
    <p class="modal-text">Spotify's songs are copy-protected, so only the Spotify app is allowed to save them. Lumen opens this in Spotify: tap <b>Download</b> there and it's saved on your device.</p>
    <div class="modal-actions"><button class="text-btn" data-x>Cancel</button><button class="primary small" data-go>Open in Spotify</button></div>`, m => {
    m.querySelector('[data-x]').onclick = closeModal;
    m.querySelector('[data-go]').onclick = () => { localStorage.setItem('lumen.dlExplained', '1'); closeModal(); openInSpotify(uri); };
  });
}

/** Opens something in the Spotify app (that's where downloads for offline listening live). */
export function openInSpotify(uri) {
  if (window.LumenAndroid?.openExternal) { window.LumenAndroid.openExternal(uri); return; }
  const [, type, id] = String(uri).split(':');
  const a = document.createElement('a'); a.href = uri; a.click();   // opens the desktop app if it's installed
  setTimeout(() => { if (document.hasFocus()) window.open(`https://open.spotify.com/${type}/${id}`, '_blank', 'noopener'); }, 1200);
}

/* ---------- Liked Songs: sort and filter by clean genres, by era, and more ---------- */
const LIKED_SORTS = [['added', 'Recently added'], ['added-old', 'Oldest added'], ['new', 'Newest releases'], ['old', 'Oldest releases'],
  ['artist', 'Artist A–Z'], ['album', 'Album A–Z'], ['title', 'Title A–Z'], ['length', 'Longest first']];
const eraOf = t => { const y = Number(String(t.released || '').slice(0, 4)); if (!y) return null; return y < 1960 ? 'Before 1960' : y >= 2020 ? '2020s' : y >= 2000 ? `${y - y % 10}s` : `${String(y - y % 10).slice(2)}s`; };
const ERA_ORDER = ['2020s', '2010s', '2000s', '90s', '80s', '70s', '60s', 'Before 1960'];
let likedStopGenres = null;

async function likedPage(my) {
  const user = await getMe();
  let tracks = [], loaded = false, progress = null;   // progress: [done, total] while genres are being worked out
  const genreOf = new Map();                          // artist id -> { genre, sub } | null
  const collection = `spotify:user:${user.id}:collection`;
  const view = Object.assign({ by: 'genre', genre: null, sub: null, era: null, sort: 'added' }, (() => { try { return JSON.parse(localStorage.getItem('lumen.likedView')) || {}; } catch { return {}; } })());
  const saveView = () => { try { localStorage.setItem('lumen.likedView', JSON.stringify(view)); } catch {} };
  const gOf = t => genreOf.get(t.artists[0]?.id);
  const filtered = () => {
    let l = tracks;
    if (view.by === 'genre' && view.genre) l = l.filter(t => { const g = gOf(t); return view.genre === 'Unsorted' ? g === null : g && g.genre === view.genre && (!view.sub || g.sub === view.sub); });
    if (view.by === 'era' && view.era) l = l.filter(t => eraOf(t) === view.era);
    const by = { added: (a, b) => b.addedAt.localeCompare(a.addedAt), 'added-old': (a, b) => a.addedAt.localeCompare(b.addedAt),
      new: (a, b) => String(b.released).localeCompare(String(a.released)), old: (a, b) => String(a.released || '9').localeCompare(String(b.released || '9')),
      artist: (a, b) => (a.artists[0]?.name || '').localeCompare(b.artists[0]?.name || ''), album: (a, b) => (a.album?.name || '').localeCompare(b.album?.name || ''),
      title: (a, b) => a.name.localeCompare(b.name), length: (a, b) => (b.durationMs || 0) - (a.durationMs || 0) }[view.sort];
    return view.sort === 'added' ? l : [...l].sort(by);
  };
  const isPlain = () => !view.genre && !view.era && view.sort === 'added';
  const label = () => view.by === 'genre' && view.genre ? (view.sub || view.genre) : view.by === 'era' && view.era ? view.era : '';
  let shown = [];
  const playFrom = async i => {
    if (isPlain()) {
      try { await ctx.play({ context_uri: collection, offset: { uri: shown[i].uri } }, { quiet: true }); return; } catch {}
    }
    // a filtered or re-sorted list plays as its own queue, starting at the song you picked
    await ctx.play({ uris: [...shown.slice(i), ...shown.slice(0, i)].slice(0, 300).map(t => t.uri) });
  };
  const playAll = async shuffle => {
    if (!shown.length) return;
    if (isPlain()) return playFrom(shuffle ? Math.floor(Math.random() * shown.length) : 0).then(() => ctx.getSource()?.shuffle(shuffle).catch(() => {}));
    const list = shuffle ? [...shown].sort(() => Math.random() - 0.5) : shown;
    await ctx.play({ uris: list.slice(0, 300).map(t => t.uri) });
    ctx.getSource()?.shuffle(false).catch(() => {});
  };
  const counts = () => {
    const c = new Map(), sub = new Map(), era = new Map();
    for (const t of tracks) {
      const g = gOf(t);
      if (g) { c.set(g.genre, (c.get(g.genre) || 0) + 1); if (g.genre === view.genre) sub.set(g.sub, (sub.get(g.sub) || 0) + 1); }
      else if (g === null) c.set('Unsorted', (c.get('Unsorted') || 0) + 1);
      const e = eraOf(t); if (e) era.set(e, (era.get(e) || 0) + 1);
    }
    return { c, sub, era };
  };
  const chip = (attr, val, text, n, on) => `<button class="q-chip${on ? ' on' : ''}" ${attr}="${esc(val)}">${esc(text)}${n != null ? ` <b>${n}</b>` : ''}</button>`;
  const drawTools = () => {
    const box = $('#lk-tools'); if (!box) return;
    const { c, sub, era } = counts();
    let chips = '', subs = '';
    if (view.by === 'genre') {
      const list = [...c].sort((a, b) => a[0] === 'Unsorted' ? 1 : b[0] === 'Unsorted' ? -1 : b[1] - a[1]);
      chips = chip('data-g', '', 'All', tracks.length, !view.genre) + list.map(([g, n]) => chip('data-g', g, g, n, view.genre === g)).join('');
      if (progress && progress[0] < progress[1]) chips += `<span class="lk-progress">Sorting by genre… ${Math.round(progress[0] / progress[1] * 100)}%</span>`;
      if (view.genre && sub.size > 1) subs = chip('data-s', '', 'All ' + view.genre, c.get(view.genre), !view.sub) + [...sub].sort((a, b) => b[1] - a[1]).map(([s2, n]) => chip('data-s', s2, s2, n, view.sub === s2)).join('');
    } else {
      chips = chip('data-e', '', 'All', tracks.length, !view.era) + ERA_ORDER.filter(e => era.has(e)).map(e => chip('data-e', e, e, era.get(e), view.era === e)).join('');
    }
    box.innerHTML = `<div class="lk-top">
        <div class="seg-mini"><button data-by="genre" class="${view.by === 'genre' ? 'on' : ''}">Genres</button><button data-by="era" class="${view.by === 'era' ? 'on' : ''}">Eras</button></div>
        <button class="glass pill lk-sort">${icons.sort || ''}<span>${esc(LIKED_SORTS.find(s2 => s2[0] === view.sort)[1])}</span></button>
        ${label() ? `<button class="glass pill lk-save">${icons.listAdd}<span>Save as playlist</span></button>` : ''}
      </div>
      <div class="lk-chips">${chips}</div>${subs ? `<div class="lk-chips lk-subs">${subs}</div>` : ''}`;
    box.querySelectorAll('[data-by]').forEach(b2 => b2.onclick = () => { view.by = b2.dataset.by; saveView(); update(); });
    box.querySelectorAll('[data-g]').forEach(b2 => b2.onclick = () => { view.genre = b2.dataset.g || null; view.sub = null; saveView(); update(); });
    box.querySelectorAll('[data-s]').forEach(b2 => b2.onclick = () => { view.sub = b2.dataset.s || null; saveView(); update(); });
    box.querySelectorAll('[data-e]').forEach(b2 => b2.onclick = () => { view.era = b2.dataset.e || null; saveView(); update(); });
    box.querySelector('.lk-sort').onclick = e => openMenu(e.currentTarget, LIKED_SORTS.map(([k, l]) => ({ label: l, icon: view.sort === k ? 'check' : '', action: () => { view.sort = k; saveView(); update(); } })));
    const sv = box.querySelector('.lk-save');
    if (sv) sv.onclick = () => run(() => createPlaylist(shown.map(t => t.uri), `Liked · ${label()}`));
  };
  const drawHead = () => {
    $('#detail-head').innerHTML = hero({ image: 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#5b3cff"/><stop offset="1" stop-color="#ff5fa2"/></linearGradient></defs><rect width="100" height="100" fill="url(#g)"/><path transform="translate(26 26) scale(2)" fill="#fff" d="M12 20.3s-7.8-4.6-7.8-10.4A4.4 4.4 0 0 1 12 7.2a4.4 4.4 0 0 1 7.8 2.7c0 5.8-7.8 10.4-7.8 10.4z"/></svg>'),
      label: 'Playlist', title: 'Liked Songs', sub: subText(), actions: actionBtns({ download: true }) });
    wireHero({ download: () => download(collection), play: () => playAll(false), shuffle: () => playAll(true) });
  };
  const subText = () => `${label() ? `${shown.length} of ${tracks.length} songs · ${esc(label())}` : `${tracks.length} songs`}${loaded ? '' : ' · loading…'}`;
  const drawList = () => {
    shown = filtered();
    renderList($('#lk-list'), { kind: 'liked', tracks: shown, showAlbum: true,
      emptyText: tracks.length ? 'No liked songs here (yet).' : 'Songs you like will appear here.', playAt: playFrom,
      onRemoveLocal: i => { const u = shown[i].uri; tracks = tracks.filter(t => t.uri !== u); update(); } });
  };
  // everything at once (only when you change the view, or once loading finishes): no flashing while songs arrive
  const update = () => {
    if (page !== my) return;
    drawList(); drawTools();
    const sub = document.querySelector('#detail-head .hero-sub'); if (sub) sub.innerHTML = subText();
  };
  $('#detail-body').innerHTML = '<div id="lk-tools" class="lk-tools"></div><div id="lk-list"></div>';
  drawHead();

  const toEntry = e => { const t = normTrack(e.track); if (!t) return null; t.addedAt = e.added_at || ''; t.released = e.track.album?.release_date || ''; return t; };
  const first = await api('/me/tracks', { query: { limit: 50 } });
  let drawn = false;
  await allPages(first, toEntry, list => {
    tracks = list;
    if (page !== my) return;
    // the plain view grows as songs arrive; a filtered view waits for everything (then draws once)
    if (isPlain()) {
      if (!drawn || !appendList($('#lk-list'), tracks)) { drawn = true; drawList(); }
      shown = tracks;
      const sub = document.querySelector('#detail-head .hero-sub'); if (sub) sub.innerHTML = subText();
    }
    drawTools();
  }, 3000);
  loaded = true;
  if (page !== my) return;
  update();

  // genres: what this device already knows shows instantly; the rest is worked out gently in the background
  const artists = [...new Map(tracks.filter(t => t.artists[0]?.id).map(t => [t.artists[0].id, t.artists[0]])).values()];
  likedStopGenres?.();
  let lastDraw = 0;
  likedStopGenres = genres.classifyArtists(artists, (results, done, total) => {
    if (page !== my) { likedStopGenres?.(); return; }
    for (const [id, g] of results) genreOf.set(id, g);
    progress = [done, total];
    // chips update as genres arrive; a genre-filtered list refreshes now and then, not on every artist
    if (view.by === 'genre' && view.genre && (done === total || Date.now() - lastDraw > 4000)) { lastDraw = Date.now(); update(); }
    else drawTools();
  });
}

export function setup(c) { ctx = c; }
