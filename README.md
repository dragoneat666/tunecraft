# 🎵 Tunecraft

Pandora-style radio playlist generator for Plex, powered by Plex's own similar-artist, popularity and sonic data, with ListenBrainz and Deezer filling the gaps. No paid API keys needed.

## How It Works

1. Create a playlist in Plex (or PlexAmp) named `Radio: Artist Name`
2. Tunecraft detects it automatically (checks every 15 minutes)
3. Picks the artist's best songs you own, ranked by Plex's popularity numbers
4. Finds similar artists (Plex's similar-artist list blended with ListenBrainz, nudged by Plex's sonic analysis) and their best songs
5. Only ever uses songs you actually have in your library
6. Creates a shuffled playlist in Plex
7. Refreshes every Monday morning with newly downloaded music

## Features

- **Auto-detection** — Create `Radio: Artist Name` in Plex and Tunecraft does the rest. This works from anyone's profile, family or friend: a playlist made in someone's own profile goes to just them at first. If the name isn't an artist ("Radio: Workout"), add a few songs to it and their artists become the seeds
- **Artist radio** — Seeds from one or more artists with adjustable weights per artist
- **Weight system** — Control how many songs each artist contributes (0=exclude, 5=default, 10=50% more)
- **Pool sampling** — Takes each artist's top 30 songs, randomly samples from that pool so playlists vary on each refresh
- **Similar artist recommendations** — Discover new artists to add to Lidarr
- **Discord bot** — `/tunecraft scan` and `/tunecraft rebuild` commands
- **Weekly refresh** — Auto-refreshes every Monday at 6am
- **Sounds-alike tie-breaker** — Uses Plex's sonic analysis (Plex Pass) to favour similar artists that really sound like your seeds
- **Fallbacks** — ListenBrainz and Deezer step in when Plex has no data for an artist
- **Collection playlists** — Build a playlist from one or more Plex collections. Movies and shows are matched to soundtrack albums you own (only each album's popular songs by default, or every song for musicals); block stray items, link or unlink albums by hand, and set any song to Always or Never on the playlist's Collection tab
- **Playlists for other users** — Each playlist can be copied into the accounts of the people your server is shared with (managed Plex Home users and friends), everyone by default. Pick who gets it on the playlist's "Who gets it" tab; copies update on every refresh, or right away with "Save & update now", and unchecked people have their copy removed. Anyone who deletes their copy in Plex is unchecked and not sent it again (even when it goes to everyone) until you check them again; the tab shows when they deleted it

## Quick Start

### Docker (recommended)

```yaml
services:
  tunecraft:
    image: ghcr.io/dragoneat666/tunecraft:latest
    container_name: tunecraft
    restart: unless-stopped
    ports:
      - "3000:3000"
    volumes:
      - tunecraft_data:/app/data
    environment:
      - PLEX_URL=http://your-plex-server:32400
      - PLEX_TOKEN=your_plex_token
      # Optional:
      - LIDARR_URL=http://your-lidarr:8686
      - LIDARR_API_KEY=your_lidarr_api_key
      - LISTENBRAINZ_TOKEN=your_listenbrainz_token
      - DISCORD_BOT_TOKEN=your_discord_bot_token
      - DISCORD_GUILD_ID=your_discord_guild_id

volumes:
  tunecraft_data:
```

### Getting Your Plex Token

1. Sign in to Plex web app
2. Open any media item and click ···
3. Click "Get Info" → "View XML"
4. Copy the `X-Plex-Token` value from the URL

### Getting a ListenBrainz Token (optional, free)

1. Make a free account at https://listenbrainz.org
2. Copy your user token from https://listenbrainz.org/settings/

## Playlist Naming

| Plex Playlist Name | Result |
|---|---|
| `Radio: Metallica` | Radio based on Metallica |
| `Radio: Metallica and Slayer` | Combined radio, equal weight |

Names with 3+ artists show only the first two: `Radio: Metallica and Slayer` even if 5 artists are seeded.

## Weight System

In the Tunecraft UI, each seed artist has a weight (0-10):
- **0** — Excluded from playlist
- **1** — Gets ~50% fewer songs than default
- **5** — Default, equal share
- **10** — Gets ~50% more songs than default

Weights only apply in the Tunecraft UI. Playlists created via Plex `Radio:` trigger start with all artists at weight 5.

## Discord Bot Commands

- `/tunecraft scan` — Check Plex for new `Radio:` playlists
- `/tunecraft rebuild` — Pick a playlist to rebuild immediately

## GitHub Actions (CI/CD)

Push to `main` → builds and pushes to `ghcr.io/dragoneat666/tunecraft:latest`
