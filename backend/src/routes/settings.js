const express = require('express');
const router = express.Router();
const { getAllSettings, setSetting } = require('../db');
const plex = require('../services/plex');
const lidarr = require('../services/lidarr');

// GET /api/settings
router.get('/', (req, res) => {
  res.json(getAllSettings());
});

// PUT /api/settings
router.put('/', (req, res) => {
  const allowed = [
    'default_track_count',
    'default_track_pool_size',
    'default_refresh_schedule',
    'default_weight',
    'default_seed_percentage',
    'discord_enabled',
    'plex_scan_interval_minutes',
  ];
  for (const [key, value] of Object.entries(req.body)) {
    if (allowed.includes(key)) setSetting(key, value);
  }
  res.json(getAllSettings());
});

// GET /api/settings/status - connection status for all services
router.get('/status', async (req, res) => {
  const [plexStatus, lidarrStatus] = await Promise.allSettled([
    plex.testConnection(),
    lidarr.testConnection(),
  ]);

  res.json({
    plex: plexStatus.status === 'fulfilled' ? plexStatus.value : { ok: false, error: plexStatus.reason?.message },
    lidarr: lidarrStatus.status === 'fulfilled' ? lidarrStatus.value : { ok: false, error: lidarrStatus.reason?.message },
    env: {
      plex: !!(process.env.PLEX_URL && process.env.PLEX_TOKEN),
      lidarr: !!(process.env.LIDARR_URL && process.env.LIDARR_API_KEY),
      listenbrainz: !!process.env.LISTENBRAINZ_TOKEN,
      discord: !!(process.env.DISCORD_BOT_TOKEN && process.env.DISCORD_GUILD_ID),
    },
  });
});

// POST /api/settings/test/:service
router.post('/test/:service', async (req, res) => {
  try {
    let result;
    switch (req.params.service) {
      case 'plex': result = await plex.testConnection(); break;
      case 'lidarr': result = await lidarr.testConnection(); break;
      default: return res.status(400).json({ error: 'Unknown service' });
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

module.exports = router;
