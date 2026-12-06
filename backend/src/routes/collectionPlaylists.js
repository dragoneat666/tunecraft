// Routes for one collection playlist's "Collection" tab, mounted at
// /api/playlists/:id/collection. Edits are saved right away but only change
// Plex at the next build (Rebuild button or weekly refresh).
const express = require('express');
const router = express.Router({ mergeParams: true });
const { db } = require('../db');
const collectionPlaylist = require('../services/collectionPlaylist');

function getCollectionPlaylist(req, res) {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id);
  if (!playlist) {
    res.status(404).json({ error: 'Playlist not found' });
    return null;
  }
  if (playlist.seed_type !== 'collection') {
    res.status(400).json({ error: 'This playlist is not built from collections' });
    return null;
  }
  return playlist;
}

function fail(res, err) {
  console.error('[Routes] Collection playlist error:', err.message);
  res.status(err.status || 500).json({ error: err.message });
}

// GET / - everything the tab shows. ?fresh=1 re-reads Plex instead of the
// short cache.
router.get('/', async (req, res) => {
  const playlist = getCollectionPlaylist(req, res);
  if (!playlist) return;
  try {
    res.json(await collectionPlaylist.getView(playlist.id, { fresh: req.query.fresh === '1' }));
  } catch (err) {
    fail(res, err);
  }
});

// GET /songs?item=<itemKey>&album=<albumKey> - one album's songs, each with
// whether it's in and why.
router.get('/songs', async (req, res) => {
  const playlist = getCollectionPlaylist(req, res);
  if (!playlist) return;
  if (!req.query.item || !req.query.album) return res.status(400).json({ error: 'item and album are required' });
  try {
    res.json(await collectionPlaylist.getAlbumSongs(playlist.id, req.query.item, req.query.album));
  } catch (err) {
    fail(res, err);
  }
});

// PUT /songs/:trackKey - { mode: 'always' | 'never' | 'auto', title, album }
router.put('/songs/:trackKey', (req, res) => {
  const playlist = getCollectionPlaylist(req, res);
  if (!playlist) return;
  const { mode, title, album } = req.body || {};
  if (!['always', 'never', 'auto'].includes(mode)) return res.status(400).json({ error: "mode must be 'always', 'never' or 'auto'" });
  collectionPlaylist.setSongOverride(playlist.id, req.params.trackKey, mode, title, album);
  res.json({ ok: true });
});

// POST /blocks - { itemKey, title } leave a movie/item out.
router.post('/blocks', (req, res) => {
  const playlist = getCollectionPlaylist(req, res);
  if (!playlist) return;
  const { itemKey, title } = req.body || {};
  if (!itemKey) return res.status(400).json({ error: 'itemKey is required' });
  collectionPlaylist.setBlocked(playlist.id, itemKey, title, true);
  res.status(201).json({ ok: true });
});

// DELETE /blocks/:itemKey - put it back.
router.delete('/blocks/:itemKey', (req, res) => {
  const playlist = getCollectionPlaylist(req, res);
  if (!playlist) return;
  collectionPlaylist.setBlocked(playlist.id, req.params.itemKey, null, false);
  res.json({ ok: true });
});

// POST /links - { itemKey, albumKey, action: 'link' | 'unlink' | 'reset', itemTitle, albumTitle }
router.post('/links', (req, res) => {
  const playlist = getCollectionPlaylist(req, res);
  if (!playlist) return;
  const { itemKey, albumKey, action } = req.body || {};
  if (!itemKey || !albumKey) return res.status(400).json({ error: 'itemKey and albumKey are required' });
  if (!['link', 'unlink', 'reset'].includes(action)) return res.status(400).json({ error: "action must be 'link', 'unlink' or 'reset'" });
  collectionPlaylist.setLink(playlist.id, req.body);
  res.json({ ok: true });
});

// PUT /collections - { collections: [{ key, title, libraryTitle, libraryType }] }
router.put('/collections', (req, res) => {
  const playlist = getCollectionPlaylist(req, res);
  if (!playlist) return;
  const { collections } = req.body || {};
  if (!Array.isArray(collections) || !collections.length || collections.some(c => !c?.key)) {
    return res.status(400).json({ error: 'Pick at least one collection' });
  }
  collectionPlaylist.setCollections(playlist.id, collections);
  res.json({ ok: true });
});

module.exports = router;
