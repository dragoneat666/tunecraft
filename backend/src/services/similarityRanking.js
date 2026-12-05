const plex = require('./plex');
const listenbrainz = require('./listenbrainz');
const deezer = require('./deezer');

// Combined similar-artist scoring. Drives buildPlaylist's auto-add and
// recommendation decisions, and the on-demand GET /:id/similar/combined.
//
// The scoring, in order:
//   1. Per seed, take Plex's own similar-artist list (from Plex's metadata,
//      ~30 artists, best first). If Plex has no list for the seed (artist
//      not in the library, or Plex has no data), use Deezer's related
//      artists instead. Neither gives a similarity number, only an order, so
//      rank is turned into a percentage: #1 = 100%, then 4% less per place
//      (×0.96 each step -- #5 ≈ 85%, #13 ≈ 61%, #20 ≈ 46%, #30 ≈ 31%).
//   2. ListenBrainz's similar-artist score, converted to a % of that seed's
//      own top ListenBrainz match (raw ListenBrainz scores aren't comparable
//      across different artists).
//   3. Blend the two into one number per (seed, candidate) pair: average
//      when both sources have data. An artist missing from ListenBrainz is
//      "no opinion" (Plex's number is used alone). An artist missing from
//      the seed's Plex/Deezer list counts as one place below the end of
//      that list (~29% for a 30-artist list), since those lists are short
//      and stop at their best matches.
//   4. When a candidate is surfaced by more than one seed, take the best of
//      its per-seed blended scores as the base, then add a small bonus for
//      each additional seed that also independently surfaced it.
//   5. "Sounds like" tie-breaker: if Plex's sonic analysis says a candidate
//      sounds like a seed, add up to +3 (closest sound-alike gets the full
//      +3, sliding down to ~0 at the end of Plex's list). It only nudges
//      candidates the other sources already found -- it never brings in an
//      artist on its own, since sounding alike isn't the same as being alike.
//   6. Check the candidate's MusicBrainz genre tags against the union of
//      all the seeds' genre tags. One shared tag is enough to pass; missing
//      genre data on either side is "can't check," not a mismatch, and is
//      never penalized. No overlap multiplies the score by 0.9.

// How much the combined score bumps per additional seed that also
// independently surfaced a given candidate, and the cap on that bonus.
const CORROBORATION_BONUS_PER_SEED = 5;
const CORROBORATION_BONUS_CAP = 15;

// Rank-to-percentage curve for ordered lists with no score (Plex, Deezer).
const RANK_DECAY = 0.96;

// Largest "sounds like" nudge, in percentage points.
const SONIC_BONUS_MAX = 3;

// Multiplier applied when a candidate shares no genre tag with any seed
// (and genre data was actually available to check). A soft penalty rather
// than a veto.
const GENRE_MISMATCH_MULTIPLIER = 0.9;

// The genre check needs 1-2 MusicBrainz lookups per candidate, and
// MusicBrainz asks for ~1 req/sec, so it only runs on the top N candidates
// by pre-genre score; anyone past that keeps their pre-genre score, clearly
// marked as not checked rather than silently treated as a genre match.
const GENRE_CHECK_TOP_N = 30;

function sleep(ms) {
  return listenbrainz.sleep(ms);
}

function rankToPct(rank) {
  return 100 * Math.pow(RANK_DECAY, rank - 1);
}

function sonicBonusForRank(rank, listLength) {
  return SONIC_BONUS_MAX * (1 - (rank - 1) / Math.max(listLength, 1));
}

// Reduces an artist name to bare alphanumerics for candidate-merging
// purposes. Plex, ListenBrainz/MusicBrainz and Deezer don't always agree on
// punctuation for the same artist (a plain hyphen in "Blink-182" vs.
// MusicBrainz's typographic one, a leading "The", curly vs. straight
// apostrophes), so merging by a plain lowercased name would split one band
// into two entries.
function candidateKey(name) {
  return (name || '')
    .trim()
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]/g, '');
}

// Runs the full combined-scoring pipeline for a playlist's seeds.
// `seeds` is an array of { artist_name } (playlist_seeds rows work fine).
// Returns { candidates, seedGenres, warnings }.
async function computeCombinedSimilarity(seeds) {
  const warnings = [];
  const seedGenrePool = new Set();

  // candidateKey -> { name, mbid, perSeed: [{ seedName, plexPct, deezerPct, lbPct, blended }] }
  const candidates = new Map();
  // candidateKey -> best "sounds like" bonus across all seeds
  const sonicBonusByKey = new Map();

  // Paces every MusicBrainz-hitting call across the whole run so nothing
  // outruns MusicBrainz's ~1 req/sec ask.
  let mbCallCount = 0;
  async function paceMb() {
    if (mbCallCount > 0) await sleep(listenbrainz.MB_RATE_LIMIT_MS);
    mbCallCount++;
  }

  for (const seed of seeds) {
    const seedKey = candidateKey(seed.artist_name);

    // 1. Plex's own similar-artist list, or Deezer's if Plex has none.
    let ordered = [];
    let orderedSource = null;
    const plexOutcome = await plex.getSimilarArtists(seed.artist_name);
    if (plexOutcome?.results.length) {
      ordered = plexOutcome.results;
      orderedSource = 'plex';
    } else {
      const dz = await deezer.getRelatedArtists(seed.artist_name);
      if (dz?.results.length) {
        ordered = dz.results;
        orderedSource = 'deezer';
        warnings.push(`Plex had no similar-artist list for "${seed.artist_name}" — used Deezer's related artists instead.`);
      } else {
        warnings.push(`Neither Plex nor Deezer had similar artists for "${seed.artist_name}".`);
      }
    }

    // 2. ListenBrainz.
    await paceMb();
    const lbOutcome = await listenbrainz.getSimilarArtists(seed.artist_name);
    if (!lbOutcome) {
      warnings.push(`Couldn't resolve "${seed.artist_name}" on MusicBrainz for ListenBrainz lookup — skipped for this seed.`);
    } else if (lbOutcome.algorithmFailed) {
      warnings.push(`ListenBrainz had no similar-artist data for "${lbOutcome.name}".`);
    }
    const lbResults = lbOutcome?.results || [];
    const lbTop = lbResults[0]?.score || 0;

    // Seed's own genre tags, folded into the pool every candidate gets
    // checked against.
    if (lbOutcome?.mbid) {
      await paceMb();
      const genres = await listenbrainz.getGenres(lbOutcome.mbid);
      if (genres) genres.forEach(g => seedGenrePool.add(g));
    }

    // 5 (collected now, applied below). "Sounds like" list from Plex.
    const sonic = await plex.getSonicallySimilarArtists(seed.artist_name);
    for (const s of sonic) {
      const key = candidateKey(s.name);
      const bonus = sonicBonusForRank(s.rank, sonic.length);
      if (bonus > (sonicBonusByKey.get(key) || 0)) sonicBonusByKey.set(key, bonus);
    }

    // Merge this seed's sources by name before blending, so a candidate
    // found by both gets one blended number, not two separate entries.
    const bySeedCandidate = new Map();
    for (const r of ordered) {
      const key = candidateKey(r.name);
      if (!key || key === seedKey || bySeedCandidate.has(key)) continue;
      bySeedCandidate.set(key, {
        name: r.name,
        mbid: null,
        plexPct: orderedSource === 'plex' ? rankToPct(r.rank) : null,
        deezerPct: orderedSource === 'deezer' ? rankToPct(r.rank) : null,
        lbPct: null,
      });
    }
    for (const r of lbResults) {
      const key = candidateKey(r.name);
      if (!key || key === seedKey) continue;
      const existing = bySeedCandidate.get(key) || { name: r.name, mbid: null, plexPct: null, deezerPct: null, lbPct: null };
      if (existing.lbPct == null) existing.lbPct = lbTop ? (r.score / lbTop) * 100 : 0;
      existing.mbid = existing.mbid || r.mbid || null;
      bySeedCandidate.set(key, existing);
    }

    // Plex's and Deezer's lists are short (~30 and 20 artists), so an artist
    // missing from the seed's list isn't really "no opinion" -- it means
    // "less similar than the last one listed". Count it as one place below
    // the end of the list when blending (stored pct stays null, shown as
    // "not listed"), so a ListenBrainz-only pick can't outrank artists both
    // sources agree on. Only applies when the seed actually had a list.
    const notListedPct = ordered.length ? rankToPct(ordered.length + 1) : null;

    for (const [key, entry] of bySeedCandidate) {
      const listedPct = entry.plexPct != null ? entry.plexPct : entry.deezerPct;
      const primaryPct = listedPct != null ? listedPct : notListedPct;
      const blended = primaryPct != null && entry.lbPct != null
        ? (primaryPct + entry.lbPct) / 2
        : (primaryPct != null ? primaryPct : entry.lbPct);

      const candidate = candidates.get(key) || { name: entry.name, mbid: entry.mbid, perSeed: [] };
      candidate.mbid = candidate.mbid || entry.mbid;
      candidate.perSeed.push({
        seedName: seed.artist_name,
        plexPct: entry.plexPct,
        deezerPct: entry.deezerPct,
        lbPct: entry.lbPct,
        blended,
      });
      candidates.set(key, candidate);
    }
  }

  // Base score + multi-seed corroboration bonus + "sounds like" nudge,
  // before genre.
  const seedKeys = new Set(seeds.map(s => candidateKey(s.artist_name)));
  const scored = [];
  for (const [key, candidate] of candidates) {
    if (seedKeys.has(key)) continue;
    const best = candidate.perSeed.reduce((a, b) => (b.blended > a.blended ? b : a));
    const corroboratingSeeds = candidate.perSeed.length;
    const bonus = Math.min(CORROBORATION_BONUS_CAP, CORROBORATION_BONUS_PER_SEED * (corroboratingSeeds - 1));
    const sonicBonus = Math.round((sonicBonusByKey.get(key) || 0) * 10) / 10;
    const preGenreScore = Math.min(100, best.blended + bonus + sonicBonus);
    scored.push({
      name: candidate.name,
      mbid: candidate.mbid,
      perSeed: candidate.perSeed,
      // Top-level copies of the best-scoring seed's per-source percentages,
      // for the UI's match-breakdown line (persisted into recommendations /
      // playlist_artist_stats by playlistEngine.js). Null when that source
      // had no data for the best seed.
      plexPct: best.plexPct,
      deezerPct: best.deezerPct,
      lbPct: best.lbPct,
      sonicBonus,
      corroboratingSeeds,
      bonus,
      preGenreScore,
    });
  }
  scored.sort((a, b) => b.preGenreScore - a.preGenreScore);

  // Genre check, capped to the top N by pre-genre score.
  const toCheck = scored.slice(0, GENRE_CHECK_TOP_N);
  const skipped = scored.slice(GENRE_CHECK_TOP_N);

  // Every path that leaves a candidate's genre unchecked also records WHY.
  for (const candidate of toCheck) {
    if (seedGenrePool.size === 0) {
      candidate.genreChecked = false;
      candidate.genreMatched = null;
      candidate.genreSkipReason = 'no_seed_genre_data';
      candidate.finalScore = candidate.preGenreScore;
      continue;
    }
    let mbid = candidate.mbid;
    if (!mbid) {
      await paceMb();
      const resolved = await listenbrainz.resolveMusicBrainzId(candidate.name);
      // Used for the genre lookup only, not saved: a by-name MusicBrainz
      // search can land on a same-named artist, and a saved mbid is what
      // "+ Lidarr" would add.
      mbid = resolved?.mbid || null;
    }
    if (!mbid) {
      candidate.genreChecked = false;
      candidate.genreMatched = null;
      candidate.genreSkipReason = 'no_mbid';
      candidate.finalScore = candidate.preGenreScore;
      continue;
    }
    await paceMb();
    const candidateGenres = await listenbrainz.getGenres(mbid);
    if (!candidateGenres || candidateGenres.length === 0) {
      candidate.genreChecked = false;
      candidate.genreMatched = null;
      candidate.genreSkipReason = 'no_candidate_genre_data';
      candidate.finalScore = candidate.preGenreScore;
      continue;
    }
    const overlap = candidateGenres.some(g => seedGenrePool.has(g));
    candidate.genreChecked = true;
    candidate.genreMatched = overlap;
    candidate.genreSkipReason = null;
    candidate.finalScore = overlap ? candidate.preGenreScore : candidate.preGenreScore * GENRE_MISMATCH_MULTIPLIER;
  }
  for (const candidate of skipped) {
    candidate.genreChecked = false;
    candidate.genreMatched = null;
    candidate.genreSkipReason = 'below_cap';
    candidate.finalScore = candidate.preGenreScore;
  }

  scored.sort((a, b) => b.finalScore - a.finalScore);

  if (skipped.length > 0) {
    warnings.push(`Genre check only ran on the top ${GENRE_CHECK_TOP_N} candidates by score — ${skipped.length} more weren't checked, to keep this from taking forever.`);
  }
  if (seedGenrePool.size === 0) {
    warnings.push(`No MusicBrainz genre data found for any seed artist — genre check was skipped for everyone.`);
  }

  return { candidates: scored, seedGenres: [...seedGenrePool], warnings };
}

module.exports = {
  computeCombinedSimilarity,
  CORROBORATION_BONUS_PER_SEED,
  CORROBORATION_BONUS_CAP,
  GENRE_MISMATCH_MULTIPLIER,
  GENRE_CHECK_TOP_N,
  SONIC_BONUS_MAX,
  RANK_DECAY,
};
