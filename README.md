# Kyaru

Kyaru is a local-first Japanese immersion tracker, language analysis tool, and media player. It uses Tauri v2, Rust, React 19, TypeScript, Vite, and Tailwind CSS v4. Kyaru saves your library, progress, and stats in one local SQLite database (`kyaru.db`) in WAL mode with a 3-lane priority writer (`High`, `Normal`, `Low`). You can run Kyaru as a desktop app, an Android app, or a standalone web server (`web_server`).

## Main Views

Kyaru divides its interface into 3 main views in a left desktop rail or a mobile bottom bar. The bar also includes a Light/Dark toggle, `Settings`, and `Kyaru Logo Studio`.

- **Library (`Bookshelf`)**: Shows a stat-free shelf for `Reading` works (`EPUB` novels and `Manga`). You import books, bind or relink files, group series, and open the reader here.
- **Watch**: Shows a stat-free video shelf and a `Continue Watching` strip. You import local video folders, YouTube links, `Jellyfin` or `Plex` shows, and desktop BitTorrent files here.
- **Stats**: Contains 6 analytics and catalog tabs (`Overview`, `Media`, `Goals`, `Vocab`, `Sentences`, and `Anki Stats`). You check progress, edit the 4-category catalog, set goals, and inspect Japanese vocabulary here.

## Features

### Bookshelf and Reading

`Bookshelf` keeps your `Reading` shelf free of statistics. You can filter works by format (`All`, `Novel`, `Manga`), progress (`All`, `Reading`, `Unread`, `Finished`), and storage (`All`, `On Device`). You can search, sort (`Recent`, `Title`), zoom the grid (`75%–150%`), and download books on demand from cloud sync or a `Kyaru Connect` host.

You can select two or more books and group them into a new or current series with an auto-detected name stem and cover choice. `Media Asset Bind` binds a file to the managed vault (`managed://<sha256>.<ext>`), a local path, or an `http(s)://` URL. `Relink Folder` reconnects moved local files.

- **EPUB reader**: Kyaru parses `EPUB 2` and `EPUB 3` files and removes unsafe HTML and CSS. It counts Japanese characters without `<rt>`/`<rp>` furigana or ideographic spaces. `Import Novel` imports single or batch `EPUB` files and removes publisher, imprint, and store tags from titles without edits to the raw bytes.
- **EPUB layouts and tools**: You can read in `vertical-rl` or `horizontal-tb` orientation with paginated or continuous flow. You can set `kyaru-light` or `kyaru-dark` themes, `mincho`/`gothic`/`system` fonts, 4 furigana modes (`visible`, `dimmed`, `hover`, `hidden`), custom margins, and progress readouts. The reader saves `Hoshi-Reader`-compatible bookmarks, 5-color highlights (`yellow`, `green`, `blue`, `pink`, `purple`) with notes, and audio sync data for Sasayaki. It also includes a table of contents, an image gallery, and full-text search.
- **Web Novel downloader**: `Import Novel` downloads novels from `Hameln` (`syosetu.org`) and `Shousetsuka ni Narou` (`ncode.syosetu.com` and R18 `novel18.syosetu.com`). Kyaru builds managed `EPUB 3` files with embedded images, optional author notes, cancel/resume controls, and a `Check for New Chapters` update button.
- **Manga and Mokuro viewer**: `Import Manga` pairs `.cbz` or `.zip` archives with `.mokuro` files by filename stem, and reads legacy `_ocr/*.json` data. You can read in `single`, `spread`, or `long_strip` mode with `RTL` or `LTR` direction and zoom presets (`fit_screen`, `fit_height`, `fit_width`, `original`). You can turn selectable OCR overlays from `Mokuro` (`hover`, `always`, `outline`) on or off. You can also search OCR text and attach, replace, or remove sidecar files.
- **Mokuro Catalog**: Inside `Import Manga`, you can browse `mokuro.moe` or a custom `WebDAV` catalog. You can filter by genre, tag, or title style (native, romaji, or English). You can also download volumes in sequence or resolve direct `.cbz` and `.mokuro` URLs.

### Watch and Video

`Watch` has 4 import tabs for video inside `VideoImportModal` plus a desktop `Downloads` drawer.

- **Local Folder Scan**: Scans folders and subfolders and groups shows and episodes with paired subtitles so you can select items to import.
- **YouTube (`yt-dlp`)**: Inspects URLs and streams or downloads videos with Japanese subtitles.
- **Media Servers**: Connects to `Jellyfin` and `Plex`, browses libraries and seasons, streams episodes, and syncs watch progress in both directions.
- **BitTorrent and Nyaa (Desktop only)**: Searches `Nyaa.si` RSS feeds or opens magnet links, URLs, and `.torrent` files with `librqbit`. Kyaru compiles `librqbit` with `disable-upload`, pauses finished jobs, and never uploads pieces to peers. It also streams incomplete files live and keeps `jobs.json` local to the device.

On Linux, Kyaru embeds a single-window `libmpv` GPU underlay (`mpv_render_context` with `libloading`) behind the React interface. If the system does not have `libmpv` or if you set `KYARU_DISABLE_LIBMPV=1`, Kyaru uses HTML5 `<video>` instead. The player switches embedded audio tracks, extracts embedded `MKV` text subtitles (`matroska-demuxer`), and shows chapters. It boosts volume up to `150%` and changes playback speed in steps (`0.5×–2×`). It also includes `Audio-Only` mode with cover art, an `Up Next` countdown, and OS `MediaSession` controls.

- **Subtitles and study tools**: Kyaru parses `SRT`, `ASS`, `SSA`, and `VTT` files and removes duplicate cues. You can load primary and secondary subtitles with separate offsets, custom styles, and 3-state obscure modes (`none`, `blur`, `hide` with `B` and `Shift+B`). Kyaru shows obscured lines when you hover, tap, pause, or look up a word. Study tools include auto-pause on lookup, auto-pause at cue end, cue replay, replay-and-pause, A-B loop, and finite `3×` cue loop. You can also search `Jimaku` subtitles and select files from `.zip` archives.
- **Mobile layout and touch gestures**: On narrow portrait screens, the player places a 16:9 video above the transcript pane. Touch gestures handle double-tap seek or cue jump, horizontal drag seek, and long-press (`450ms`) speed boost (`1.25×–4×`). Vertical drags adjust brightness (`30%–150%`) on the left and volume (`0–150%`) on the right.
- **Transcript and Anki cards**: A virtualized transcript sidebar (`@tanstack/react-virtual`) searches cues, follows playback, and underlines `lindera` tokens (`lapsed_anki`, `lookup_leech`, `i1_target`). You can select cue ranges to loop or create Anki cards with cue audio from `ffmpeg` and WebP or animated AVIF frames. `Shift+M` runs `Update Last Card` to add media to your most recent Anki card.
- **MPV plugins**: Desktop users can install curated `libmpv` plugins (`Videoclip` and `SponsorBlock`) and add custom Lua or JS scripts. You can also edit `script-opts/*.conf` files and forward unbound keys to active scripts.

### Statistics, Media Catalog, and Goals

Kyaru saves UTC timestamps and groups daily stats by a configurable day rollover hour (default `04:00`). It separates active read time from lookup time and applies a `2.5×` median-speed cap to text-paced sessions.

- **Overview**: Shows daily summary cards, an `Activity Flow` chart (`day`, `week`, `month`, `year`), `Activity Mix`, and a clickable yearly `Calendar Heatmap`. It also shows hourly and weekday `Rhythm` cards, primary `Goal` progress, and `Recent Sessions`.
- **Media**: Embeds the 4-category catalog (`Watching`, `Listening`, `Reading`, `Playing`) in `poster`, `grid`, or `list` layout (`75%–150%` zoom). You can filter with a DNF Filter Builder (`AND`, `OR`, negation, tags, and `extra_data` facets) and sort with Multi-Stage Sort (12 fields plus `extra_data`). You can add works, create variants, merge works, and detect mismatches in default categories. You can also log sessions, set manual speed overrides, upload covers, and edit child units.
- **Goals**: Tracks custom targets (`immersion_hours`, `characters`, `cards_mined`, `works_completed`, `units_completed`, `custom`) with media filters and date ranges. It also applies per-weekday `Easy Days` weights and calculates 30-day velocity projections.
- **Vocab**: Runs the background `lindera` (IPADIC) tokenizer, shows `i+1` comprehension stats, and lists `Mining Candidates` (repeat lookup leeches). It shows a virtualized `Kanji Grid` (JLPT N5–N1 and Non-JLPT) and plots novelty and lookup density curves (`10k`, `25k`, `50k`, `100k` characters).
- **Sentences**: Searches your text corpus with SQLite `FTS5` across categories and works, and groups lines by readability. You can open adjacent lines in a context drawer and run batch cleanup of text.
- **Anki Stats**: Mirrors your local `AnkiConnect` database (`http://127.0.0.1:8765`). It calculates total, mature, and young retention by work and tag, and tracks relookup leeches after card creation.

### Dictionary

All readers and the video player share one `DictionaryPopup` that uses `Hachidori`. You can select from 3 backends:

- **Embedded Hachidori**: Runs a local `hoshidicts` WebAssembly runtime on loopback port `19638` with recommended dictionary installation and `Yomitan` ZIP import.
- **External Relay**: Connects to an external `Hachidori` or `Yomitan` relay (default `http://127.0.0.1:19633`).
- **Kyaru Connect Host Dictionary**: Queries a paired desktop host (`prefer_host`, `auto_fallback`, or `off`).

You can start lookups with `shift_hover`, `alt_hover`, `ctrl_hover`, `hover`, or `click` while Kyaru skips `<rt>` and `<rp>` furigana. The popup shows pitch accent badges, copies definitions, and logs lookup and dwell-time telemetry. It also sends new cards with sentence, screenshot, and audio attachments to Anki.

### Metadata Providers

Kyaru includes 10 metadata providers: `Jiten.moe`, `AniList`, `VNDB`, `Bookmeter`, `BookWalker`, `Comic C'moA`, `Shonen Jump+`, `IMDb`, `Backloggd`, and `DMM`. All external requests pass through the DNS-pinned SSRF proxy in Rust (`remote_fetch.rs`). Kyaru checks the bytes and dimensions of cover images, then saves covers by SHA-256 hash (`covers/<sha256>.<ext>`). You review every change in a Diff-Merge modal before Kyaru updates work fields or creates child units for volumes from `Jiten.moe`.

### Multi-Device Sync and Kyaru Connect

Kyaru includes 3-way multi-device sync, `Hoshi-Reader-Android` adapters, and direct peer sync through `Kyaru Connect`.

- **Cloud and folder sync**: Kyaru syncs across devices through `Google Drive` or a `Shared Folder` (local path or `Syncthing`). `Google Drive` uses OAuth 2.0 PKCE `S256` and a visible `Kyaru Sync/` folder. Kyaru merges duplicate works with deterministic rules and syncs 23 portable settings keys plus opt-in media server and `Jimaku` settings.
- **Media blob policies**: You can select `Auto-Download Novels · On-Demand Manga`, `Auto-Download All`, or `Progress, Covers & Stats Only`.
- **Hoshi-Reader-Android adapters**: Kyaru syncs book progress with `Hoshi-Reader-Android` through `Google Drive` (`Hoshi Reader/state/<syncKey>.json`), a local or `Syncthing` folder, or `.hoshi`/`.zip` backup archives.
- **Kyaru Connect**: Pairs devices directly over TLS (ECDSA P-256 with SHA-256 pins for certificates on default port `19640`). It uses LAN discovery with mDNS (`_kyaru-connect._tcp.local.`) and `Tailscale`, LAN, or public route tiers. Devices pair through `kyaru://pair` QR codes and a 6-digit HMAC PIN. Clients sync data, stream video directly or with `ffmpeg` transcode (`Original / Auto Remux`, `720p`, `480p`), and query the host dictionary.

### Local HTTP API, Import, and Backup

Desktop Kyaru runs a local `Axum` HTTP server on `127.0.0.1:3031` with `Safe` (`Automation`) or `Full` scope and optional path protection for `Allow LAN`. It serves `/api/v1/*` and a compatibility shim for `Kechimochi` (`/api/version`, `/api/media`, `/api/logs`, `/api/covers/{media_id}`) so `GameSentenceMiner` connects without extra setup. You can also run the standalone `web_server` binary with `KYARU_DB_PATH`, `KYARU_ADDR`, and `KYARU_CORS_ORIGINS`.

Kyaru imports `GameSentenceMiner` `gsm.db` databases and creates atomic ZIP backups (`kyaru.db`, covers, and manifest). It also exports and imports Media and Activity CSV files and uses `review_token` for two-phase conflict checks. Before any destructive sync or restore action, Kyaru saves an emergency ZIP backup and keeps up to 5 copies.

### Settings and Themes

`Settings` groups 13 tabs into 3 areas:

- **Appearance and Reader**: `Theme`, `Tracking`, `Reader`, and `Dictionary (Hachidori)`
- **Integrations and Video**: `GSM (Local HTTP API)`, `Media Servers`, `Jimaku`, `MPV Plugins`, and `Downloads` (Desktop only)
- **Sync and Data**: `Sync`, `Kyaru Connect`, `Backup`, and `Delete (Bulk)`

Kyaru includes 3 themes: `kyaru-dark`, `kyaru-light`, and `noctalia`. The `noctalia` theme reads Linux `Hyprland` and `Noctalia` palette files (`gtk-4.0/noctalia.css`, `hypr/noctalia.lua`, `noctalia/config.toml`) and uses dark colors if those files do not exist. Work detail views also extract Material 3 accent colors from cover art.

## Keyboard Shortcuts

### Video Player

| Shortcut | Action |
| :--- | :--- |
| `Space` | Play or pause video |
| `ArrowLeft` / `ArrowRight` | Go to previous or next subtitle cue |
| `R` | Replay current subtitle cue |
| `Shift+R` | Replay current cue and pause at cue end |
| `L` | Turn A-B loop on or off |
| `Shift+L` | Loop current cue 3 times |
| `B` | Switch obscure mode for primary subtitles (`none` -> `blur` -> `hide`) |
| `Shift+B` | Switch obscure mode for secondary subtitles (`none` -> `blur` -> `hide`) |
| `P` or `Ctrl+Shift+P` | Turn auto-pause at cue end on or off |
| `M` | Mute or unmute audio |
| `Shift+M` | Run `Update Last Card` for Anki |
| `[` / `]` | Decrease or increase playback speed by `0.1×` |
| `F` | Enter or exit fullscreen |
| `Escape` | Close lookup, exit fullscreen, or cancel `Up Next` countdown |

### EPUB Reader

| Shortcut | Action |
| :--- | :--- |
| `ArrowLeft` / `ArrowRight` | Go to previous or next page (follows text direction) |
| `Space` / `PageDown` | Go to next page |
| `Shift+Space` / `PageUp` | Go to previous page |
| `Escape` | Close image viewer, sheet, menu, lookup, selection, or focus mode |

### Manga Reader

| Shortcut | Action |
| :--- | :--- |
| `ArrowLeft` / `A` and `ArrowRight` / `D` | Go to previous or next spread (follows `RTL` or `LTR` direction) |
| `Space` / `PageDown` | Go to next spread |
| `PageUp` | Go to previous spread |
| `Home` / `End` | Jump to first or last page |
| `M` | Turn `Mokuro` OCR overlay on or off |
| `S` | Switch between `single` and `spread` layout |
| `+` / `=` | Zoom in |
| `-` | Zoom out |
| `0` | Reset zoom |
| `F` | Turn focus mode on or off |
| `Escape` | Close lookup, sheet, menu, or focus mode |

`Escape` also closes `DictionaryPopup` in all readers and the video player.

## Supported Platforms and Dependencies

### CI Release Artifacts

The release workflow in GitHub Actions (`.github/workflows/release.yml`) builds 3 packages and `SHA256SUMS.txt`:

- **Arch Linux (`x86_64`)**: `kyaru-<ver>-1-x86_64.pkg.tar.zst`
- **Linux AppImage (`x86_64`)**: `Kyaru_<ver>_amd64.AppImage`
- **Android APK (`arm64-v8a`)**: `Kyaru_<ver>_arm64-v8a.apk` (`minSdk 24`)

CI does not publish Windows, macOS, `.deb`, or `.rpm` packages. `src-tauri/tauri.conf.json` sets `bundle.targets` to `"all"` for local Tauri builds.

### Linux Runtime Dependencies

- **Necessary**: `webkit2gtk-4.1`, `gtk3`, `openssl`, `hicolor-icon-theme`.
- **AppImage build tools**: `librsvg2`, `libxdo`, `patchelf`, `squashfs-tools`, `libfuse2t64`.
- **Optional**:
  - `mpv` (`libmpv.so.2`): Runs the GPU video underlay on Linux and MPV plugins. Kyaru uses HTML5 `<video>` instead if the system does not have `mpv` or if you set `KYARU_DISABLE_LIBMPV=1`.
  - `ffmpeg`: Captures cue audio and WebP or animated AVIF frames, runs the `Videoclip` plugin, and transcodes `Kyaru Connect` streams.
  - `yt-dlp`: Inspects, streams, and downloads YouTube videos.
  - `python3`: Runs the `SponsorBlock` MPV plugin.

## Build and Run from Source

Install Node.js 22+, npm, Rust (edition 2021 toolchain), and the necessary Linux runtime packages before you start.

1. Clone this repository and open the `Kyaru` directory.
2. Install frontend packages:
   ```bash
   npm install
   ```
3. Start the desktop app in development mode:
   ```bash
   npm run tauri dev
   ```
4. Start only the Vite development server for the frontend on port `1420`:
   ```bash
   npm run dev
   ```
5. Start browser mock mode without Tauri:
   ```bash
   npm run dev:mock
   ```
6. Build the frontend bundle:
   ```bash
   npm run build
   ```
7. Run the standalone web server. Set `KYARU_DB_PATH`, `KYARU_ADDR`, and `KYARU_CORS_ORIGINS` if you need custom settings:
   ```bash
   cargo run --manifest-path src-tauri/Cargo.toml --bin web_server
   ```

### Test and Check Commands

Run these commands from the repository root to check code health:

```bash
npm run typecheck
npm run lint
npm run test
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) — Full technical architecture and SQLite v2 schema.
- [AGENTS.md](AGENTS.md) — Repository map, subsystem list, and design invariants.
- [docs/core-beliefs.md](docs/core-beliefs.md) — Documentation and repository navigation rules.
- [docs/planning.md](docs/planning.md) — Plan guidelines for small and large tasks.
- [docs/testing-guidelines.md](docs/testing-guidelines.md) — Behavioral test rules for Rust (`cargo test`, `proptest`) and TypeScript (`vitest`).

## Acknowledgments

Kyaru uses ideas and open formats from these Japanese immersion projects:

- **[Kechimochi](https://github.com/Morgawr/kechimochi)**: Guided the hexagonal service layer, `(title, variant)` catalog, `extra_data` DNF filters, metadata importers, and `/api/*` shim.
- **[GameSentenceMiner](https://github.com/bpwhelan/GameSentenceMiner)**: Guided fine-grained line telemetry, the `2.5×` speed cap, Kanji Grid stats, `AnkiConnect` mirror data, and `Update Last Card`.
- **[Hoshi Reader Android](https://github.com/HuangAntimony/Hoshi-Reader-Android)** and **[Hoshi Reader Desktop](https://github.com/Manhhao/Hoshi-Reader-Desktop)**: Guided the EPUB reader layout, 5-color highlights, progress schema, and sync adapters.
- **[ttu-ebook-reader](https://github.com/ttu-ttu/ebook-reader)**: Guided Japanese EPUB character count rules and vertical layout controls.
- **[Mokuro](https://github.com/kha-white/mokuro)** and **[mokuro-reader](https://github.com/Gnathonic/mokuro-reader)**: Guided selectable manga OCR overlays, `.mokuro` archive support, and `mokuro.moe` catalog search.
- **[Fushi](https://github.com/hajisensai/Fushi)**: Guided `Kyaru Connect` and Watch tools (dual subtitles, obscure modes, auto-pause, touch gestures, portrait layout, and audio-only mode).
- **[SubMiner](https://github.com/ksyasuda/SubMiner)**: Guided `libmpv` subtitle workflows, cue audio offsets, and `ffmpeg` media capture for Anki cards.
- **[Hachidori](https://github.com/bee-san/hachidori)** and **[Yomitan](https://github.com/yomidevs/yomitan)**: Supply the dictionary runtime (`hoshidicts` WebAssembly and relay bridge) and dictionary archive format.
- **[AnkiConnect](https://github.com/FooSoft/anki-connect)**: Supplies the local Anki API for card creation, media updates, and review history sync.
- **[Videoclip](https://github.com/Ajatt-Tools/videoclip)** and **[mpv_sponsorblock](https://github.com/po5/mpv_sponsorblock)**: Supply the curated `libmpv` plugins in the desktop video player.
- **[Jiten.moe](https://jiten.moe)** and **[Jimaku.cc](https://jimaku.cc)**: Supply Japanese media metadata decks, volume character counts, and Japanese subtitle search.
