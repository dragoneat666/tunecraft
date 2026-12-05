const { fetchWithRetry } = require('./httpRetry');

// Fallback source. Plex's own data is the main source for both similar
// artists and an artist's best songs; Deezer is used when Plex has nothing:
//   - getRelatedArtists(): similar artists when Plex has no similar-artist
//     list for a seed (see similarityRanking.js).
//   - getTopTracks(): best songs when neither Plex nor ListenBrainz has
//     popularity data for an artist (see songPopularity.js), plus the Song
//     Test tab's Deezer sub-tab.
// Nothing here writes to the database, touches Plex, or touches Lidarr.
//
// Deezer's public API needs no API key or app registration for read-only
// search and artist/top-tracks lookups -- unlike Spotify (which removed
// both its popularity field and its artist-top-tracks endpoint for
// Development Mode apps in a Feb 2026 change) and unlike TheAudioDB (whose
// shared free demo key turned out to be locked to a single canned example
// artist, "Coldplay", no matter what you actually search for), this is a
// genuinely open endpoint reachable by a self-hosted personal app like this
// one with no signup step at all.
const BASE_URL = 'https://api.deezer.com';

// Resolve an artist name to a Deezer artist ID via search. Returns null
// (not a throw) on no match / request failure -- same fail-soft "let the
// caller decide" pattern listenbrainz.js uses, so one bad seed
// artist doesn't blow up the whole comparison.
async function searchArtist(artistName) {
  try {
    const url = `${BASE_URL}/search/artist?q=${encodeURIComponent(artistName)}&limit=1`;
    const res = await fetchWithRetry(url, {}, { label: `Deezer search artist "${artistName}"` });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    // Deezer sometimes answers a bad/malformed request with HTTP 200 and an
    // {error: {...}} body instead of a non-2xx status -- treat that the
    // same as "no match found," not a parse error.
    if (data.error) throw new Error(data.error.message || 'Deezer API error');
    const match = data.data?.[0];
    if (!match) return null;
    return { id: match.id, name: match.name };
  } catch (err) {
    console.warn(`[Deezer] Failed to resolve artist "${artistName}":`, err.message);
    return null;
  }
}

// Get an artist's top tracks by their Deezer ID. Returns an array of
// { name, rank, durationSec } on success (possibly empty, if Deezer
// genuinely has no top-tracks data for this artist), or null if the
// request itself failed.
async function getTopTracksByArtistId(artistId, limit = 30) {
  try {
    const url = `${BASE_URL}/artist/${artistId}/top?limit=${limit}`;
    const res = await fetchWithRetry(url, {}, { label: `Deezer top tracks (artist ${artistId})` });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.error) throw new Error(data.error.message || 'Deezer API error');
    const tracks = data.data || [];
    return tracks.map(t => ({
      name: t.title,
      rank: t.rank,
      durationSec: t.duration,
    }));
  } catch (err) {
    console.warn(`[Deezer] Failed to get top tracks for artist ${artistId}:`, err.message);
    return null;
  }
}

// Get top tracks for a seed artist by name (resolve -> lookup), mirroring
// listenbrainz.js's getSimilarArtists() shape. Returns
// { name, id, tracks, lookupFailed } on a successful artist resolution, or
// null if the artist couldn't be found on Deezer at all.
async function getTopTracks(artistName, limit = 30) {
  const resolved = await searchArtist(artistName);
  if (!resolved) return null;

  const tracks = await getTopTracksByArtistId(resolved.id, limit);
  if (tracks === null) {
    return { name: resolved.name, id: resolved.id, tracks: [], lookupFailed: true };
  }
  return { name: resolved.name, id: resolved.id, tracks, lookupFailed: false };
}

// Deezer's "related artists" for an artist, best match first (up to 20).
// Like Plex's similar list, there's no similarity number -- only the order.
// Returns { name, id, results: [{ name, rank }] }, or null if the artist
// couldn't be found on Deezer or the lookup failed.
async function getRelatedArtists(artistName) {
  const resolved = await searchArtist(artistName);
  if (!resolved) return null;
  try {
    const url = `${BASE_URL}/artist/${resolved.id}/related?limit=50`;
    const res = await fetchWithRetry(url, {}, { label: `Deezer related artists (artist ${resolved.id})` });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.error) throw new Error(data.error.message || 'Deezer API error');
    const results = (data.data || [])
      .map(a => a.name)
      .filter(Boolean)
      .map((name, i) => ({ name, rank: i + 1 }));
    return { name: resolved.name, id: resolved.id, results };
  } catch (err) {
    console.warn(`[Deezer] Failed to get related artists for "${resolved.name}":`, err.message);
    return null;
  }
}

module.exports = { searchArtist, getTopTracksByArtistId, getTopTracks, getRelatedArtists };
