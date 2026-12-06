// Writes a finished song list to the main account's Plex playlist and
// records it in the database. Shared by artist radio (playlistEngine.js)
// and collection playlists (collectionPlaylist.js). Copies for other users
// are handled separately by playlistSharing.js after this.
const { db } = require('../db');
const plex = require('./plex');

// Look up a Plex playlist by exact title before falling back to creating
// a brand new one. This is the guard against duplicate playlists: if the
// DB's stored key is missing or stale (e.g. the user made the playlist
// manually, or an earlier bug created it and it got cleaned up), we
// reuse whatever playlist already exists in Plex with this name rather
// than spawning another one every rebuild.
async function findOrCreatePlaylistByName(name, ratingKeys) {
  const existing = await plex.findPlaylistByTitle(name);
  if (existing) {
    console.log(`[Engine] Found existing Plex playlist "${name}" (key ${existing.key}), updating it`);
    await plex.updatePlaylistItems(existing.key, ratingKeys);
    return { key: existing.key, ratingKey: existing.ratingKey };
  }
  console.log(`[Engine] No existing Plex playlist named "${name}" found, creating a new one`);
  return plex.createPlaylist(name, ratingKeys);
}

// tracks: [{ ratingKey, title, artist, album, duration, popularity, popularitySource }]
// in the order they should appear.
async function writePlaylist(playlist, tracks) {
  const ratingKeys = tracks.map(t => t.ratingKey);

  // Create or update playlist in Plex.
  // Before ever creating a new playlist, try to find one that already
  // exists in Plex with this exact name — either via the stored key, or
  // (if that key is missing/stale) by looking it up by title. This is
  // what keeps Tunecraft from spawning a duplicate "Radio: X" playlist
  // every time the stored key goes bad; it always prefers updating the
  // playlist you already created in Plex over making a new one.
  let plexPlaylist;
  if (playlist.plex_playlist_key) {
    try {
      await plex.updatePlaylistItems(playlist.plex_playlist_key, ratingKeys);
      plexPlaylist = { key: playlist.plex_playlist_key, ratingKey: playlist.plex_playlist_id };
    } catch (err) {
      // The full error (not just its message) matters here: this is the
      // exact moment a stored key going stale forces Tunecraft to fall
      // back to a by-title lookup — which is also the exact mechanism that
      // could land on the wrong playlist if more than one shares the same
      // title. Knowing WHY the stored key failed (404? something else?)
      // is what would tell us whether Plex is the one invalidating these
      // keys, versus some other cause.
      console.warn(`[Engine] Stored Plex key for "${playlist.name}" didn't work (${err.message}), looking it up by name instead...`);
      console.warn(err.stack);
      plexPlaylist = await findOrCreatePlaylistByName(playlist.name, ratingKeys);
    }
  } else {
    plexPlaylist = await findOrCreatePlaylistByName(playlist.name, ratingKeys);
  }

  // If the Plex playlist object this build ended up writing to isn't the
  // same one the DB had on file, that's exactly the kind of silent
  // identity change that can lead to stale/duplicate content getting
  // picked up later (see reconcileManualAdditions) — surface it loudly
  // rather than letting the key just quietly update underneath everything.
  if (plexPlaylist?.key && playlist.plex_playlist_key && plexPlaylist.key !== playlist.plex_playlist_key) {
    console.warn(`[Engine] Plex playlist key for "${playlist.name}" CHANGED: ${playlist.plex_playlist_key} -> ${plexPlaylist.key}. The old Plex playlist object is now orphaned (if it still exists).`);
  }

  // Update DB with Plex playlist info
  db.prepare(`
    UPDATE playlists SET
      plex_playlist_id = ?,
      plex_playlist_key = ?,
      last_refreshed_at = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    plexPlaylist?.ratingKey || playlist.plex_playlist_id,
    plexPlaylist?.key || playlist.plex_playlist_key,
    playlist.id
  );

  // Store track history
  db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(playlist.id);
  const insertTrack = db.prepare(`
    INSERT INTO playlist_tracks
      (playlist_id, plex_rating_key, track_title, artist_name, album_name, duration_ms, popularity, popularity_source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const t of tracks) {
    insertTrack.run(
      playlist.id, t.ratingKey, t.title, t.artist,
      t.album, t.duration, t.popularity || 0, t.popularitySource || null
    );
  }

  return plexPlaylist;
}

module.exports = { writePlaylist };
