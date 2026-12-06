import React, { useEffect, useRef, useState } from 'react';
import { api } from '../hooks/useApi';
import CollectionPicker from './CollectionPicker';

// The "Collection" tab of a playlist built from Plex collections: which
// collections it reads, which movies matched a soundtrack album you own, and
// which songs of each album are in. Every edit here is saved right away but
// only reaches Plex at the next build (Rebuild button or weekly refresh).

function compactNumber(n) {
  if (n == null) return '';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

function itemLabel(item) {
  return `${item.title}${item.year ? ` (${item.year})` : ''}`;
}

const KIND_ICON = { movie: '🎬', show: '📺', album: '💿', artist: '🎤' };

function chanceText(chance) {
  if (!chance) return '';
  if (chance >= 1) return 'every refresh';
  const pct = Math.round(chance * 100);
  return `about ${pct < 1 ? '<1' : pct}% of refreshes`;
}

function songReasonText(song, settings) {
  switch (song.reason) {
    case 'always': return 'you set Always';
    case 'never': return 'you set Never';
    case 'all': return 'every-song mode';
    case 'top': return `#${song.rank} on the album, ${song.sharePct}% of the top song`;
    case 'no_data': return `no popularity data; first ${settings.songsPerAlbum} by track order`;
    case 'past_limit': return `#${song.rank}, past the top ${settings.songsPerAlbum}`;
    case 'below_cutoff': return `${song.sharePct}% of the top song, under the ${settings.cutoffPct}% cutoff`;
    case 'duplicate': return song.keptOn ? `same song kept from "${song.keptOn}"` : 'same song is on another album';
    default: return '';
  }
}

export default function CollectionTab({ playlistId, reloadKey }) {
  const [view, setView] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState(null);
  const [busyKey, setBusyKey] = useState(null);
  const [editingCollections, setEditingCollections] = useState(null); // draft list while editing
  const [linkingItem, setLinkingItem] = useState(null); // item key with the album search open
  const loadSeq = useRef(0);

  async function load(fresh = false) {
    const seq = ++loadSeq.current;
    try {
      setLoading(true);
      const data = await api.getCollectionView(playlistId, fresh);
      if (seq === loadSeq.current) { setView(data); setError(null); }
    } catch (err) {
      if (seq === loadSeq.current) setError(err.message);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }

  useEffect(() => { load(); }, [playlistId, reloadKey]);

  async function run(key, fn, doneText) {
    try {
      setBusyKey(key);
      setError(null);
      await fn();
      if (doneText) setMessage(doneText);
      await load();
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    } finally {
      setBusyKey(null);
    }
  }

  const block = (item) => run(`block:${item.key}`,
    () => api.blockItem(playlistId, item.key, item.title),
    `Blocked "${item.title}". It leaves the playlist at the next rebuild.`);
  const unblock = (item) => run(`block:${item.key}`,
    () => api.unblockItem(playlistId, item.key),
    `"${item.title}" is back.`);
  const link = (item, album) => run(`link:${item.key}`,
    () => api.setAlbumLink(playlistId, { itemKey: item.key, albumKey: album.ratingKey, action: 'link', itemTitle: item.title, albumTitle: album.title }),
    `Linked "${album.title}" to "${item.title}".`).then(ok => ok && setLinkingItem(null));
  const unlink = (item, album) => {
    if (!confirm(`Unlink "${album.title}" from "${item.title}"?`)) return;
    run(`link:${item.key}:${album.ratingKey}`,
      () => api.setAlbumLink(playlistId, { itemKey: item.key, albumKey: album.ratingKey, action: 'unlink', itemTitle: item.title, albumTitle: album.title }),
      `Unlinked "${album.title}" from "${item.title}".`);
  };
  const relink = (item, album) => run(`link:${item.key}:${album.ratingKey}`,
    () => api.setAlbumLink(playlistId, { itemKey: item.key, albumKey: album.ratingKey, action: 'reset', itemTitle: item.title, albumTitle: album.title }),
    `"${album.title}" is matched to "${item.title}" again.`);

  function saveCollections(list) {
    if (!list.length) return setError('Keep at least one collection');
    run('collections', () => api.setPlaylistCollections(playlistId, list), 'Collections saved.')
      .then(ok => ok && setEditingCollections(null));
  }

  function removeCollection(c) {
    if (!confirm(`Stop using the collection "${c.title}"?`)) return;
    saveCollections(view.collections.filter(x => x.key !== c.key).map(asSaved));
  }

  if (!view) {
    if (error) return <div className="alert alert-error">❌ {error}</div>;
    return <div className="loading">Matching collections to albums...</div>;
  }

  const { settings, totals, items } = view;
  const noSoundtrack = items.filter(i => !i.blocked && !i.albums.length);
  const matched = items.filter(i => !i.blocked && i.albums.length);
  const blocked = items.filter(i => i.blocked);
  const refreshesToCycle = totals.inCount && totals.trackCount ? Math.ceil(totals.inCount / totals.trackCount) : 0;

  return (
    <div>
      {error && <div className="alert alert-error">❌ {error} <button onClick={() => setError(null)} className="alert-close">✕</button></div>}
      {message && <div className="alert alert-success">✅ {message} <button onClick={() => setMessage(null)} className="alert-close">✕</button></div>}

      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
          <div className="card-title" style={{ marginBottom: 8 }}>Collections</div>
          <button className="btn btn-secondary btn-sm" onClick={() => load(true)} disabled={loading}>
            {loading ? '⏳ Checking Plex...' : '↻ Re-check Plex'}
          </button>
        </div>
        <div className="tags" style={{ marginTop: 0, marginBottom: 12 }}>
          {view.collections.map(c => (
            <span key={c.key} className="tag chip">
              {c.title}
              {c.libraryTitle && <span style={{ opacity: 0.6 }}> · {c.libraryTitle}</span>}
              {c.itemCount != null && <span style={{ opacity: 0.6 }}> · {c.itemCount}</span>}
              {view.collections.length > 1 && (
                <button className="chip-x" title="Stop using this collection" onClick={() => removeCollection(c)}>✕</button>
              )}
            </span>
          ))}
          {!editingCollections && (
            <button className="btn btn-secondary btn-sm" onClick={() => setEditingCollections(view.collections.map(asSaved))}>
              + Add or change
            </button>
          )}
        </div>
        {editingCollections && (
          <div style={{ marginBottom: 12 }}>
            <CollectionPicker selected={editingCollections} onChange={setEditingCollections} />
            <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
              <button className="btn btn-primary btn-sm" disabled={busyKey === 'collections'} onClick={() => saveCollections(editingCollections)}>
                Save collections ({editingCollections.length})
              </button>
              <button className="btn btn-secondary btn-sm" onClick={() => setEditingCollections(null)}>Cancel</button>
            </div>
          </div>
        )}

        <div style={{ fontSize: 14, lineHeight: 1.6 }}>
          <strong style={{ color: 'var(--accent)' }}>{totals.inCount}</strong> songs are in, from {totals.albums} album{totals.albums !== 1 ? 's' : ''}
          {' '}({totals.matched} matched item{totals.matched !== 1 ? 's' : ''}). Each refresh picks {totals.trackCount}.
        </div>
        <div style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 4 }}>
          {totals.inCount === 0
            ? 'Nothing is in yet. Link albums to movies below, or lower the cutoff in Settings.'
            : totals.chance >= 1
              ? 'Every song that is in plays on every refresh.'
              : `Each song is in ${chanceText(totals.chance)}. Songs left out last time are picked first, so all of them come around within about ${refreshesToCycle} refreshes.`}
          {settings.ignorePopularity
            ? ' Every-song mode is on (popularity ignored).'
            : ` Per album: top ${settings.songsPerAlbum}, at least ${settings.cutoffPct}% of the top song.`}
          {' '}Changes here reach Plex at the next rebuild.
        </div>
        {view.warnings?.length > 0 && (
          <ul style={{ fontSize: 12, color: 'var(--warning)', margin: '10px 0 0', paddingLeft: 18 }}>
            {view.warnings.map((w, i) => <li key={i}>{w}</li>)}
          </ul>
        )}
      </div>

      <details className="card coll-section" open>
        <summary>🎬 No soundtrack yet ({noSoundtrack.length})</summary>
        <p className="coll-help">
          Movies and shows with no matching album in your music library. Link an album you own, or block
          things that don't belong (smart collections can pull in odd stuff).
        </p>
        {noSoundtrack.length === 0 && <div className="coll-empty">Everything has a soundtrack.</div>}
        {noSoundtrack.map(item => (
          <div key={item.key} className="rec-item">
            <div className="rec-info">
              <div className="rec-name">{KIND_ICON[item.kind]} {itemLabel(item)}</div>
              <div className="rec-meta">{item.collections.join(', ')}</div>
              {item.hiddenMatches?.length > 0 && <HiddenMatches item={item} busyKey={busyKey} onRelink={relink} />}
              {linkingItem === item.key && (
                <AlbumSearch initial={item.title} onPick={album => link(item, album)} onCancel={() => setLinkingItem(null)} />
              )}
            </div>
            <div className="rec-actions">
              {item.isMovie && linkingItem !== item.key && (
                <button className="btn btn-secondary btn-sm" onClick={() => setLinkingItem(item.key)}>🔗 Link album</button>
              )}
              <button className="btn btn-secondary btn-sm" disabled={busyKey === `block:${item.key}`} onClick={() => block(item)}>🚫 Block</button>
            </div>
          </div>
        ))}
      </details>

      <details className="card coll-section">
        <summary>🎵 Matched ({matched.length} items, {totals.albums} albums)</summary>
        <p className="coll-help">
          What's in the playlist. Open an album to see its songs, and set any song to Always or Never.
        </p>
        {matched.length === 0 && <div className="coll-empty">No matches yet.</div>}
        {matched.map(item => (
          <div key={item.key} className="coll-item">
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: 180 }}>
                <div className="rec-name">{KIND_ICON[item.kind]} {itemLabel(item)}</div>
                <div className="rec-meta">{item.collections.join(', ')}{item.songsOnly ? ' · only the songs in the collection' : ''}</div>
              </div>
              <button className="btn btn-secondary btn-sm" disabled={busyKey === `block:${item.key}`} onClick={() => block(item)}>🚫 Block</button>
            </div>
            {item.albums.map(album => (
              <AlbumRow
                key={album.ratingKey}
                playlistId={playlistId}
                item={item}
                album={album}
                settings={settings}
                chance={totals.chance}
                busy={busyKey === `link:${item.key}:${album.ratingKey}`}
                onUnlink={() => unlink(item, album)}
                onSongChanged={() => load()}
                reloadKey={reloadKey}
              />
            ))}
            {item.hiddenMatches?.length > 0 && <HiddenMatches item={item} busyKey={busyKey} onRelink={relink} />}
            {item.isMovie && (
              linkingItem === item.key
                ? <AlbumSearch initial={item.title} onPick={album => link(item, album)} onCancel={() => setLinkingItem(null)} />
                : <button className="btn-link" onClick={() => setLinkingItem(item.key)}>+ Link another album</button>
            )}
          </div>
        ))}
      </details>

      <details className="card coll-section">
        <summary>🚫 Blocked ({blocked.length})</summary>
        {blocked.length === 0 && <div className="coll-empty">Nothing is blocked.</div>}
        {blocked.map(item => (
          <div key={item.key} className="rec-item">
            <div className="rec-info">
              <div className="rec-name">{KIND_ICON[item.kind]} {itemLabel(item)}</div>
              <div className="rec-meta">{item.collections.join(', ')}</div>
            </div>
            <div className="rec-actions">
              <button className="btn btn-secondary btn-sm" disabled={busyKey === `block:${item.key}`} onClick={() => unblock(item)}>↺ Unblock</button>
            </div>
          </div>
        ))}
      </details>
    </div>
  );
}

function asSaved(c) {
  return { key: c.key, title: c.title, libraryTitle: c.libraryTitle, libraryType: c.libraryType };
}

function HiddenMatches({ item, busyKey, onRelink }) {
  return (
    <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
      <span>Unlinked:</span>
      {item.hiddenMatches.map(a => (
        <button
          key={a.ratingKey}
          className="btn btn-secondary btn-sm"
          disabled={busyKey === `link:${item.key}:${a.ratingKey}`}
          onClick={() => onRelink(item, a)}
          title="Match this album to the movie again"
        >↺ {a.title}</button>
      ))}
    </div>
  );
}

const MATCH_LABEL = { auto: 'auto-matched', manual: 'linked by you', collection: 'from the collection' };

function AlbumRow({ playlistId, item, album, settings, chance, busy, onUnlink, onSongChanged, reloadKey }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="coll-album">
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 180 }}>
          <div style={{ fontWeight: 500 }}>💿 {album.title}</div>
          <div className="rec-meta">
            {[album.artist, album.year].filter(Boolean).join(' · ')}
            {' · '}<span style={{ color: album.inCount ? 'var(--accent)' : undefined }}>{album.inCount} of {album.songCount} songs in</span>
            {' · '}{MATCH_LABEL[album.matchedBy] || album.matchedBy}
          </div>
        </div>
        <button className="btn btn-secondary btn-sm" onClick={() => setOpen(o => !o)}>{open ? 'Hide songs ▴' : 'Songs ▾'}</button>
        {item.isMovie && (
          <button className="btn btn-secondary btn-sm" disabled={busy} onClick={onUnlink} title="This album isn't this movie's soundtrack">Unlink</button>
        )}
      </div>
      {open && (
        <SongList
          playlistId={playlistId}
          item={item}
          album={album}
          settings={settings}
          chance={chance}
          onChanged={onSongChanged}
          reloadKey={reloadKey}
        />
      )}
    </div>
  );
}

function SongList({ playlistId, item, album, settings, chance, onChanged, reloadKey }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(null);

  async function load() {
    try {
      setData(await api.getCollectionSongs(playlistId, item.key, album.ratingKey));
      setError(null);
    } catch (err) {
      setError(err.message);
    }
  }

  useEffect(() => { load(); }, [playlistId, item.key, album.ratingKey, reloadKey, settings.songsPerAlbum, settings.cutoffPct, settings.ignorePopularity]);

  async function setMode(song, mode) {
    try {
      setSaving(song.ratingKey);
      await api.setSongOverride(playlistId, song.ratingKey, { mode, title: song.title, album: album.title });
      await load();
      onChanged();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(null);
    }
  }

  if (error) return <div className="alert alert-error" style={{ marginTop: 8 }}>❌ {error}</div>;
  if (!data) return <div style={{ color: 'var(--text-muted)', fontSize: 13, padding: '8px 0' }}>⏳ Loading songs...</div>;
  if (!data.songs.length) return <div style={{ color: 'var(--text-muted)', fontSize: 13, padding: '8px 0' }}>No songs found on this album.</div>;

  const songChance = data.chance ?? chance;
  return (
    <div className="song-list">
      {data.songs.map(song => (
        <div key={song.ratingKey} className={`song-row ${song.in ? 'in' : 'out'}`}>
          <div className="song-main">
            <div className="song-title">{song.title}</div>
            <div className="rec-meta">
              {song.popularity ? `popularity ${compactNumber(song.popularity)}` : 'no popularity data'}
              {song.artist && song.artist !== album.artist ? ` · ${song.artist}` : ''}
            </div>
          </div>
          <div className="song-status">
            <div className={song.in ? 'song-in' : 'song-out'}>
              {song.in ? `In · ${chanceText(songChance)}` : 'Out'}
            </div>
            <div className="rec-meta">{songReasonText(song, data.settings || settings)}</div>
          </div>
          <select
            className="form-select song-mode"
            value={song.override || 'auto'}
            disabled={saving === song.ratingKey}
            onChange={e => setMode(song, e.target.value)}
            title="Auto follows the popularity rule; Always and Never are yours"
          >
            <option value="auto">Auto</option>
            <option value="always">Always</option>
            <option value="never">Never</option>
          </select>
        </div>
      ))}
    </div>
  );
}

// Search box for albums in the music library; onPick gets the album.
function AlbumSearch({ initial = '', onPick, onCancel }) {
  const [q, setQ] = useState(initial);
  const [results, setResults] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    const text = q.trim();
    if (text.length < 2) { setResults(null); return; }
    const timer = setTimeout(() => {
      api.searchAlbums(text)
        .then(r => { setResults(r); setError(null); })
        .catch(err => setError(err.message));
    }, 300);
    return () => clearTimeout(timer);
  }, [q]);

  return (
    <div className="album-search">
      <div style={{ display: 'flex', gap: 8 }}>
        <input
          className="form-input"
          autoFocus
          placeholder="Search your albums..."
          value={q}
          onChange={e => setQ(e.target.value)}
        />
        <button className="btn btn-secondary btn-sm" onClick={onCancel}>Cancel</button>
      </div>
      {error && <div style={{ color: 'var(--danger)', fontSize: 12, marginTop: 6 }}>{error}</div>}
      {results && results.length === 0 && (
        <div style={{ color: 'var(--text-muted)', fontSize: 13, marginTop: 6 }}>
          No albums match. If you don't own it yet, add it in Lidarr first.
        </div>
      )}
      {results && results.length > 0 && (
        <div style={{ marginTop: 6 }}>
          {results.map(a => (
            <div key={a.ratingKey} className="album-result">
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 500 }}>{a.title}</div>
                <div className="rec-meta">{[a.artist, a.year].filter(Boolean).join(' · ')}</div>
              </div>
              <button className="btn btn-primary btn-sm" onClick={() => onPick(a)}>Link</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
