// Collection playlists: a playlist built from one or more Plex collections
// instead of seed artists.
//
// - Movie and TV collections: each title is matched to soundtrack albums you
//   own (by title, year, record label vs. studio, and soundtrack genres).
//   Matches can be fixed by hand: link an album to a movie, or unlink a
//   wrong automatic match.
// - Music collections: their albums (or an artist's albums, or just the
//   collected tracks) are used as they are.
// - Anything can be blocked (left out), e.g. a cartoon special that a smart
//   collection picked up.
//
// Which songs are "in": for each album, up to songs_per_album songs, and only
// songs at least song_cutoff_pct % as popular (Plex's play counts) as the
// album's most popular song. Real songs get far more plays than background
// score, so this keeps score cues out. "ignore popularity" puts every song
// in. Any song can be set to Always or Never by hand. A song that's on
// several albums of the same movie counts once (the most popular copy).
//
// Every song that's in has the same chance. Each build picks track_count of
// them, preferring songs that weren't in the last build, so the playlist
// cycles through everything instead of repeating.
const { db } = require('../db');
const plex = require('./plex');
const playlistWriter = require('./playlistWriter');
const { normalizeTrackTitle } = require('./songPopularity');

const DEFAULT_SONGS_PER_ALBUM = 10;
const DEFAULT_CUTOFF_PCT = 20;
const CACHE_TTL_MS = 2 * 60 * 1000;

function settingsOf(playlist) {
  return {
    trackCount: playlist.track_count || 100,
    songsPerAlbum: playlist.songs_per_album ?? DEFAULT_SONGS_PER_ALBUM,
    cutoffPct: playlist.song_cutoff_pct ?? DEFAULT_CUTOFF_PCT,
    ignorePopularity: !!playlist.ignore_popularity,
  };
}

// --- Title matching ---

const ROMAN = { ii: '2', iii: '3', iv: '4' };
function normTitle(s) {
  return (s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019`']/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ').filter(Boolean).map(w => ROMAN[w] || w)
    .join(' ');
}
const coreTitle = s => normTitle(s).replace(/^the /, '');

// Words that describe a soundtrack release rather than name the film.
// Stage cast recordings are deliberately not in here: a Broadway album is a
// different show from the movie, so it isn't matched automatically.
const RELEASE_WORDS = /\b(soundtrack|motion picture|original score|songs from|music from|music inspired|edition|deluxe|version|expanded|anniversary|remaster(ed)?|legacy collection|ost)\b/i;

// The film's name inside an album title, e.g.
// "Frozen II: Original Motion Picture Soundtrack" -> "frozen 2",
// "Walt Disney Records The Legacy Collection: The Lion King" -> "lion king",
// "Star Wars: The Last Jedi: Original ..." -> "star wars the last jedi".
function albumCore(title) {
  let t = (title || '').replace(/[(\[][^)\]]*[)\]]/g, m => (RELEASE_WORDS.test(m) ? ' ' : m));
  t = t.replace(/^\s*(walt disney records(\s+presents)?|walt disney'?s|disney'?s)\s*[:\-\u2013]?\s*/i, '');
  t = t.replace(/^\s*(the legacy collection|songs from|music from)\s*[:\-\u2013]?\s*/i, '');
  const parts = t.split(/\s*:\s*|\s+[-\u2013\u2014]\s+/).filter(p => p.trim());
  // Drop the parts that only describe the release, wherever they are
  // ("The Legacy Collection: X", "X: Original Soundtrack").
  const named = parts.filter(p => !RELEASE_WORDS.test(p));
  return coreTitle((named.length ? named : parts).join(' '));
}

// Albums never matched automatically (they can still be linked by hand):
// karaoke/sing-along/instrumental versions, separate score albums, lullabies.
const NOT_AUTO = /\b(sing-?along|karaoke|instrumentals?|score|lullab(y|ies)|piano|music box|read-?along|storyteller)\b/i;

const RE_RELEASE = /\b(legacy collection|anniversary|remaster(ed)?)\b/i;

const SOUNDTRACK_GENRE =/soundtrack|stage|screen|film|children|musical|show tunes|score/i;
const STUDIO_STOP = new Set(['records', 'record', 'pictures', 'picture', 'studios', 'studio', 'animation', 'entertainment',
  'music', 'films', 'film', 'the', 'inc', 'llc', 'ltd', 'company', 'productions', 'production', 'group', 'media',
  'home', 'video', 'presents', 'and', 'feature', 'corporation', 'international', 'distribution']);
// Studios whose soundtracks come out on a parent company's label.
const STUDIO_ALIASES = { pixar: 'disney', lucasfilm: 'disney', marvel: 'disney' };
function studioTokens(s) {
  const out = new Set();
  for (const w of normTitle(s).split(' ')) {
    if (w.length < 3 || STUDIO_STOP.has(w)) continue;
    out.add(w);
    if (STUDIO_ALIASES[w]) out.add(STUDIO_ALIASES[w]);
  }
  return out;
}
function labelMatchesStudio(label, studio) {
  if (!label || !studio) return false;
  const b = studioTokens(studio);
  for (const w of studioTokens(label)) if (b.has(w)) return true;
  return false;
}

// Is this album plausibly the soundtrack of this movie (titles already match)?
function albumFitsMovie(album, movie) {
  const labelMatch = labelMatchesStudio(album.studio, movie.studio);
  const looksLikeSoundtrack = labelMatch
    || album.genres.some(g => SOUNDTRACK_GENRE.test(g))
    || /soundtrack|motion picture|original score|music from|songs from/i.test(album.title);
  if (!looksLikeSoundtrack) return false;
  const yearDiff = album.year && movie.year ? Math.abs(album.year - movie.year) : 99;
  return yearDiff <= 2 || labelMatch;
}

// --- Reading the collections ---

async function mapLimit(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

function albumSummary(a, matchedBy) {
  return { ratingKey: a.ratingKey, title: a.title, artist: a.artist, year: a.year, matchedBy };
}

async function resolve(playlist, { fresh = false } = {}) {
  const warnings = [];
  const collections = db.prepare(
    'SELECT * FROM playlist_collections WHERE playlist_id = ? ORDER BY title'
  ).all(playlist.id).map(c => ({
    key: c.collection_key, title: c.title, libraryTitle: c.library_title, libraryType: c.library_type, itemCount: null,
  }));
  const albums = await plex.getAllAlbums({ fresh });
  const albumByKey = new Map(albums.map(a => [a.ratingKey, a]));

  const items = new Map();
  for (const c of collections) {
    let children;
    try {
      children = await plex.getCollectionItems(c.key);
    } catch (err) {
      warnings.push(`Couldn't read the collection "${c.title}" (${err.message}). It may have been deleted in Plex.`);
      continue;
    }
    c.itemCount = children.length;
    for (const ch of children) {
      if (ch.type === 'track') {
        // A music collection of songs: keep just those songs, grouped by album.
        const key = String(ch.parentRatingKey);
        let it = items.get(key);
        if (!it) {
          it = { key, kind: 'album', title: ch.parentTitle, artist: ch.grandparentTitle, year: ch.parentYear || null, collections: new Set(), onlyTracks: new Set() };
          items.set(key, it);
        }
        if (it.onlyTracks) it.onlyTracks.add(String(ch.ratingKey));
        it.collections.add(c.title);
        continue;
      }
      if (!['movie', 'show', 'album', 'artist'].includes(ch.type)) continue;
      const key = String(ch.ratingKey);
      let it = items.get(key);
      if (!it) {
        it = {
          key, kind: ch.type, title: ch.title, year: ch.year || null, studio: ch.studio || null,
          artist: ch.type === 'album' ? ch.parentTitle : null, collections: new Set(), onlyTracks: null,
        };
        items.set(key, it);
      } else {
        it.onlyTracks = null; // the whole album is in a collection too
      }
      it.collections.add(c.title);
    }
  }

  // Automatic soundtrack matches. When several titles share a name (an
  // animated original and its live-action remake), each album goes to the
  // one whose year is closest.
  const byCore = new Map();
  for (const a of albums) {
    if (NOT_AUTO.test(a.title)) continue;
    const k = albumCore(a.title);
    if (!k) continue;
    if (!byCore.has(k)) byCore.set(k, []);
    byCore.get(k).push(a);
  }
  const movies = [...items.values()].filter(i => i.kind === 'movie' || i.kind === 'show');
  const moviesByCore = new Map();
  for (const m of movies) {
    m.autoAlbums = [];
    const k = coreTitle(m.title);
    if (!moviesByCore.has(k)) moviesByCore.set(k, []);
    moviesByCore.get(k).push(m);
  }
  for (const [k, group] of moviesByCore) {
    for (const album of byCore.get(k) || []) {
      const fits = group.filter(m => albumFitsMovie(album, m));
      if (!fits.length) continue;
      const dist = m => (album.year && m.year ? Math.abs(album.year - m.year) : 999);
      if (RE_RELEASE.test(album.title)) {
        // A reissue ("The Legacy Collection: ...", "30th Anniversary
        // Edition") is the original film's music, whatever year it came out.
        fits.sort((x, y) => (x.year || 9999) - (y.year || 9999));
      } else {
        fits.sort((x, y) => dist(x) - dist(y) || (x.year || 0) - (y.year || 0));
      }
      fits[0].autoAlbums.push(album);
    }
  }

  const links = db.prepare('SELECT * FROM playlist_album_links WHERE playlist_id = ?').all(playlist.id);
  const blocked = new Set(db.prepare('SELECT item_key FROM playlist_item_blocks WHERE playlist_id = ?')
    .all(playlist.id).map(r => String(r.item_key)));

  const out = [];
  for (const it of items.values()) {
    const isMovie = it.kind === 'movie' || it.kind === 'show';
    let albumList = [];
    let hiddenMatches = [];
    if (isMovie) {
      const mine = links.filter(l => String(l.item_key) === it.key);
      const unlinked = new Set(mine.filter(l => l.action === 'unlink').map(l => String(l.album_key)));
      albumList = it.autoAlbums.filter(a => !unlinked.has(a.ratingKey)).map(a => albumSummary(a, 'auto'));
      hiddenMatches = it.autoAlbums.filter(a => unlinked.has(a.ratingKey)).map(a => albumSummary(a, 'auto'));
      for (const l of mine.filter(x => x.action === 'link')) {
        const a = albumByKey.get(String(l.album_key));
        if (!a) {
          warnings.push(`"${l.album_title || 'An album'}" linked to "${it.title}" is no longer in Plex.`);
          continue;
        }
        if (!albumList.some(x => x.ratingKey === a.ratingKey)) albumList.push(albumSummary(a, 'manual'));
      }
    } else if (it.kind === 'album') {
      const a = albumByKey.get(it.key);
      albumList = [albumSummary(a || { ratingKey: it.key, title: it.title, artist: it.artist, year: it.year }, 'collection')];
    } else if (it.kind === 'artist') {
      albumList = albums.filter(a => a.artistKey === it.key).map(a => albumSummary(a, 'collection'));
    }
    out.push({
      key: it.key,
      kind: it.kind,
      isMovie,
      title: it.title,
      year: it.year,
      artist: it.artist,
      collections: [...it.collections],
      onlyTracks: it.onlyTracks,
      blocked: blocked.has(it.key),
      albums: albumList,
      hiddenMatches,
    });
  }
  out.sort((a, b) => a.title.localeCompare(b.title) || (a.year || 0) - (b.year || 0));
  return { collections, items: out, warnings };
}

// --- Which songs are in ---

async function buildPool(playlist, resolved, { fresh = false } = {}) {
  const settings = settingsOf(playlist);
  const warnings = [];
  const overrides = new Map(db.prepare('SELECT track_key, mode FROM playlist_song_overrides WHERE playlist_id = ?')
    .all(playlist.id).map(r => [String(r.track_key), r.mode]));
  const active = resolved.items.filter(i => !i.blocked && i.albums.length);

  const albumKeys = [...new Set(active.flatMap(i => i.albums.map(a => a.ratingKey)))];
  const tracksByAlbum = new Map();
  await mapLimit(albumKeys, 6, async (key) => {
    try {
      tracksByAlbum.set(key, await plex.getAlbumTracks(key, { fresh }));
    } catch (err) {
      tracksByAlbum.set(key, []);
      warnings.push(`Couldn't read the songs of an album (${err.message}).`);
    }
  });

  const songs = [];
  for (const item of active) {
    const entries = [];
    for (const album of item.albums) {
      let tracks = tracksByAlbum.get(album.ratingKey) || [];
      if (item.onlyTracks) tracks = tracks.filter(t => item.onlyTracks.has(String(t.ratingKey)));
      for (const t of tracks) entries.push({ t, album });
    }
    // One copy per song within a movie (or collection item): the most popular.
    const best = new Map();
    for (const e of entries) {
      const k = normalizeTrackTitle(e.t.title) || String(e.t.ratingKey);
      const prev = best.get(k);
      if (!prev || (e.t.ratingCount || 0) > (prev.t.ratingCount || 0)) best.set(k, e);
    }
    const kept = new Set([...best.values()].map(e => String(e.t.ratingKey)));

    for (const album of item.albums) {
      const albumEntries = entries.filter(e => e.album.ratingKey === album.ratingKey);
      const keptHere = albumEntries.filter(e => kept.has(String(e.t.ratingKey)));
      const hasData = keptHere.some(e => (e.t.ratingCount || 0) > 0);
      const ranked = hasData
        ? [...keptHere].sort((a, b) => (b.t.ratingCount || 0) - (a.t.ratingCount || 0))
        : [...keptHere].sort((a, b) => (a.t.index || 0) - (b.t.index || 0));
      const top = hasData ? (ranked[0].t.ratingCount || 0) : 0;
      const rankOf = new Map(ranked.map((e, i) => [String(e.t.ratingKey), i + 1]));

      for (const e of albumEntries) {
        const key = String(e.t.ratingKey);
        const pop = e.t.ratingCount || 0;
        const rank = rankOf.get(key) || null;
        const override = overrides.get(key) || null;
        let isIn;
        let reason;
        if (override === 'never') { isIn = false; reason = 'never'; }
        else if (override === 'always') { isIn = true; reason = 'always'; }
        else if (!kept.has(key)) { isIn = false; reason = 'duplicate'; }
        else if (settings.ignorePopularity) { isIn = true; reason = 'all'; }
        else if (!hasData) { isIn = rank <= settings.songsPerAlbum; reason = isIn ? 'no_data' : 'past_limit'; }
        else if (rank > settings.songsPerAlbum) { isIn = false; reason = 'past_limit'; }
        else if (pop < top * settings.cutoffPct / 100) { isIn = false; reason = 'below_cutoff'; }
        else { isIn = true; reason = 'top'; }
        const keptCopy = best.get(normalizeTrackTitle(e.t.title));
        songs.push({
          ratingKey: key,
          title: e.t.title,
          artist: e.t.originalTitle || e.t.grandparentTitle,
          album: album.title,
          albumKey: album.ratingKey,
          itemKey: item.key,
          duration: e.t.duration,
          index: e.t.index || null,
          popularity: pop,
          rank,
          sharePct: top ? Math.round((100 * pop) / top) : null,
          in: isIn,
          reason,
          override,
          keptOn: reason === 'duplicate' && keptCopy ? keptCopy.album.title : null,
        });
      }
    }
  }
  const inKeys = new Set(songs.filter(s => s.in).map(s => s.ratingKey));
  return {
    songs,
    inCount: inKeys.size,
    chance: inKeys.size ? Math.min(1, settings.trackCount / inKeys.size) : 0,
    warnings,
  };
}

// --- Cache (page views and edits recompute often) ---

const cache = new Map();
function invalidate(playlistId) {
  cache.delete(Number(playlistId));
}

async function compute(playlistId, { fresh = false } = {}) {
  const id = Number(playlistId);
  const hit = cache.get(id);
  if (!fresh && hit && Date.now() < hit.expiresAt) return hit.value;
  const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(id);
  if (!playlist) throw Object.assign(new Error('Playlist not found'), { status: 404 });
  const resolved = await resolve(playlist, { fresh });
  const pool = await buildPool(playlist, resolved, { fresh });
  const value = { playlist, settings: settingsOf(playlist), resolved, pool };
  cache.set(id, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}

// What the collection tab shows.
async function getView(playlistId, opts) {
  const { settings, resolved, pool } = await compute(playlistId, opts);
  const counts = new Map(); // `${itemKey}|${albumKey}` -> { songs, in }
  for (const s of pool.songs) {
    const k = `${s.itemKey}|${s.albumKey}`;
    const c = counts.get(k) || { songs: 0, in: 0 };
    c.songs++;
    if (s.in) c.in++;
    counts.set(k, c);
  }
  const items = resolved.items.map(({ onlyTracks, ...it }) => ({
    ...it,
    songsOnly: !!onlyTracks,
    albums: it.albums.map(a => {
      const c = counts.get(`${it.key}|${a.ratingKey}`) || { songs: 0, in: 0 };
      return { ...a, songCount: c.songs, inCount: c.in };
    }),
  }));
  return {
    settings,
    collections: resolved.collections,
    items,
    totals: {
      inCount: pool.inCount,
      trackCount: settings.trackCount,
      chance: pool.chance,
      matched: items.filter(i => !i.blocked && i.albums.length).length,
      albums: new Set(items.filter(i => !i.blocked).flatMap(i => i.albums.map(a => a.ratingKey))).size,
      noSoundtrack: items.filter(i => !i.blocked && i.isMovie && !i.albums.length).length,
      blocked: items.filter(i => i.blocked).length,
    },
    warnings: [...resolved.warnings, ...pool.warnings],
  };
}

// The songs of one album, as matched to one movie/item.
async function getAlbumSongs(playlistId, itemKey, albumKey) {
  const { settings, pool } = await compute(playlistId);
  const songs = pool.songs
    .filter(s => s.itemKey === String(itemKey) && s.albumKey === String(albumKey))
    .sort((a, b) => (a.rank || 9999) - (b.rank || 9999) || (a.index || 0) - (b.index || 0));
  return { settings, chance: pool.chance, inCount: pool.inCount, songs };
}

// --- Build ---

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function build(playlistId) {
  const { playlist, settings, resolved, pool } = await compute(playlistId, { fresh: true });
  console.log(`[Collection] Building "${playlist.name}" from ${resolved.collections.length} collection(s)`);
  for (const w of [...resolved.warnings, ...pool.warnings]) console.warn(`[Collection] ${w}`);

  const inSongs = new Map();
  for (const s of pool.songs) if (s.in && !inSongs.has(s.ratingKey)) inSongs.set(s.ratingKey, s);
  if (!inSongs.size) {
    throw new Error(`No songs are in "${playlist.name}" yet: no soundtrack albums matched, or every song is set to Never.`);
  }

  // Prefer songs that weren't in the last build, so it cycles.
  const last = new Set(db.prepare('SELECT plex_rating_key FROM playlist_tracks WHERE playlist_id = ?')
    .all(playlist.id).map(r => String(r.plex_rating_key)));
  const all = [...inSongs.values()];
  const freshSongs = shuffle(all.filter(s => !last.has(s.ratingKey)));
  const repeats = shuffle(all.filter(s => last.has(s.ratingKey)));
  const picked = freshSongs.slice(0, settings.trackCount);
  if (picked.length < settings.trackCount) picked.push(...repeats.slice(0, settings.trackCount - picked.length));

  const tracks = shuffle(picked).map(s => ({
    ratingKey: s.ratingKey,
    title: s.title,
    artist: s.artist,
    album: s.album,
    duration: s.duration,
    popularity: s.popularity,
    popularitySource: s.popularity ? 'plex' : null,
  }));
  await playlistWriter.writePlaylist(playlist, tracks);
  invalidate(playlist.id);

  console.log(`[Collection] "${playlist.name}" built: ${tracks.length} of ${inSongs.size} song(s) that are in`);
  return {
    trackCount: tracks.length,
    songsIn: inSongs.size,
    warnings: [...resolved.warnings, ...pool.warnings],
  };
}

// --- Edits ---

function setCollections(playlistId, collections) {
  const save = db.transaction(() => {
    db.prepare('DELETE FROM playlist_collections WHERE playlist_id = ?').run(playlistId);
    const insert = db.prepare(`
      INSERT OR IGNORE INTO playlist_collections (playlist_id, collection_key, title, library_title, library_type)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const c of collections) {
      insert.run(playlistId, String(c.key), c.title || null, c.libraryTitle || null, c.libraryType || null);
    }
  });
  save();
  invalidate(playlistId);
}

function setBlocked(playlistId, itemKey, title, isBlocked) {
  if (isBlocked) {
    db.prepare('INSERT OR IGNORE INTO playlist_item_blocks (playlist_id, item_key, title) VALUES (?, ?, ?)')
      .run(playlistId, String(itemKey), title || null);
  } else {
    db.prepare('DELETE FROM playlist_item_blocks WHERE playlist_id = ? AND item_key = ?').run(playlistId, String(itemKey));
  }
  invalidate(playlistId);
}

// action: 'link' (add this album to the movie), 'unlink' (remove it), or
// 'reset' (undo an unlink, bringing an automatic match back).
function setLink(playlistId, { itemKey, albumKey, action, itemTitle, albumTitle }) {
  const key = [playlistId, String(itemKey), String(albumKey)];
  const existing = db.prepare('SELECT action FROM playlist_album_links WHERE playlist_id = ? AND item_key = ? AND album_key = ?').get(...key);
  if (action === 'reset' || (action === 'unlink' && existing?.action === 'link')) {
    // Unlinking a hand-made link just removes it.
    db.prepare('DELETE FROM playlist_album_links WHERE playlist_id = ? AND item_key = ? AND album_key = ?').run(...key);
  } else {
    db.prepare(`
      INSERT INTO playlist_album_links (playlist_id, item_key, album_key, action, item_title, album_title)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(playlist_id, item_key, album_key) DO UPDATE SET action = excluded.action
    `).run(...key, action, itemTitle || null, albumTitle || null);
  }
  invalidate(playlistId);
}

function setSongOverride(playlistId, trackKey, mode, trackTitle, albumTitle) {
  if (mode === 'auto') {
    db.prepare('DELETE FROM playlist_song_overrides WHERE playlist_id = ? AND track_key = ?').run(playlistId, String(trackKey));
  } else {
    db.prepare(`
      INSERT INTO playlist_song_overrides (playlist_id, track_key, mode, track_title, album_title)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(playlist_id, track_key) DO UPDATE SET mode = excluded.mode
    `).run(playlistId, String(trackKey), mode, trackTitle || null, albumTitle || null);
  }
  invalidate(playlistId);
}

// Albums whose title or artist contains the search text, for linking by hand.
async function searchAlbums(q) {
  const needle = normTitle(q);
  if (needle.length < 2) return [];
  const albums = await plex.getAllAlbums();
  const starts = [];
  const contains = [];
  for (const a of albums) {
    const t = normTitle(a.title);
    if (t.startsWith(needle)) starts.push(a);
    else if (t.includes(needle) || normTitle(a.artist).includes(needle)) contains.push(a);
  }
  return [...starts, ...contains].slice(0, 20).map(a => albumSummary(a));
}

module.exports = {
  DEFAULT_SONGS_PER_ALBUM,
  DEFAULT_CUTOFF_PCT,
  build,
  getView,
  getAlbumSongs,
  setCollections,
  setBlocked,
  setLink,
  setSongOverride,
  searchAlbums,
  invalidate,
  // exported for tests
  albumCore,
  coreTitle,
};
