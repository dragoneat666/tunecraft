import React, { useState, useEffect, useMemo } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { api } from '../hooks/useApi';
import LidarrMatchPicker from '../components/LidarrMatchPicker';

function WeightLabel({ weight }) {
  if (weight === 0) return <span style={{ color: '#e05252', fontSize: 12 }}>Excluded</span>;
  if (weight <= 2) return <span style={{ color: '#e0a052', fontSize: 12 }}>Low</span>;
  if (weight >= 8) return <span style={{ color: '#1db954', fontSize: 12 }}>High</span>;
  return <span style={{ color: '#888', fontSize: 12 }}>Normal</span>;
}

// Why a candidate's genre wasn't checked (see genre_skip_reason in
// db/index.js and similarityRanking.js) -- shown instead of silently
// omitting the genre segment, so "genre not checked" always says *why*
// rather than leaving it ambiguous whether the check ran at all.
const GENRE_SKIP_REASON_TEXT = {
  below_cap: 'genre not checked (outside top 30 by score)',
  no_mbid: 'genre not checked (no MusicBrainz match)',
  no_candidate_genre_data: 'genre not checked (no MusicBrainz genre data)',
  no_seed_genre_data: 'genre not checked (no seed genre data)',
};

// Builds the friendly "why is this the score it is" line shared by the
// Recommendations tab and the Artists tab's match column. Works against
// either a `recommendations` row or a `playlist_artist_stats` row -- both
// tables use the same column names for the combined-score breakdown (see
// db/index.js), so one formatter covers both.
//   "88.0% match - Plex 85.0% - ListenBrainz 87.0% - sounds alike +2.4 -
//    +5 corroboration, 2 seeds · genre ✓ match · via Shinedown, Volbeat"
// Plex (or Deezer, when it stood in for Plex) and ListenBrainz always show
// a segment each -- "not in top 30" / "N/A" when that source didn't list
// this artist, so a missing source reads as "we checked and it wasn't
// there" rather than being silently dropped. Genre always shows a segment too:
// either the match/mismatch result, or a specific reason it wasn't checked
// at all (see GENRE_SKIP_REASON_TEXT above). Rows from before the switch
// away from Last.fm have no Plex/Deezer numbers until the next rebuild.
function formatMatchLine(row) {
  const bits = [`${(row.similarity_score * 100).toFixed(1)}% match`];
  if (row.deezer_pct != null && row.plex_pct == null) {
    bits.push(`Deezer ${row.deezer_pct.toFixed(1)}%`);
  } else {
    // Not on the seed's Plex list (only ~30 long) -- counted as just below
    // the end of the list when blending, see similarityRanking.js.
    bits.push(`Plex ${row.plex_pct != null ? row.plex_pct.toFixed(1) + '%' : 'not in top 30'}`);
  }
  bits.push(`ListenBrainz ${row.lb_pct != null ? row.lb_pct.toFixed(1) + '%' : 'N/A'}`);
  if (row.sonic_bonus > 0) bits.push(`sounds alike +${row.sonic_bonus.toFixed(1)}`);
  if (row.corroboration_bonus > 0) bits.push(`+${row.corroboration_bonus} corroboration, ${row.corroborating_seeds} seeds`);
  let line = bits.join(' - ');
  const tail = [];
  tail.push(row.genre_checked
    ? `genre ${row.genre_matched ? '✓ match' : '✗ no match (×0.9)'}`
    : (GENRE_SKIP_REASON_TEXT[row.genre_skip_reason] || 'genre not checked'));
  if (row.via_seeds) tail.push(`via ${row.via_seeds}`);
  if (tail.length) line += (line ? ' · ' : '') + tail.join(' · ');
  return line;
}

// The number a song was ranked by, in its source's own terms: Plex's
// popularity is a play count, ListenBrainz's a listen count, Deezer's an
// internal rank. Returns null when there's nothing worth showing.
function compactNumber(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
}
function formatPopularity(popularity, source) {
  if (!popularity || !source) return null;
  if (source === 'plex') return `${compactNumber(popularity)} plays`;
  if (source === 'listenbrainz') return `${compactNumber(popularity)} listens`;
  if (source === 'deezer') return `Deezer rank ${compactNumber(popularity)}`;
  return null;
}

export default function PlaylistDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [playlist, setPlaylist] = useState(null);
  const [loading, setLoading] = useState(true);
  const [rebuilding, setRebuilding] = useState(false);
  const [tab, setTab] = useState('seeds');
  const [newArtist, setNewArtist] = useState('');
  const [addingArtist, setAddingArtist] = useState(false);
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);
  const [pickerRec, setPickerRec] = useState(null); // rec currently being matched against MusicBrainz

  useEffect(() => {
    load();
  }, [id]);

  async function load() {
    try {
      setLoading(true);
      setPlaylist(await api.getPlaylist(id));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  async function handleRebuild() {
    try {
      setRebuilding(true);
      setError(null);
      const result = await api.rebuildPlaylist(id);
      setSuccess(`Rebuilt: ${result.trackCount} tracks added`);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setRebuilding(false);
    }
  }

  async function handleWeightChange(seedId, weight) {
    try {
      await api.updateSeed(id, seedId, { weight: parseInt(weight) });
      setPlaylist(prev => ({
        ...prev,
        seeds: prev.seeds.map(s => s.id === seedId ? { ...s, weight: parseInt(weight) } : s),
      }));
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleRemoveSeed(seedId) {
    if (!confirm('Remove this artist from the playlist?')) return;
    try {
      await api.removeSeed(id, seedId);
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleAddArtist(e) {
    e.preventDefault();
    if (!newArtist.trim()) return;
    try {
      setAddingArtist(true);
      await api.addSeed(id, { artist_name: newArtist.trim() });
      setNewArtist('');
      setSuccess(`Added "${newArtist.trim()}" to playlist`);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setAddingArtist(false);
    }
  }

  async function handleDelete() {
    if (!confirm(`Delete playlist "${playlist.name}"?`)) return;
    const deleteFromPlex = confirm('Also delete from Plex?');
    try {
      await api.deletePlaylist(id, deleteFromPlex);
      navigate('/');
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleAddToLidarr(recId) {
    try {
      const result = await api.addToLidarr(recId);
      setSuccess(result.message);
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleDismissRec(recId) {
    try {
      await api.dismissRecommendation(recId);
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleAddRecToPlaylist(recId) {
    try {
      await api.addRecToPlaylist(recId, { playlist_id: parseInt(id) });
      setSuccess('Artist added to playlist seeds');
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  function handleLidarrPicked(result) {
    setPickerRec(null);
    setSuccess(result.message);
    load();
  }

  // Bans an artist from this playlist (Artists tab's ✕ button). Recorded
  // immediately, but doesn't touch Plex or rebuild the playlist itself --
  // see the route's own comment for why. Removes them as a seed if they
  // were one, same as the Seeds tab's ✕.
  async function handleBanArtist(artistName) {
    if (!confirm(`Ban "${artistName}" from this playlist? They'll be excluded from future auto-add/recommendations, and removed as a seed if they're currently one. Takes effect on the next rebuild, not immediately.`)) return;
    try {
      await api.banArtist(id, artistName);
      setSuccess(`Banned "${artistName}" — will drop out of this playlist on the next rebuild.`);
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  // Distinct artists actually present in the current track list, with how
  // many tracks each one contributes. Derived from playlist.tracks rather
  // than a separate API call since that data's already fetched.
  const artistCounts = useMemo(() => {
    if (!playlist?.tracks?.length) return [];
    const counts = new Map();
    for (const t of playlist.tracks) {
      counts.set(t.artist_name, (counts.get(t.artist_name) || 0) + 1);
    }
    return [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [playlist?.tracks]);

  // playlist_artist_stats rows keyed by lowercased artist name, for the
  // Artists tab's match-breakdown column. Rewritten every build (see
  // playlistEngine.js) -- an artist in artistCounts but missing here just
  // means the playlist hasn't been rebuilt since this feature shipped yet.
  const artistStatsByName = useMemo(() => {
    const map = new Map();
    for (const s of (playlist?.artistStats || [])) {
      map.set(s.artist_name.toLowerCase(), s);
    }
    return map;
  }, [playlist?.artistStats]);

  const bannedSet = useMemo(() => {
    return new Set((playlist?.bannedArtists || []).map(a => a.toLowerCase()));
  }, [playlist?.bannedArtists]);

  if (loading) return <div className="loading">Loading...</div>;
  if (!playlist) return <div className="alert alert-error">Playlist not found</div>;

  return (
    <div>
      <div className="page-header">
        <div>
          <Link to="/" style={{ color: '#888', fontSize: 14, textDecoration: 'none' }}>← Back</Link>
          <h1 className="page-title" style={{ marginTop: 8 }}>{playlist.name}</h1>
          <div style={{ fontSize: 13, color: '#888', marginTop: 4, display: 'flex', gap: 16 }}>
            <span>🎵 {playlist.tracks?.length || 0} tracks</span>
            <span>🌱 {playlist.seeds?.length || 0} seed artists</span>
            <span>🔄 {playlist.refresh_schedule}</span>
            {playlist.last_refreshed_at && (
              <span>Last: {new Date(playlist.last_refreshed_at).toLocaleDateString()}</span>
            )}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <button className="btn btn-secondary" onClick={handleRebuild} disabled={rebuilding}>
            {rebuilding ? '⏳ Rebuilding...' : '🔄 Rebuild'}
          </button>
          <button className="btn btn-danger btn-sm" onClick={handleDelete}>🗑️ Delete</button>
        </div>
      </div>

      {error && <div className="alert alert-error">❌ {error} <button onClick={() => setError(null)} style={{ marginLeft: 8, background: 'none', border: 'none', color: 'inherit', cursor: 'pointer' }}>✕</button></div>}
      {success && <div className="alert alert-success">✅ {success} <button onClick={() => setSuccess(null)} style={{ marginLeft: 8, background: 'none', border: 'none', color: 'inherit', cursor: 'pointer' }}>✕</button></div>}

      <div className="tabs">
        {['seeds', 'recommendations', 'tracks', 'artists', 'songtest', 'settings'].map(t => (
          <button key={t} className={`tab ${tab === t ? 'active' : ''}`} onClick={() => setTab(t)}>
            {t === 'seeds' && `🌱 Seeds (${playlist.seeds?.length || 0})`}
            {t === 'recommendations' && `💡 Recommendations (${playlist.recommendations?.length || 0})`}
            {t === 'tracks' && `🎵 Tracks (${playlist.tracks?.length || 0})`}
            {t === 'artists' && `🎤 Artists (${artistCounts.length})`}
            {t === 'songtest' && '🧪 Song Test'}
            {t === 'settings' && '⚙️ Settings'}
          </button>
        ))}
      </div>

      {tab === 'seeds' && (
        <div className="card">
          <div className="card-title">Seed Artists</div>
          <p style={{ fontSize: 13, color: '#888', marginBottom: 16 }}>
            Adjust weights to control how many songs each artist contributes. Weight 5 is default, 10 gets 50% more songs, 1 gets 50% fewer, 0 excludes the artist.
          </p>

          {playlist.seeds?.map(seed => (
            <div key={seed.id} className="seed-item">
              <div className="seed-name">{seed.artist_name}</div>
              <div className="weight-control" style={{ width: 200 }}>
                <input
                  type="range" min="0" max="10"
                  value={seed.weight}
                  className="weight-slider"
                  onChange={e => handleWeightChange(seed.id, e.target.value)}
                />
                <span className="weight-value">{seed.weight}</span>
                <WeightLabel weight={seed.weight} />
              </div>
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => handleRemoveSeed(seed.id)}
              >✕</button>
            </div>
          ))}

          <form onSubmit={handleAddArtist} style={{ marginTop: 20, display: 'flex', gap: 10 }}>
            <input
              className="form-input"
              placeholder="Add artist..."
              value={newArtist}
              onChange={e => setNewArtist(e.target.value)}
            />
            <button type="submit" className="btn btn-primary" disabled={addingArtist || !newArtist.trim()}>
              {addingArtist ? 'Adding...' : 'Add'}
            </button>
          </form>
        </div>
      )}

      {tab === 'recommendations' && (
        <div className="card">
          <div className="card-title">Similar Artist Recommendations</div>
          <p style={{ fontSize: 13, color: '#888', marginBottom: 16 }}>
            Blends Plex's own similar-artist list (Deezer's when Plex has none) with ListenBrainz into one
            score per artist, with a bonus when more than one of your seeds agrees, a small nudge when Plex's
            sonic analysis says they sound alike, and a MusicBrainz genre sanity check (soft penalty on a
            mismatch, never a hard cutoff). Artists similar to your seeds that are already in your Plex
            library and score high enough get added to this playlist automatically — these didn't. Refreshes
            when you rebuild, when the playlist is created, and on its weekly schedule.
          </p>
          {!playlist.recommendations?.length ? (
            <p style={{ color: '#888', fontSize: 14 }}>No recommendations yet. Rebuild the playlist to generate them.</p>
          ) : (
            playlist.recommendations.map(rec => (
              <div key={rec.id} className="rec-item">
                <div className="rec-info">
                  <div className="rec-name">{rec.artist_name}</div>
                  <div className="rec-meta">
                    {formatMatchLine(rec)}
                    {' · '}
                    {rec.source === 'plex' ? 'already in your library' : 'not in your library'}
                  </div>
                </div>
                <div className="rec-actions">
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => handleAddRecToPlaylist(rec.id)}
                    title="Add as seed to this playlist"
                  >+ Playlist</button>
                  {rec.source === 'plex' ? (
                    // Already sitting in your Plex library — just below the
                    // similarity threshold to auto-add. There's nothing to
                    // fetch from Lidarr for music you already own, so only
                    // offer the manual "+ Playlist" add above.
                    <span style={{ fontSize: 12, color: '#888' }}>Already in your library</span>
                  ) : rec.in_lidarr ? (
                    <span style={{ fontSize: 12, color: '#1db954' }}>✓ In Lidarr</span>
                  ) : (
                    <>
                      <button
                        className="btn btn-primary btn-sm"
                        onClick={() => handleAddToLidarr(rec.id)}
                      >+ Lidarr</button>
                      <button
                        className="btn btn-secondary btn-sm"
                        title="Multiple artists can share this name — pick the right MusicBrainz match before adding"
                        onClick={() => setPickerRec(rec)}
                      >🔍 Pick match</button>
                    </>
                  )}
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => handleDismissRec(rec.id)}
                  >✕</button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {pickerRec && (
        <LidarrMatchPicker
          recId={pickerRec.id}
          artistName={pickerRec.artist_name}
          onClose={() => setPickerRec(null)}
          onAdded={handleLidarrPicked}
        />
      )}

      {tab === 'tracks' && (
        <div className="card">
          <div className="card-title">Current Tracks</div>
          {!playlist.tracks?.length ? (
            <p style={{ color: '#888', fontSize: 14 }}>No tracks yet. Rebuild the playlist to populate it.</p>
          ) : (
            <div style={{ maxHeight: 500, overflowY: 'auto' }}>
              {playlist.tracks.map((track, i) => (
                <div key={track.id} style={{ display: 'flex', gap: 12, padding: '10px 0', borderBottom: '1px solid #222' }}>
                  <span style={{ color: '#555', width: 28, flexShrink: 0, textAlign: 'right' }}>{i + 1}</span>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontWeight: 500 }}>{track.track_title}</div>
                    <div style={{ fontSize: 12, color: '#888' }}>{track.artist_name} · {track.album_name}</div>
                  </div>
                  {formatPopularity(track.popularity, track.popularity_source) && (
                    <div style={{ fontSize: 12, color: '#666' }}>
                      {formatPopularity(track.popularity, track.popularity_source)}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'artists' && (
        <div className="card">
          <div className="card-title">Artists in This Playlist</div>
          <p style={{ fontSize: 13, color: '#888', marginBottom: 16 }}>
            Every artist currently contributing tracks to this playlist (seed artists plus auto-included
            similar artists). Banning an artist removes them as a seed (if they're currently one) and
            excludes them from future auto-add/recommendations — it takes effect on the next rebuild, not
            immediately.
          </p>
          {!artistCounts.length ? (
            <p style={{ color: '#888', fontSize: 14 }}>No tracks yet. Rebuild the playlist to populate it.</p>
          ) : (
            artistCounts.map(a => {
              const stat = artistStatsByName.get(a.name.toLowerCase());
              const banned = bannedSet.has(a.name.toLowerCase());
              return (
                <div key={a.name} className="rec-item">
                  <div className="rec-info">
                    <div className="rec-name">
                      {a.name}
                      <span style={{ color: '#888', marginLeft: 8, fontSize: 12, fontWeight: 400 }}>
                        {a.count} track{a.count !== 1 ? 's' : ''}
                      </span>
                      {banned && (
                        <span style={{ color: '#e05252', marginLeft: 8, fontSize: 12, fontWeight: 400 }}>
                          🚫 banned — removed next rebuild
                        </span>
                      )}
                    </div>
                    <div className="rec-meta">
                      {stat
                        ? (stat.is_seed ? 'Seed artist' : formatMatchLine(stat))
                        : 'No match data yet — rebuild to compute it'}
                    </div>
                  </div>
                  <div className="rec-actions">
                    <button
                      className="btn btn-secondary btn-sm"
                      disabled={banned}
                      onClick={() => handleBanArtist(a.name)}
                      title="Ban this artist from this playlist"
                    >{banned ? 'Banned' : '✕ Ban'}</button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {tab === 'songtest' && (
        <SongPopularityTest playlistId={id} seedCount={playlist.seeds?.length || 0} />
      )}

      {tab === 'settings' && (
        <PlaylistSettings playlist={playlist} onUpdate={load} />
      )}
    </div>
  );
}

// Comparison tab: best songs per SEED artist (not the auto-included similar
// artists -- see the backend route's own comment). The Plex sub-tab is the
// exact pool buildPlaylist samples from; ListenBrainz and Deezer are its
// fallbacks, shown raw for comparison. Nothing is written to the database.
// Each sub-tab is fetched on demand (not automatically) since the
// ListenBrainz and Deezer lookups make real external API calls per seed.
const SONG_SOURCES = [
  { key: 'plex', label: 'Plex (used for builds)', loader: 'getSeedSongsPlex' },
  { key: 'listenbrainz', label: 'ListenBrainz', loader: 'getSeedSongsListenBrainz' },
  { key: 'deezer', label: 'Deezer', loader: 'getSeedSongsDeezer' },
];

function SongPopularityTest({ playlistId, seedCount }) {
  const [source, setSource] = useState('plex');
  // Cached per source so switching sub-tabs back and forth doesn't re-fire
  // the external lookups -- only the Refresh button does that.
  const [dataBySource, setDataBySource] = useState({});
  const [loadingSource, setLoadingSource] = useState(null);
  const [errorBySource, setErrorBySource] = useState({});

  async function handleLoad(sourceKey) {
    const def = SONG_SOURCES.find(s => s.key === sourceKey);
    try {
      setLoadingSource(sourceKey);
      setErrorBySource(prev => ({ ...prev, [sourceKey]: null }));
      const result = await api[def.loader](playlistId);
      setDataBySource(prev => ({ ...prev, [sourceKey]: result }));
    } catch (err) {
      setErrorBySource(prev => ({ ...prev, [sourceKey]: err.message }));
    } finally {
      setLoadingSource(null);
    }
  }

  const current = dataBySource[source];
  const currentError = errorBySource[source];
  const currentLoading = loadingSource === source;

  // The secondary numeric signal shown next to each track title differs per
  // source, since each expresses "popularity" differently: Plex gives a play
  // count, ListenBrainz gives real listen/user counts, and Deezer gives an
  // internal rank. Showing the source's own native number rather than
  // normalizing them onto one scale is deliberate.
  function formatSignal(track) {
    if (source === 'plex') {
      return formatPopularity(track.popularity, track.popularitySource) || 'no popularity data';
    }
    if (source === 'listenbrainz') {
      if (track.listenCount == null) return 'no listen data';
      const users = track.userCount != null ? `, ${track.userCount.toLocaleString()} listeners` : '';
      return `${track.listenCount.toLocaleString()} listens${users}`;
    }
    if (source === 'deezer') {
      return track.rank != null ? `rank ${track.rank.toLocaleString()}` : 'no rank';
    }
    return '';
  }

  return (
    <div className="card">
      <div className="card-title">🧪 Song Test</div>
      <p style={{ fontSize: 13, color: '#888', marginBottom: 16 }}>
        Best songs for this playlist's {seedCount} seed artist{seedCount !== 1 ? 's' : ''} only — not the
        auto-included similar artists. The Plex tab is exactly the pool each refresh picks songs from: the
        songs you own, ranked by Plex's popularity numbers (falling back to ListenBrainz, then Deezer, when
        Plex has too little data). ListenBrainz and Deezer are shown raw for comparison. Nothing here is
        saved. Click a source, then Load/Refresh to run it.
      </p>

      <div className="subtabs">
        {SONG_SOURCES.map(s => (
          <button
            key={s.key}
            className={`subtab ${source === s.key ? 'active' : ''}`}
            onClick={() => setSource(s.key)}
          >{s.label}</button>
        ))}
      </div>

      <div style={{ marginBottom: 16 }}>
        <button
          className="btn btn-secondary btn-sm"
          onClick={() => handleLoad(source)}
          disabled={currentLoading || !seedCount}
        >{currentLoading ? '⏳ Loading...' : (current ? '🔄 Refresh' : '▶ Load')}</button>
      </div>

      {!seedCount && <p style={{ color: '#888', fontSize: 14 }}>This playlist has no seed artists yet.</p>}
      {currentError && <div className="alert alert-error">❌ {currentError}</div>}

      {current?.warnings?.length > 0 && (
        <div className="alert alert-error" style={{ marginBottom: 16 }}>
          {current.warnings.map((w, i) => <div key={i}>⚠️ {w}</div>)}
        </div>
      )}

      {current?.artists?.map(a => (
        <div key={a.name} style={{ marginBottom: 20 }}>
          <div style={{ fontWeight: 600, marginBottom: 8 }}>{a.name}</div>
          {!a.tracks.length ? (
            <p style={{ color: '#888', fontSize: 13, marginLeft: 12 }}>No tracks returned.</p>
          ) : (
            <div style={{ marginLeft: 12 }}>
              {a.tracks.map((t, i) => (
                <div key={i} style={{ display: 'flex', gap: 12, padding: '6px 0', borderBottom: '1px solid #222' }}>
                  <span style={{ color: '#555', width: 24, flexShrink: 0, textAlign: 'right' }}>{i + 1}</span>
                  <div style={{ flex: 1 }}>{t.name}</div>
                  <div style={{ fontSize: 12, color: '#666' }}>{formatSignal(t)}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}

      {!current && !currentLoading && !currentError && seedCount > 0 && (
        <p style={{ color: '#888', fontSize: 14 }}>Click Load above to fetch {SONG_SOURCES.find(s => s.key === source).label}'s top tracks for these seeds.</p>
      )}
    </div>
  );
}

function PlaylistSettings({ playlist, onUpdate }) {
  const [trackCount, setTrackCount] = useState(playlist.track_count);
  const [poolSize, setPoolSize] = useState(playlist.track_pool_size);
  const [schedule, setSchedule] = useState(playlist.refresh_schedule);
  // Falls back to 30 when this playlist predates the seed_percentage column
  // (NULL in the DB) -- matches the same fallback buildPlaylist itself uses,
  // so what's shown here is always what the playlist is actually building
  // with, never a misleading blank/zero.
  const [seedPercentage, setSeedPercentage] = useState(playlist.seed_percentage ?? 30);
  const [saving, setSaving] = useState(false);
  const [success, setSuccess] = useState(null);

  async function handleSave(e) {
    e.preventDefault();
    try {
      setSaving(true);
      await api.updatePlaylist(playlist.id, {
        track_count: parseInt(trackCount),
        track_pool_size: parseInt(poolSize),
        refresh_schedule: schedule,
        seed_percentage: parseInt(seedPercentage),
      });
      setSuccess('Settings saved');
      await onUpdate();
    } catch (err) {
      alert(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="card">
      <div className="card-title">Playlist Settings</div>
      {success && <div className="alert alert-success">✅ {success}</div>}
      <form onSubmit={handleSave}>
        <div className="form-group">
          <label className="form-label">Total tracks in playlist</label>
          <input type="number" min="10" max="500" className="form-input"
            value={trackCount} onChange={e => setTrackCount(e.target.value)} />
          <div style={{ fontSize: 12, color: '#666', marginTop: 4 }}>
            How many total songs the playlist will contain
          </div>
        </div>
        <div className="form-group">
          <label className="form-label">Top songs pool size per artist</label>
          <input type="number" min="5" max="100" className="form-input"
            value={poolSize} onChange={e => setPoolSize(e.target.value)} />
          <div style={{ fontSize: 12, color: '#666', marginTop: 4 }}>
            Each artist's top N songs (by Plex's popularity numbers) to sample from (songs are randomly sampled from this pool so the playlist varies on each refresh)
          </div>
        </div>
        <div className="form-group">
          <label className="form-label">Seed artist share (%)</label>
          <input type="number" min="0" max="100" className="form-input"
            value={seedPercentage} onChange={e => setSeedPercentage(e.target.value)} />
          <div style={{ fontSize: 12, color: '#666', marginTop: 4 }}>
            % of this playlist's tracks reserved for the seed artist(s) themselves; the rest goes to similar
            artists. Overrides the global default for this playlist only — change the global default under
            Settings to affect other playlists created from now on.
          </div>
        </div>
        <div className="form-group">
          <label className="form-label">Refresh schedule</label>
          <select className="form-select" value={schedule} onChange={e => setSchedule(e.target.value)}>
            <option value="weekly">Weekly (Monday morning)</option>
            <option value="manual">Manual only</option>
          </select>
        </div>
        <button type="submit" className="btn btn-primary" disabled={saving}>
          {saving ? 'Saving...' : 'Save Settings'}
        </button>
      </form>
    </div>
  );
}
