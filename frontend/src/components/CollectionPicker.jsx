import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../hooks/useApi';

// Checkbox list of Plex collections, grouped by library, with a filter box.
// `selected` is [{ key, title, libraryTitle, libraryType }]; onChange gets the
// new list. Collections already chosen elsewhere can be hidden with `exclude`
// (a list of keys).
export default function CollectionPicker({ selected, onChange, exclude = [] }) {
  const [libraries, setLibraries] = useState(null);
  const [error, setError] = useState(null);
  const [filter, setFilter] = useState('');

  useEffect(() => {
    api.getCollections()
      .then(setLibraries)
      .catch(err => setError(err.message));
  }, []);

  const selectedKeys = new Set(selected.map(c => String(c.key)));
  const excluded = new Set(exclude.map(String));

  const shown = useMemo(() => {
    if (!libraries) return [];
    const q = filter.trim().toLowerCase();
    return libraries
      .map(lib => ({
        ...lib,
        collections: lib.collections.filter(c =>
          !excluded.has(String(c.key)) && (!q || c.title.toLowerCase().includes(q) || lib.title.toLowerCase().includes(q))),
      }))
      .filter(lib => lib.collections.length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [libraries, filter, exclude.join(',')]);

  function toggle(lib, c) {
    const key = String(c.key);
    if (selectedKeys.has(key)) {
      onChange(selected.filter(s => String(s.key) !== key));
    } else {
      onChange([...selected, { key, title: c.title, libraryTitle: lib.title, libraryType: lib.type }]);
    }
  }

  if (error) return <div className="alert alert-error">❌ {error}</div>;
  if (!libraries) return <div style={{ color: '#888', fontSize: 14 }}>⏳ Loading collections from Plex...</div>;
  if (!libraries.some(l => l.collections.length)) {
    return <div style={{ color: '#888', fontSize: 14 }}>No collections found in Plex.</div>;
  }

  return (
    <div>
      <input
        className="form-input"
        placeholder="Filter collections..."
        value={filter}
        onChange={e => setFilter(e.target.value)}
        style={{ marginBottom: 10 }}
      />
      <div className="collection-picker">
        {shown.length === 0 && <div style={{ color: '#888', fontSize: 13, padding: 8 }}>Nothing matches.</div>}
        {shown.map(lib => (
          <div key={lib.key} style={{ marginBottom: 10 }}>
            <div className="section-title" style={{ marginBottom: 4 }}>
              {lib.type === 'movie' ? '🎬' : lib.type === 'show' ? '📺' : '🎵'} {lib.title}
            </div>
            {lib.collections.map(c => (
              <label key={c.key} className="collection-option">
                <input
                  type="checkbox"
                  checked={selectedKeys.has(String(c.key))}
                  onChange={() => toggle(lib, c)}
                />
                <span style={{ flex: 1 }}>{c.title}</span>
                <span style={{ color: '#666', fontSize: 12 }}>
                  {c.count != null ? `${c.count} items` : ''}{c.smart ? ' · smart' : ''}
                </span>
              </label>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
