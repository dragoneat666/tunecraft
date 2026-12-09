const fetch = require('node-fetch');

const PLEX_URL = () => process.env.PLEX_URL?.replace(/\/$/, '');
const PLEX_TOKEN = () => process.env.PLEX_TOKEN;

// Every request goes out with the main (server owner) account's token unless
// a caller passes another one. The playlist functions below accept an
// optional token so the same code can write a copy of a playlist into
// another user's account (see services/playlistSharing.js): Plex puts a
// playlist in whichever account's token created it.
function plexHeaders(token = PLEX_TOKEN()) {
  return {
    'X-Plex-Token': token,
    'Accept': 'application/json',
    'X-Plex-Client-Identifier': 'tunecraft',
    'X-Plex-Product': 'Tunecraft',
    'X-Plex-Version': '0.1.0',
  };
}

// Plex's playlist "key" field (as returned by /playlists, and by playlist
// creation) points at ".../items", not the playlist itself — e.g.
// "/playlists/448012/items". Anything that needs the item-list endpoint
// can use the key as-is; anything that appends its own "/items" (or wants
// the playlist's own endpoint, e.g. to delete it) needs the suffix
// stripped first, or it ends up double-appending ("/items/items") and
// Plex 404s. Normalize in one place so every caller agrees.
function playlistBasePath(playlistKey) {
  return playlistKey.replace(/\/items$/, '');
}

// Build the "provider" URI Plex expects when adding multiple items to a
// playlist in one call: ONE uri with all the rating keys comma-joined at
// the end of a single metadata path, e.g.
//   server://<machineId>/com.plexapp.plugins.library/library/metadata/100,101,102
// The previous code built a *separate* full "server://.../metadata/<key>"
// URI per track and then joined those whole URIs together with commas.
// Plex's multi-add endpoint doesn't accept a comma-separated list of full
// URIs — it just doesn't add any items, which is why playlists were
// coming out completely empty even after the /items path bug was fixed.
function buildItemsUri(machineId, trackRatingKeys) {
  return `server://${machineId}/com.plexapp.plugins.library/library/metadata/${trackRatingKeys.join(',')}`;
}

// Errors carry the HTTP status so callers can tell "that playlist is gone"
// (404) apart from other failures.
function plexError(res, path) {
  const err = new Error(`Plex API error ${res.status}: ${path}`);
  err.status = res.status;
  return err;
}

function plexUrl(path, token) {
  return `${PLEX_URL()}${path}${path.includes('?') ? '&' : '?'}X-Plex-Token=${token}`;
}

async function plexGet(path, token = PLEX_TOKEN()) {
  const res = await fetch(plexUrl(path, token), { headers: plexHeaders(token) });
  if (!res.ok) throw plexError(res, path);
  return res.json();
}

async function plexPost(path, body = null, token = PLEX_TOKEN()) {
  const res = await fetch(plexUrl(path, token), {
    method: 'POST',
    headers: { ...plexHeaders(token), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : null,
  });
  if (!res.ok) throw plexError(res, path);
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

async function plexPut(path, body = null, token = PLEX_TOKEN()) {
  const res = await fetch(plexUrl(path, token), {
    method: 'PUT',
    headers: { ...plexHeaders(token), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : null,
  });
  if (!res.ok) throw plexError(res, path);
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

async function plexDelete(path, token = PLEX_TOKEN()) {
  const res = await fetch(plexUrl(path, token), { method: 'DELETE', headers: plexHeaders(token) });
  if (!res.ok) throw plexError(res, path);
}

// Get all music libraries
async function getMusicLibraries() {
  const data = await plexGet('/library/sections');
  const sections = data?.MediaContainer?.Directory || [];
  return sections.filter(s => s.type === 'artist');
}

// Normalize an artist name for matching: trim, lowercase, collapse
// whitespace, and drop a leading "the " so e.g. "The Killers" and
// "Killers" line up. Used to compare artist names from other sources
// (ListenBrainz, Deezer, Plex's own similar-artist tags) against whatever
// Plex has stored, without depending on exact casing/formatting matching.
function normalizeArtistName(name) {
  return (name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^the\s+/, '');
}

// Strip everything down to just letters and numbers. Used as a last-resort
// match: Plex's metadata agents pull artist names from MusicBrainz, which
// sometimes uses different punctuation than other sources do for the same
// artist (a non-breaking hyphen instead of a plain "-" in "Blink-182", a
// curly apostrophe instead of a straight one, etc.) — differences that are
// invisible when you're just looking at the name but that break an exact
// string comparison. Reducing both sides to bare alphanumerics sidesteps
// punctuation entirely.
function alnumOnly(name) {
  return normalizeArtistName(name).replace(/[^a-z0-9]/g, '');
}

// Index of every artist across every music library, keyed by normalized
// name. Cached briefly (5 min) since a playlist build can check upwards
// of 100 similar-artist candidates, and re-fetching the whole artist list
// for each one would be wasteful once it's already been fetched once.
//
// This replaced two earlier approaches that both turned out to miss real
// matches: Plex's generic "/search?query=" hub search (fuzzy/relevance
// ranked, and can return zero results for names with numbers or hyphens
// like "Blink-182"), and a "/all?type=8&title=" filtered query (still
// missed some artists — Plex's filter semantics there aren't reliable
// enough to depend on). Fetching every artist once and matching by
// normalized name ourselves removes the dependency on Plex's search/filter
// behavior entirely — we control the matching logic and can see exactly
// why an artist does or doesn't match.
let artistIndexCache = { data: null, expiresAt: 0 };
const ARTIST_INDEX_TTL_MS = 5 * 60 * 1000;

// Fetch every artist in a library section, paging through results instead
// of trusting a single unpaged request to return everything. Plex doesn't
// always hand back a full library in one response for larger libraries —
// paging explicitly with X-Plex-Container-Start/Size guarantees nothing
// past the first page gets silently dropped, which otherwise would look
// exactly like the artist "not being in Plex" from Tunecraft's side even
// though it's right there further down the list.
const ARTIST_PAGE_SIZE = 500;

async function fetchAllArtistsInSection(libKey) {
  const all = [];
  let start = 0;
  while (true) {
    const data = await plexGet(
      `/library/sections/${libKey}/all?type=8&X-Plex-Container-Start=${start}&X-Plex-Container-Size=${ARTIST_PAGE_SIZE}`
    );
    const batch = data?.MediaContainer?.Metadata || [];
    all.push(...batch);
    const totalSize = data?.MediaContainer?.totalSize ?? data?.MediaContainer?.size ?? batch.length;
    start += batch.length;
    if (batch.length === 0 || start >= totalSize) break;
  }
  return all;
}

async function getArtistIndex() {
  if (artistIndexCache.data && Date.now() < artistIndexCache.expiresAt) {
    return artistIndexCache.data;
  }
  const libraries = await getMusicLibraries();
  const index = new Map();
  for (const lib of libraries) {
    try {
      const artists = await fetchAllArtistsInSection(lib.key);
      for (const artist of artists) {
        const key = normalizeArtistName(artist.title);
        if (key && !index.has(key)) {
          index.set(key, { ratingKey: artist.ratingKey, sectionKey: lib.key, title: artist.title });
        }
      }
    } catch (err) {
      console.warn(`[Plex] Failed to list artists in library ${lib.key}:`, err.message);
    }
  }
  console.log(`[Plex] Indexed ${index.size} artist(s) across ${libraries.length} music librar${libraries.length === 1 ? 'y' : 'ies'}`);
  artistIndexCache = { data: index, expiresAt: Date.now() + ARTIST_INDEX_TTL_MS };
  return index;
}

// Find an artist in the Plex library by name. Returns
// { ratingKey, sectionKey, title } or null if there's no unambiguous match.
async function findArtist(artistName) {
  const index = await getArtistIndex();
  let match = index.get(normalizeArtistName(artistName));

  // Fall back to a "contains" pass over every indexed artist name, in
  // case of stylization differences an exact normalized match won't catch
  // (e.g. "Fall Out Boy" vs. a Plex entry tagged "Fall Out Boy (FOB)", or
  // "Disney" vs. "[Disney]"). Only used when the exact match misses, and
  // only takes the result if it's unambiguous, so it can't silently
  // grab the wrong artist out of a large library.
  if (!match) {
    const needle = normalizeArtistName(artistName);
    const contains = needle ? [...index.values()].filter(a =>
      normalizeArtistName(a.title).includes(needle) || needle.includes(normalizeArtistName(a.title))
    ) : [];
    if (contains.length === 1) match = contains[0];
  }

  // Last resort: compare with all punctuation stripped out, so an
  // invisible punctuation difference between the name we were given (from
  // ListenBrainz, Deezer, or Plex's own similar-artist list) and however
  // Plex stored the artist (a non-breaking hyphen vs. a plain "-" in
  // "Blink-182", a curly vs. straight apostrophe, etc.) doesn't cause a
  // real match to be missed. Same unambiguous-only rule as above.
  if (!match) {
    const needleAlnum = alnumOnly(artistName);
    const alnumMatches = needleAlnum ? [...index.values()].filter(a => alnumOnly(a.title) === needleAlnum) : [];
    if (alnumMatches.length === 1) match = alnumMatches[0];
  }

  return match || null;
}

// Search for tracks by artist name in Plex library
async function searchTracksByArtist(artistName) {
  const match = await findArtist(artistName);
  if (!match) {
    const index = await getArtistIndex();
    console.warn(`[Plex] "${artistName}" not found among ${index.size} indexed artists (normalized: "${normalizeArtistName(artistName)}")`);
    return [];
  }

  try {
    const trackData = await plexGet(
      `/library/sections/${match.sectionKey}/all?type=10&artist.id=${match.ratingKey}`
    );
    return trackData?.MediaContainer?.Metadata || [];
  } catch (err) {
    console.warn(`[Plex] Failed to get tracks for artist ${match.title}:`, err.message);
    return [];
  }
}

// Plex's own similar-artist list for an artist in the library: the
// "Similar" tags on the artist's metadata, which Plex's metadata agent
// fills in (in practice it lines up almost exactly with Last.fm's similar
// artists, in the same order). Up to ~30 names, best match first, and it
// includes artists that aren't in the library -- which is what keeps
// Lidarr recommendations working. There's no similarity number, only the
// order, so callers turn rank into a score themselves.
// Returns { artist, results: [{ name, rank }] }, or null if the artist
// isn't in Plex at all. An artist with no similar data gives results: [].
async function getSimilarArtists(artistName) {
  const match = await findArtist(artistName);
  if (!match) return null;
  try {
    const data = await plexGet(`/library/metadata/${match.ratingKey}`);
    const meta = data?.MediaContainer?.Metadata?.[0] || {};
    const results = (meta.Similar || [])
      .map(s => s.tag)
      .filter(Boolean)
      .map((name, i) => ({ name, rank: i + 1 }));
    return { artist: match.title, results };
  } catch (err) {
    console.warn(`[Plex] Failed to get similar artists for ${match.title}:`, err.message);
    return { artist: match.title, results: [] };
  }
}

// Artists in the library that SOUND like this artist, from Plex's sonic
// analysis (Plex Pass feature, computed locally by Plex -- no external
// calls). Sound-alike isn't the same as genre-alike, so this is only used
// as a small tie-breaker on candidates other sources already found, never
// to bring in a new artist on its own. Closest first.
// Returns [{ name, distance, rank }], or [] if the artist isn't in Plex or
// sonic analysis isn't available.
async function getSonicallySimilarArtists(artistName) {
  const match = await findArtist(artistName);
  if (!match) return [];
  try {
    const data = await plexGet(`/library/metadata/${match.ratingKey}/nearest`);
    return (data?.MediaContainer?.Metadata || [])
      .filter(m => m.title)
      .map((m, i) => ({ name: m.title, distance: m.distance ?? null, rank: i + 1 }));
  } catch (err) {
    console.warn(`[Plex] Sonic analysis lookup failed for ${match.title}:`, err.message);
    return [];
  }
}

// Search for a specific track by artist + title
async function searchTrack(artistName, trackTitle) {
  const tracks = await searchTracksByArtist(artistName);
  const titleLower = trackTitle.toLowerCase();
  return tracks.find(t =>
    t.title?.toLowerCase().includes(titleLower) ||
    titleLower.includes(t.title?.toLowerCase())
  ) || null;
}

// Get all audio playlists from Plex (the main account's, unless another
// user's token is passed)
async function getAllPlaylists(token) {
  const data = await plexGet('/playlists?playlistType=audio', token);
  return data?.MediaContainer?.Metadata || [];
}

// Playlists whose name starts with "Radio:" (any capitalization). Pass
// another user's token to look in their account instead of the main one.
async function getRadioPlaylists(token) {
  const all = await getAllPlaylists(token);
  return all.filter(p => /^radio:/i.test(p.title || '') && !p.smart);
}

// Find an existing playlist by exact title match (case-insensitive).
// Used as a fallback when a playlist's stored key has gone stale (e.g.
// the user deleted/recreated the playlist in Plex, or an earlier bug
// created it) so we reuse the playlist that already exists instead of
// spawning a duplicate.
async function findPlaylistByTitle(title) {
  const all = await getAllPlaylists();
  const matches = all.filter(p => p.title?.toLowerCase() === title.toLowerCase());
  // If more than one Plex playlist shares this exact title, silently taking
  // the first one is exactly how a stale/duplicate playlist object could
  // get adopted without anyone knowing it happened. Surfacing this loudly
  // means a duplicate shows up in the logs the moment it matters, instead
  // of only being discoverable by manually counting playlists in Plex.
  if (matches.length > 1) {
    console.warn(`[Plex] Found ${matches.length} playlists titled "${title}" (keys: ${matches.map(p => p.key).join(', ')}) — using the first one (${matches[0].key}). The rest are orphaned duplicates sitting in Plex untouched.`);
  }
  return matches[0] || null;
}

// Get items in a playlist
async function getPlaylistItems(playlistKey, token) {
  const basePath = playlistBasePath(playlistKey);
  const data = await plexGet(`${basePath}/items`, token);
  return data?.MediaContainer?.Metadata || [];
}

// Get machine identifier for server
async function getMachineId() {
  const data = await plexGet('/');
  return data?.MediaContainer?.machineIdentifier;
}

// Create a new playlist in Plex. Pass another user's token to create it in
// that user's account instead of the main one.
async function createPlaylist(title, trackRatingKeys, token) {
  const machineId = await getMachineId();
  const items = buildItemsUri(machineId, trackRatingKeys);
  const data = await plexPost(
    `/playlists?type=audio&title=${encodeURIComponent(title)}&smart=0&uri=${encodeURIComponent(items)}`,
    null,
    token
  );
  const created = data?.MediaContainer?.Metadata?.[0] || null;
  // Diagnostic: Plex's create-playlist response includes leafCount (item
  // count) for the new playlist. Logging it here means a mismatch against
  // the number of tracks we asked for shows up immediately in the logs
  // instead of only being discovered by looking at an empty playlist.
  console.log(`[Plex] Created playlist "${title}": ${created?.leafCount ?? 'unknown'} item(s) added (requested ${trackRatingKeys.length})`);
  return created;
}

// Replace all items in an existing playlist (another user's, if their token
// is passed)
async function updatePlaylistItems(playlistKey, trackRatingKeys, token) {
  const machineId = await getMachineId();
  const items = buildItemsUri(machineId, trackRatingKeys);
  // playlistKey (as stored from Plex's own "key" field) already ends in
  // "/items" — strip it before appending our own, or the request 404s on
  // a doubled path like "/playlists/448012/items/items".
  const basePath = playlistBasePath(playlistKey);
  // Every rebuild does a full clear-and-replace rather than an incremental
  // diff, which means the same playlist ID gets hammered with a full
  // delete-then-repopulate on every single scan cycle it's touched by.
  // Logging the before/after here means that churn — and, critically,
  // whether either half of it ever fails — is visible directly in
  // Tunecraft's own logs instead of only being inferable from Plex's own
  // server logs after the fact.
  console.log(`[Plex] Updating playlist ${basePath}: clearing existing items, then adding ${trackRatingKeys.length} track(s)`);
  // Clear existing items
  await plexDelete(`${basePath}/items`, token);
  // Add new items
  await plexPut(`${basePath}/items?uri=${encodeURIComponent(items)}`, null, token);
  console.log(`[Plex] Updated playlist ${basePath} successfully (${trackRatingKeys.length} track(s))`);
}

// Delete a playlist. With another user's token, deletes that user's copy
// (see services/playlistSharing.js), which is logged on one line there;
// the main account's own playlists keep the loud logging below.
async function deletePlaylist(playlistKey, token) {
  if (token) {
    await plexDelete(playlistBasePath(playlistKey), token);
    return;
  }
  // For the main account, this has two callers: the DELETE
  // /api/playlists/:id route (only when deleteFromPlex=true), and
  // playlistSharing.ownerDeletedTheirCopy (someone deleted a playlist they
  // made in their own profile and nobody else gets it). That makes it the
  // prime suspect any time a Plex playlist vanishes
  // without anyone remembering deleting it. Logging every call here, with
  // a stack trace, means if it ever fires from somewhere unexpected (or
  // more often than a human is actually clicking delete), that's captured
  // permanently rather than needing to be reconstructed after the fact
  // from Plex's own logs, which only show that a delete happened — not
  // what in Tunecraft's code triggered it.
  console.warn(`[Plex] deletePlaylist() called for key "${playlistKey}"`);
  console.warn(new Error('[Plex] deletePlaylist() call stack (not a real error, just capturing the caller)').stack);
  // Same "key" quirk as above: deleting ".../items" would only clear the
  // playlist's contents, not the playlist itself, so normalize first.
  await plexDelete(playlistBasePath(playlistKey));
  console.warn(`[Plex] deletePlaylist() completed for key "${playlistKey}"`);
}

// --- Collections and albums (collection playlists, see collectionPlaylist.js) ---

// Every item of a Plex list endpoint, paged so large libraries/collections
// don't get cut off after the first page.
async function fetchAllPaged(path, pageSize = 1000) {
  const all = [];
  let start = 0;
  while (true) {
    const sep = path.includes('?') ? '&' : '?';
    const data = await plexGet(`${path}${sep}X-Plex-Container-Start=${start}&X-Plex-Container-Size=${pageSize}`);
    const batch = data?.MediaContainer?.Metadata || [];
    all.push(...batch);
    const total = data?.MediaContainer?.totalSize ?? data?.MediaContainer?.size ?? batch.length;
    start += batch.length;
    if (batch.length === 0 || start >= total) break;
  }
  return all;
}

// Movie, TV and music libraries with their collections, for the "build from
// collections" picker.
async function getCollectionsByLibrary() {
  const data = await plexGet('/library/sections');
  const sections = (data?.MediaContainer?.Directory || [])
    .filter(s => ['movie', 'show', 'artist'].includes(s.type) && !(s.type === 'artist' && /audio ?books?|podcasts?/i.test(s.title || '')));
  const out = [];
  for (const s of sections) {
    let cols = [];
    try {
      const c = await plexGet(`/library/sections/${s.key}/collections`);
      cols = c?.MediaContainer?.Metadata || [];
    } catch (err) {
      console.warn(`[Plex] Couldn't list collections in "${s.title}":`, err.message);
    }
    if (!cols.length) continue;
    out.push({
      key: String(s.key),
      title: s.title,
      type: s.type,
      collections: cols.map(c => ({
        key: String(c.ratingKey),
        title: c.title,
        count: c.childCount != null ? Number(c.childCount) : null,
        subtype: c.subtype || null,
        smart: c.smart === '1' || c.smart === 1 || c.smart === true,
      })).sort((a, b) => a.title.localeCompare(b.title)),
    });
  }
  return out;
}

async function getCollectionItems(collectionKey) {
  return fetchAllPaged(`/library/collections/${collectionKey}/children`, 500);
}

// Every album in every music library, cached for 5 minutes (a collection
// playlist page or build looks titles up in it many times).
let albumIndexCache = { data: null, expiresAt: 0 };
// Audiobook libraries are also "music" (artist) libraries to Plex; they're
// left out of soundtrack matching and album search.
const AUDIOBOOK_LIBRARY = /audio ?books?|podcasts?/i;

async function getAllAlbums({ fresh = false } = {}) {
  if (!fresh && albumIndexCache.data && Date.now() < albumIndexCache.expiresAt) return albumIndexCache.data;
  const libraries = (await getMusicLibraries()).filter(l => !AUDIOBOOK_LIBRARY.test(l.title || ''));
  const albums = [];
  for (const lib of libraries) {
    const items = await fetchAllPaged(`/library/sections/${lib.key}/all?type=9`);
    for (const a of items) {
      albums.push({
        ratingKey: String(a.ratingKey),
        title: a.title,
        artist: a.parentTitle,
        artistKey: a.parentRatingKey != null ? String(a.parentRatingKey) : null,
        year: a.year || null,
        studio: a.studio || null,
        genres: (a.Genre || []).map(g => g.tag),
        thumb: a.thumb || null,
      });
    }
  }
  albumIndexCache = { data: albums, expiresAt: Date.now() + ARTIST_INDEX_TTL_MS };
  return albums;
}

// An album's tracks, cached for 5 minutes per album.
const albumTracksCache = new Map();
async function getAlbumTracks(albumKey, { fresh = false } = {}) {
  const hit = albumTracksCache.get(String(albumKey));
  if (!fresh && hit && Date.now() < hit.expiresAt) return hit.data;
  const data = await plexGet(`/library/metadata/${albumKey}/children`);
  const tracks = data?.MediaContainer?.Metadata || [];
  albumTracksCache.set(String(albumKey), { data: tracks, expiresAt: Date.now() + ARTIST_INDEX_TTL_MS });
  return tracks;
}

// Test connection
async function testConnection() {
  try {
    const data = await plexGet('/');
    return {
      ok: true,
      serverName: data?.MediaContainer?.friendlyName,
      version: data?.MediaContainer?.version,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = {
  getMusicLibraries,
  getArtistIndex,
  findArtist,
  searchTracksByArtist,
  getSimilarArtists,
  getSonicallySimilarArtists,
  searchTrack,
  getAllPlaylists,
  getRadioPlaylists,
  findPlaylistByTitle,
  getPlaylistItems,
  getMachineId,
  getCollectionsByLibrary,
  getCollectionItems,
  getAllAlbums,
  getAlbumTracks,
  createPlaylist,
  updatePlaylistItems,
  deletePlaylist,
  testConnection,
  // Exported so other services (playlistEngine's manual-addition detection,
  // specifically) can compare artist names the same forgiving way this file
  // already does, instead of falling back to a raw case-only comparison
  // that misses "The " prefixes and punctuation differences.
  normalizeArtistName,
  alnumOnly,
};
