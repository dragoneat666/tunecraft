const { db, getSetting } = require('../db');
const plex = require('./plex');
const songPopularity = require('./songPopularity');
const similarityRanking = require('./similarityRanking');
const playlistSharing = require('./playlistSharing');
const plexUsers = require('./plexUsers');
const playlistWriter = require('./playlistWriter');
const collectionPlaylist = require('./collectionPlaylist');

// Calculate how many tracks each seed artist gets based on weight
// Default weight 5 = equal share
// Weight 10 = 1.5x share, weight 1 = 0.5x share, weight 0 = excluded
function calculateAllocations(seeds, totalTracks) {
  const active = seeds.filter(s => s.weight > 0);
  if (!active.length) return [];
  // Normalize weights: weight 5 = 1.0x, weight 10 = 1.5x, weight 1 = 0.5x
  const normalized = active.map(s => ({
    ...s,
    multiplier: s.weight <= 5
      ? 0.5 + (s.weight - 1) * (0.5 / 4)  // 1→0.5x, 5→1.0x
      : 1.0 + (s.weight - 5) * (0.5 / 5),  // 5→1.0x, 10→1.5x
  }));
  const totalMultiplier = normalized.reduce((sum, s) => sum + s.multiplier, 0);
  return normalized.map(s => ({
    ...s,
    allocation: Math.max(1, Math.round((s.multiplier / totalMultiplier) * totalTracks)),
  }));
}

// Generic proportional allocator, used to split the "similar artist" track
// budget across whichever similar artists turned out to be in Plex,
// weighted by their combined similarity score rather than a fixed weight scale.
function allocateProportionally(items, totalTracks, getWeight) {
  if (!items.length || totalTracks <= 0) return [];
  const weights = items.map(item => Math.max(getWeight(item), 0.0001));
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  return items.map((item, idx) => ({
    ...item,
    allocation: Math.max(1, Math.round((weights[idx] / totalWeight) * totalTracks)),
  }));
}

// Shuffle an array (Fisher-Yates)
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// The artist of a playlist item, for turning songs into seed artists. A
// song from a compilation has "Various Artists" as its album artist, so its
// own track artist is used instead (and a song with neither counts as none).
function itemArtist(item) {
  const albumArtist = item.grandparentTitle;
  if (albumArtist && !/^various artists$/i.test(albumArtist.trim())) return albumArtist;
  const trackArtist = item.originalTitle;
  if (trackArtist && !/^various artists$/i.test(trackArtist.trim())) return trackArtist;
  return null;
}

// If the playlist already exists in Plex, check its current items for any
// artist that's genuinely new — i.e. actually added by hand — and add them
// as a seed. This is what catches a song dragged into the playlist by hand
// directly in Plex — without it, the artist is invisible to Tunecraft and
// the rebuild below (which deletes and replaces every item in the Plex
// playlist) would just silently wipe the manual addition instead of
// folding it in. Returns how many new seeds were added.
//
// "Genuinely new" has to be checked against more than just the current
// seed list: buildPlaylist's Phase 2 auto-includes similar artists as
// TRACKS without ever making them seeds, so their names show up in the
// Plex playlist's items too. If this only compared against seeds, every
// auto-included similar artist would look "manually added" on the very
// next scan/rebuild and get promoted to a full seed — which then pulls in
// its own similar artists, which get promoted the time after that, and so
// on, snowballing into dozens of seeds from a single manual edit. So the
// comparison set is seeds PLUS every artist Tunecraft itself wrote into
// this playlist on the last build (playlist_tracks, which still holds the
// previous build's output at this point — it isn't cleared until later in
// buildPlaylist). Only an artist in neither set is truly new.
//
// The FIRST and most important check is by Plex ratingKey, not by artist
// name at all: a track's ratingKey uniquely identifies that exact file in
// Plex's library, and playlist_tracks records the ratingKey of every track
// Tunecraft itself wrote into this playlist on the last build (it still
// holds the previous build's output at this point — it isn't cleared until
// later in buildPlaylist). If a live item's ratingKey is in that set,
// Tunecraft put it there itself and it can never be a manual addition —
// full stop — no matter what artist name is attached to it live in Plex.
// This matters because a similar artist's Plex library entry can contain
// misfiled/mistagged audio (a bad Lidarr import, a wrongly-tagged file):
// Tunecraft picks a track believing it belongs to similar artist X and
// records X in playlist_tracks, but the file's own embedded tag — what
// Plex reports as "grandparentTitle" for that same track — says artist Y.
// Only comparing by name would see an unrecognized artist Y show up in the
// live playlist and "promote" it as if someone had dragged a Y song in by
// hand, even though nothing external happened at all. Keying off ratingKey
// first sidesteps that entirely: identity of the exact file, not whatever
// name happens to be embedded in it, is what decides whether Tunecraft put
// it there. (This exact check was accidentally dropped once already, in
// the commit that added seed_percentage — a stale local copy of this file
// got edited instead of the version with this check already in it, and the
// revert wasn't caught until it silently let the mistagged-track bug back
// in. Please don't let anything strip this block again without replacing
// it with an equivalent identity check.)
//
// Only tracks whose ratingKey Tunecraft never touched last build are even
// considered for the name-based check below, which is still needed for the
// real "artist dragged into Plex by hand" case (a genuinely new file, never
// part of any Tunecraft build, so it has no ratingKey to match against).
// That comparison is forgiving, not a raw case-only string match: the
// artist name Tunecraft wrote to playlist_tracks came from a similar-artist
// source (Plex's similar-artist tags, ListenBrainz or Deezer), while
// Plex's own "grandparentTitle" for the same track comes from its own
// metadata — and those two sources don't always agree on formatting (a
// leading "The ", or a stylized punctuation character like the
// non-breaking hyphen in "Blink-182" vs. a plain one). A mismatch there
// makes an artist Tunecraft itself just added look "manually added" on the
// very next build, which re-triggers the exact snowball above — this
// happened in practice once real playlists exercised it, so it's matched
// to the same normalize/alnum-only comparison plex.js's own artist lookup
// uses, rather than a plain toLowerCase().
//
// A playlist someone made in their own profile also reads their copy, so a
// song they drag into it in Plex counts the same way (other people's copies
// don't: one person's edits shouldn't change everyone's playlist).
async function reconcileManualAdditions(playlist, seeds) {
  const existingItems = [];
  let sources = 0;
  if (playlist.plex_playlist_key) {
    try {
      existingItems.push(...await plex.getPlaylistItems(playlist.plex_playlist_key));
      sources++;
    } catch (err) {
      console.warn(`[Engine] Couldn't check "${playlist.name}" for manually added artists:`, err.message);
    }
  }
  if (playlist.owner_plex_user_id != null) {
    const owner = await playlistSharing.getOwnerCopy(playlist);
    if (owner.state === 'ok') {
      existingItems.push(...owner.items);
      sources++;
    }
  }
  if (!sources) return 0;

  // Tracks Tunecraft itself wrote into this playlist on the last build,
  // keyed by ratingKey. String()'d on both sides because better-sqlite3
  // reads plex_rating_key back as a string (TEXT column affinity), while
  // Plex's own API returns ratingKey as a number — without coercion every
  // lookup below would silently miss.
  const lastBuildRatingKeys = new Set(
    db.prepare('SELECT DISTINCT plex_rating_key FROM playlist_tracks WHERE playlist_id = ?')
      .all(playlist.id)
      .map(row => String(row.plex_rating_key))
  );

  const knownNormalized = new Set();
  const knownAlnum = new Set();
  const addKnown = (name) => {
    knownNormalized.add(plex.normalizeArtistName(name));
    const a = plex.alnumOnly(name);
    if (a) knownAlnum.add(a);
  };
  for (const s of seeds) addKnown(s.artist_name);
  const lastBuildArtists = db.prepare(
    'SELECT DISTINCT artist_name FROM playlist_tracks WHERE playlist_id = ?'
  ).all(playlist.id);
  for (const row of lastBuildArtists) addKnown(row.artist_name);

  const isKnown = (name) =>
    knownNormalized.has(plex.normalizeArtistName(name)) ||
    (plex.alnumOnly(name) && knownAlnum.has(plex.alnumOnly(name)));

  const insertSeed = db.prepare(`
    INSERT OR IGNORE INTO playlist_seeds (playlist_id, artist_name, weight)
    VALUES (?, ?, 5)
  `);

  // Drop anything Tunecraft itself added last build before even looking at
  // names — see the ratingKey comment above for why this has to come first.
  const newItems = existingItems.filter(i => !lastBuildRatingKeys.has(String(i.ratingKey)));
  const newArtists = [...new Set(newItems.map(itemArtist).filter(Boolean))];

  const addedNames = [];
  // Keep the specific track(s) that triggered each promotion, not just the
  // artist name — the rebuild that immediately follows a promotion adds a
  // whole batch of that artist's tracks as a normal, legitimate seed
  // allocation, which buries the one original track among a dozen others
  // within seconds. If this needs investigating later (what actually put
  // that track in the playlist — a real manual drag, a Plex metadata
  // re-match, something else), the specific title/album is the only thing
  // that can point at the actual file; the artist name alone can't once
  // it's surrounded by a batch of legitimately-added tracks by the same
  // artist.
  const addedDetails = [];
  for (const artist of newArtists) {
    if (!isKnown(artist)) {
      insertSeed.run(playlist.id, artist);
      addKnown(artist);
      addedNames.push(artist);
      const examples = newItems
        .filter(i => itemArtist(i) === artist)
        .slice(0, 5)
        .map(i => `"${i.title}"${i.parentTitle ? ` (${i.parentTitle})` : ''}${i.ratingKey ? ` [ratingKey ${i.ratingKey}]` : ''}`)
        .join(', ');
      addedDetails.push(`${artist}: ${examples}`);
    }
  }
  const added = addedNames.length;

  if (added) {
    console.log(`[Engine] Found ${added} artist(s) added by hand in Plex for "${playlist.name}", promoted to seed(s): ${addedNames.join(', ')}`);
    console.log(`[Engine] Triggering track(s) — ${addedDetails.join(' | ')}`);
  }
  return added;
}

async function buildPlaylist(playlistId) {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(playlistId);
  if (!playlist) throw new Error(`Playlist ${playlistId} not found`);

  // Playlists built from Plex collections (movie soundtracks, music
  // collections) have their own builder, then go to other users the same way.
  if (playlist.seed_type === 'collection') {
    const result = await collectionPlaylist.build(playlistId);
    let sharing = null;
    try {
      sharing = await playlistSharing.syncCopies(playlistId);
    } catch (err) {
      console.warn(`[Engine] Couldn't send "${playlist.name}" to other users: ${err.message}`);
      sharing = { error: err.message };
    }
    return { ...result, sharing };
  }

  let seeds = db.prepare(
    'SELECT * FROM playlist_seeds WHERE playlist_id = ? ORDER BY weight DESC'
  ).all(playlistId);

  // Pick up any artist added by hand directly in Plex before we rebuild —
  // see reconcileManualAdditions for why this has to happen first. (Checked
  // before the "no seeds" error, so a playlist whose name isn't an artist
  // still builds from the songs put in it.)
  const manuallyAdded = await reconcileManualAdditions(playlist, seeds);
  if (manuallyAdded > 0) {
    seeds = db.prepare(
      'SELECT * FROM playlist_seeds WHERE playlist_id = ? ORDER BY weight DESC'
    ).all(playlistId);
  }
  if (!seeds.length) throw new Error(`Playlist ${playlistId} has no seeds`);

  console.log(`[Engine] Building playlist "${playlist.name}" with ${seeds.length} seed(s)`);

  const allTracks = [];
  const similarArtistsFound = new Map(); // artists NOT in Plex → recommendations
  const includedArtists = new Set(seeds.map(s => s.artist_name.toLowerCase()));

  // --- Phase 1: Seed artists ---
  // Reserve seed_percentage% of tracks for seeds, the rest for similar
  // artists found in Plex. (Used to be a flat 60/40, then 30/70 seed/
  // similar — each change skewed less toward repeating the seed artist
  // itself and more toward exploring the similar artists that's the whole
  // point of "radio.") This is now configurable rather than hardcoded:
  // playlist.seed_percentage is snapshotted at creation/adoption time from
  // the settings.default_seed_percentage system default (see routes/
  // playlists.js and scanForNewRadioPlaylists), and can be overridden per
  // playlist afterward via PUT /api/playlists/:id. NULL means this
  // playlist predates the seed_percentage column entirely (the DB
  // migration in db/index.js deliberately leaves existing rows NULL rather
  // than backfilling them to the new default) -- 30 keeps those playlists
  // building exactly as they always have, unaffected by a system-wide
  // default change.
  const seedPercentage = playlist.seed_percentage != null ? playlist.seed_percentage : 30;
  const seedTrackTarget = Math.floor(playlist.track_count * (seedPercentage / 100));
  const similarTrackTarget = playlist.track_count - seedTrackTarget;

  const seedAllocations = calculateAllocations(seeds, seedTrackTarget);
  for (const seed of seedAllocations) {
    console.log(`[Engine] Processing seed "${seed.artist_name}" (weight ${seed.weight}, allocation ${seed.allocation})`);
    const plexTracks = await plex.searchTracksByArtist(seed.artist_name);
    if (!plexTracks.length) {
      console.warn(`[Engine] No Plex tracks found for seed "${seed.artist_name}"`);
      continue;
    }
    // The artist's best songs you own (Plex popularity first, then
    // ListenBrainz/Deezer), randomly sampled so each refresh varies.
    const { tracks: pool } = await songPopularity.getTopTracks(
      seed.artist_name, plexTracks, playlist.track_pool_size
    );
    const sampled = shuffle(pool).slice(0, seed.allocation);
    allTracks.push(...sampled);
  }

  // --- Phase 2: Similar artists ---
  // How similar an artist has to be (0–1 scale, i.e. combined-score % / 100)
  // before it gets auto-added to the playlist just because it's already in
  // Plex. Anything found in Plex but below this bar is NOT auto-added —
  // it's surfaced instead (with its percentage) so it can be added by hand,
  // same as an out-of-Plex recommendation. Checked against the combined
  // Plex + ListenBrainz + "sounds like" + genre score (see
  // similarityRanking.js).
  const AUTO_ADD_SIMILARITY_THRESHOLD = 0.6;

  // Below this bar, an artist isn't similar enough to be worth surfacing at
  // all — not auto-added, not even shown as a recommendation. If something
  // this different is wanted in the playlist anyway, the way in is adding it
  // as its own seed: it'll get checked against Plex on its own merits in
  // Phase 1, AND contribute its own similar-artist candidates here in
  // Phase 2.
  const MIN_SIMILARITY_TO_SHOW = 0.4;

  // Artists banned from this specific playlist (via the Artists tab's ban
  // button) — excluded from both auto-add and recommendations below.
  // Banning doesn't retroactively touch Plex on its own; this filter is what
  // actually keeps a banned artist from coming back on the NEXT rebuild.
  const bannedArtists = new Set(
    db.prepare('SELECT artist_name FROM playlist_banned_artists WHERE playlist_id = ?')
      .all(playlistId)
      .map(row => row.artist_name.toLowerCase())
  );

  // Combined score for every candidate similar to any seed: Plex's own
  // similar-artist list (Deezer's when Plex has none) blended with
  // ListenBrainz, plus multi-seed agreement, a small "sounds like" nudge
  // from Plex's sonic analysis, and a MusicBrainz genre check (see
  // similarityRanking.js).
  const combined = await similarityRanking.computeCombinedSimilarity(seeds);
  if (combined.warnings.length) {
    console.log(`[Engine] Combined similarity warning(s) for "${playlist.name}": ${combined.warnings.join(' | ')}`);
  }

  // Drop anything already a seed, already banned, or below the "worth
  // showing" floor — no point spending a Plex lookup, or a slot in the
  // recommendations list, on an artist that will never be surfaced no
  // matter what. Filtered-out-by-floor candidates are tracked separately
  // purely for the diagnostic log below.
  const sortedSimilar = [];
  const filteredBelowFloor = [];
  for (const c of combined.candidates) {
    const key = c.name.toLowerCase();
    if (includedArtists.has(key) || bannedArtists.has(key)) continue;
    const scoreFrac = c.finalScore / 100;
    if (scoreFrac < MIN_SIMILARITY_TO_SHOW) {
      filteredBelowFloor.push(c);
      continue;
    }
    sortedSimilar.push({ ...c, score: scoreFrac });
  }
  console.log(`[Engine] Found ${sortedSimilar.length} similar artist(s) at or above ${Math.round(MIN_SIMILARITY_TO_SHOW * 100)}% combined similarity, checking Plex library...`);
  if (filteredBelowFloor.length) {
    const topFiltered = filteredBelowFloor
      .sort((a, b) => b.finalScore - a.finalScore)
      .slice(0, 15)
      .map(c => `${c.name} (${Math.round(c.finalScore)}%)`)
      .join(', ');
    console.log(`[Engine] ${filteredBelowFloor.length} artist(s) below the ${Math.round(MIN_SIMILARITY_TO_SHOW * 100)}% floor, not shown at all — highest-scoring of those: ${topFiltered}`);
  }

  // Already sorted best-first by computeCombinedSimilarity, and the filter
  // loop above preserved that order — no need to re-sort.

  // Check EVERY candidate against Plex up front — this is what lets
  // recommendations get collected fully instead of stopping early once the
  // auto-add track quota is met. Each candidate lands in one of two buckets:
  //   - inPlexSimilar: in Plex AND >= the similarity threshold → gets its
  //     tracks auto-added to the playlist.
  //   - similarArtistsFound: everything else (in Plex but below the
  //     threshold, or not in Plex at all) → surfaced with its percentage
  //     instead of being silently included or dropped. source is 'plex' for
  //     the former (already own it, just add it) and 'combined' for the
  //     latter (needs Lidarr).
  // Every candidate also carries its combined-score breakdown, so it can be
  // persisted for the UI's friendly match-breakdown line either way.
  const inPlexSimilar = [];
  for (const similar of sortedSimilar) {
    const plexTracks = await plex.searchTracksByArtist(similar.name);
    const inPlex = plexTracks.length > 0;
    const breakdown = {
      plexPct: similar.plexPct,
      deezerPct: similar.deezerPct,
      lbPct: similar.lbPct,
      sonicBonus: similar.sonicBonus,
      bonus: similar.bonus,
      corroboratingSeeds: similar.corroboratingSeeds,
      genreChecked: similar.genreChecked,
      genreMatched: similar.genreMatched,
      genreSkipReason: similar.genreSkipReason || null,
      viaSeeds: similar.perSeed.map(p => p.seedName),
    };
    if (inPlex && similar.score >= AUTO_ADD_SIMILARITY_THRESHOLD) {
      inPlexSimilar.push({ name: similar.name, mbid: similar.mbid, score: similar.score, plexTracks, breakdown });
    } else {
      similarArtistsFound.set(similar.name.toLowerCase(), {
        name: similar.name,
        mbid: similar.mbid,
        score: similar.score,
        source: inPlex ? 'plex' : 'combined',
        breakdown,
      });
    }
  }

  console.log(`[Engine] ${inPlexSimilar.length} similar artist(s) >= ${Math.round(AUTO_ADD_SIMILARITY_THRESHOLD * 100)}% and in Plex (auto-including), ${similarArtistsFound.size} shown as recommendations (in-Plex-but-below-threshold + not-in-Plex)`);

  // Split the similar-artist budget across the in-Plex similar artists,
  // weighted by their combined similarity score against the seed(s).
  const similarAllocations = allocateProportionally(inPlexSimilar, similarTrackTarget, s => s.score);

  let similarTracksAdded = 0;
  for (const similar of similarAllocations) {
    if (similarTracksAdded >= similarTrackTarget) break;
    console.log(`[Engine] Similar artist "${similar.name}" found in Plex, adding up to ${similar.allocation} track(s)`);
    // Reuse the Plex tracks fetched during the existence check above
    // instead of hitting Plex a second time for the same artist.
    const { tracks: matched } = await songPopularity.getTopTracks(
      similar.name, similar.plexTracks, playlist.track_pool_size
    );
    if (!matched.length) continue;
    const remaining = similarTrackTarget - similarTracksAdded;
    const toAdd = shuffle(matched).slice(0, Math.min(similar.allocation, remaining));
    allTracks.push(...toAdd);
    similarTracksAdded += toAdd.length;
    includedArtists.add(similar.name.toLowerCase());
  }

  console.log(`[Engine] Total: ${allTracks.length} tracks (${allTracks.length - similarTracksAdded} from seeds, ${similarTracksAdded} from similar artists in Plex)`);

  if (!allTracks.length) {
    throw new Error(`No tracks found in Plex for playlist "${playlist.name}"`);
  }

  // Shuffle final tracks so it feels like radio
  const finalTracks = shuffle(allTracks);

  // Write it to the main account's Plex playlist and record the tracks
  // (see playlistWriter.js).
  await playlistWriter.writePlaylist(playlist, finalTracks);

  // Store similar artist recommendations
  const seedNames = new Set(seeds.map(s => s.artist_name.toLowerCase()));

  // Clean up stale recommendations: an artist that's now a seed, or that we
  // just confirmed is in Plex this build (and therefore got auto-included
  // into the playlist instead of recommended), should not linger in the
  // recommendations table. Without this, an artist that got added to Plex
  // or Lidarr after an earlier build would keep showing an "Add to
  // Playlist" / "Add to Lidarr" option in the UI forever, since the upsert
  // below only ever adds or updates rows — it never removes them.
  const staleRecNames = new Set([
    ...seedNames,
    ...inPlexSimilar.map(s => s.name.toLowerCase()),
  ]);
  if (staleRecNames.size) {
    const deleteStaleRec = db.prepare(
      'DELETE FROM recommendations WHERE playlist_id = ? AND LOWER(artist_name) = ?'
    );
    for (const name of staleRecNames) {
      deleteStaleRec.run(playlistId, name);
    }
  }

  // Upsert a recommendation row for every current candidate not already a
  // seed. This used to also skip any artist already in the recommendations
  // table at all -- meaning once a row existed, it was frozen forever: the
  // ON CONFLICT DO UPDATE below could never actually fire, so a recommendation
  // created back before this breakdown data existed (or even just before a
  // later scoring tweak) would keep showing its original score with blank
  // last.fm/ListenBrainz/genre fields on every future build, no matter how
  // many times the playlist rebuilt. That's exactly why some real
  // recommendations were showing a % with every source marked N/A -- they
  // were untouched leftovers from an earlier version of the algorithm. Status
  // ('pending' / 'dismissed' / 'added_to_lidarr') is deliberately NOT in the
  // UPDATE SET below, so refreshing a row's score/breakdown here can never
  // resurrect something the user already dismissed or added -- it stays
  // hidden from the UI either way (GET /:id only returns status='pending').
  // lastfm_pct is a leftover column from when Last.fm was a source; it's
  // cleared on update so an old Last.fm number never shows up again.
  const upsertRec = db.prepare(`
    INSERT INTO recommendations (
      playlist_id, artist_name, artist_mbid, similarity_score, source,
      plex_pct, deezer_pct, lb_pct, sonic_bonus, corroboration_bonus, corroborating_seeds,
      genre_checked, genre_matched, genre_skip_reason, via_seeds
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(playlist_id, artist_name) DO UPDATE SET
      similarity_score = excluded.similarity_score,
      source = excluded.source,
      lastfm_pct = NULL,
      plex_pct = excluded.plex_pct,
      deezer_pct = excluded.deezer_pct,
      lb_pct = excluded.lb_pct,
      sonic_bonus = excluded.sonic_bonus,
      corroboration_bonus = excluded.corroboration_bonus,
      corroborating_seeds = excluded.corroborating_seeds,
      genre_checked = excluded.genre_checked,
      genre_matched = excluded.genre_matched,
      genre_skip_reason = excluded.genre_skip_reason,
      via_seeds = excluded.via_seeds,
      updated_at = CURRENT_TIMESTAMP
  `);
  for (const [, artist] of similarArtistsFound) {
    if (!seedNames.has(artist.name.toLowerCase())) {
      upsertRec.run(
        playlistId, artist.name, artist.mbid, artist.score, artist.source,
        artist.breakdown.plexPct, artist.breakdown.deezerPct, artist.breakdown.lbPct,
        artist.breakdown.sonicBonus || 0, artist.breakdown.bonus,
        artist.breakdown.corroboratingSeeds,
        artist.breakdown.genreChecked ? 1 : 0,
        artist.breakdown.genreMatched == null ? null : (artist.breakdown.genreMatched ? 1 : 0),
        artist.breakdown.genreSkipReason,
        artist.breakdown.viaSeeds.join(', ')
      );
    }
  }

  // Drop pending recommendations this build no longer suggests (including
  // everything left over from the Last.fm days), so the list always
  // reflects what the current sources actually say. Dismissed and
  // added-to-Lidarr rows are kept. Skipped if this build found no
  // candidates at all -- that more likely means every source failed than
  // that nothing is similar anymore.
  if (combined.candidates.length) {
    const pending = db.prepare(
      "SELECT id, artist_name FROM recommendations WHERE playlist_id = ? AND status = 'pending'"
    ).all(playlistId);
    const deleteRec = db.prepare('DELETE FROM recommendations WHERE id = ?');
    let dropped = 0;
    for (const row of pending) {
      if (!similarArtistsFound.has(row.artist_name.toLowerCase())) {
        deleteRec.run(row.id);
        dropped++;
      }
    }
    if (dropped) console.log(`[Engine] Removed ${dropped} recommendation(s) for "${playlist.name}" that this build no longer suggests`);
  }

  // Rewrite playlist_artist_stats from scratch with exactly who's
  // contributing tracks to this build — seed artists (no similarity
  // breakdown, they're the source) plus every auto-included similar artist
  // (with its combined-score breakdown). This is what feeds the Artists
  // tab's match-breakdown column; unlike recommendations above, it's fully
  // replaced every build rather than upserted-and-left, since it's meant to
  // reflect "why is this artist in the playlist right now," not a
  // persistent suggestion queue.
  db.prepare('DELETE FROM playlist_artist_stats WHERE playlist_id = ?').run(playlistId);
  const insertStat = db.prepare(`
    INSERT INTO playlist_artist_stats (
      playlist_id, artist_name, is_seed, similarity_score,
      plex_pct, deezer_pct, lb_pct, sonic_bonus, corroboration_bonus, corroborating_seeds,
      genre_checked, genre_matched, genre_skip_reason, via_seeds
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const seed of seeds) {
    insertStat.run(playlistId, seed.artist_name, 1, null, null, null, null, 0, 0, 0, 0, null, null, null);
  }
  for (const similar of inPlexSimilar) {
    insertStat.run(
      playlistId, similar.name, 0, similar.score,
      similar.breakdown.plexPct, similar.breakdown.deezerPct, similar.breakdown.lbPct,
      similar.breakdown.sonicBonus || 0, similar.breakdown.bonus,
      similar.breakdown.corroboratingSeeds,
      similar.breakdown.genreChecked ? 1 : 0,
      similar.breakdown.genreMatched == null ? null : (similar.breakdown.genreMatched ? 1 : 0),
      similar.breakdown.genreSkipReason,
      similar.breakdown.viaSeeds.join(', ')
    );
  }

  console.log(`[Engine] Playlist "${playlist.name}" built: ${finalTracks.length} tracks, ${similarArtistsFound.size} similar artists found`);

  // Send the new song list to everyone who gets a copy of this playlist.
  // A problem here (plex.tv down, one person's copy failing) never fails
  // the build itself: the main playlist is already updated.
  let sharing = null;
  try {
    sharing = await playlistSharing.syncCopies(playlistId);
  } catch (err) {
    console.warn(`[Engine] Couldn't send "${playlist.name}" to other users: ${err.message}`);
    sharing = { error: err.message };
  }

  return {
    trackCount: finalTracks.length,
    similarArtistsFound: similarArtistsFound.size,
    sharing,
  };
}

// Parse a Radio: playlist name from Plex into seed info
// "Radio: Metallica" → { type: 'artist', seeds: ['Metallica'] }
// "Radio: Metallica and Avenged Sevenfold" → { type: 'artist', seeds: ['Metallica', 'Avenged Sevenfold'] }
// "Radio: Metal" → needs genre check
function parseRadioPlaylistName(name) {
  const m = (name || '').match(/^radio:\s*(.*)$/i);
  if (!m) return null;
  const content = m[1].trim();
  if (!content) return { type: 'artist', seeds: [] };
  // Check if it's "Artist and Artist" format
  if (content.includes(' and ')) {
    const parts = content.split(' and ').map(s => s.trim()).filter(Boolean);
    return { type: 'artist', seeds: parts };
  }
  // Single artist or genre - we'll try it as an artist first
  return { type: 'artist', seeds: [content] };
}

// Generate playlist name from seeds (max 2 artists in name)
function generatePlaylistName(seeds, genre = null) {
  if (genre) return `Radio: ${genre}`;
  const names = seeds.slice(0, 2).map(s => s.artist_name || s);
  if (names.length === 1) return `Radio: ${names[0]}`;
  return `Radio: ${names[0]} and ${names[1]}`;
}

// Scan Plex for new Radio: playlists, and check already-managed playlists
// for artists added by hand directly in Plex since the last build.
// One scan at a time: the 15-minute timer and the Scan button share a run
// that's already going, so the same new playlist can't be picked up twice.
let scanInProgress = null;
function scanForNewRadioPlaylists() {
  if (!scanInProgress) {
    scanInProgress = runScan().finally(() => { scanInProgress = null; });
  }
  return scanInProgress;
}

async function runScan() {
  console.log('[Engine] Scanning Plex for new Radio: playlists...');
  const plexPlaylists = await plex.getRadioPlaylists();
  const managed = db.prepare('SELECT * FROM playlists').all();
  // A one-line snapshot of what Tunecraft currently believes each managed
  // playlist's Plex key is, on every single scan cycle. On its own this
  // looks unnecessary, but it's what turns "the Plex key changed at some
  // point" into "the Plex key changed between the 12:00 and 12:15 scan" —
  // traceable directly from Tunecraft's own logs, without needing to go
  // spelunking through Plex's server logs to reconstruct when an object's
  // identity shifted underneath it.
  console.log(`[Engine] Currently tracking ${managed.length} playlist(s): ${managed.map(p => `"${p.name}" (key=${p.plex_playlist_key || 'none'})`).join(', ') || '(none)'}`);
  const managedKeys = new Set(managed.map(p => p.plex_playlist_key));
  const managedNames = new Set(managed.map(p => p.name.toLowerCase()));

  const newPlaylists = plexPlaylists.filter(p =>
    !managedKeys.has(p.key) && !managedNames.has(p.title.toLowerCase())
  );

  const results = [];
  const claimedNames = new Set();

  // Brand new "Radio:" playlists Tunecraft hasn't seen before.
  if (newPlaylists.length) {
    console.log(`[Engine] Found ${newPlaylists.length} new Radio: playlist(s)`);

    // Plex doesn't enforce unique playlist titles, so it's possible to end
    // up with two distinct Plex playlist objects sharing the exact same
    // "Radio: X" title — e.g. an old one that was deleted from Tunecraft
    // but left behind in Plex, or simply two made by hand with the same
    // name. Nothing above filters that out: the "already managed" check
    // above only excludes names Tunecraft is CURRENTLY tracking, so two
    // untracked playlists with identical titles both pass it and would
    // otherwise both get inserted as separate DB rows here. Whichever one
    // has stale/pre-existing tracks in it would then look, to
    // reconcileManualAdditions on its very next build, like a playlist
    // full of "manually added" artists — none of them known, because this
    // "new" DB row starts with zero seed/track history — and promote all
    // of them to seeds at once. Guarding against claiming the same name
    // twice in one pass keeps Tunecraft from ever adopting a duplicate.

    for (const plexPlaylist of newPlaylists) {
      try {
        const parsed = parseRadioPlaylistName(plexPlaylist.title);
        if (!parsed) continue;

        const nameLower = plexPlaylist.title.toLowerCase();
        if (claimedNames.has(nameLower)) {
          console.warn(`[Engine] Skipping "${plexPlaylist.title}" (key ${plexPlaylist.key}) — another Plex playlist with this exact name was already adopted this scan. If this one is a leftover duplicate, delete it directly in Plex.`);
          continue;
        }
        claimedNames.add(nameLower);

        // Create playlist record in DB. All four of these are snapshotted
        // from the system defaults at adoption time (see buildPlaylist for
        // why on seed_percentage specifically), so a playlist keeps
        // whatever settings were in effect when Plex first showed it to
        // Tunecraft, even if the system defaults are changed later. Before
        // this, track_count/track_pool_size/refresh_schedule weren't
        // specified here at all -- they silently fell through to this
        // table's fixed CREATE TABLE defaults (100/30/'weekly'), ignoring
        // settings.default_track_count etc. entirely. This is the path
        // that actually matters day to day: it's what runs every time a
        // "Radio: X" playlist gets named directly in Plex, which is how
        // playlists normally get created (POST /api/playlists, the "New
        // Playlist" form, is the other, less-used path).
        const defaultSeedPercentage = parseInt(getSetting('default_seed_percentage') || '20', 10);
        const defaultTrackCount = parseInt(getSetting('default_track_count') || '100', 10);
        const defaultTrackPoolSize = parseInt(getSetting('default_track_pool_size') || '30', 10);
        const defaultRefreshSchedule = getSetting('default_refresh_schedule') || 'weekly';
        const info = db.prepare(`
          INSERT INTO playlists (name, plex_playlist_key, plex_playlist_id, seed_type, seed_percentage, track_count, track_pool_size, refresh_schedule)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(plexPlaylist.title, plexPlaylist.key, plexPlaylist.ratingKey, parsed.type, defaultSeedPercentage, defaultTrackCount, defaultTrackPoolSize, defaultRefreshSchedule);
        const playlistId = info.lastInsertRowid;

        // Add seeds
        const insertSeed = db.prepare(`
          INSERT OR IGNORE INTO playlist_seeds (playlist_id, artist_name, weight)
          VALUES (?, ?, 5)
        `);
        for (const seed of parsed.seeds) {
          insertSeed.run(playlistId, seed);
        }

        // Build the playlist — buildPlaylist itself picks up any artists
        // already sitting in the Plex playlist (e.g. this one, if it had
        // tracks in it before Tunecraft found it) as extra seeds.
        await buildPlaylist(playlistId);
        results.push({ playlistId, name: plexPlaylist.title });
      } catch (err) {
        console.error(`[Engine] Failed to process playlist "${plexPlaylist.title}":`, err.message);
      }
    }
  } else {
    console.log('[Engine] No new Radio: playlists found');
  }

  // Everyone else's playlists (family profiles and friends), read with
  // their own tokens: first to notice copies people deleted, then to pick up
  // "Radio:" playlists made in their profiles, which the main account can't
  // see. The copies on record are read before their playlists, so a copy
  // made while this runs can't look deleted.
  const copiesOnRecord = db.prepare(
    'SELECT * FROM playlist_user_copies WHERE plex_playlist_key IS NOT NULL AND synced_at IS NOT NULL'
  ).all();
  const profiles = await readProfiles();
  if (profiles) {
    await checkForDeletedCopies(profiles, copiesOnRecord);
    for (const name of claimedNames) managedNames.add(name);
    results.push(...await adoptProfilePlaylists(profiles, { managedNames, claimedNames }));
  }

  // Already-managed playlists: check each for artists added by hand
  // directly in Plex since the last build (e.g. dragging a track into the
  // playlist), and rebuild only the ones where something actually changed.
  // This is what makes "Scan" catch drift on an existing playlist instead
  // of only ever finding brand-new ones.
  const alreadyHandled = new Set(results.map(r => r.playlistId));
  for (const p of managed) {
    if (alreadyHandled.has(p.id)) continue;
    // Deleted since the scan started (its creator deleted it in Plex).
    if (!db.prepare('SELECT 1 FROM playlists WHERE id = ?').get(p.id)) continue;
    // Collection playlists have no seed artists, so a song dragged into one
    // in Plex isn't turned into a seed (the next build just replaces it).
    if (!p.plex_playlist_key || p.seed_type === 'collection') continue;
    try {
      const seeds = db.prepare('SELECT * FROM playlist_seeds WHERE playlist_id = ?').all(p.id);
      const added = await reconcileManualAdditions(p, seeds);
      if (added > 0) {
        console.log(`[Engine] "${p.name}" has ${added} manually-added artist(s) in Plex, rebuilding...`);
        const result = await buildPlaylist(p.id);
        results.push({ playlistId: p.id, name: p.name, manuallyAddedArtists: added, ...result });
      }
    } catch (err) {
      console.error(`[Engine] Failed to check "${p.name}" for manual additions:`, err.message);
    }
  }

  if (!results.length) {
    console.log('[Engine] No new Radio: playlists or manual additions found');
  }

  return results;
}

// Profile playlists already reported as not usable yet, and the profiles
// that couldn't be read last time, so the 15-minute scan doesn't repeat the
// same log line all day.
const reportedProfilePlaylists = new Set();
let lastUnreadableProfiles = '';

// Is `name` an artist in the library, by its exact name (ignoring case,
// "The " and punctuation)? Stricter than plex.findArtist's "contains"
// fallback, so a playlist called "Radio: Workout" can't latch onto some
// artist that merely has "workout" in its name.
async function exactArtistName(name) {
  const match = await plex.findArtist(name);
  if (!match) return null;
  const same = plex.normalizeArtistName(match.title) === plex.normalizeArtistName(name)
    || (plex.alnumOnly(name) && plex.alnumOnly(match.title) === plex.alnumOnly(name));
  return same ? match.title : null;
}

// Every shared user's audio playlists (family profiles and friends), read
// with their own token. Returns [{ user, playlists }] for the ones that could
// be read, or null if the user list itself couldn't be fetched.
async function readProfiles() {
  let users;
  try {
    users = await plexUsers.getUsersWithTokens();
  } catch (err) {
    console.warn(`[Engine] Couldn't list Plex users to check their playlists: ${err.message}`);
    return null;
  }
  const profiles = [];
  const unreadable = [];
  for (const user of users) {
    if (!user.token || !user.hasMusic) continue;
    try {
      profiles.push({ user, playlists: await plex.getAllPlaylists(user.token) });
    } catch (err) {
      unreadable.push(user.title);
    }
  }
  const unreadableNow = unreadable.sort().join(', ');
  if (unreadableNow !== lastUnreadableProfiles) {
    if (unreadableNow) console.warn(`[Engine] Couldn't read the playlists of: ${unreadableNow}`);
    lastUnreadableProfiles = unreadableNow;
  }
  return profiles;
}

// Copies people have deleted in Plex: a copy on record that's no longer in
// that person's playlists. Each one is checked once more with Plex (a 404
// on the copy itself) and against the database (still the same copy, and
// not being updated right now) before it counts, so a slow or odd answer
// from Plex can't take someone off a playlist. See
// playlistSharing.userDeletedTheirCopy for what happens then.
async function checkForDeletedCopies(profiles, copiesOnRecord) {
  const byUser = new Map(profiles.map(p => [p.user.id, p]));
  for (const copy of copiesOnRecord) {
    const profile = byUser.get(String(copy.plex_user_id));
    if (!profile) continue; // their playlists couldn't be read this time
    const theirs = profile.playlists;
    if (theirs.some(p => p.key === copy.plex_playlist_key
      || (copy.plex_playlist_id && String(p.ratingKey) === String(copy.plex_playlist_id)))) continue;
    if (playlistSharing.isSyncing(copy.playlist_id)) continue;
    try {
      await plex.getPlaylistItems(copy.plex_playlist_key, profile.user.token);
      continue; // still there after all
    } catch (err) {
      if (err.status !== 404) continue;
    }
    const now = db.prepare('SELECT plex_playlist_key FROM playlist_user_copies WHERE id = ?').get(copy.id);
    if (!now || now.plex_playlist_key !== copy.plex_playlist_key || playlistSharing.isSyncing(copy.playlist_id)) continue;
    try {
      await playlistSharing.userDeletedTheirCopy(copy.playlist_id, profile.user.id, profile.user.title);
    } catch (err) {
      console.error(`[Engine] Couldn't record that ${profile.user.title} deleted a playlist:`, err.message);
    }
  }
}

// "Radio:" playlists people made in their own Plex profiles (family
// profiles and friends). The main account can't see those, so each user's
// playlists are read with their own token (see plexUsers.js). Each new one
// becomes a Tunecraft playlist: the main account holds the real one, the
// playlist the person made becomes their copy, and it's shared with just
// them. Its seeds are the artists named after "Radio:" that are in the
// library plus the artists of any songs already in it, so "Radio: Workout"
// with a few songs in it works even though no artist is called Workout.
// Playlists with the same name as one Tunecraft already has are left alone
// (that includes the copies Tunecraft itself puts in people's accounts).
async function adoptProfilePlaylists(profiles, { managedNames, claimedNames }) {
  const copyKeys = new Set(
    db.prepare('SELECT plex_user_id, plex_playlist_key FROM playlist_user_copies WHERE plex_playlist_key IS NOT NULL')
      .all().map(r => `${r.plex_user_id}|${r.plex_playlist_key}`)
  );

  const found = [];
  for (const { user, playlists } of profiles) {
    for (const p of playlists) {
      if (!/^radio:/i.test(p.title || '') || p.smart) continue;
      if (copyKeys.has(`${user.id}|${p.key}`)) continue;
      if (managedNames.has(p.title.toLowerCase())) continue;
      found.push({ user, playlist: p });
    }
  }
  if (!found.length) return [];

  const results = [];
  found.sort((a, b) => (a.playlist.addedAt || 0) - (b.playlist.addedAt || 0));
  for (const { user, playlist: p } of found) {
    const nameLower = p.title.toLowerCase();
    const reportKey = `${user.id}|${p.key}`;
    if (claimedNames.has(nameLower)) {
      if (!reportedProfilePlaylists.has(reportKey)) {
        console.log(`[Engine] Skipping "${p.title}" in ${user.title}'s profile: another playlist with this name was picked up first.`);
        reportedProfilePlaylists.add(reportKey);
      }
      continue;
    }
    try {
      const adopted = await adoptProfilePlaylist(user, p, reportKey);
      if (adopted) {
        claimedNames.add(nameLower);
        managedNames.add(nameLower);
        results.push(adopted);
      }
    } catch (err) {
      console.error(`[Engine] Failed to pick up "${p.title}" from ${user.title}'s profile:`, err.message);
    }
  }
  return results;
}

async function adoptProfilePlaylist(user, p, reportKey) {
  const items = await plex.getPlaylistItems(p.key, user.token);
  const parsed = parseRadioPlaylistName(p.title) || { seeds: [] };
  const seeds = [];
  const seen = new Set();
  const addSeed = (name) => {
    const k = plex.normalizeArtistName(name);
    if (!name || seen.has(k)) return;
    seen.add(k);
    seeds.push(name);
  };
  for (const name of parsed.seeds) addSeed(await exactArtistName(name));
  for (const item of items) addSeed(itemArtist(item));

  if (!seeds.length) {
    if (!reportedProfilePlaylists.has(reportKey)) {
      const named = parsed.seeds.length ? `"${parsed.seeds.join('" and "')}" isn't an artist in the library` : 'it names no artist';
      console.log(`[Engine] Found "${p.title}" in ${user.title}'s profile, but ${named} and it has no songs yet. It'll be picked up once a few songs are added to it.`);
      reportedProfilePlaylists.add(reportKey);
    }
    return null;
  }

  const defaultSeedPercentage = parseInt(getSetting('default_seed_percentage') || '20', 10);
  const defaultTrackCount = parseInt(getSetting('default_track_count') || '100', 10);
  const defaultTrackPoolSize = parseInt(getSetting('default_track_pool_size') || '30', 10);
  const defaultRefreshSchedule = getSetting('default_refresh_schedule') || 'weekly';
  const playlistId = db.transaction(() => {
    const info = db.prepare(`
      INSERT INTO playlists (name, seed_type, seed_percentage, track_count, track_pool_size, refresh_schedule, share_mode, owner_plex_user_id, owner_title)
      VALUES (?, 'artist', ?, ?, ?, ?, 'selected', ?, ?)
    `).run(p.title, defaultSeedPercentage, defaultTrackCount, defaultTrackPoolSize, defaultRefreshSchedule, user.id, user.title);
    const id = Number(info.lastInsertRowid);
    db.prepare('INSERT OR IGNORE INTO playlist_share_users (playlist_id, plex_user_id) VALUES (?, ?)').run(id, user.id);
    // Their playlist is their copy: builds update it in place.
    db.prepare(`
      INSERT INTO playlist_user_copies (playlist_id, plex_user_id, user_title, plex_playlist_key, plex_playlist_id)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, user.id, user.title, p.key, p.ratingKey == null ? null : String(p.ratingKey));
    const insertSeed = db.prepare('INSERT OR IGNORE INTO playlist_seeds (playlist_id, artist_name, weight) VALUES (?, ?, 5)');
    for (const seed of seeds) insertSeed.run(id, seed);
    return id;
  })();

  console.log(`[Engine] Picked up "${p.title}" from ${user.title}'s profile, shared with just them. Seeds: ${seeds.join(', ')}`);
  const result = await buildPlaylist(playlistId);
  return { playlistId, name: p.title, owner: user.title, ...result };
}

// Refresh all playlists due for weekly refresh (runs Monday morning)
async function refreshDuePlaylists() {
  const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const due = db.prepare(`
    SELECT id, name FROM playlists
    WHERE refresh_schedule = 'weekly'
      AND (last_refreshed_at IS NULL OR last_refreshed_at < ?)
  `).all(oneWeekAgo);

  console.log(`[Engine] ${due.length} playlist(s) due for refresh`);
  const results = [];

  for (const playlist of due) {
    try {
      console.log(`[Engine] Refreshing "${playlist.name}"...`);
      const result = await buildPlaylist(playlist.id);
      results.push({ playlistId: playlist.id, name: playlist.name, ...result });
    } catch (err) {
      console.error(`[Engine] Failed to refresh "${playlist.name}":`, err.message);
      results.push({ playlistId: playlist.id, name: playlist.name, error: err.message });
    }
  }

  return results;
}

module.exports = {
  buildPlaylist,
  scanForNewRadioPlaylists,
  refreshDuePlaylists,
  parseRadioPlaylistName,
  generatePlaylistName,
  calculateAllocations,
  allocateProportionally,
};
