// The people this Plex server is shared with: managed Plex Home profiles
// (family) and friends. plex.tv hands the server owner a separate server
// token for each of them; using that token to create a playlist puts the
// playlist in that person's own account. That's how a Tunecraft playlist
// gets copied to other users (see playlistSharing.js).
//
// Tokens are only ever held in memory, for a few minutes, and are never
// written to the database or logged. Tunecraft already holds the owner's
// token, which can do more than any of these.
const fetch = require('node-fetch');
const plex = require('./plex');

const PLEX_TV = 'https://plex.tv';
const CACHE_TTL_MS = 5 * 60 * 1000;
let cache = { users: null, expiresAt: 0 };

function plexTvHeaders() {
  return {
    'X-Plex-Token': process.env.PLEX_TOKEN,
    'X-Plex-Client-Identifier': 'tunecraft',
    'X-Plex-Product': 'Tunecraft',
  };
}

async function plexTvGet(path) {
  const res = await fetch(`${PLEX_TV}${path}`, { headers: plexTvHeaders(), timeout: 20000 });
  if (!res.ok) throw new Error(`plex.tv error ${res.status}: ${path.split('?')[0]}`);
  return res.text();
}

// plex.tv's user endpoints only answer in XML. They're flat and simple, so a
// small attribute reader is enough (no XML library needed).
function attr(attrs, name) {
  const m = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
  if (!m) return undefined;
  return m[1].replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

async function loadUsers() {
  const [machineId, musicLibraries] = await Promise.all([plex.getMachineId(), plex.getMusicLibraries()]);
  const musicKeys = new Set(musicLibraries.map(l => String(l.key)));

  const [sharedXml, usersXml] = await Promise.all([
    plexTvGet(`/api/servers/${machineId}/shared_servers`),
    plexTvGet('/api/users'),
  ]);

  // Display names live on /api/users; managed profiles have no username, so
  // the title there is the only name they have.
  const people = new Map();
  for (const [, a] of usersXml.matchAll(/<User\b([^>]*)>/g)) {
    people.set(attr(a, 'id'), {
      title: attr(a, 'title') || attr(a, 'username'),
      home: attr(a, 'home') === '1',
      managed: attr(a, 'restricted') === '1',
    });
  }

  const users = [];
  for (const [, a, body] of sharedXml.matchAll(/<SharedServer\b([^>]*)>([\s\S]*?)<\/SharedServer>/g)) {
    const id = attr(a, 'userID');
    if (!id) continue;
    const person = people.get(id) || {};
    const sharedSections = [...body.matchAll(/<Section\b([^>]*)\/?>/g)]
      .filter(([, sa]) => attr(sa, 'shared') === '1')
      .map(([, sa]) => attr(sa, 'key'));
    const hasMusic = attr(a, 'allLibraries') === '1' || sharedSections.some(k => musicKeys.has(String(k)));
    users.push({
      id: String(id),
      title: person.title || attr(a, 'username') || `User ${id}`,
      home: !!person.home,
      managed: !!person.managed,
      hasMusic,
      token: attr(a, 'accessToken') || null,
    });
  }
  users.sort((x, y) => (x.home === y.home ? x.title.localeCompare(y.title) : x.home ? -1 : 1));
  return users;
}

// All users, with their tokens. Only playlistSharing should ask for tokens.
async function getUsersWithTokens({ fresh = false } = {}) {
  if (!fresh && cache.users && Date.now() < cache.expiresAt) return cache.users;
  const users = await loadUsers();
  cache = { users, expiresAt: Date.now() + CACHE_TTL_MS };
  return users;
}

// The same list without tokens, safe to send to the browser.
async function getUsers(opts) {
  return (await getUsersWithTokens(opts)).map(({ token, ...u }) => ({ ...u, hasToken: !!token }));
}

module.exports = { getUsers, getUsersWithTokens };
