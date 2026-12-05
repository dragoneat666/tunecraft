const express = require('express');
const router = express.Router();
const plex = require('../services/plex');

// GET /api/artists/search?q=shine - artist names from the Plex library for
// the "add artist" boxes' suggestions, so a name typed on a phone matches
// what Plex actually has. Names starting with the text come first, then
// names containing it. Uses plex.js's cached artist index (5 minutes).
router.get('/search', async (req, res) => {
  const q = plex.normalizeArtistName(String(req.query.q || ''));
  if (q.length < 2) return res.json([]);
  try {
    const index = await plex.getArtistIndex();
    const starts = [];
    const contains = [];
    for (const [key, artist] of index) {
      if (key.startsWith(q)) starts.push(artist.title);
      else if (key.includes(q)) contains.push(artist.title);
    }
    const byName = (a, b) => a.localeCompare(b);
    res.json([...starts.sort(byName), ...contains.sort(byName)].slice(0, 12));
  } catch (err) {
    res.status(502).json({ error: `Couldn't search Plex: ${err.message}` });
  }
});

module.exports = router;
