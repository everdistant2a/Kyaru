# Kyaru

**Kyaru** is an all-in-one app for learning Japanese through immersion. Read novels and manga, watch shows and videos with interactive Japanese subtitles, look up words on the spot, make Anki flashcards, and track your progress — all in one place.

Everything is saved privately on your own device with no account required, and you can optionally sync across your computer and Android phone.

---

## Download & Install

Pre-built downloads are available on the **Releases** page:

- **Arch Linux** — `kyaru-<version>-1-x86_64.pkg.tar.zst`
- **Other Linux distros** — `Kyaru_<version>_amd64.AppImage` *(download, make executable, and run)*
- **Android** — `Kyaru_<version>_arm64-v8a.apk` *(requires Android 7.0 or newer, 64-bit)*
- **Windows (Test Build)** — `Kyaru_<version>_x64-setup.exe` *(installer, no admin rights required)* or `Kyaru_<version>_x64-portable.zip` *(unzip and run)*
  - *Note: Because this is an unsigned test build, Windows SmartScreen may warn you on first launch — click **More info → Run anyway**.*

> **Note:** Pre-built installers for macOS, `.deb`, and `.rpm` are not published automatically yet. Advanced users can build Kyaru from source (see [For Developers](#for-developers) below).

### Optional Add-ons on Linux

Kyaru works out of the box, but installing a few common system tools unlocks extra video features on Linux:

- **`mpv`** — Enables hardware-accelerated native video playback and MPV plugins. *(Without it, Kyaru automatically falls back to its built-in web video player.)*
- **`ffmpeg`** — Lets Kyaru clip audio and screenshots/animated clips for Anki cards, and stream transcoded video to your phone.
- **`yt-dlp`** — Lets you stream or download YouTube videos with Japanese subtitles.
- **`python3`** — Needed if you want to use the SponsorBlock video plugin.

---

## How Kyaru Is Organized

Kyaru keeps reading, watching, and tracking cleanly separated into three main tabs (plus **Settings** and a **Light / Dark** theme toggle):

- **Library (Bookshelf)** — A calm, distraction-free shelf for your novels and manga, with no stats clutter.
- **Watch** — A clean video shelf with a *Continue Watching* strip for anime, shows, and YouTube videos.
- **Stats** — Your full immersion dashboard, media catalog, goals, vocabulary & kanji insights, sentence search, and Anki stats.

---

## Features

### Reading Novels & Manga (`Library`)

Organize your books by format (Novel or Manga), reading status, or whether they are downloaded on your device. Group volumes into series with custom cover art, or reconnect moved folders with **Relink Folder**.

- **Japanese Novel Reader (EPUB)**
  - Read vertically (traditional Japanese layout) or horizontally, page-by-page or continuous scroll.
  - Customize themes, fonts (*Mincho*, *Gothic*, or system), margins, and furigana display (*always visible*, *dimmed*, *show on hover*, or *hidden*).
  - Save bookmarks, 5-color highlights with notes, browse the table of contents and image gallery, and search inside books.
  - Automatically cleans messy store and publisher tags from book titles on import (without altering your original files).
  - Counts Japanese characters accurately (ignoring furigana and blank spaces) and stays compatible with **Hoshi Reader** progress and **Sasayaki** audio sync.
- **Web Novel Downloader**
  - Download novels directly from **Shousetsuka ni Narou** (including R18) and **Hameln** as readable EPUB books with images and optional author notes.
  - Pause, resume, or check for new chapters anytime.
- **Manga Reader (CBZ / ZIP & Mokuro)**
  - Read in single-page, two-page spread, or vertical long-strip mode (right-to-left or left-to-right) with flexible zoom presets.
  - Supports **Mokuro** text overlays so you can hover, select, search, and look up Japanese text right on manga pages. Automatically pairs matching `.cbz` and `.mokuro` files when importing.
  - Browse and download manga directly from the **mokuro.moe** catalog (or your own WebDAV catalog), with genre, tag, and title filters.

---

### Watching Videos & Anime (`Watch`)

Bring your video library together in one player designed specifically for Japanese study:

- **Import from Anywhere**
  - **Local Folders**: Scan folders and subfolders — Kyaru automatically groups shows, episodes, and matching subtitle files.
  - **YouTube**: Paste a link to stream or download videos along with their Japanese subtitles.
  - **Jellyfin & Plex**: Connect your media server to browse shows, stream episodes, and sync watch progress both ways.
  - **Nyaa & Torrents (Desktop only)**: Search Nyaa or open magnet/torrent links to stream while downloading. Kyaru is strictly download-only — it never uploads or seeds files.
- **Interactive Subtitles & Study Tools**
  - Supports `SRT`, `ASS`, `SSA`, and `VTT` subtitles, with optional dual subtitles (e.g., Japanese + English) and independent timing offsets.
  - Search and download Japanese subtitles directly from **Jimaku**.
  - **Blur or Hide Subtitles**: Keep subtitles blurred or hidden until you hover, tap, pause, or look up a word.
  - **Smart Playback Controls**: Auto-pause when looking up a word or at the end of a line, replay the current line, loop a tricky line 3 times, or set custom A–B loops.
  - Switch audio tracks, adjust playback speed (`0.5×`–`2×`), boost volume up to `150%`, listen in **Audio-Only** mode, or use **Up Next** auto-play.
- **Live Transcript & Mobile-Friendly Player**
  - Follow along with a searchable transcript sidebar that highlights words you frequently look up, lapsed Anki words, and good `i+1` learning targets.
  - On phones, portrait mode places the video cleanly above the transcript with touch gestures for seeking, brightness, volume, and hold-to-speed-up.
- **Desktop Video Plugins**
  - Install built-in MPV plugins like **Videoclip** and **SponsorBlock**, or add your own custom scripts.

---

### Built-In Japanese Dictionary & Anki Cards

Look up words anywhere — in novels, manga, or video subtitles — using the same popup dictionary:

- **Works Out of the Box**: Includes a built-in dictionary engine where you can install recommended dictionaries or import your own **Yomitan** `.zip` dictionaries.
- **Flexible Backends**: You can also connect an external Yomitan/Hachidori relay, or let your phone use your desktop computer's dictionary via Kyaru Connect.
- **Rich Lookups**: Trigger lookups by hovering (with or without a modifier key) or clicking. See pitch accent badges, copy definitions, and automatically skip furigana.
- **One-Click Anki Mining**: Send flashcards straight to **Anki** (via AnkiConnect) with the sentence, definition, video screenshot or animated clip, and line audio. While watching, press `Shift+M` to attach audio and a screenshot to the last card you created.

---

### Tracking Progress & Stats (`Stats`)

Kyaru automatically tracks your reading and watching time (keeping active reading time separate from dictionary lookup time) and lets you set when your "day" resets (default: **4:00 AM** for late-night study).

- **Overview**: Daily summaries, activity charts, a yearly calendar heatmap, your study rhythm by hour and day of the week, goal progress, and recent sessions.
- **Media Catalog**: Track everything you **Watch**, **Listen** to, **Read**, or **Play**. Filter, sort, log manual sessions, and fetch covers and details automatically from 10 sources (**Jiten.moe**, **AniList**, **VNDB**, **Bookmeter**, **BookWalker**, **Comic C'moA**, **Shonen Jump+**, **IMDb**, **Backloggd**, and **DMM**). You always review changes before anything is saved.
- **Goals**: Set goals for immersion hours, characters read, Anki cards mined, or finished titles — complete with lighter "Easy Days" for busy weekdays and 30-day projections.
- **Vocab & Kanji**: Discover **Mining Candidates** (words you look up repeatedly), view a **Kanji Grid** organized by JLPT level (N5–N1), and see how your vocabulary grows over time.
- **Sentences**: Search every Japanese sentence you've encountered across your books and shows, and open surrounding context.
- **Anki Stats**: Mirrors your Anki review history (via AnkiConnect) to show retention rates by book, show, or tag, and highlight cards you still look up during immersion.

---

### Syncing Across Devices & Backups

- **Google Drive & Shared Folders**: Sync your library, reading/watching progress, and stats across devices using **Google Drive** or a shared folder (like **Syncthing**). Choose whether books download automatically or on demand to save storage.
- **Kyaru Connect (Phone ↔ PC)**: Pair your phone and computer directly by scanning a QR code and confirming a 6-digit PIN. Sync data, stream videos from your PC (with optional quality reduction for mobile), and share your PC's dictionary.
- **Hoshi Reader Sync**: Sync book progress with **Hoshi Reader Android** via Google Drive, Syncthing/local folders, or `.hoshi`/`.zip` backups.
- **GameSentenceMiner Support**: Connects out of the box with **GameSentenceMiner** and can import your existing `gsm.db` history.
- **Safe Backups**: Export or restore full `.zip` backups or CSV spreadsheets anytime. Kyaru automatically saves an emergency backup before any major sync or restore.

---

## Keyboard Shortcuts

<details>
<summary><strong>Click to view Video, Novel, and Manga shortcuts</strong></summary>

### Video Player

| Shortcut | Action |
| :--- | :--- |
| `Space` | Play / pause |
| `←` / `→` | Previous / next subtitle line |
| `R` | Replay current subtitle line |
| `Shift+R` | Replay current line and pause at the end |
| `L` | Toggle A–B loop |
| `Shift+L` | Loop current line 3 times |
| `B` | Cycle primary subtitle mode (visible → blurred → hidden) |
| `Shift+B` | Cycle secondary subtitle mode (visible → blurred → hidden) |
| `P` or `Ctrl+Shift+P` | Toggle auto-pause at the end of each line |
| `M` | Mute / unmute |
| `Shift+M` | Update last Anki card with current line's audio & screenshot |
| `[` / `]` | Slower / faster playback (`0.1×` steps) |
| `F` | Fullscreen |
| `Escape` | Close dictionary popup, exit fullscreen, or cancel *Up Next* |

### Novel (EPUB) Reader

| Shortcut | Action |
| :--- | :--- |
| `←` / `→` | Previous / next page (adapts to vertical or horizontal text) |
| `Space` / `PageDown` | Next page |
| `Shift+Space` / `PageUp` | Previous page |
| `Escape` | Close popups, menus, image viewer, or focus mode |

### Manga Reader

| Shortcut | Action |
| :--- | :--- |
| `←` / `A` and `→` / `D` | Previous / next page or spread (adapts to RTL / LTR) |
| `Space` / `PageDown` | Next page or spread |
| `PageUp` | Previous page or spread |
| `Home` / `End` | Jump to first / last page |
| `M` | Toggle Mokuro text overlay |
| `S` | Switch between single-page and two-page spread |
| `+` / `-` / `0` | Zoom in / zoom out / reset zoom |
| `F` | Toggle focus mode |
| `Escape` | Close popups, menus, or focus mode |

</details>

---

## For Developers

<details>
<summary><strong>Building from source, running tests, and technical documentation</strong></summary>

Kyaru is built with **Tauri v2**, **Rust**, **React 19**, **TypeScript**, **Vite**, and **Tailwind CSS v4**, storing data in a local SQLite database (`kyaru.db`).

### Prerequisites
- Node.js 22+ and `npm`
- Rust toolchain (edition 2021)
- Linux system libraries: `webkit2gtk-4.1`, `gtk3`, `openssl`, `hicolor-icon-theme` (plus `librsvg2`, `libxdo`, `patchelf`, `squashfs-tools`, `libfuse2t64` for AppImage bundling)

### Common Commands

```bash
# Install frontend dependencies
npm install

# Run the desktop app in development mode
npm run tauri dev

# Run the frontend only (port 1420) or in browser mock mode
npm run dev
npm run dev:mock

# Build the frontend bundle
npm run build

# Run the standalone web server (optional env: KYARU_DB_PATH, KYARU_ADDR, KYARU_CORS_ORIGINS)
cargo run --manifest-path src-tauri/Cargo.toml --bin web_server
```

### Verification & Tests

```bash
npm run typecheck
npm run lint
npm run test
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

### Technical Documentation
- [ARCHITECTURE.md](ARCHITECTURE.md) — Full technical architecture and SQLite schema
- [AGENTS.md](AGENTS.md) — Repository map, subsystem overview, and design invariants
- [docs/core-beliefs.md](docs/core-beliefs.md) — Documentation and repository guidelines
- [docs/planning.md](docs/planning.md) — Task planning guidelines
- [docs/testing-guidelines.md](docs/testing-guidelines.md) — Rust and TypeScript testing guidelines

</details>

---

## Acknowledgments

Kyaru is inspired by and integrates with many wonderful projects from the Japanese immersion community:

- **[Kechimochi](https://github.com/Morgawr/kechimochi)** — Inspired the media catalog, filtering, metadata importers, and local API compatibility.
- **[GameSentenceMiner](https://github.com/bpwhelan/GameSentenceMiner)** — Inspired detailed session tracking, the Kanji Grid, Anki stats, and *Update Last Card*.
- **[Hoshi Reader Android](https://github.com/HuangAntimony/Hoshi-Reader-Android)** & **[Hoshi Reader Desktop](https://github.com/Manhhao/Hoshi-Reader-Desktop)** — Inspired the EPUB reader layout, 5-color highlights, and progress sync.
- **[ttu-ebook-reader](https://github.com/ttu-ttu/ebook-reader)** — Inspired Japanese character counting and vertical reading controls.
- **[Mokuro](https://github.com/kha-white/mokuro)** & **[mokuro-reader](https://github.com/Gnathonic/mokuro-reader)** — Inspired selectable manga text overlays and `mokuro.moe` catalog browsing.
- **[Fushi](https://github.com/hajisensai/Fushi)** — Inspired Kyaru Connect and video study features (dual subtitles, blur/hide modes, auto-pause, mobile gestures, and audio-only mode).
- **[SubMiner](https://github.com/ksyasuda/SubMiner)** — Inspired subtitle workflows and audio/image clipping for Anki cards.
- **[Hachidori](https://github.com/bee-san/hachidori)** & **[Yomitan](https://github.com/yomidevs/yomitan)** — Power the built-in dictionary engine and dictionary archive format.
- **[AnkiConnect](https://github.com/FooSoft/anki-connect)** — Powers Anki card creation, media updates, and review stats.
- **[Videoclip](https://github.com/Ajatt-Tools/videoclip)** & **[mpv_sponsorblock](https://github.com/po5/mpv_sponsorblock)** — Curated video player plugins on desktop.
- **[LunaTranslator / LunaHook](https://github.com/HIllya51/LunaTranslator)**, **[Frida](https://github.com/frida/frida)**, **[0xDC00/scripts](https://github.com/0xDC00/scripts)** & **[Kimochi](https://github.com/KimochiApp/kimochi)** — Power built-in game text hooking, Agent emulator/VN scripts, and Play overlay workflows.
- **[Jiten.moe](https://jiten.moe)** & **[Jimaku.cc](https://jimaku.cc)** — Provide Japanese media metadata, volume character counts, and subtitle search.

---

## License

Kyaru is free software distributed under the terms of the **GNU General Public License v3.0 only (`GPL-3.0-only`)**. See [LICENSE](LICENSE), [LICENSE-APACHE](LICENSE-APACHE), and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full license terms and bundled/vendored component notices.

