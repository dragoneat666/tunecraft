const listenbrainz = require('./listenbrainz');
const deezer = require('./deezer');

// An artist's best songs, picked from the tracks you actually own in Plex.
//
// Main source: Plex's own popularity number on each track ("ratingCount").
// Plex's metadata agent fills it in, and in practice it ranks an artist's
// songs almost exactly the way Last.fm used to -- but it's already sitting
// in your library, so it costs no API calls and nobody can paywall it.
//
// Fallbacks, only when Plex doesn't have enough popularity numbers for an
// artist (small or brand-new artists, freshly added albums):
//   1. ListenBrainz top recordings (real listen counts).
//   2. Deezer top tracks.
// If nothing has any data, every song by the artist goes into the pool and
// gets sampled at random -- same as before.

// Normalize a track title for matching: trim, lowercase, collapse
// whitespace, and drop common parenthetical/bracketed tags that don't
// change what the song actually is ("(Remastered 2019)", "[Live]",
// "(feat. Someone)", "(Radio Edit)", etc.) -- so ListenBrainz's or Deezer's
// "Come Original" still lines up with a Plex track titled "Come Original
// (Album Version)", and two copies of the same song count as one.
function normalizeTrackTitle(title) {
  return (title || '')
    .trim()
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[\(\[][^)\]]*\)?[\)\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function toTrackShape(plexTrack, artistName, popularity, popularitySource) {
  return {
    ratingKey: plexTrack.ratingKey,
    title: plexTrack.title,
    artist: artistName,
    album: plexTrack.parentTitle,
    duration: plexTrack.duration,
    popularity: popularity || 0,
    popularitySource: popularity ? popularitySource : null,
  };
}

// One copy per song: when you own several versions (album + compilation,
// studio + live), keep the one Plex rates most popular.
function onePerSong(plexTracks) {
  const best = new Map();
  for (const t of plexTracks) {
    const key = normalizeTrackTitle(t.title);
    if (!key) continue;
    const prev = best.get(key);
    if (!prev || (t.ratingCount || 0) > (prev.ratingCount || 0)) best.set(key, t);
  }
  return [...best.values()];
}

// Line an external top-songs list up against the songs you own.
// externalTracks: [{ name, popularity }] best first.
function matchExternal(externalTracks, songs, artistName, source) {
  const byTitle = new Map(songs.map(t => [normalizeTrackTitle(t.title), t]));
  const used = new Set();
  const matched = [];
  for (const ext of externalTracks) {
    const song = byTitle.get(normalizeTrackTitle(ext.name));
    if (song && !used.has(song.ratingKey)) {
      used.add(song.ratingKey);
      matched.push(toTrackShape(song, artistName, ext.popularity, source));
    }
  }
  return matched;
}

async function rankFromListenBrainz(artistName, songs) {
  // MusicBrainz asks for ~1 request/second.
  await listenbrainz.sleep(listenbrainz.MB_RATE_LIMIT_MS);
  const resolved = await listenbrainz.resolveMusicBrainzId(artistName);
  if (!resolved) return [];
  const recordings = await listenbrainz.getTopRecordingsForArtist(resolved.mbid, 100);
  if (!recordings?.length) return [];
  return matchExternal(
    recordings.map(r => ({ name: r.name, popularity: r.listenCount })),
    songs, artistName, 'listenbrainz'
  );
}

async function rankFromDeezer(artistName, songs) {
  const result = await deezer.getTopTracks(artistName, 100);
  if (!result?.tracks?.length) return [];
  return matchExternal(
    result.tracks.map(t => ({ name: t.name, popularity: t.rank })),
    songs, artistName, 'deezer'
  );
}

// Fill a too-short pool with songs that have no popularity data (picked at
// random), so artists with a small or brand-new catalog still get variety.
function fillPool(pool, songs, limit, artistName) {
  if (pool.length >= limit) return pool;
  const inPool = new Set(pool.map(t => String(t.ratingKey)));
  const rest = shuffle(songs.filter(t => !inPool.has(String(t.ratingKey))));
  return pool.concat(rest.slice(0, limit - pool.length).map(t => toTrackShape(t, artistName, 0, null)));
}

// Returns { tracks, source } where tracks is the pool to sample from (best
// songs first, up to `limit`) and source says where the ranking came from:
// 'plex' | 'listenbrainz' | 'deezer' | null (no data anywhere).
// plexTracks: this artist's tracks from plex.searchTracksByArtist().
async function getTopTracks(artistName, plexTracks, limit = 30) {
  if (!plexTracks?.length) return { tracks: [], source: null };
  const songs = onePerSong(plexTracks);
  const ranked = songs
    .filter(t => t.ratingCount > 0)
    .sort((a, b) => b.ratingCount - a.ratingCount)
    .map(t => toTrackShape(t, artistName, t.ratingCount, 'plex'));

  // Plex is good enough when it ranks at least half of the songs we need.
  const needed = Math.min(limit, songs.length);
  if (ranked.length >= Math.ceil(needed / 2)) {
    return { tracks: fillPool(ranked.slice(0, limit), songs, limit, artistName), source: 'plex' };
  }

  // Not enough Plex data -- see if ListenBrainz, then Deezer, knows more.
  for (const [source, rank] of [['listenbrainz', rankFromListenBrainz], ['deezer', rankFromDeezer]]) {
    let external = [];
    try {
      external = await rank(artistName, songs);
    } catch (err) {
      console.warn(`[Songs] ${source} lookup failed for "${artistName}":`, err.message);
    }
    if (external.length > ranked.length) {
      console.log(`[Songs] "${artistName}": Plex ranks ${ranked.length} of ${songs.length} song(s), using ${source} instead (${external.length} matched)`);
      return { tracks: fillPool(external.slice(0, limit), songs, limit, artistName), source };
    }
  }

  if (ranked.length) {
    return { tracks: fillPool(ranked.slice(0, limit), songs, limit, artistName), source: 'plex' };
  }
  console.log(`[Songs] "${artistName}": no popularity data anywhere, sampling from all ${songs.length} song(s)`);
  return { tracks: songs.map(t => toTrackShape(t, artistName, 0, null)), source: null };
}

module.exports = { getTopTracks, normalizeTrackTitle };
