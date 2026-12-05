import React, { useEffect, useId, useState } from 'react';
import { api } from '../hooks/useApi';

// Text box for an artist name that suggests artists from the Plex library as
// you type (the browser's own suggestion list, which phones show above the
// keyboard). Picking a suggestion uses the name exactly as Plex has it.
// onEnter is optional: inside a <form>, leave it out and Enter submits.
export default function ArtistInput({ value, onChange, onEnter, placeholder = 'Artist name...' }) {
  const listId = useId();
  const [suggestions, setSuggestions] = useState([]);

  useEffect(() => {
    const q = value.trim();
    if (q.length < 2) {
      setSuggestions([]);
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      api.searchArtists(q)
        .then(names => { if (!cancelled) setSuggestions(names); })
        .catch(() => { if (!cancelled) setSuggestions([]); });
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [value]);

  return (
    <>
      <input
        className="form-input"
        list={listId}
        placeholder={placeholder}
        value={value}
        onChange={e => onChange(e.target.value)}
        onKeyDown={onEnter ? (e => { if (e.key === 'Enter') { e.preventDefault(); onEnter(); } }) : undefined}
        autoComplete="off"
        autoCapitalize="words"
        enterKeyHint="done"
      />
      <datalist id={listId}>
        {suggestions.map(name => <option key={name} value={name} />)}
      </datalist>
    </>
  );
}
