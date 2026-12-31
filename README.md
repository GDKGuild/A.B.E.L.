# A.B.E.L. — Audio Broadcast & Entertainment Library

Self-hosted Discord music bot built in TypeScript (`discord.js` v14 + `@discordjs/voice` + `@snazzah/davey`) supporting three playback sources from one unified queue:

1. **Local Music Database** — Incremental `music-metadata` scanner + SQLite WAL + FTS5 full-text search + live `/play` autocomplete.
2. **YouTube** — Lazy `yt-dlp` extraction (`--js-runtimes node` for EJS support) with eager pre-warming and pre-rolled FFmpeg hand-offs.
3. **Spotify** — Metadata resolver (Web API Client Credentials + public Embed `__NEXT_DATA__` fallback) using **Local DB first** (ISRC → normalized tags → FTS5 scoring) and **YouTube audio fallback**, cached in SQLite.

## Requirements

- **Node.js 22.12+ / 24 LTS**
- **`ffmpeg`** on `PATH`
  - Windows: `winget install Gyan.FFmpeg`
  - macOS: `brew install ffmpeg`
  - Debian/Ubuntu: `sudo apt install ffmpeg`
- **`yt-dlp`** on `PATH` (for YouTube & Spotify fallback)
  - Windows: `winget install yt-dlp.yt-dlp`
  - macOS: `brew install yt-dlp`
  - Linux: install the latest release binary from [yt-dlp/yt-dlp](https://github.com/yt-dlp/yt-dlp)
- **Discord Bot Application:**
  - Invite scopes: `bot`, `applications.commands`
  - Minimal permissions: `Connect`, `Speak`, `View Channel`, `Send Messages`, `Send Messages in Threads`, `Embed Links`, `Read Message History` (integer `274881137664`).
  - Enable **Message Content Intent** in **Discord Developer Portal → Bot → Privileged Gateway Intents** for text prefix shortcuts (`m!p`, `!play`, `!abel`) and reply-with-`@A.B.E.L.` queueing—or set `ENABLE_MESSAGE_SHORTCUTS=false` to run slash commands and App Context Menus with zero privileged intents.

## Quick Start

### Windows (PowerShell)

```powershell
Copy-Item .env.example .env
# Edit .env with DISCORD_TOKEN and DISCORD_CLIENT_ID (and optional MUSIC_DIRS)

npm install
npm run db:migrate
npm run commands:deploy
npm run dev
```

### Linux / macOS

```bash
cp .env.example .env
# Edit .env with DISCORD_TOKEN and DISCORD_CLIENT_ID (and optional MUSIC_DIRS)

npm install
npm run db:migrate
npm run commands:deploy
npm run dev
```

## Production Build & Docker

```bash
npm run build
npm start
```

Or run via Docker Compose (mounts local music read-only at `/music`):

**Windows (PowerShell):**

```powershell
$env:HOST_MUSIC_DIR = 'C:\path\to\music'
docker compose up -d --build
```

**Linux / macOS:**

```bash
HOST_MUSIC_DIR=/path/to/music docker compose up -d --build
```

## Environment Variables

| Variable                                            | Required | Default             | Description                                                                                               |
| :-------------------------------------------------- | :------: | :------------------ | :-------------------------------------------------------------------------------------------------------- |
| `DISCORD_TOKEN`                                     |   Yes    | —                   | Discord bot token from Developer Portal.                                                                  |
| `DISCORD_CLIENT_ID`                                 |   Yes    | —                   | Discord application client ID (used for command deployment and the `/about` invite button).               |
| `MUSIC_DIRS`                                        |    No    | _(empty)_           | Local audio folders (`;` separated on Windows, `:` on Linux/macOS). Leave blank for YouTube/Spotify only. |
| `DB_PATH`                                           |    No    | `./data/abel.db`    | Path to the SQLite database file.                                                                         |
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET`       |    No    | _(empty)_           | Optional Spotify Web API credentials. Falls back to public Spotify Embed metadata when omitted.           |
| `FFMPEG_PATH` / `YTDLP_PATH`                        |    No    | `ffmpeg` / `yt-dlp` | Custom binary paths if not on `PATH`.                                                                     |
| `YTDLP_JS_RUNTIME`                                  |    No    | `node`              | JavaScript runtime passed to `yt-dlp --js-runtimes`.                                                      |
| `YTDLP_COOKIES_FILE` / `YTDLP_COOKIES_FROM_BROWSER` |    No    | _(empty)_           | Optional YouTube cookies for age-restricted or bot-checked videos.                                        |
| `YTDLP_POT_PROVIDER_URL`                            |    No    | _(empty)_           | Optional PO-token provider URL for datacenter VPS deployments.                                            |
| `MAX_PLAYLIST_IMPORT`                               |    No    | `100`               | Max tracks imported from a single playlist (`1–500`).                                                     |
| `ENABLE_MESSAGE_SHORTCUTS`                          |    No    | `true`              | Enable prefix and `@mention`/reply queueing shortcuts.                                                    |
| `MESSAGE_PREFIXES`                                  |    No    | _(built-in)_        | Comma-separated custom prefix list overriding the built-in prefixes.                                      |
| `LOG_LEVEL`                                         |    No    | `info`              | Pino log level (`fatal`, `error`, `warn`, `info`, `debug`, `trace`).                                      |
| `LOG_FORMAT`                                        |    No    | `pretty`            | Terminal log format: `pretty` (structured human-readable) or `json` (raw NDJSON for log pipelines).       |
| `TIMEZONE`                                          |    No    | _(system local)_    | Timezone for `pretty` log timestamps (IANA name like `Asia/Manila` or UTC offset like `UTC+8`, `UTC-5`).  |
| `DEV_GUILD_ID`                                      |    No    | _(empty)_           | Register slash commands to a single server instantly instead of globally.                                 |

## Quick Queue Shortcuts

In addition to `/play` (which accepts local autocomplete picks, plain queries, YouTube URLs, Spotify URLs/URIs, and scheme-less links like `youtu.be/...` or `open.spotify.com/...`):

- **Prefix commands:** `m!p <query/link>`, `m!play`, `!p`, `!play`, `!abel <query/link>`, `a!p`, plus `m!pn` / `!pn` / `!abel next` to insert next. Replying `m!p` or `!abel` to a message containing a link queues that message's link.
- **@Mention / Reply:** `@A.B.E.L. <query/link>`, mentioning `@A.B.E.L.` in a message with a link, or replying `@A.B.E.L.` (or `@A.B.E.L. next`) to any message containing a YouTube/Spotify link.
- **App Context Menu:** Right-click (or long-press on mobile) any message → **Apps → Play in A.B.E.L.** or **Play Next in A.B.E.L.** _(requires running `npm run commands:deploy` once)_.

## Slash Commands

| Group               | Commands                                                                                                                                                                                                          |
| :------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Playback**        | `/play` _(live Local DB autocomplete)_, `/random` _(`source`: `any`/`local`/`youtube`/`spotify`, `count`, `next`)_, `/pause`, `/resume`, `/skip`, `/stop`, `/seek`, `/volume`, `/loop`, `/shuffle`, `/nowplaying` |
| **Queue & History** | `/queue` _(paginated)_, `/remove`, `/move`, `/clear`, `/history`                                                                                                                                                  |
| **Local Library**   | `/library search`, `/library scan`, `/library stats`, `/library info`                                                                                                                                             |
| **Playlists**       | `/playlist save`, `/playlist load`, `/playlist list`, `/playlist delete`                                                                                                                                          |
| **Server Settings** | `/settings view`, `/settings set` _(permission mode: `open`/`strict`/`session_dj`, DJ role, default volume, 5-min default idle disconnect, empty-VC timeout, local preference, ReplayGain, queue cap)_            |
| **General**         | `/about`                                                                                                                                                                                                          |

## Notes on DAVE E2EE & Spotify

- **DAVE E2EE:** `@snazzah/davey` is verified at startup so voice connections negotiate Discord's mandatory DAVE protocol instead of disconnecting with close code `4017`.
- **Spotify:** Spotify's API does not provide direct audio streams to bots. A.B.E.L. resolves Spotify metadata (using Client Credentials if configured, or public Embed data up to 100 tracks if omitted or `403`-blocked) and matches against your local library first before falling back to YouTube.

## Verification

```bash
npx tsc --noEmit
npm run lint
npx vitest run
npm run build
npm run format:check
```
