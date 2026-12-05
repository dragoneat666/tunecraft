import React from 'react';
import { BrowserRouter, Routes, Route, NavLink } from 'react-router-dom';
import Dashboard from './pages/Dashboard';
import PlaylistDetail from './pages/PlaylistDetail';
import NewPlaylist from './pages/NewPlaylist';
import Recommendations from './pages/Recommendations';
import Settings from './pages/Settings';
import './app.css';

// Each menu item has a full label and a short one; on a phone the menu turns
// into a bar across the top and shows the short labels (see app.css).
const NAV_ITEMS = [
  { to: '/', end: true, icon: '📻', label: 'Playlists', short: 'Playlists' },
  { to: '/new', icon: '➕', label: 'New Playlist', short: 'New' },
  { to: '/recommendations', icon: '🔍', label: 'Recommendations', short: 'Suggested' },
  { to: '/settings', icon: '⚙️', label: 'Settings', short: 'Settings' },
];

export default function App() {
  return (
    <BrowserRouter>
      <div className="app">
        <nav className="sidebar">
          <div className="sidebar-logo">
            <span className="logo-icon">🎵</span>
            <span className="logo-text">Tunecraft</span>
          </div>
          {NAV_ITEMS.map(item => (
            <NavLink key={item.to} to={item.to} end={item.end}
              className={({ isActive }) => isActive ? 'nav-link active' : 'nav-link'}>
              <span className="nav-icon">{item.icon}</span>
              <span className="nav-label">{item.label}</span>
              <span className="nav-label-short">{item.short}</span>
            </NavLink>
          ))}
        </nav>
        <main className="main-content">
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/playlists/:id" element={<PlaylistDetail />} />
            <Route path="/new" element={<NewPlaylist />} />
            <Route path="/recommendations" element={<Recommendations />} />
            <Route path="/settings" element={<Settings />} />
          </Routes>
        </main>
      </div>
    </BrowserRouter>
  );
}
