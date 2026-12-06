const BASE = '/api';

async function apiFetch(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { 'Content-Type': 'application/json', ...options.headers },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export const api = {
  // Playlists
  getPlaylists: () => apiFetch('/playlists'),
  getPlaylist: (id) => apiFetch(`/playlists/${id}`),
  createPlaylist: (body) => apiFetch('/playlists', { method: 'POST', body }),
  updatePlaylist: (id, body) => apiFetch(`/playlists/${id}`, { method: 'PUT', body }),
  deletePlaylist: (id, deleteFromPlex = false) =>
    apiFetch(`/playlists/${id}?deleteFromPlex=${deleteFromPlex}`, { method: 'DELETE' }),
  rebuildPlaylist: (id) => apiFetch(`/playlists/${id}/rebuild`, { method: 'POST' }),
  scanPlaylists: () => apiFetch('/playlists/scan', { method: 'POST' }),

  // Seeds
  addSeed: (playlistId, body) => apiFetch(`/playlists/${playlistId}/seeds`, { method: 'POST', body }),
  updateSeed: (playlistId, seedId, body) =>
    apiFetch(`/playlists/${playlistId}/seeds/${seedId}`, { method: 'PUT', body }),
  removeSeed: (playlistId, seedId) =>
    apiFetch(`/playlists/${playlistId}/seeds/${seedId}`, { method: 'DELETE' }),

  // Recommendations
  getRecommendations: () => apiFetch('/recommendations'),
  // Pass an mbid to add a specific MusicBrainz match the user picked from
  // getLidarrCandidates, instead of trusting the stored/auto-picked one.
  addToLidarr: (id, mbid) => apiFetch(`/recommendations/${id}/add-to-lidarr`, { method: 'POST', body: mbid ? { mbid } : undefined }),
  getLidarrCandidates: (id) => apiFetch(`/recommendations/${id}/lidarr-candidates`),
  dismissRecommendation: (id) => apiFetch(`/recommendations/${id}/dismiss`, { method: 'POST' }),
  addRecToPlaylist: (id, body) => apiFetch(`/recommendations/${id}/add-to-playlist`, { method: 'POST', body }),

  // Ban an artist from a playlist (Artists tab). Removes them as a seed if
  // they were one and clears any pending recommendation — takes effect on
  // Plex on the playlist's next rebuild, not immediately.
  banArtist: (playlistId, artistName) =>
    apiFetch(`/playlists/${playlistId}/banned-artists`, { method: 'POST', body: { artist_name: artistName } }),

  // ListenBrainz similar-artist comparison (on-demand, comparison-only — see
  // GET /playlists/:id/similar/listenbrainz)
  getListenBrainzSimilar: (playlistId) => apiFetch(`/playlists/${playlistId}/similar/listenbrainz`),

  // Combined Plex + ListenBrainz + "sounds like" + genre scoring, run on
  // demand without saving anything (see GET /playlists/:id/similar/combined).
  // Can take a minute or two on a multi-seed playlist.
  getCombinedSimilar: (playlistId) => apiFetch(`/playlists/${playlistId}/similar/combined`),

  // Song Test tab (comparison-only) — best songs per seed artist from each
  // source; the Plex one is the pool builds actually use. See
  // GET /playlists/:id/songs/*.
  getSeedSongsPlex: (playlistId) => apiFetch(`/playlists/${playlistId}/songs/plex`),
  getSeedSongsListenBrainz: (playlistId) => apiFetch(`/playlists/${playlistId}/songs/listenbrainz`),
  getSeedSongsDeezer: (playlistId) => apiFetch(`/playlists/${playlistId}/songs/deezer`),

  // Artist name suggestions from the Plex library, for the add-artist boxes.
  searchArtists: (q) => apiFetch(`/artists/search?q=${encodeURIComponent(q)}`),

  // Who gets a copy of a playlist in their own Plex account (Who gets it tab).
  // Saving doesn't touch Plex; syncSharing ("Update now") sends it right away.
  getSharing: (playlistId, fresh = false) => apiFetch(`/playlists/${playlistId}/sharing${fresh ? '?fresh=1' : ''}`),
  saveSharing: (playlistId, body) => apiFetch(`/playlists/${playlistId}/sharing`, { method: 'PUT', body }),
  syncSharing: (playlistId) => apiFetch(`/playlists/${playlistId}/sharing/sync`, { method: 'POST' }),

  // Collection playlists: Plex collections to build from, and the Collection
  // tab (matches, blocks, links, per-song Always/Never). Edits are saved
  // right away and reach Plex at the next build.
  getCollections: () => apiFetch('/collections'),
  searchAlbums: (q) => apiFetch(`/collections/albums?q=${encodeURIComponent(q)}`),
  getCollectionView: (playlistId, fresh = false) =>
    apiFetch(`/playlists/${playlistId}/collection${fresh ? '?fresh=1' : ''}`),
  getCollectionSongs: (playlistId, itemKey, albumKey) =>
    apiFetch(`/playlists/${playlistId}/collection/songs?item=${encodeURIComponent(itemKey)}&album=${encodeURIComponent(albumKey)}`),
  setSongOverride: (playlistId, trackKey, body) =>
    apiFetch(`/playlists/${playlistId}/collection/songs/${encodeURIComponent(trackKey)}`, { method: 'PUT', body }),
  blockItem: (playlistId, itemKey, title) =>
    apiFetch(`/playlists/${playlistId}/collection/blocks`, { method: 'POST', body: { itemKey, title } }),
  unblockItem: (playlistId, itemKey) =>
    apiFetch(`/playlists/${playlistId}/collection/blocks/${encodeURIComponent(itemKey)}`, { method: 'DELETE' }),
  setAlbumLink: (playlistId, body) =>
    apiFetch(`/playlists/${playlistId}/collection/links`, { method: 'POST', body }),
  setPlaylistCollections: (playlistId, collections) =>
    apiFetch(`/playlists/${playlistId}/collection/collections`, { method: 'PUT', body: { collections } }),

  // Settings
  getSettings: () => apiFetch('/settings'),
  updateSettings: (body) => apiFetch('/settings', { method: 'PUT', body }),
  getStatus: () => apiFetch('/settings/status'),
  testService: (service) => apiFetch(`/settings/test/${service}`, { method: 'POST' }),

  // Health / version
  getHealth: () => apiFetch('/health'),
};
