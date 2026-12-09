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
//
// Someone who deletes their copy in Plex isn't sent it again: they're
// recorded in playlist_share_removals (and taken off the picked list), so
// they show as unchecked on the Who gets it tab, with the date they deleted
// it, until they're checked again. That holds with "everyone" too: people
// added later still get it, just not the ones who deleted it. It's noticed
// when an update finds their copy gone, or by the 15-minute scan
// (playlistEngine compares everyone's playlists with the copies on record).
//
// A "Radio:" playlist someone makes in their own profile (see
// playlistEngine.scanForNewRadioPlaylists) has an owner: the playlist they
// made becomes their copy, and it starts out shared with just them. If they
// delete it, see ownerDeletedTheirCopy.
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

function isOwner(playlist, userId) {
  return playlist.owner_plex_user_id != null && String(playlist.owner_plex_user_id) === String(userId);
}

function getRemovals(playlistId) {
  return new Map(
    db.prepare('SELECT plex_user_id, removed_at FROM playlist_share_removals WHERE playlist_id = ?')
      .all(playlistId).map(r => [String(r.plex_user_id), r.removed_at])
  );
}

function wantedUserIds(playlist, users) {
  const removed = getRemovals(playlist.id);
  if (getMode(playlist) === 'all') return new Set(users.filter(u => u.hasMusic && !removed.has(u.id)).map(u => u.id));
  const selected = getSelectedIds(playlist.id);
  return new Set(users.filter(u => selected.has(u.id) && !removed.has(u.id)).map(u => u.id));
}

// This person deleted their copy in Plex: remember it, take them off the
// picked list, and forget the copy.
function recordRemoval(playlist, userId, userTitle) {
  db.transaction(() => {
    db.prepare(`
      INSERT INTO playlist_share_removals (playlist_id, plex_user_id, user_title) VALUES (?, ?, ?)
      ON CONFLICT(playlist_id, plex_user_id) DO UPDATE SET user_title = excluded.user_title, removed_at = CURRENT_TIMESTAMP
    `).run(playlist.id, String(userId), userTitle || null);
    db.prepare('DELETE FROM playlist_share_users WHERE playlist_id = ? AND plex_user_id = ?').run(playlist.id, String(userId));
    db.prepare('DELETE FROM playlist_user_copies WHERE playlist_id = ? AND plex_user_id = ?').run(playlist.id, String(userId));
  })();
  console.log(`[Sharing] ${userTitle || `User ${userId}`} deleted "${playlist.name}" in Plex. They won't be sent it again unless they're checked on its Who gets it tab.`);
}

function isSyncing(playlistId) {
  return running.has(Number(playlistId));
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
  playlistId = Number(playlistId);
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
            // They deleted it: don't give it back.
            if (isOwner(playlist, userId)) {
              // The person who made it: the next scan tidies up
              // (ownerDeletedTheirCopy), which can delete the playlist.
              recordError().run(playlistId, userId, user.title, 'They deleted it in Plex');
            } else {
              recordRemoval(playlist, userId, user.title);
            }
            summary.skipped.push({ user: user.title, error: 'They deleted it in Plex' });
            continue;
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
  const removed = getRemovals(playlistId);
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
      selected: !removed.has(u.id) && (mode === 'all' ? u.hasMusic : selected.has(u.id)),
      // When they deleted their copy in Plex, if they did (and haven't been
      // checked again since).
      removedAt: removed.get(u.id) || null,
      copy: copyState(copyByUser.get(u.id)) || null,
    })),
    // Copies held by people the server is no longer shared with. They can't
    // be reached anymore; the next update forgets them.
    formerUsers: copies.filter(c => !userIds.has(String(c.plex_user_id))).map(c => c.user_title),
  };
}

// userIds: the people checked. With 'selected' they're the list; with 'all'
// (optional) they only matter for people who had deleted their copy:
// anyone checked again is sent it again.
function saveSharing(playlistId, mode, userIds = []) {
  const m = mode === 'selected' ? 'selected' : 'all';
  const ids = (Array.isArray(userIds) ? userIds : []).map(String);
  const save = db.transaction(() => {
    db.prepare('UPDATE playlists SET share_mode = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(m, playlistId);
    db.prepare('DELETE FROM playlist_share_users WHERE playlist_id = ?').run(playlistId);
    if (m === 'selected') {
      const insert = db.prepare('INSERT OR IGNORE INTO playlist_share_users (playlist_id, plex_user_id) VALUES (?, ?)');
      for (const id of ids) insert.run(playlistId, id);
    }
    const unremove = db.prepare('DELETE FROM playlist_share_removals WHERE playlist_id = ? AND plex_user_id = ?');
    for (const id of ids) unremove.run(playlistId, id);
  });
  save();
}

// The copy held by the person who made this playlist in their own profile,
// and whether it's still there: { state: 'ok', key, token, title, items } |
// { state: 'gone' } (they deleted it) | { state: 'unknown' } (no owner, no
// copy recorded, or Plex couldn't be asked right now).
async function getOwnerCopy(playlist) {
  if (playlist.owner_plex_user_id == null) return { state: 'unknown' };
  const copy = db.prepare(
    'SELECT * FROM playlist_user_copies WHERE playlist_id = ? AND plex_user_id = ?'
  ).get(playlist.id, String(playlist.owner_plex_user_id));
  if (!copy?.plex_playlist_key) return { state: 'unknown' };
  let users;
  try {
    users = await plexUsers.getUsersWithTokens();
  } catch (err) {
    return { state: 'unknown' };
  }
  const user = users.find(u => u.id === String(playlist.owner_plex_user_id));
  if (!user?.token) return { state: 'unknown' };
  try {
    const items = await plex.getPlaylistItems(copy.plex_playlist_key, user.token);
    return { state: 'ok', key: copy.plex_playlist_key, token: user.token, title: user.title, items };
  } catch (err) {
    return { state: err.status === 404 ? 'gone' : 'unknown' };
  }
}

// Someone deleted their copy of this playlist in Plex (found by the scan).
async function userDeletedTheirCopy(playlistId, userId, userTitle) {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(playlistId);
  if (!playlist) return { deleted: false };
  if (isOwner(playlist, userId)) return ownerDeletedTheirCopy(playlistId);
  recordRemoval(playlist, userId, userTitle);
  return { deleted: false };
}

// The person who made this playlist in their profile deleted it there. They
// stop getting it. If nobody else gets it either, the playlist itself goes:
// the main account's copy is deleted and Tunecraft forgets it. (If the main
// copy can't be deleted right now, Tunecraft keeps the playlist and tries
// again on the next scan; forgetting it first would let the scan adopt the
// leftover main copy as a brand-new playlist.) Returns { deleted }.
async function ownerDeletedTheirCopy(playlistId) {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(playlistId);
  if (!playlist || playlist.owner_plex_user_id == null) return { deleted: false };
  const ownerId = String(playlist.owner_plex_user_id);
  const who = playlist.owner_title || 'Its creator';
  const others = getSelectedIds(playlistId);
  others.delete(ownerId);
  const othersGetIt = getMode(playlist) === 'all' || others.size > 0;
  if (othersGetIt) {
    recordRemoval(playlist, ownerId, playlist.owner_title);
    console.log(`[Sharing] Others still get "${playlist.name}", so it stays.`);
    return { deleted: false };
  }

  if (playlist.plex_playlist_key) {
    try {
      await plex.deletePlaylist(playlist.plex_playlist_key);
    } catch (err) {
      if (err.status !== 404) {
        console.warn(`[Sharing] ${who} deleted "${playlist.name}" in Plex, but the main account's copy couldn't be deleted (${err.message}). Will try again on the next scan.`);
        return { deleted: false };
      }
    }
  }
  db.prepare('DELETE FROM playlists WHERE id = ?').run(playlistId); // cascades to its copies, seeds and tracks
  console.log(`[Sharing] ${who} deleted "${playlist.name}" in Plex and nobody else gets it, so Tunecraft deleted it too.`);
  return { deleted: true };
}

module.exports = {
  syncCopies,
  deleteAllCopies,
  getSharing,
  saveSharing,
  getOwnerCopy,
  ownerDeletedTheirCopy,
  userDeletedTheirCopy,
  isSyncing,
};
