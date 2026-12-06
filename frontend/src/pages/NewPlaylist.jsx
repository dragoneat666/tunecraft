import React, { useState, useEffect } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { api } from '../hooks/useApi';
import ArtistInput from '../components/ArtistInput';
import CollectionPicker from '../components/CollectionPicker';

export default function NewPlaylist() {
  const navigate = useNavigate();
  const [seedType, setSeedType] = useState('artist');
  const [genre, setGenre] = useState('');
  const [artistInput, setArtistInput] = useState('');
  const [seeds, setSeeds] = useState([]); // { artist_name, weight }
  // Hardcoded to 100/30 here, ignoring settings.default_track_count/
  // default_track_pool_size entirely, was the other place this same "system
  // default isn't actually honored" bug showed up (alongside the backend
  // routes that had the identical problem). Seeded from the real settings
  // once they load below instead.
  const [trackCount, setTrackCount] = useState(100);
  const [poolSize, setPoolSize] = useState(30);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState(null);
  // "From collections" playlists
  const [collections, setCollections] = useState([]); // [{ key, title, libraryTitle, libraryType }]
  const [customName, setCustomName] = useState(null); // null = follow the first collection
  const [songsPerAlbum, setSongsPerAlbum] = useState(10);
  const [cutoffPct, setCutoffPct] = useState(20);
  const [ignorePopularity, setIgnorePopularity] = useState(false);

  useEffect(() => {
    api.getSettings()
      .then(s => {
        if (s.default_track_count != null) setTrackCount(parseInt(s.default_track_count, 10));
        if (s.default_track_pool_size != null) setPoolSize(parseInt(s.default_track_pool_size, 10));
      })
      .catch(() => {}); // fall back to the hardcoded defaults above if settings can't be loaded
  }, []);

  function addArtist() {
    const name = artistInput.trim();
    if (!name || seeds.find(s => s.artist_name.toLowerCase() === name.toLowerCase())) return;
    setSeeds(prev => [...prev, { artist_name: name, weight: 5 }]);
    setArtistInput('');
  }

  function removeArtist(name) {
    setSeeds(prev => prev.filter(s => s.artist_name !== name));
  }

  function updateWeight(name, weight) {
    setSeeds(prev => prev.map(s => s.artist_name === name ? { ...s, weight: parseInt(weight) } : s));
  }

  const collectionName = customName ?? (collections[0] ? `Radio: ${collections[0].title}` : '');

  async function handleCreateFromCollections() {
    if (!collections.length) return setError('Pick at least one collection');
    if (!collectionName.trim()) return setError('Give the playlist a name');
    try {
      setCreating(true);
      setError(null);
      const playlist = await api.createPlaylist({
        seed_type: 'collection',
        name: collectionName.trim(),
        collections,
        track_count: parseInt(trackCount),
        songs_per_album: parseInt(songsPerAlbum),
        song_cutoff_pct: parseInt(cutoffPct),
        ignore_popularity: ignorePopularity,
      });
      navigate(`/playlists/${playlist.id}`);
    } catch (err) {
      setError(err.message);
      setCreating(false);
    }
  }

  async function handleCreate(e) {
    e.preventDefault();
    if (seedType === 'collection') return handleCreateFromCollections();
    if (seedType === 'artist' && !seeds.length) {
      return setError('Add at least one artist');
    }
    if (seedType === 'genre' && !genre.trim()) {
      return setError('Enter a genre');
    }
    try {
      setCreating(true);
      setError(null);
      const playlist = await api.createPlaylist({
        seed_type: seedType,
        seeds: seedType === 'artist' ? seeds : [],
        genre: seedType === 'genre' ? genre.trim() : null,
        track_count: parseInt(trackCount),
        track_pool_size: parseInt(poolSize),
      });
      navigate(`/playlists/${playlist.id}`);
    } catch (err) {
      setError(err.message);
      setCreating(false);
    }
  }

  const previewName = seedType === 'collection'
    ? (collectionName || 'Radio: ...')
    : seedType === 'genre'
    ? (genre ? `Radio: ${genre}` : 'Radio: ...')
    : seeds.length === 0 ? 'Radio: ...'
    : seeds.length === 1 ? `Radio: ${seeds[0].artist_name}`
    : `Radio: ${seeds[0].artist_name} and ${seeds[1].artist_name}${seeds.length > 2 ? ` (+${seeds.length - 2} more)` : ''}`;

  return (
    <div style={{ maxWidth: 640 }}>
      <div className="page-header">
        <div>
          <Link to="/" style={{ color: '#888', fontSize: 14, textDecoration: 'none' }}>← Back</Link>
          <h1 className="page-title" style={{ marginTop: 8 }}>➕ New Playlist</h1>
        </div>
      </div>

      {error && <div className="alert alert-error">❌ {error}</div>}

      <div className="card" style={{ marginBottom: 16 }}>
        <div style={{ fontSize: 14, color: '#888' }}>Preview name:</div>
        <div style={{ fontSize: 20, fontWeight: 700, color: '#1db954', marginTop: 4 }}>{previewName}</div>
      </div>

      <form onSubmit={handleCreate}>
        <div className="card">
          <div className="card-title">Playlist Type</div>
          <div style={{ display: 'flex', gap: 12, marginBottom: 16, flexWrap: 'wrap' }}>
            <button
              type="button"
              className={`btn ${seedType === 'artist' ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setSeedType('artist')}
            >🎤 Artist-based</button>
            <button
              type="button"
              className={`btn ${seedType === 'genre' ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setSeedType('genre')}
            >🎭 Genre-based</button>
            <button
              type="button"
              className={`btn ${seedType === 'collection' ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setSeedType('collection')}
            >🎬 From collections</button>
          </div>

          {seedType === 'collection' && (
            <>
              <p style={{ fontSize: 13, color: '#888', marginBottom: 12 }}>
                Movies and shows in the collections are matched to soundtrack albums you own.
                Music collections (albums, artists or songs) are used as they are.
                After it's made you can block items, link or unlink albums, and pick songs.
              </p>
              <div className="form-group">
                <label className="form-label">Playlist name</label>
                <input
                  className="form-input"
                  placeholder="Radio: Disney Songs"
                  value={collectionName}
                  onChange={e => setCustomName(e.target.value)}
                />
              </div>
              <div className="form-group">
                <label className="form-label">
                  Collections{collections.length ? ` (${collections.length} picked)` : ''}
                </label>
                <CollectionPicker selected={collections} onChange={setCollections} />
              </div>
            </>
          )}

          {seedType === 'artist' && (
            <>
              <div className="form-group">
                <label className="form-label">Add seed artists</label>
                <div style={{ display: 'flex', gap: 10 }}>
                  <ArtistInput value={artistInput} onChange={setArtistInput} onEnter={addArtist} />
                  <button type="button" className="btn btn-secondary" onClick={addArtist}>Add</button>
                </div>
              </div>

              {seeds.length > 0 && (
                <div>
                  <div className="section-title">Artists & Weights</div>
                  <p style={{ fontSize: 12, color: '#666', marginBottom: 12 }}>
                    Adjust weights: 5 = default, 10 = 50% more songs, 1 = 50% fewer, 0 = exclude
                  </p>
                  {seeds.map(seed => (
                    <div key={seed.artist_name} className="seed-item">
                      <div className="seed-name">{seed.artist_name}</div>
                      <div className="weight-control">
                        <input
                          type="range" min="0" max="10"
                          value={seed.weight}
                          className="weight-slider"
                          onChange={e => updateWeight(seed.artist_name, e.target.value)}
                        />
                        <span className="weight-value">{seed.weight}</span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => removeArtist(seed.artist_name)}
                      >✕</button>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {seedType === 'genre' && (
            <div className="form-group">
              <label className="form-label">Genre</label>
              <input
                className="form-input"
                placeholder="e.g. Metal, Rock, Hip-Hop..."
                value={genre}
                onChange={e => setGenre(e.target.value)}
              />
              <div style={{ fontSize: 12, color: '#666', marginTop: 4 }}>
                Not built yet — genre playlists are planned. Use artist seeds for now.
              </div>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-title">Settings</div>
          <div className="form-group">
            <label className="form-label">Total tracks: {trackCount}</label>
            <input type="range" min="20" max="300" step="10"
              value={trackCount} onChange={e => setTrackCount(e.target.value)}
              className="weight-slider" style={{ width: '100%' }} />
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: '#666' }}>
              <span>20</span><span>300</span>
            </div>
          </div>
          {seedType === 'collection' ? (
            <CollectionSongSettings
              songsPerAlbum={songsPerAlbum} setSongsPerAlbum={setSongsPerAlbum}
              cutoffPct={cutoffPct} setCutoffPct={setCutoffPct}
              ignorePopularity={ignorePopularity} setIgnorePopularity={setIgnorePopularity}
            />
          ) : (
          <div className="form-group">
            <label className="form-label">Top songs pool per artist: {poolSize}</label>
            <input type="range" min="10" max="100" step="5"
              value={poolSize} onChange={e => setPoolSize(e.target.value)}
              className="weight-slider" style={{ width: '100%' }} />
            <div style={{ fontSize: 12, color: '#666', marginTop: 4 }}>
              Each artist's top {poolSize} songs (by Plex's popularity numbers) form the pool; tracks are randomly sampled from this pool each refresh
            </div>
          </div>
          )}
        </div>

        <button
          type="submit"
          className="btn btn-primary"
          disabled={creating || (seedType === 'artist' && !seeds.length) || seedType === 'genre' || (seedType === 'collection' && !collections.length)}
          style={{ width: '100%', justifyContent: 'center', padding: 14 }}
        >
          {creating ? '⏳ Building playlist...' : '🎵 Create Playlist'}
        </button>
      </form>
    </div>
  );
}

// Song-picking settings for a collection playlist; also used on its
// Settings tab.
export function CollectionSongSettings({ songsPerAlbum, setSongsPerAlbum, cutoffPct, setCutoffPct, ignorePopularity, setIgnorePopularity }) {
  return (
    <>
      <div className="form-group">
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
          <input type="checkbox" checked={ignorePopularity} onChange={e => setIgnorePopularity(e.target.checked)} />
          <span className="form-label" style={{ margin: 0 }}>Use every song (ignore popularity)</span>
        </label>
        <div style={{ fontSize: 12, color: '#666', marginTop: 4 }}>
          Good for musicals: the playlist cycles through every song on each album instead of just the hits.
        </div>
      </div>
      <div style={{ opacity: ignorePopularity ? 0.4 : 1 }}>
        <div className="form-group">
          <label className="form-label">Most songs per album: {songsPerAlbum}</label>
          <input type="range" min="1" max="30" step="1" disabled={ignorePopularity}
            value={songsPerAlbum} onChange={e => setSongsPerAlbum(e.target.value)}
            className="weight-slider" style={{ width: '100%' }} />
        </div>
        <div className="form-group">
          <label className="form-label">Popularity cutoff: {cutoffPct}%</label>
          <input type="range" min="0" max="100" step="5" disabled={ignorePopularity}
            value={cutoffPct} onChange={e => setCutoffPct(e.target.value)}
            className="weight-slider" style={{ width: '100%' }} />
          <div style={{ fontSize: 12, color: '#666', marginTop: 4 }}>
            A song is in if it's among the album's top {songsPerAlbum} and has at least {cutoffPct}% of the
            plays of the album's most popular song (by Plex's popularity numbers). Lower it to let in more songs.
          </div>
        </div>
      </div>
    </>
  );
}
