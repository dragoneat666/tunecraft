// Copies a Tunecraft playlist into other people's Plex accounts.
//
// The main account's playlist is the real one: it's what Tunecraft scans,
// builds and reads manual additions from. Everyone who should also get it
// gets their own copy with exactly the same songs, written with their own
// server token (see plexUsers.js). Copies are refreshed every time the
// playlist is built, or straight away from the playlist's "Who gets it" tab.
//
// Who gets it: playlists.share_mode is 'all' (everyone the server is shared
// with who can see the music library, including people added later) or
// 'selected' (only the people in playlist_share_users). Someone who is
// unchecked has their copy deleted on the next update.
const { db } = require('../db');
const plex = require('./plex');
const plexUsers = require('./plexUsers');

// One update per playlist at a time, so a rebuild and an "Update now" click
// can't both create a copy for the same person.
const running = new Set();

function getMode(playlist) {
  return playlist.share_mode === 'selected' ? 'selected' : 'all';
}

function getSelectedIds(playlistId) {
  return new Set(
    db.prepare('SELECT plex_user_id FROM playlist_share_users WHERE playlist_id = ?')
      .all(playlistId).map(r => String(r.plex_user_id))
  );
}

function wantedUserIds(playlist, users) {
  if (getMode(playlist) === 'all') return new Set(users.filter(u => u.hasMusic).map(u => u.id));
  const selected = getSelectedIds(playlist.id);
  return new Set(users.filter(u => selected.has(u.id)).map(u => u.id));
}

const upsertCopy = () => db.prepare(`
  INSERT INTO playlist_user_copies
    (playlist_id, plex_user_id, user_title, plex_playlist_key, plex_playlist_id, track_count, synced_at, error)
  VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, NULL)
  ON CONFLICT(playlist_id, plex_user_id) DO UPDATE SET
    user_title = excluded.user_title,
    plex_playlist_key = excluded.plex_playlist_key,
    plex_playlist_id = excluded.plex_playlist_id,
    track_count = excluded.track_count,
    synced_at = excluded.synced_at,
    error = NULL
`);

const recordError = () => db.prepare(`
  INSERT INTO playlist_user_copies (playlist_id, plex_user_id, user_title, error)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(playlist_id, plex_user_id) DO UPDATE SET
    user_title = excluded.user_title,
    error = excluded.error
`);

// Bring every copy of one playlist in line with who should have it and what
// the main playlist currently holds. Never throws for one person's failure:
// those are recorded on that person's row and returned in `failed`.
async function syncCopies(playlistId, { fresh = false } = {}) {
  if (running.has(playlistId)) {
    throw new Error('This playlist is already being sent to other users. Try again in a minute.');
  }
  running.add(playlistId);
  try {
    const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(playlistId);
    if (!playlist) throw new Error('Playlist not found');

    const ratingKeys = db.prepare(
      'SELECT plex_rating_key FROM playlist_tracks WHERE playlist_id = ? ORDER BY id'
    ).all(playlistId).map(r => r.plex_rating_key);

    const users = await plexUsers.getUsersWithTokens({ fresh });
    const byId = new Map(users.map(u => [u.id, u]));
    const wanted = wantedUserIds(playlist, users);
    const copies = db.prepare('SELECT * FROM playlist_user_copies WHERE playlist_id = ?').all(playlistId);
    const copyByUser = new Map(copies.map(c => [String(c.plex_user_id), c]));
    const summary = { created: 0, updated: 0, removed: 0, failed: [], skipped: [] };

    // People who shouldn't have it anymore: delete their copy.
    for (const copy of copies) {
      const userId = String(copy.plex_user_id);
      if (wanted.has(userId)) continue;
      const user = byId.get(userId);
      try {
        if (user?.token && copy.plex_playlist_key) {
          await plex.deletePlaylist(copy.plex_playlist_key, user.token);
          console.log(`[Sharing] Removed "${playlist.name}" from ${user.title}'s account`);
        }
      } catch (err) {
        if (err.status !== 404) {
          recordError().run(playlistId, userId, user?.title || copy.user_title, `Couldn't remove it: ${err.message}`);
          summary.failed.push({ user: user?.title || copy.user_title, error: `Couldn't remove it: ${err.message}` });
          continue;
        }
      }
      db.prepare('DELETE FROM playlist_user_copies WHERE id = ?').run(copy.id);
      summary.removed++;
    }

    if (!ratingKeys.length) {
      summary.note = 'The playlist has no songs yet, so nothing was sent.';
      return summary;
    }

    for (const userId of wanted) {
      const user = byId.get(userId);
      if (!user.hasMusic || !user.token) {
        const why = !user.hasMusic ? "can't see the music library" : 'Plex gave no access key for this person';
        recordError().run(playlistId, userId, user.title, why);
        summary.skipped.push({ user: user.title, error: why });
        continue;
      }
      const existing = copyByUser.get(userId);
      try {
        let key = existing?.plex_playlist_key || null;
        let ratingKey = existing?.plex_playlist_id || null;
        let action = null;
        if (key) {
          try {
            await plex.updatePlaylistItems(key, ratingKeys, user.token);
            action = 'updated';
          } catch (err) {
            if (err.status !== 404) throw err;
            key = null; // they deleted it; make a new one below
          }
        }
        if (!key) {
          // Reuse a playlist with this exact name that's already in their
          // account (e.g. a copy left from before this playlist was removed
          // and re-added in Tunecraft) rather than giving them a duplicate.
          const theirs = (await plex.getAllPlaylists(user.token))
            .find(p => p.title === playlist.name && !p.smart);
          if (theirs) {
            await plex.updatePlaylistItems(theirs.key, ratingKeys, user.token);
            key = theirs.key;
            ratingKey = theirs.ratingKey;
            action = 'updated';
          } else {
            const created = await plex.createPlaylist(playlist.name, ratingKeys, user.token);
            if (!created?.key) throw new Error('Plex did not return the new playlist');
            key = created.key;
            ratingKey = created.ratingKey;
            action = 'created';
          }
        }
        upsertCopy().run(playlistId, userId, user.title, key, ratingKey == null ? null : String(ratingKey), ratingKeys.length);
        summary[action]++;
      } catch (err) {
        console.warn(`[Sharing] Couldn't send "${playlist.name}" to ${user.title}: ${err.message}`);
        recordError().run(playlistId, userId, user.title, err.message);
        summary.failed.push({ user: user.title, error: err.message });
      }
    }

    console.log(`[Sharing] "${playlist.name}": ${summary.updated} updated, ${summary.created} new, ${summary.removed} removed, ${summary.failed.length} failed, ${summary.skipped.length} skipped`);
    return summary;
  } finally {
    running.delete(playlistId);
  }
}

// Delete every copy of a playlist (used when the playlist itself is deleted
// from Plex through Tunecraft).
async function deleteAllCopies(playlistId) {
  const playlist = db.prepare('SELECT name FROM playlists WHERE id = ?').get(playlistId);
  const copies = db.prepare('SELECT * FROM playlist_user_copies WHERE playlist_id = ?').all(playlistId);
  if (!copies.length) return { removed: 0, failed: [] };
  const users = await plexUsers.getUsersWithTokens();
  const byId = new Map(users.map(u => [u.id, u]));
  const result = { removed: 0, failed: [] };
  for (const copy of copies) {
    const user = byId.get(String(copy.plex_user_id));
    try {
      if (user?.token && copy.plex_playlist_key) await plex.deletePlaylist(copy.plex_playlist_key, user.token);
      result.removed++;
    } catch (err) {
      if (err.status === 404) result.removed++;
      else result.failed.push({ user: user?.title || copy.user_title, error: err.message });
    }
  }
  db.prepare('DELETE FROM playlist_user_copies WHERE playlist_id = ?').run(playlistId);
  console.log(`[Sharing] Deleted ${result.removed} copy/copies of "${playlist?.name}" from other users' accounts${result.failed.length ? `, ${result.failed.length} failed` : ''}`);
  return result;
}

// What the "Who gets it" tab shows: everyone the server is shared with,
// whether they're picked, and the state of their copy.
async function getSharing(playlistId, opts) {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(playlistId);
  if (!playlist) return null;
  const users = await plexUsers.getUsers(opts);
  const mode = getMode(playlist);
  const selected = getSelectedIds(playlistId);
  const copies = db.prepare('SELECT * FROM playlist_user_copies WHERE playlist_id = ?').all(playlistId);
  const copyByUser = new Map(copies.map(c => [String(c.plex_user_id), c]));
  const userIds = new Set(users.map(u => u.id));
  const copyState = c => c && {
    hasCopy: !!c.plex_playlist_key,
    syncedAt: c.synced_at,
    trackCount: c.track_count,
    error: c.error,
  };
  return {
    mode,
    users: users.map(u => ({
      ...u,
      selected: mode === 'all' ? u.hasMusic : selected.has(u.id),
      copy: copyState(copyByUser.get(u.id)) || null,
    })),
    // Copies held by people the server is no longer shared with. They can't
    // be reached anymore; the next update forgets them.
    formerUsers: copies.filter(c => !userIds.has(String(c.plex_user_id))).map(c => c.user_title),
  };
}

function saveSharing(playlistId, mode, userIds = []) {
  const m = mode === 'selected' ? 'selected' : 'all';
  const save = db.transaction(() => {
    db.prepare('UPDATE playlists SET share_mode = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(m, playlistId);
    db.prepare('DELETE FROM playlist_share_users WHERE playlist_id = ?').run(playlistId);
    if (m === 'selected') {
      const insert = db.prepare('INSERT OR IGNORE INTO playlist_share_users (playlist_id, plex_user_id) VALUES (?, ?)');
      for (const id of userIds) insert.run(playlistId, String(id));
    }
  });
  save();
}

module.exports = { syncCopies, deleteAllCopies, getSharing, saveSharing };
