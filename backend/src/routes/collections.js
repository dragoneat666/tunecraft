const express = require('express');
const router = express.Router();
const plex = require('../services/plex');
const collectionPlaylist = require('../services/collectionPlaylist');

// GET /api/collections - movie, TV and music libraries with their Plex
// collections, for picking what a collection playlist is built from.
router.get('/', async (req, res) => {
  try {
    res.json(await plex.getCollectionsByLibrary());
  } catch (err) {
    res.status(502).json({ error: `Couldn't list collections from Plex: ${err.message}` });
  }
});

// GET /api/collections/albums?q=frozen - albums in the music library whose
// title or artist contains the text, for linking a soundtrack by hand.
router.get('/albums', async (req, res) => {
  try {
    res.json(await collectionPlaylist.searchAlbums(String(req.query.q || '')));
  } catch (err) {
    res.status(502).json({ error: `Couldn't search Plex: ${err.message}` });
  }
});

module.exports = router;
