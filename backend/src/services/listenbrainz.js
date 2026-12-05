const fetch = require('node-fetch');
const { fetchWithRetry } = require('./httpRetry');

// MusicBrainz + ListenBrainz lookups: similar artists (the second opinion
// blended with Plex's own list in similarityRanking.js), MusicBrainz genre
// tags (the genre check), and top recordings (the first fallback for an
// artist's best songs when Plex has no popularity data, see
// songPopularity.js). Nothing here writes to the database, touches Plex, or
// touches Lidarr.

// MusicBrainz asks every client to send a real User-Agent identifying the
// app + a contact -- unauthenticated requests without one get rate-limited
// much more aggressively.
const MB_HEADERS = {
  'User-Agent': 'Tunecraft/0.1 ( https://github.com/dragoneat666/tunecraft )',
};

// ListenBrainz calls used to send no headers at all. That's apparently fine
// for the labs.api.listenbrainz.org similar-artists lookup below, but the
// newer api.listenbrainz.org/1/popularity/... endpoints (getTopRecordings-
// ForArtist) come back with a flat, consistent "HTTP 401 Unauthorized" --
// every single time, not intermittently -- despite ListenBrainz's own docs
// describing auth as merely "recommended for higher rate limits" rather
// than required for reads. Since the docs and the observed behavior
// disagree, this covers both plausible explanations at once instead of
// guessing which one it is: a real User-Agent (in case a bare/default one
// is getting blocked by something in front of the API), plus an optional
// user token sent as `Authorization: Token <token>` when one is configured
// (in case the popularity endpoints genuinely do require it, docs
// notwithstanding). LISTENBRAINZ_TOKEN is a free personal token from
// https://listenbrainz.org/settings/ -- no paid tier, just a ListenBrainz
// account. Left unset, requests go out exactly as before (User-Agent only,
// no Authorization header), so this is a no-op for anyone who doesn't add
// the env var.
function lbHeaders(extra = {}) {
  const headers = {
    'User-Agent': 'Tunecraft/0.1 ( https://github.com/dragoneat666/tunecraft )',
    ...extra,
  };
  if (process.env.LISTENBRAINZ_TOKEN) {
    headers['Authorization'] = `Token ${process.env.LISTENBRAINZ_TOKEN}`;
  }
  return headers;
}

// ListenBrainz labs' similar-artists dataset needs a POST with a JSON array
// body (their own docs recommend POST over GET). The valid "algorithm"
// value is generated dynamically server-side from whatever similarity data
// currently exists and isn't published as a fixed list anywhere -- these are
// known-working candidates from ListenBrainz's own docs/community examples,
// tried in order until one actually returns results.
const CANDIDATE_ALGORITHMS = [
  'session_based_days_9000_session_300_contribution_5_threshold_15_limit_50_skip_30',
  'session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30',
  'session_based_days_1825_session_300_contribution_3_threshold_10_limit_100_filter_True_skip_30',
];

// MusicBrainz asks unauthenticated clients to stay near ~1 request/second.
// The route that drives this service calls resolveMusicBrainzId once per
// seed artist in a loop, so it awaits this between calls to avoid getting
// rate-limited partway through a multi-seed playlist.
const MB_RATE_LIMIT_MS = 1100;
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Resolve an artist name to a MusicBrainz ID. Returns null (not a throw) on
// no match / request failure -- same "fail soft, let the caller decide"
// pattern the other services use, so one bad seed artist doesn't blow up a build.
async function resolveMusicBrainzId(artistName) {
  try {
    const url = `https://musicbrainz.org/ws/2/artist/?query=${encodeURIComponent(artistName)}&fmt=json&limit=1`;
    const res = await fetchWithRetry(url, { headers: MB_HEADERS }, { label: `MusicBrainz resolve "${artistName}"` });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const match = data.artists?.[0];
    if (!match) return null;
    return { name: match.name, mbid: match.id, score: match.score };
  } catch (err) {
    console.warn(`[ListenBrainz] Failed to resolve MusicBrainz ID for "${artistName}":`, err.message);
    return null;
  }
}

// Remembered per-process once a candidate algorithm succeeds, so later
// calls in the same server run try the known-good one first instead of
// re-testing all three every time.
let workingAlgorithm = null;

// Returns an array of { name, mbid, score } on success, or null if every
// candidate algorithm failed/returned nothing (distinct from an empty
// array, which means the request worked but ListenBrainz has no data for
// this artist).
async function getSimilarArtistsByMbid(mbid) {
  const algorithms = workingAlgorithm
    ? [workingAlgorithm, ...CANDIDATE_ALGORITHMS.filter(a => a !== workingAlgorithm)]
    : CANDIDATE_ALGORITHMS;

  for (const algorithm of algorithms) {
    try {
      const res = await fetchWithRetry('https://labs.api.listenbrainz.org/similar-artists/json', {
        method: 'POST',
        headers: lbHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify([{ artist_mbids: [mbid], algorithm }]),
      }, { label: `ListenBrainz similar-artists (${algorithm})` });
      if (!res.ok) continue;
      const data = await res.json();
      if (Array.isArray(data) && data.length) {
        workingAlgorithm = algorithm;
        // ListenBrainz occasionally returns an entry with no name (seen
        // for the "Disney" seed) -- skip those rather than letting a null
        // name crash the build further down.
        return data.filter(a => a.name).map(a => ({
          name: a.name,
          mbid: a.artist_mbid || a.reference_mbid || null,
          score: a.score,
        }));
      }
    } catch (err) {
      console.warn(`[ListenBrainz] similar-artists request failed for algorithm "${algorithm}":`, err.message);
    }
  }
  return null;
}

// Get similar artists for a seed artist by name (resolve -> lookup).
// Returns { name, mbid, results, algorithmFailed } on a successful
// MusicBrainz resolution, or null if the artist couldn't be resolved at all.
async function getSimilarArtists(artistName) {
  const resolved = await resolveMusicBrainzId(artistName);
  if (!resolved) return null;

  const results = await getSimilarArtistsByMbid(resolved.mbid);
  if (results === null) {
    return { name: resolved.name, mbid: resolved.mbid, results: [], algorithmFailed: true };
  }
  return { name: resolved.name, mbid: resolved.mbid, results, algorithmFailed: false };
}

// Get MusicBrainz's community-voted genre tags for an artist by mbid, for
// the combined-score genre check (see services/similarityRanking.js).
// Returns a lowercased array of genre names on success (possibly empty, if
// the artist genuinely has no genre tags in MusicBrainz), or null if the
// lookup itself failed -- callers should treat both "no data" cases (null
// and []) as "can't check," not as a mismatch.
async function getGenres(mbid) {
  try {
    const url = `https://musicbrainz.org/ws/2/artist/${mbid}?fmt=json&inc=genres`;
    const res = await fetchWithRetry(url, { headers: MB_HEADERS }, { label: `MusicBrainz genres (${mbid})` });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const genres = (data.genres || []).map(g => g.name.toLowerCase());
    return genres;
  } catch (err) {
    console.warn(`[ListenBrainz] Failed to get genres for mbid ${mbid}:`, err.message);
    return null;
  }
}

// Get an artist's top recordings (tracks) by real aggregate listen counts
// submitted by ListenBrainz users -- the song-level analog to
// getSimilarArtists() above (which works at the artist level), for the
// temporary Song Test tab's ListenBrainz sub-tab (see
// routes/playlists.js's GET /:id/songs/listenbrainz). Returns an array of
// { name, listenCount, userCount } on success (possibly empty, if
// ListenBrainz genuinely has no listen data for this artist), or null if
// the request itself failed. The endpoint isn't documented as accepting a
// count/limit query parameter, so this fetches whatever it returns (already
// ranked by listen count) and trims to `limit` here instead of trusting an
// unsupported param to do it server-side.
async function getTopRecordingsForArtist(mbid, limit = 30) {
  try {
    const url = `https://api.listenbrainz.org/1/popularity/top-recordings-for-artist/${mbid}`;
    const res = await fetchWithRetry(url, { headers: lbHeaders() }, { label: `ListenBrainz top recordings (${mbid})` });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const recordings = Array.isArray(data) ? data : [];
    return recordings.slice(0, limit).map(r => ({
      name: r.recording_name,
      listenCount: r.total_listen_count,
      userCount: r.total_user_count,
    }));
  } catch (err) {
    console.warn(`[ListenBrainz] Failed to get top recordings for mbid ${mbid}:`, err.message);
    return null;
  }
}

module.exports = {
  resolveMusicBrainzId,
  getSimilarArtistsByMbid,
  getSimilarArtists,
  getGenres,
  getTopRecordingsForArtist,
  MB_RATE_LIMIT_MS,
  sleep,
};
