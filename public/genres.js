// Genres that make sense. Spotify tags artists with thousands of hyper-specific genres ("escape room",
// "pov: indie", "atl hip hop"); these rules fold them into ~16 clear genres, each with real sub-genres.
// Where Spotify has no genres for an artist, MusicBrainz (free, open music database) tags fill in.
// Every artist is looked up once and remembered on this device for a month, slowly and in the background,
// so this costs Spotify's request limit almost nothing.
import { api, coolingDown } from './api.js';
import * as kv from './kv.js';
import { mbFetch, norm } from './upcoming.js';

// [pattern, genre, sub-genre]: checked in order, first match wins (specific before general)
const RULES = [
  // Asian pop
  [/\bk-?pop|k-?rap|korean|k-?indie|k-?r&b/, 'K-Pop & J-Pop', 'K-Pop'],
  [/\bj-?pop|j-?rock|anime|city pop|vocaloid|japanese|j-?rap/, 'K-Pop & J-Pop', 'J-Pop & anime'],
  [/c-?pop|mandopop|cantopop|t-?pop|chinese|taiwan|thai pop|opm|v-?pop/, 'K-Pop & J-Pop', 'C-Pop & more'],
  // Latin
  [/reggaeton|urbano|latin trap|trap latino|dembow|perreo/, 'Latin', 'Reggaeton & Urbano'],
  [/corrido|regional mexican|mariachi|banda|norte[nñ]o|sierre[nñ]o|mexican|grupero|ranchera/, 'Latin', 'Regional Mexican'],
  [/bachata|salsa|merengue|cumbia|tropical|vallenato/, 'Latin', 'Tropical'],
  [/brazil|funk carioca|baile funk|sertanejo|\bmpb\b|pagode|forro|bossa nova/, 'Latin', 'Brazilian'],
  [/latin|spanish|flamenco|argentin|colombian|puerto|chilean|peruvian/, 'Latin', 'Latin pop'],
  // Afro & Caribbean
  [/amapiano|gqom/, 'Afro & Caribbean', 'Amapiano'],
  [/afrobeat|afropop|afro|naija|nigerian|ghana|azonto|highlife|alte\b/, 'Afro & Caribbean', 'Afrobeats'],
  [/dancehall|soca|bashment/, 'Afro & Caribbean', 'Dancehall'],
  [/reggae|roots|dub\b|ska\b/, 'Afro & Caribbean', 'Reggae'],
  // chill first, so "lo-fi hip hop" lands here
  [/lo-?fi|chillhop|chillwave|chill|study beats|sleep|ambient|downtempo|new age/, 'Chill & Lo-fi', 'Chill & Lo-fi'],
  // Hip-Hop
  [/drill/, 'Hip-Hop', 'Drill'],
  [/rage|plugg|pluggnb|hyper ?trap/, 'Hip-Hop', 'Rage & Plugg'],
  [/uk hip hop|grime|uk rap|british rap|road rap/, 'Hip-Hop', 'UK Rap'],
  [/emo rap|melodic rap|sad rap|cloud rap/, 'Hip-Hop', 'Melodic rap'],
  [/trap|phonk|crunk|memphis/, 'Hip-Hop', 'Trap'],
  [/boom bap|golden age|east coast hip hop|old school|hardcore hip hop|gangster rap|g-?funk|west coast rap/, 'Hip-Hop', 'Classic & Boom bap'],
  [/conscious|jazz rap|alternative hip hop|abstract hip hop|experimental hip hop|underground hip hop/, 'Hip-Hop', 'Alternative rap'],
  [/pop rap/, 'Hip-Hop', 'Pop rap'],
  [/hip ?-?hop|\brap\b|rapper|\bmc\b/, 'Hip-Hop', 'Rap'],
  // R&B & Soul
  [/alternative r&b|indie r&b|alt r&b|dark r&b/, 'R&B & Soul', 'Alternative R&B'],
  [/neo[ -]?soul/, 'R&B & Soul', 'Neo-soul'],
  [/funk|disco|boogie/, 'R&B & Soul', 'Funk & Disco'],
  [/soul|motown|doo-wop/, 'R&B & Soul', 'Soul'],
  [/r&b|rnb|rhythm and blues|urban contemporary|new jack swing/, 'R&B & Soul', 'R&B'],
  // Electronic
  [/drum and bass|drum & bass|\bdnb\b|jungle|liquid funk/, 'Electronic', 'Drum & bass'],
  [/dubstep|riddim|brostep|bass music|future bass|wave\b/, 'Electronic', 'Bass & Dubstep'],
  [/uk garage|2-step|speed garage/, 'Electronic', 'UK Garage'],
  [/house/, 'Electronic', 'House'],
  [/techno/, 'Electronic', 'Techno'],
  [/trance/, 'Electronic', 'Trance'],
  [/hyperpop|digicore|glitchcore/, 'Electronic', 'Hyperpop'],
  [/synthwave|retrowave|vaporwave|outrun/, 'Electronic', 'Synthwave'],
  [/edm|big room|electro|dance$|\bdance\b(?! pop)|hardstyle|eurodance/, 'Electronic', 'EDM & Dance'],
  [/electronic|electronica|idm|breakbeat/, 'Electronic', 'Electronic'],
  // Metal
  [/metalcore|deathcore|djent/, 'Metal', 'Metalcore'],
  [/nu metal|rap metal/, 'Metal', 'Nu metal'],
  [/black metal|death metal|doom|sludge|grindcore/, 'Metal', 'Extreme metal'],
  [/metal/, 'Metal', 'Metal'],
  // Rock (before indie, so "alternative rock" is rock)
  [/pop punk|pop-punk/, 'Rock', 'Pop punk'],
  [/emo|post-hardcore|screamo/, 'Rock', 'Emo'],
  [/punk|hardcore/, 'Rock', 'Punk'],
  [/grunge/, 'Rock', 'Grunge'],
  [/classic rock|album rock|hard rock|blues rock|psychedelic rock|southern rock|glam rock|arena rock|yacht rock|soft rock/, 'Rock', 'Classic rock'],
  [/alternative rock|modern rock|post-grunge/, 'Rock', 'Alternative rock'],
  // Indie & Alternative
  [/shoegaze|dream pop|slowcore|noise pop/, 'Indie & Alternative', 'Shoegaze & Dream pop'],
  [/bedroom pop|alt z|lo-fi indie/, 'Indie & Alternative', 'Bedroom pop'],
  [/indie rock|garage rock|post-punk|math rock|art rock|surf rock|psych/, 'Indie & Alternative', 'Indie rock'],
  [/indie pop|art pop|chamber pop|indietronica/, 'Indie & Alternative', 'Indie pop'],
  [/indie|alternative/, 'Indie & Alternative', 'Indie'],
  [/rock/, 'Rock', 'Rock'],
  // the rest
  [/country|americana|bluegrass|red dirt|honky|outlaw/, 'Country', 'Country'],
  [/folk|singer-songwriter|acoustic|songwriter/, 'Folk & Acoustic', 'Folk & Singer-songwriter'],
  [/jazz|bebop|swing|big band/, 'Jazz & Blues', 'Jazz'],
  [/blues/, 'Jazz & Blues', 'Blues'],
  [/soundtrack|score|video game|movie|broadway|show tunes|musical|disney/, 'Soundtracks', 'Soundtracks'],
  [/classical|orchestra|baroque|romantic era|opera|neoclassical|piano|string quartet|choral/, 'Classical', 'Classical'],
  [/gospel|christian|worship|ccm|praise/, 'Gospel & Christian', 'Gospel & Christian'],
  [/dance pop|electropop|synth-?pop|europop/, 'Pop', 'Dance & Synth-pop'],
  [/teen pop|boy band|girl group|bubblegum/, 'Pop', 'Teen pop'],
  [/pop/, 'Pop', 'Pop'],
];

export const GENRE_ORDER = ['Hip-Hop', 'Pop', 'R&B & Soul', 'Indie & Alternative', 'Rock', 'Electronic', 'Latin', 'K-Pop & J-Pop',
  'Afro & Caribbean', 'Country', 'Metal', 'Chill & Lo-fi', 'Folk & Acoustic', 'Jazz & Blues', 'Soundtracks', 'Classical', 'Gospel & Christian'];

// broad catch-all sub-genres: a specific one ("Trap") wins over these ("Rap") when both apply
const BROAD = new Set(['Rap', 'R&B', 'Soul', 'Electronic', 'EDM & Dance', 'Metal', 'Rock', 'Indie', 'Pop', 'Latin pop', 'Jazz']);

/** A list of raw genre/tag names → { genre, sub } (the clearest match), or null. */
export function classify(tags) {
  const votes = new Map(), subs = new Map();
  tags.forEach((raw, i) => {
    const t = String(raw).toLowerCase();
    const rule = RULES.find(([re]) => re.test(t));
    if (!rule) return;
    const w = 1 / (i + 1);   // earlier genres describe the artist best
    votes.set(rule[1], (votes.get(rule[1]) || 0) + w);
    const k = rule[1] + '|' + rule[2];
    subs.set(k, (subs.get(k) || 0) + w * (BROAD.has(rule[2]) ? 0.3 : 1));
  });
  if (!votes.size) return null;
  const genre = [...votes].sort((a, b) => b[1] - a[1])[0][0];
  const sub = [...subs].filter(([k]) => k.startsWith(genre + '|')).sort((a, b) => b[1] - a[1])[0][0].split('|')[1];
  return { genre, sub };
}

const MONTH = 30 * 864e5;
const mem = new Map();   // artist id -> { genre, sub } | null

async function lookupTags(artist) {
  // 1) Spotify's own genres for the artist (one small request, remembered)
  let tags = [];
  try { tags = (await api(`/artists/${artist.id}`, { priority: 'low' }))?.genres || []; }
  catch (e) { if (e.rateLimited) throw e; }
  if (tags.length) return { tags, src: 'spotify' };
  // 2) MusicBrainz community tags (doesn't touch Spotify at all)
  try {
    const r = await mbFetch(`https://musicbrainz.org/ws/2/artist/?${new URLSearchParams({ query: `artist:"${artist.name.replace(/"/g, '')}"`, limit: 3, fmt: 'json' })}`);
    const a = (r.artists || []).find(x => norm(x.name) === norm(artist.name) && (x.score ?? 100) >= 80);
    const t = (a?.tags || []).sort((p, q) => (q.count || 0) - (p.count || 0)).map(x => x.name);
    if (t.length) return { tags: t, src: 'musicbrainz' };
  } catch {}
  return { tags: [], src: 'none' };
}

/** Genre for one artist: from this device if known, otherwise looked up (and remembered). */
export async function artistGenre(artist) {
  if (mem.has(artist.id)) return mem.get(artist.id);
  const saved = await kv.get('gen:' + artist.id).catch(() => null);
  if (saved && Date.now() - saved.at < (saved.tags.length ? MONTH : 7 * 864e5)) {
    const g = classify(saved.tags); mem.set(artist.id, g); return g;
  }
  const { tags, src } = await lookupTags(artist);
  kv.set('gen:' + artist.id, { at: Date.now(), tags, src }).catch(() => {});
  const g = classify(tags); mem.set(artist.id, g);
  return g;
}

/** Only what's already known on this device (instant, no requests). */
export async function knownGenre(id) {
  if (mem.has(id)) return mem.get(id);
  const saved = await kv.get('gen:' + id).catch(() => null);
  if (!saved) return undefined;
  const g = classify(saved.tags); mem.set(id, g); return g;
}

/**
 * Works out genres for a list of artists in the background, gently: known ones instantly, the rest one
 * at a time, pausing whenever Spotify asks Lumen to slow down.
 * onUpdate(results, done, total): results is a list of [artistId, { genre, sub } | null] found since last time.
 * Returns a function that stops it.
 */
export function classifyArtists(artists, onUpdate) {
  let stopped = false;
  (async () => {
    const todo = [], batch = [];
    let done = 0;
    for (const a of artists) { const g = await knownGenre(a.id); if (g !== undefined) { batch.push([a.id, g]); done++; } else todo.push(a); }
    if (stopped) return;
    onUpdate(batch.splice(0), done, artists.length);
    for (let i = 0; i < todo.length; i++) {
      const a = todo[i];
      if (stopped) return;
      while (coolingDown() && !stopped) await new Promise(r => setTimeout(r, coolingDown() + 1000));
      try { batch.push([a.id, await artistGenre(a)]); }
      catch (e) { if (e.rateLimited) { todo.push(a); continue; } batch.push([a.id, null]); }
      done++;
      if (stopped) return;
      if (batch.length >= 5 || done === artists.length) onUpdate(batch.splice(0), done, artists.length);
    }
    if (!stopped) onUpdate(batch.splice(0), artists.length, artists.length);
  })();
  return () => { stopped = true; };
}
