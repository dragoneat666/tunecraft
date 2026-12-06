const express = require('express');
const router = express.Router();
const { db, getSetting } = require('../db');
const { buildPlaylist, scanForNewRadioPlaylists, generatePlaylistName } = require('../services/playlistEngine');
const plex = require('../services/plex');
const lidarr = require('../services/lidarr');
const listenbrainz = require('../services/listenbrainz');
const deezer = require('../services/deezer');
const similarityRanking = require('../services/similarityRanking');
const songPopularity = require('../services/songPopularity');
const playlistSharing = require('../services/playlistSharing');
const collectionPlaylist = require('../services/collectionPlaylist');

// Fetch Lidarr's current artist list once and return a lowercase name set,
// so callers can flag recommendations that are already in Lidarr without
// making one Lidarr API call per recommendation. Lidarr being unreachable
// shouldn't break the page — just means nothing gets flagged.
async function getLidarrNameSet() {
  try {
    const artists = await lidarr.getAllArtists();
    return new Set(artists.map(a => a.artistName?.toLowerCase()).filter(Boolean));
  } catch (err) {
    console.warn('[Routes] Failed to check Lidarr library:', err.message);
    return new Set();
  }
}

// GET /api/playlists - list all managed playlists
router.get('/', (req, res) => {
  const playlists = db.prepare(`
    SELECT p.*,
      COUNT(DISTINCT ps.id) as seed_count,
      COUNT(DISTINCT pt.id) as track_count,
      COUNT(DISTINCT r.id) as recommendation_count
    FROM playlists p
    LEFT JOIN playlist_seeds ps ON ps.playlist_id = p.id
    LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
    LEFT JOIN recommendations r ON r.playlist_id = p.id AND r.status = 'pending'
    GROUP BY p.id
    ORDER BY p.name
  `).all();
  res.json(playlists);
});

// GET /api/playlists/:id - get playlist details with seeds and recommendations
router.get('/:id', async (req, res) => {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id);
  if (!playlist) return res.status(404).json({ error: 'Playlist not found' });

  const seeds = db.prepare(
    'SELECT * FROM playlist_seeds WHERE playlist_id = ? ORDER BY weight DESC, artist_name'
  ).all(req.params.id);

  const recommendations = db.prepare(`
    SELECT * FROM recommendations
    WHERE playlist_id = ? AND status = 'pending'
    ORDER BY similarity_score DESC
  `).all(req.params.id);

  // Flag which recommendations are already in Lidarr so the UI can hide
  // the "+ Lidarr" button for them instead of offering to re-add.
  const lidarrNames = await getLidarrNameSet();
  const recommendationsWithLidarrStatus = recommendations.map(r => ({
    ...r,
    in_lidarr: lidarrNames.has(r.artist_name.toLowerCase()),
  }));

  const tracks = db.prepare(`
    SELECT * FROM playlist_tracks WHERE playlist_id = ? ORDER BY added_at DESC
  `).all(req.params.id);

  // Why each artist currently contributing tracks is in the playlist (seed
  // vs. auto-included similar artist, plus its combined-score breakdown for
  // the latter) — rewritten every build, see playlistEngine.buildPlaylist.
  const artistStats = db.prepare(
    'SELECT * FROM playlist_artist_stats WHERE playlist_id = ?'
  ).all(req.params.id);

  // Artists banned from this playlist — the Artists tab uses this to grey
  // out/label an artist that's been banned but hasn't dropped out of the
  // playlist yet (ban takes effect on the next rebuild, not immediately).
  const bannedArtists = db.prepare(
    'SELECT artist_name FROM playlist_banned_artists WHERE playlist_id = ? ORDER BY artist_name'
  ).all(req.params.id).map(r => r.artist_name);

  res.json({ ...playlist, seeds, recommendations: recommendationsWithLidarrStatus, tracks, artistStats, bannedArtists });
});

function clampInt(value, min, max) {
  const n = parseInt(value, 10);
  if (Number.isNaN(n)) return null;
  return Math.min(max, Math.max(min, n));
}

// Create a playlist built from Plex collections (see
// services/collectionPlaylist.js). Body: { name, collections: [{ key, title,
// libraryTitle, libraryType }], track_count?, songs_per_album?,
// song_cutoff_pct?, ignore_popularity? }. The playlist is kept even if the
// first build finds no songs, so its page can show what didn't match.
async function createCollectionPlaylist(req, res) {
  const { name, collections, track_count, songs_per_album, song_cutoff_pct, ignore_popularity, refresh_schedule } = req.body;
  const cleanName = String(name || '').trim();
  if (!cleanName) return res.status(400).json({ error: 'Give the playlist a name' });
  if (!Array.isArray(collections) || !collections.length || collections.some(c => !c?.key)) {
    return res.status(400).json({ error: 'Pick at least one collection' });
  }
  const sameName = db.prepare('SELECT name FROM playlists WHERE LOWER(name) = LOWER(?)').get(cleanName);
  if (sameName) {
    return res.status(409).json({ error: `Tunecraft already has a playlist named "${sameName.name}". Delete that one first, or pick another name.` });
  }
  const trackCount = clampInt(track_count, 10, 500) ?? parseInt(getSetting('default_track_count') || '100', 10);
  const songsPerAlbum = clampInt(songs_per_album, 1, 100) ?? collectionPlaylist.DEFAULT_SONGS_PER_ALBUM;
  const cutoff = clampInt(song_cutoff_pct, 0, 100) ?? collectionPlaylist.DEFAULT_CUTOFF_PCT;
  const schedule = refresh_schedule || getSetting('default_refresh_schedule') || 'weekly';

  const info = db.prepare(`
    INSERT INTO playlists (name, seed_type, track_count, track_pool_size, refresh_schedule, songs_per_album, song_cutoff_pct, ignore_popularity)
    VALUES (?, 'collection', ?, ?, ?, ?, ?, ?)
  `).run(cleanName, trackCount, songsPerAlbum, schedule, songsPerAlbum, cutoff, ignore_popularity ? 1 : 0);
  const playlistId = Number(info.lastInsertRowid);
  collectionPlaylist.setCollections(playlistId, collections);

  try {
    const result = await buildPlaylist(playlistId);
    res.status(201).json({ id: playlistId, name: cleanName, ...result });
  } catch (err) {
    console.warn(`[Routes] New collection playlist "${cleanName}" didn't build yet: ${err.message}`);
    res.status(201).json({ id: playlistId, name: cleanName, buildError: err.message });
  }
}

// POST /api/playlists - create a new playlist
router.post('/', async (req, res) => {
  try {
    const {
      seeds, // array of { artist_name, weight? }
      genre,
      seed_type = 'artist',
      // track_count/track_pool_size/refresh_schedule used to default to
      // hardcoded literals (100/30/'weekly') right here, completely
      // ignoring whatever the settings.default_* values were -- the exact
      // same bug seed_percentage had before it got fixed. Left un-
      // destructured with no default now, so "the caller didn't specify
      // one" is distinguishable from "the caller explicitly wants 30",
      // and the system default gets read below only when that's the case.
      track_count,
      track_pool_size,
      refresh_schedule,
      seed_percentage, // optional per-playlist override; falls back to the system default below
    } = req.body;

    if (seed_type === 'collection') {
      return createCollectionPlaylist(req, res);
    }

    if (!seeds?.length && !genre) {
      return res.status(400).json({ error: 'Must provide seeds or genre' });
    }

    // Percent of track_count reserved for seed-artist tracks (the rest goes
    // to similar artists found in Plex). Snapshotting the system default at
    // creation time -- rather than reading it live on every build -- is
    // what makes a later change to the system default only affect playlists
    // created/recreated afterward, per how this setting is meant to work.
    let seedPercentage = seed_percentage != null
      ? parseInt(seed_percentage, 10)
      : parseInt(getSetting('default_seed_percentage') || '20', 10);
    if (Number.isNaN(seedPercentage) || seedPercentage < 0 || seedPercentage > 100) {
      return res.status(400).json({ error: 'seed_percentage must be a number between 0 and 100' });
    }

    // Same snapshot-the-system-default-at-creation-time treatment as
    // seed_percentage above, for the other three settings that were
    // silently not honoring their settings.default_* counterpart.
    const effectiveTrackCount = track_count != null
      ? parseInt(track_count, 10)
      : parseInt(getSetting('default_track_count') || '100', 10);
    const effectiveTrackPoolSize = track_pool_size != null
      ? parseInt(track_pool_size, 10)
      : parseInt(getSetting('default_track_pool_size') || '30', 10);
    const effectiveRefreshSchedule = refresh_schedule || getSetting('default_refresh_schedule') || 'weekly';

    // Generate name
    const name = generatePlaylistName(seeds || [], genre);

    // Check for duplicate name
    const existing = db.prepare('SELECT id FROM playlists WHERE name = ?').get(name);
    if (existing) return res.status(409).json({ error: 'Playlist with this name already exists' });

    // Insert playlist
    const info = db.prepare(`
      INSERT INTO playlists (name, seed_type, genre, track_count, track_pool_size, refresh_schedule, seed_percentage)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(name, seed_type, genre || null, effectiveTrackCount, effectiveTrackPoolSize, effectiveRefreshSchedule, seedPercentage);

    const playlistId = info.lastInsertRowid;

    // Insert seeds
    const insertSeed = db.prepare(`
      INSERT OR IGNORE INTO playlist_seeds (playlist_id, artist_name, weight)
      VALUES (?, ?, ?)
    `);
    for (const seed of (seeds || [])) {
      insertSeed.run(playlistId, seed.artist_name, seed.weight ?? 5);
    }

    // Build immediately
    const result = await buildPlaylist(playlistId);

    res.status(201).json({
      id: playlistId,
      name,
      ...result,
    });
  } catch (err) {
    console.error('[Routes] Create playlist error:', err);
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/playlists/:id - update playlist settings
router.put('/:id', (req, res) => {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id);
  if (!playlist) return res.status(404).json({ error: 'Playlist not found' });

  const { track_count, track_pool_size, refresh_schedule, seed_percentage, songs_per_album, song_cutoff_pct, ignore_popularity } = req.body;

  if (seed_percentage != null && (seed_percentage < 0 || seed_percentage > 100)) {
    return res.status(400).json({ error: 'seed_percentage must be between 0 and 100' });
  }

  const songsPerAlbum = songs_per_album == null ? null : clampInt(songs_per_album, 1, 100);
  const cutoff = song_cutoff_pct == null ? null : clampInt(song_cutoff_pct, 0, 100);
  const ignore = ignore_popularity == null ? null : (ignore_popularity ? 1 : 0);

  db.prepare(`
    UPDATE playlists SET
      track_count = COALESCE(?, track_count),
      track_pool_size = COALESCE(?, track_pool_size),
      refresh_schedule = COALESCE(?, refresh_schedule),
      seed_percentage = COALESCE(?, seed_percentage),
      songs_per_album = COALESCE(?, songs_per_album),
      song_cutoff_pct = COALESCE(?, song_cutoff_pct),
      ignore_popularity = COALESCE(?, ignore_popularity),
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(track_count, track_pool_size, refresh_schedule, seed_percentage, songsPerAlbum, cutoff, ignore, req.params.id);
  collectionPlaylist.invalidate(req.params.id);

  res.json(db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id));
});

// DELETE /api/playlists/:id - remove playlist (optionally from Plex too)
router.delete('/:id', async (req, res) => {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id);
  if (!playlist) return res.status(404).json({ error: 'Playlist not found' });

  const { deleteFromPlex = false } = req.query;

  // This is the only route in the whole app that can delete a playlist out
  // of Plex entirely. Logging exactly what was requested, for which
  // playlist, and from where — before anything actually happens — is what
  // would let a future "why did this playlist disappear" question get
  // answered from Tunecraft's own logs instead of needing to go digging
  // through Plex's server logs after the fact.
  console.log(`[Routes] DELETE /api/playlists/${req.params.id} ("${playlist.name}", plex_playlist_key=${playlist.plex_playlist_key || 'none'}) — deleteFromPlex=${deleteFromPlex} — from ${req.ip}`);

  if (deleteFromPlex === 'true' && playlist.plex_playlist_key) {
    try {
      await plex.deletePlaylist(playlist.plex_playlist_key);
    } catch (err) {
      console.warn('[Routes] Failed to delete from Plex:', err.message);
    }
  }
  // Deleting from Plex also deletes everyone else's copy. Kept in Plex means
  // their copies stay too (they just stop being updated).
  if (deleteFromPlex === 'true') {
    try {
      await playlistSharing.deleteAllCopies(playlist.id);
    } catch (err) {
      console.warn("[Routes] Failed to delete other users' copies:", err.message);
    }
  }

  db.prepare('DELETE FROM playlists WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// POST /api/playlists/:id/rebuild - trigger immediate rebuild
router.post('/:id/rebuild', async (req, res) => {
  try {
    const result = await buildPlaylist(parseInt(req.params.id));
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/playlists/:id/similar/listenbrainz - on-demand ListenBrainz
// similar-artist lookup for this playlist's current seeds, for the
// ListenBrainz sub-tab under Recommendations. Comparison only: nothing here
// is written to recommendations/seeds, and nothing touches Plex or Lidarr.
// Only runs when the frontend's Refresh button is clicked -- never
// automatically, and never as part of buildPlaylist.
router.get('/:id/similar/listenbrainz', async (req, res) => {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id);
  if (!playlist) return res.status(404).json({ error: 'Playlist not found' });

  const seeds = db.prepare(
    'SELECT * FROM playlist_seeds WHERE playlist_id = ? ORDER BY weight DESC, artist_name'
  ).all(req.params.id);
  if (!seeds.length) {
    return res.json({ results: [], warnings: ['This playlist has no seed artists yet.'] });
  }

  // name.toLowerCase() -> { name, score, viaSeed }. Merged across every
  // seed and deduped by name, keeping the highest score seen for a given
  // artist rather than listing the same artist once per seed that surfaced it.
  const merged = new Map();
  const warnings = [];

  for (let i = 0; i < seeds.length; i++) {
    const seed = seeds[i];
    // Space out MusicBrainz lookups to respect their ~1 req/sec ask —
    // no delay before the first one, then one between each subsequent seed.
    if (i > 0) await listenbrainz.sleep(listenbrainz.MB_RATE_LIMIT_MS);

    const outcome = await listenbrainz.getSimilarArtists(seed.artist_name);
    if (!outcome) {
      warnings.push(`Couldn't resolve "${seed.artist_name}" on MusicBrainz — skipped.`);
      continue;
    }
    if (outcome.algorithmFailed) {
      warnings.push(`ListenBrainz had no similar-artist data for "${outcome.name}".`);
      continue;
    }
    for (const r of outcome.results) {
      const key = r.name.toLowerCase();
      const existing = merged.get(key);
      if (!existing || r.score > existing.score) {
        merged.set(key, { name: r.name, score: r.score, viaSeed: seed.artist_name });
      }
    }
  }

  const results = [...merged.values()].sort((a, b) => b.score - a.score);
  res.json({ results, warnings });
});

// GET /api/playlists/:id/similar/combined - on-demand run of the same
// combined scoring buildPlaylist uses (Plex + ListenBrainz + "sounds like"
// + MusicBrainz genre, see similarityRanking.js) for this playlist's current
// seeds. Read-only: nothing here is written to recommendations/seeds, and
// nothing touches Plex playlists or Lidarr. Can take a minute or two on a
// multi-seed playlist since it makes many MusicBrainz calls, paced to
// respect their rate limit.
router.get('/:id/similar/combined', async (req, res) => {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id);
  if (!playlist) return res.status(404).json({ error: 'Playlist not found' });

  const seeds = db.prepare(
    'SELECT * FROM playlist_seeds WHERE playlist_id = ? ORDER BY weight DESC, artist_name'
  ).all(req.params.id);
  if (!seeds.length) {
    return res.json({ candidates: [], seedGenres: [], warnings: ['This playlist has no seed artists yet.'] });
  }

  try {
    const result = await similarityRanking.computeCombinedSimilarity(seeds);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Song Test tab (comparison-only) -------------------------------------
// The three routes below back the "Song Test" tab's per-source sub-tabs:
// what each source says are the best songs for this playlist's SEED
// artists only (not the auto-included similar artists). The Plex sub-tab
// shows exactly the pool buildPlaylist() samples from; ListenBrainz and
// Deezer are its fallbacks, shown raw for comparison. Nothing here writes
// to the database, changes Plex, or touches Lidarr. Each is only run when
// the frontend's Load/Refresh button is clicked -- never automatically.

// Shared shape for all three: fetch the playlist's seeds once, bail out
// with a friendly empty result if there are none yet.
function getSeedsOrNull(req, res) {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id);
  if (!playlist) {
    res.status(404).json({ error: 'Playlist not found' });
    return null;
  }
  const seeds = db.prepare(
    'SELECT * FROM playlist_seeds WHERE playlist_id = ? ORDER BY weight DESC, artist_name'
  ).all(req.params.id);
  return { playlist, seeds };
}

// GET /api/playlists/:id/songs/plex - the song pool buildPlaylist() actually
// samples from for each seed artist: the songs you own, ranked by Plex's own
// popularity number (or by ListenBrainz/Deezer when Plex has too little
// data -- each track says which).
router.get('/:id/songs/plex', async (req, res) => {
  const found = getSeedsOrNull(req, res);
  if (!found) return;
  const { playlist, seeds } = found;
  if (!seeds.length) {
    return res.json({ artists: [], warnings: ['This playlist has no seed artists yet.'] });
  }

  const limit = playlist.track_pool_size || 30;
  const artists = [];
  const warnings = [];
  for (const seed of seeds) {
    const plexTracks = await plex.searchTracksByArtist(seed.artist_name);
    if (!plexTracks.length) {
      warnings.push(`"${seed.artist_name}" isn't in your Plex library.`);
      artists.push({ name: seed.artist_name, tracks: [] });
      continue;
    }
    const { tracks, source } = await songPopularity.getTopTracks(seed.artist_name, plexTracks, limit);
    if (source !== 'plex') {
      warnings.push(source
        ? `Plex had too little popularity data for "${seed.artist_name}" — ranked by ${source === 'listenbrainz' ? 'ListenBrainz' : 'Deezer'} instead.`
        : `No popularity data anywhere for "${seed.artist_name}" — all songs are sampled at random.`);
    }
    artists.push({
      name: seed.artist_name,
      tracks: tracks.map(t => ({ name: t.title, popularity: t.popularity, popularitySource: t.popularitySource })),
    });
  }
  res.json({ artists, warnings });
});

// GET /api/playlists/:id/songs/listenbrainz - top tracks per seed artist
// from ListenBrainz's real aggregate listen counts (resolve -> mbid ->
// top-recordings-for-artist). Paced to respect MusicBrainz's ~1 req/sec ask
// during resolution, same as the similar/listenbrainz comparison route
// above -- can take a little while on a multi-seed playlist.
router.get('/:id/songs/listenbrainz', async (req, res) => {
  const found = getSeedsOrNull(req, res);
  if (!found) return;
  const { playlist, seeds } = found;
  if (!seeds.length) {
    return res.json({ artists: [], warnings: ['This playlist has no seed artists yet.'] });
  }

  const limit = playlist.track_pool_size || 30;
  const artists = [];
  const warnings = [];
  for (let i = 0; i < seeds.length; i++) {
    const seed = seeds[i];
    if (i > 0) await listenbrainz.sleep(listenbrainz.MB_RATE_LIMIT_MS);

    const resolved = await listenbrainz.resolveMusicBrainzId(seed.artist_name);
    if (!resolved) {
      warnings.push(`Couldn't resolve "${seed.artist_name}" on MusicBrainz — skipped.`);
      artists.push({ name: seed.artist_name, tracks: [] });
      continue;
    }
    const recordings = await listenbrainz.getTopRecordingsForArtist(resolved.mbid, limit);
    if (recordings === null) {
      warnings.push(`ListenBrainz top-recordings lookup failed for "${resolved.name}".`);
      artists.push({ name: resolved.name, tracks: [] });
      continue;
    }
    if (!recordings.length) warnings.push(`ListenBrainz had no listen-count data for "${resolved.name}".`);
    artists.push({
      name: resolved.name,
      tracks: recordings.map(r => ({ name: r.name, listenCount: r.listenCount, userCount: r.userCount })),
    });
  }
  res.json({ artists, warnings });
});

// GET /api/playlists/:id/songs/deezer - top tracks per seed artist from
// Deezer (resolve artist -> artist/{id}/top). Deezer's public API needs no
// key, so this doesn't need MusicBrainz-style pacing between seeds.
router.get('/:id/songs/deezer', async (req, res) => {
  const found = getSeedsOrNull(req, res);
  if (!found) return;
  const { playlist, seeds } = found;
  if (!seeds.length) {
    return res.json({ artists: [], warnings: ['This playlist has no seed artists yet.'] });
  }

  const limit = playlist.track_pool_size || 30;
  const artists = [];
  const warnings = [];
  for (const seed of seeds) {
    const result = await deezer.getTopTracks(seed.artist_name, limit);
    if (!result) {
      warnings.push(`Couldn't find "${seed.artist_name}" on Deezer — skipped.`);
      artists.push({ name: seed.artist_name, tracks: [] });
      continue;
    }
    if (result.lookupFailed) warnings.push(`Deezer top-tracks lookup failed for "${result.name}".`);
    else if (!result.tracks.length) warnings.push(`Deezer had no top-tracks data for "${result.name}".`);
    artists.push({
      name: result.name,
      tracks: result.tracks.map(t => ({ name: t.name, rank: t.rank })),
    });
  }
  res.json({ artists, warnings });
});

// POST /api/playlists/scan - scan Plex for new Radio: playlists
router.post('/scan', async (req, res) => {
  try {
    const results = await scanForNewRadioPlaylists();
    res.json({ ok: true, processed: results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/playlists/:id/seeds - list seeds
router.get('/:id/seeds', (req, res) => {
  const seeds = db.prepare(
    'SELECT * FROM playlist_seeds WHERE playlist_id = ? ORDER BY weight DESC, artist_name'
  ).all(req.params.id);
  res.json(seeds);
});

// POST /api/playlists/:id/seeds - add a seed artist
router.post('/:id/seeds', async (req, res) => {
  try {
    const { artist_name, weight = 5 } = req.body;
    if (!artist_name) return res.status(400).json({ error: 'artist_name required' });

    // Use the artist's name exactly as Plex has it when they're in the
    // library (fixes casing/punctuation typos); otherwise keep it as typed.
    const plexArtist = await plex.findArtist(artist_name).catch(() => null);
    const normalizedName = plexArtist?.title || artist_name;

    db.prepare(`
      INSERT OR IGNORE INTO playlist_seeds (playlist_id, artist_name, weight)
      VALUES (?, ?, ?)
    `).run(req.params.id, normalizedName, weight);

    // Update playlist name if needed
    const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id);
    const seeds = db.prepare('SELECT * FROM playlist_seeds WHERE playlist_id = ?').all(req.params.id);
    const newName = require('../services/playlistEngine').generatePlaylistName(seeds);
    if (newName !== playlist.name) {
      db.prepare('UPDATE playlists SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(newName, req.params.id);
    }

    res.status(201).json({ ok: true, artist_name: normalizedName });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/playlists/:id/seeds/:seedId - update weight
router.put('/:id/seeds/:seedId', (req, res) => {
  const { weight } = req.body;
  if (weight === undefined || weight < 0 || weight > 10) {
    return res.status(400).json({ error: 'weight must be 0-10' });
  }
  db.prepare('UPDATE playlist_seeds SET weight = ? WHERE id = ? AND playlist_id = ?')
    .run(weight, req.params.seedId, req.params.id);
  res.json({ ok: true });
});

// DELETE /api/playlists/:id/seeds/:seedId - remove a seed
router.delete('/:id/seeds/:seedId', (req, res) => {
  db.prepare('DELETE FROM playlist_seeds WHERE id = ? AND playlist_id = ?')
    .run(req.params.seedId, req.params.id);
  res.json({ ok: true });
});

// POST /api/playlists/:id/banned-artists - ban an artist from this playlist
// (Artists tab's ✕ button). Recorded immediately, but does NOT touch Plex or
// trigger a rebuild itself — buildPlaylist checks this table and excludes
// banned artists from auto-add/recommendations, so it only actually strips
// their tracks out of Plex the next time this playlist rebuilds (manual
// click or the weekly schedule), not from this click.
//
// If the banned artist is currently one of this playlist's seeds, it's also
// removed as a seed here (same as clicking ✕ on the Seeds tab) — otherwise
// it would stay a seed and keep contributing tracks despite being "banned."
// Any pending recommendation for this artist is deleted too, so it
// disappears from the Recommendations tab right away instead of lingering
// until the next rebuild cleans it up.
router.post('/:id/banned-artists', (req, res) => {
  const { artist_name } = req.body;
  if (!artist_name) return res.status(400).json({ error: 'artist_name required' });

  const playlist = db.prepare('SELECT id FROM playlists WHERE id = ?').get(req.params.id);
  if (!playlist) return res.status(404).json({ error: 'Playlist not found' });

  db.prepare(`
    INSERT INTO playlist_banned_artists (playlist_id, artist_name)
    VALUES (?, ?)
    ON CONFLICT(playlist_id, artist_name) DO NOTHING
  `).run(req.params.id, artist_name);

  const removedSeed = db.prepare(
    'DELETE FROM playlist_seeds WHERE playlist_id = ? AND LOWER(artist_name) = LOWER(?)'
  ).run(req.params.id, artist_name).changes > 0;

  db.prepare(
    'DELETE FROM recommendations WHERE playlist_id = ? AND LOWER(artist_name) = LOWER(?)'
  ).run(req.params.id, artist_name);

  res.status(201).json({ ok: true, removedSeed });
});

// GET /api/playlists/:id/sharing - everyone the Plex server is shared with,
// whether each person gets a copy of this playlist, and the state of their
// copy. ?fresh=1 re-reads the user list from plex.tv instead of the
// 5-minute cache.
router.get('/:id/sharing', async (req, res) => {
  try {
    const sharing = await playlistSharing.getSharing(req.params.id, { fresh: req.query.fresh === '1' });
    if (!sharing) return res.status(404).json({ error: 'Playlist not found' });
    res.json(sharing);
  } catch (err) {
    console.error('[Routes] Sharing lookup failed:', err.message);
    res.status(502).json({ error: `Couldn't get the user list from Plex: ${err.message}` });
  }
});

// PUT /api/playlists/:id/sharing - save who gets it. Body: { mode: 'all' }
// or { mode: 'selected', userIds: [...] }. Nothing changes in Plex until the
// next build or POST /sharing/sync.
router.put('/:id/sharing', async (req, res) => {
  const playlist = db.prepare('SELECT id FROM playlists WHERE id = ?').get(req.params.id);
  if (!playlist) return res.status(404).json({ error: 'Playlist not found' });
  const { mode, userIds } = req.body || {};
  if (mode !== 'all' && mode !== 'selected') return res.status(400).json({ error: "mode must be 'all' or 'selected'" });
  if (mode === 'selected' && !Array.isArray(userIds)) return res.status(400).json({ error: 'userIds must be a list' });
  playlistSharing.saveSharing(playlist.id, mode, userIds);
  try {
    res.json(await playlistSharing.getSharing(playlist.id));
  } catch (err) {
    res.json({ ok: true, warning: `Saved, but couldn't reload the user list: ${err.message}` });
  }
});

// POST /api/playlists/:id/sharing/sync - "Update now": send the current song
// list to everyone who should have it and delete it from anyone unchecked,
// without rebuilding the playlist.
router.post('/:id/sharing/sync', async (req, res) => {
  const playlist = db.prepare('SELECT id FROM playlists WHERE id = ?').get(req.params.id);
  if (!playlist) return res.status(404).json({ error: 'Playlist not found' });
  try {
    const summary = await playlistSharing.syncCopies(playlist.id, { fresh: true });
    const sharing = await playlistSharing.getSharing(playlist.id);
    res.json({ ok: true, summary, sharing });
  } catch (err) {
    console.error('[Routes] Sharing update failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/playlists/:id/banned-artists/:artistName - undo a ban. Not
// currently wired into the UI, but kept as a safety valve for reversing an
// accidental ban without needing direct DB access.
router.delete('/:id/banned-artists/:artistName', (req, res) => {
  db.prepare(
    'DELETE FROM playlist_banned_artists WHERE playlist_id = ? AND LOWER(artist_name) = LOWER(?)'
  ).run(req.params.id, req.params.artistName);
  res.json({ ok: true });
});

module.exports = router;
