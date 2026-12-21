# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Development Commands

```bash
python3.12 setup_dependencies.py          # Initial setup: venv, PyTorch, dependencies, models
source venv/bin/activate                   # Activate virtual environment
python app.py                              # Dev server at http://localhost:5011
python check_config.py                     # Validate .env and config
python reset_admin_password.py             # Reset admin credentials
./start_service.sh                         # Production with ngrok HTTPS
./stop_service.sh                          # Stop services
```

`setup_dependencies.py` automatically creates `.env` from `.env.example` with a generated `FLASK_SECRET_KEY` and sets `chmod 600`. No manual `.env` setup needed.

Testing utilities (no automated test suite; manual testing scripts):
```bash
python utils/database/debug_db.py                     # Inspect DB state
python utils/testing/test_madmom_tempo_key.py <audio>  # Test madmom tempo/beat detection
python utils/testing/test_lyrics_cpu.py <audio>        # Test transcription
python utils/analysis/reanalyze_all_chords.py          # Re-detect chords + key on extracted songs [--limit N] [--video-id ID]
python utils/analysis/reanalyze_all_structure.py       # Re-run structure analysis on all tracks
```

## Architecture Overview

Flask app with Flask-SocketIO for real-time WebSocket communication. Frontend is vanilla JavaScript with Web Audio API. SQLite database (`stemtubes.db`) with 4 tables. PWA-enabled with separate desktop (`/`) and mobile (`/mobile`) interfaces.

### Core Design: Download-Centric with Global Deduplication

All operations revolve around `video_id`. A single downloaded file and its extractions are shared across all users — `global_downloads` stores the master record, `user_downloads` grants per-user access. Always check `find_global_download(video_id)` before initiating new downloads/extractions.

```
User Request → Check global_downloads → Use existing OR Process → Add user_downloads access
```

### Processing Pipeline (4 phases)

1. **Download** — yt-dlp downloads from YouTube, converts to MP3. File upload also supported (MP3, WAV, FLAC, M4A, AAC, OGG, WMA, MP4, AVI, MKV, MOV, WEBM).
2. **Audio Analysis** (auto after download) — BPM and a **provisional** key (librosa/scipy: 16384-point STFT restricted to 65–2100 Hz, Krumhansl-Kessler correlation — approximate, often a fifth or a relative off, replaced after extraction), Skip Intro, structure and the lyrics preview. **No chords at download**: they are only shown in the mixer, which needs the stems anyway (see phase 4). Lyrics preview: the yt-dlp metadata (artist, track, language…) is stored in `media_metadata`, and when LRCLIB (`lrclib_client.py`, free, no account) has line-synced lyrics a line-timed preview is stored as `lyrics_data` (plain-text records need Whisper timing, so they wait for extraction). Structure analysis (MSAF Foote boundaries + FMC2D labels) fills `structure_data`: sections are similarity clusters labelled with letters in order of first appearance (`A B C D E D E D`) — MSAF does not name verses/choruses. msaf 0.1.80 needs `scipy.inf` / `scipy.signal.gaussian`, which the detector restores before importing it; each run uses its own temporary feature cache. `POST /api/extractions/<id>/analyze-structure` re-runs it; `utils/analysis/reanalyze_all_structure.py [--force] [--limit N]` backfills existing songs (~30 s per song).
3. **Stem Extraction** (user-triggered) — Demucs separation: `htdemucs` (4 stems), `htdemucs_ft` (4 stems), `htdemucs_6s` (6 stems), `mdx_extra` (4 stems); `mdx_extra_q` is listed but unreachable (disabled in the UI, `diffq` not installed). Auto GPU detection with CPU fallback. Plus `mvsep_mega_fine` (engine `msst`, CUDA only), a 3-stage hybrid run by `core/msst/separate.py`: `htdemucs_6s` coarse split → DrumSep (inagoy, HDemucs, MIT) on the drums stem → ZFTurbo's MVSep Mega 53-stem BS-Roformer heads split the remaining Demucs stems via Wiener masks. 17 fine stems (lead/backing vocals, drums (rest)/kick/snare/toms/cymbals, electric/acoustic guitar, piano, organ, synth, brass, winds, strings, other). Measured on real songs: Mega alone misses much of the kit, and its kit heads isolate 9-44 % of the drums where DrumSep reaches 76-94 %; stems always sum to the mix. Also writes `drums_full.mp3` (the Demucs drums, not a mixer track) for metronome beat detection. Re-extracting with another model replaces the stems (`remove_replaced_stems` in `extensions.py`).
4. **Post-Extraction** (auto) — Lyrics on the vocals stem with the full `detect_lyrics_unified()` pipeline (the same one Regenerate uses), replacing the preview: artist/track resolved from `media_metadata` → LRCLIB lookup → faster-whisper in the sung language (detected on voiced parts; falls back to the YouTube-declared language when unsure) → `core/lyrics_merger.py` aligns the LRCLIB words onto the Whisper word timings (source `lrclib+whisper`). Below 30 % matched words the lyrics are rejected in favour of LRCLIB line timing (synced record) or Whisper alone (plain text); no LRCLIB record → Whisper alone. Then the madmom beat/downbeat grid, then chords and the final key (`core/chord_refiner.py`, progress message "Detecting chords..."): BTC on the harmonic stems only (no vocals/drums; full mix when none is on disk), boundaries snapped to the beat grid, Viterbi decoding over beats on triads (a change is cheapest on a downbeat), major/minor doubts settled with the key, one-beat chords absorbed, then every chord named from the **bass stem** (YIN on the stem, one note per beat; a note held for about a bar counts): `D#m/C#` when the bass moves under a held chord, `Am7` for a C over an A, `G/B` for a chord sitting on its third from end to end; `chords_data` = `[{"timestamp", "chord", "simple"}]` (detailed name such as `Em7` + its triad `Em`; both keep a slash bass, `D#m7/C#` + `D#m/C#`), timestamps on beats, "N" passages omitted. `detected_key` is scored from the chords (time in key, tonic, dominant resolutions, first/last chord, plus the harmonic chroma) and `analysis_confidence` is the margin over the runner-up. Same code behind `POST /api/extractions/<id>/chords/regenerate`, after `POST /api/extractions/<id>/beats/regenerate` (chords re-decoded on the new grid) and in `utils/analysis/reanalyze_all_chords.py` (backfill for songs extracted earlier, ~5-10 s per song on CPU). Then the mixer artifacts are pre-built (`warm_prepare` in `routes/poc_mixer.py`) so the first mixer open is a cache hit.

### Startup Sequence (`app.py`)

1. `configure_gpu_and_restart()` — sets `LD_LIBRARY_PATH` for cuDNN, uses `os.execv()` to restart Python. Guard flag `_STEMTUBE_GPU_CONFIGURED` prevents infinite loops. Falls back to CPU silently.
2. `check_ytdlp_update()` — auto-updates yt-dlp on every startup (`pip install -U --pre yt-dlp[default]`).
3. Bootstrap: `validate_and_fix_config_paths()` → `ensure_ffmpeg_available()` → `init_db()` → `init_downloads_table()` → `init_recordings_table()` → `comprehensive_cleanup()`.
4. Flask/SocketIO setup, blueprint registration via `register_all_blueprints(app)`.

## Database Schema

Four tables in `stemtubes.db`:

- **`users`** — Authentication (Flask-Login + werkzeug bcrypt). Fields: `id`, `username`, `password_hash`, `is_admin`, `disclaimer_accepted`.
- **`global_downloads`** — Master file records. Key fields: `video_id` (unique key), `extracted`, `extraction_model`, `stems_paths` (JSON), `chords_data` (JSON), `structure_data` (JSON), `lyrics_data` (JSON), `media_metadata` (JSON: yt-dlp artist/track/language/uploader/tags/duration, used by the lyrics lookup), `detected_bpm`, `detected_key`, `beat_offset`.
- **`user_downloads`** — Per-user access (denormalized copy of global fields for query speed). FK to `global_downloads.id`.
- **`recordings`** — User recording takes. Fields: `id` (UUID hex), `user_id`, `download_id`, `name`, `start_offset` (timeline position in seconds), `filename` (WAV path). FK to `global_downloads.id`.

Analysis data queries use `COALESCE(global.field, user.field)` — prefer global data. JSON fields (`stems_paths`, `chords_data`, `structure_data`, `lyrics_data`) are stored as TEXT and parsed in application code. Database migrations are auto-applied on startup via `_add_extraction_fields_if_missing()` in `core/downloads_db.py`.

## Key Backend Modules

### `extensions.py` (project root)

Central anti-circular-dependency hub — all blueprints import from here. Contains:
- Singleton instances: `socketio`, `login_manager`
- `UserSessionManager` class — manages per-user WebSocket rooms, download/extraction queues, progress emission
- `DownloadManager` and `StemsExtractor` instances
- Decorators: `admin_required`, `login_or_guest_required`
- Database function re-exports (prefixed `db_`)

### `core/` modules

| Module | Purpose |
|--------|---------|
| `downloads_db.py` | Backwards-compatible re-export shim → actual code in `core/db/` |
| `download_manager.py` | Queue-based download processing, BPM / provisional key detection, analysis orchestration (no chords) |
| `stems_extractor.py` | Demucs/MSST subprocess runner, GPU auto-detection, silent stem detection, MSST GPU lock |
| `msst/` | Vendored MSST BS-Roformer (MIT) + `separate.py` CLI; weights in `core/models/msst/` (downloaded on first use); spike: `utils/testing/test_mvsep_mega.py` |
| `btc_chord_detector.py` | BTC Transformer (170 chord vocabulary) — the only chord engine; `detect_segments()` returns raw `(start, end, label)` with "N" kept; returns no beats |
| `chord_refiner.py` | Chords + key after extraction. `update_song_chords(video_id, stems_paths=None, fallback_audio=None)` reads stems, beat grid and BPM from the DB and writes ONLY `chords_data`, `detected_key`, `analysis_confidence`. `analyze_stems()` → `refine()`: harmonic stems mixed with ffmpeg → BTC → grid prepared internally (half-tempo gaps subdivided, stored grid untouched) → snap → Viterbi on triads → thirds settled with the key → richest agreeing label → key from the chords → `name_over_bass()` (bass stem read by `bass_track()`; skipped without a bass stem or on the full-mix fallback). Rules that must hold: a bass note only counts when held ~a bar (`_held_bass`: walking lines and root-fifth patterns say nothing); the chord's own third or fifth in the bass is written only when the whole chord sits on it; the bass may move a chord change only onto a stronger beat (`_beat_strengths`). Under a solo (`stem_activity.solo_spans`) the raw segments come from a second BTC pass on a mix without the soloing stems (`_reread_solos`, skipped when only the bass would be left) |
| `madmom_chord_detector.py` | madmom **beat/downbeat** detection only (its chord path is unused) |
| `hybrid_chord_detector.py` | Dead code — no importers |
| `lyrics_detector.py` | `detect_lyrics_unified()` — the one lyrics pipeline (after extraction and on Regenerate; the download phase only stores an LRCLIB line-synced preview): LRCLIB lookup → faster-whisper in the sung language (Whisper `detect_language` on voiced parts, ≥0.7 wins, else the YouTube language) → alignment; drops Whisper credit hallucinations |
| `lyrics_merger.py` | `align_lines_with_whisper()`: SequenceMatcher on normalized words, matched words take Whisper timings, the rest are interpolated; returns `alignment_stats` (match rate < 30 % = rejected) |
| `lrclib_client.py` | LRCLIB API (lrclib.net, free, no account): `search_tracks()`, `get_record()`, `find_best_record()` (artist and track ≥0.6 similarity, synced preferred, closest duration), LRC/plain parsing, `spread_words()`; retries 429/5xx. Never word-level |
| `cookie_broker.py` | One shared YouTube cookie jar for every yt-dlp session (`youtube_dl(opts)` context manager — never pass `cookiefile`): atomic throttled writes, reload on external change, keep-alive while idle, bot-check rescue (`rescue_botcheck()`), bookmarklet merge (`merge_cookie_header`). Ported from DeezpotHiFi |
| `media_metadata.py` | yt-dlp metadata (`from_ytdlp_info`, lazy `load_media_metadata` for older YouTube songs) and `resolve_artist_track()`: override > YouTube artist+track > "Artist - Track" title > ID3 (uploads) > "(Musical Artist)" tag > YouTube artist > uploader |
| `msaf_structure_detector.py` | MSAF structure analysis — sections labelled A, B, C… by similarity cluster; patches the two SciPy names msaf needs before import (`structure_detector.py` and `llm_structure_analyzer.py` are dead code) |
| `chord_chart.py` / `chord_chart_pdf.py` | Detailed chord chart (`chart.pdf?layout=full`): bars (one cell per beat) under each lyric line, from the stored grid/chords/lyrics; rendered to PDF with reportlab |
| `live_chart.py` / `live_chart_pdf.py` | Live chart, the default of `GET /api/extractions/<id>/chart.pdf` ("PDF" button; "Full PDF" keeps the detailed one): the whole song on ONE A4 page, one cell per bar, text in French. `build_live_chart(row, transpose, activity)`: one chord per bar (pedal and passing chords dropped, anticipations moved to the next bar, a split cell only for two real chords), phrases of 16/8/4 bars cut where the song repeats itself EXACTLY the most (`_phrase_grid`), repeats made to agree (`_harmonise`: majority, plain letter on a contested third, major dominant in a minor key), closing loop (`tourner N fois`), parts named Intro / Couplet / Refrain / Pont / Solo / Final from the stem activity, flats spelled from the key (`key_spelling`). Tuned on one song so far (Sting, It's Probably Me): other songs give a first draft |
| `stem_activity.py` | Per beat, how loud every stem is against its own loud passages (`measure`, ffmpeg decode, ~4 s for 7 stems), cached in `<stems_dir>/analysis/activity.json` (`for_song`, invalidated by the stems' size/mtime and the beat grid). `sung_flags` (vocal stem sounds), `solo_flags` / `solo_spans` (nobody sings and a stem plays 8 dB above its level under the voice for 4 bars or more; the stem names the instrument). Read by the chord analysis and the live chart |
| `config.py` | Configuration management, `get_setting()` / `update_setting()` |
| `auth_db.py` | User authentication, `create_user()`, `authenticate_user()` |

### Database Layer (`core/db/`)

- `connection.py` (DB_PATH, `_conn()`, path resolution)
- `schema.py` (`init_table()`, migration)
- `downloads.py` (CRUD for global_downloads/user_downloads)
- `extractions.py` (extraction reservation, progress, completion)
- `recordings.py` (recording CRUD — `recordings` table)
- `admin.py` (admin queries, storage stats)
- `cleanup.py` (stuck extraction cleanup, orphan removal)
- `user_views.py` (user session/access management)

### Routes (`routes/` as Flask Blueprints)

`app.py` registers all blueprints via `routes/__init__.py:register_all_blueprints()`.

| Blueprint | File | Scope |
|-----------|------|-------|
| `auth_bp` | `routes/auth.py` | Login, logout |
| `pages_bp` | `routes/pages.py` | Index, mobile, mixer, service worker |
| `admin_bp` | `routes/admin.py` | Admin pages, user management forms |
| `admin_api_bp` | `routes/admin_api.py` | Admin REST API |
| `downloads_bp` | `routes/downloads.py` | Search, download CRUD |
| `extractions_bp` | `routes/extractions.py` | Stem extraction CRUD |
| `media_bp` | `routes/media.py` | Lyrics (incl. LRCLIB search), chords, beats, structure |
| `library_bp` | `routes/library.py` | User library, disclaimer, cleanup |
| `files_bp` | `routes/files.py` | Upload, download, stream, stems serving |
| `config_bp` | `routes/config_routes.py` | App config, FFmpeg, browser logging config |
| `logging_bp` | `routes/logging_routes.py` | Browser log collection, log viewing |
| `jam_bp` | `routes/jam.py` | Jam HTTP routes + SocketIO events |
| `recordings_bp` | `routes/recordings.py` | Recording CRUD (upload, list, rename, delete) |
| `automix_bp` | `routes/automix.py` | Auto remix and pre-mix jobs |
| `midi_bp` | `routes/midi.py` | MIDI companion tracks (settings, notes, generation, `.mid` files) |
| `retime_bp` | `routes/retime.py` | Quantize: retimed copy of a song |
| `mobile_bp` | `mobile_routes.py` (project root) | Mobile API config/toggle |

## Key Frontend Modules (`static/js/`)

**Desktop app** (split from monolithic `app.js`):
- `app-core.js` — globals, Socket.IO init, config, event listeners
- `app-downloads.js` — search, upload, download/extraction management
- `app-utils.js` — settings, toast, display helpers
- `app-admin.js` — admin cleanup, user management, library tab
- `app-extensions.js` — tab management, extraction status, mixer loading

**Mobile app** (`mobile-app.js` is still monolithic at ~327KB):
- `mobile-constants.js` — music theory constants, chord quality maps
- `mobile-guitar-diagram.js` — GuitarDiagramSettings, GuitarDiagramHelper
- `mobile-neumorphic-dial.js` — NeumorphicDial touch control
- `mobile-app.js` — MobileApp class (navigation, search, library, mixer, chords, lyrics, jam)
- `mobile-admin.js` — MobileAdmin class + initialization

**CSS** (split into subdirectories via `@import`):
- `style.css` → 7 files in `css/desktop/`
- `mobile-style.css` → 7 files in `css/mobile/`
- `mixer/mixer.css` → 7 files in `css/mixer/` — but this aggregator is loaded by **no template**: `mixer.html` loads `css/mixer/{chords,karaoke,export,structure,lyrics-popup}.css` directly and themes itself with inline CSS

**Mixer = POC engine** (`static/js/poc/`), used by the desktop `/mixer` and, through `static/js/mixer/mobile-poc-engine.js`, by the mobile PWA and jam guests. Modules: `audio.js` (Web Audio engine, SoundTouch worklet, native A/B looping), `timeline.js` (ruler, waveforms, playhead), `mixer.js` (track rows and lane gestures), `loader.js` (prepare → meta → progressive stem loading), `state.js` (per-song session persistence), `tempo.js`, `precount.js`, `loop.js`, `snap.js` (snap-to-beat), `scrub.js` (audible scrubbing), `export.js` (mix export), `main.js`, `mixer-compat.js`, `recording-ui.js`. Server side: `routes/poc_mixer.py` builds a per-user `meta.json` (beats, metronome, waveform peaks) and serves audio; `GET /poc-mixer/meta/<id>` overlays `chords`, `key`, `key_tonic`, `key_mode`, `key_confidence` from the database on every request (the cached `meta.json` stays valid for the audio artifacts only), so a chord regeneration shows up without rebuilding the mixer cache. `Mixer.syncRowHeights` (`mixer.js`) switches track rows under 68 px to a one-line compact control layout (`.lctrl.compact`) and is re-run after a saved vertical zoom is restored.

Tempo and pitch (`audio.js: computeParams`), rules that must hold:
- **SoundTouch's `tempo` parameter stays at 1.0, always.** The source is read at the tempo
  ratio (`playbackRate`), slower or faster, and SoundTouch only restores the pitch
  (`pitch = musical pitch / playbackRate`; the metronome gets `1 / playbackRate`). A worklet
  node receives and emits 128 frames per quantum: a time-stretch has nowhere to put the
  difference. The former slow-down path (source at 1.0, SoundTouch tempo < 1) piled the
  surplus up in the node (clicks after ~20 s, a jump on every tempo change, a silent end of
  song). Same reason for the jam trim: `setRateTrim` touches the source only.
- **WebKit (iOS, Safari) gets `processorOptions.cushionQuanta = 16`** (`_stCushionQuanta()`):
  the nodes take turns computing instead of all missing the 128-frame deadline together.
  Its 43 ms are added to the jam latency figures (`cushionLatency()`). 0 elsewhere = the
  original worklet path. Never edit `static/wasm/soundtouch-worklet.js` without running
  `node tests/soundtouch_worklet_test.js`; a deadline problem cannot be seen in Chrome.

Position, two meanings (`audio.js`): `pos()` is what the sources are READING and drives
transport, loop, recording and jam; `heardPos()` is what is being HEARD (`pos()` minus
`heardDelay()`: the SoundTouch node's ~4,850 samples, the WebKit cushion, the device's
output latency). Anything that must coincide with the music on screen - chords, lyrics, the
beat pulse, the Stage window - reads `heardPos()`; a new display that reads `pos()` runs a
quarter of a beat ahead of the sound.

Chord grid (`chord-display.js`, copy in `mobile-app.js`): cell `i + pad` is the i-th REAL
beat of `beat_times` (`_realToGridTime` / `_gridToRealTime`); never subtract `beat_offset`
seconds from the clock. `pad` puts the first downbeat on a bar line, and
`_barPhaseFromChords` moves the bar lines when the chords clearly change on another beat.

Gestures: ruler drag = scrub, click = seek, Shift+drag (ruler or waveform) = loop, Alt = no snap, Alt+click = count-in Start marker, Ctrl/Cmd+click = metronome Stop marker.

Lyrics in the chord views are a `.lyrics-lane` (words absolutely positioned by time, overlap layout in `_layoutLyricsLane`, shared by the Chords tab timeline and the Stage View grid); the Lyrics tab places chord changes over syllables (`KaraokeDisplay.placeChordsOnLyrics`) and re-renders when the chord list changes.

`static/js/follow-scroll.js` (loaded by `mixer.html` and `mobile-index.html`) holds the two helpers every lyrics and chord-grid view shares. `FollowScroll`: auto-follow that the user can interrupt. Rule that must hold: only a GESTURE pauses the follow (wheel, touch, scrollbar press, key, and the scroll events that follow one), never a bare `scroll` event - the browser fires those by itself when a tab is shown again, a view resized or the lyrics moved into the full view; the follow returns 5 s after the last gesture and when the container is shown again (IntersectionObserver). `LyricsCountdown`: `plan(lines, beat_times, bpm)` once per song, `show(container, numberAt(plan, heardTime))` on every sync - the 4 3 2 1 badge before the voice returns from an instrumental passage, hooked in `KaraokeDisplay.updateCountIn` and `MobileApp.updateLyricsCountIn`.

Still loaded from the older `static/js/mixer/`: `stage-window.js`, `chord-display.js` (Simple / Detailed chord names: `setChords` / `applyChordDetail`, per-browser `localStorage` key `stemtube_chord_detail`, default simple; the Chords tab header also has the `#regenerateChordsBtn` Reanalyze button; mobile equivalent `#mobileChordDetailBtn` + `setChordList` in `mobile-app.js`; the stage window mirrors chord-display), `structure-display.js` (shows the sections from `EXTRACTION_INFO.structure_data`), `karaoke-display.js`, `lyrics-popup.js`, `recording-effects.js`, `recording-engine.js`. The other ~20 files there (`core.js`, `audio-engine.js`, `waveform.js`, `timeline.js`, `track-controls.js`, `soundtouch-engine.js`, the `mobile-*-fix.js` series…) are **orphaned** — loaded by no template.

**Jam session:** `jam-bridge.js` (host transport wrapper on the POC engine), `jam-client.js` (shared WebSocket client), `jam-tab.js` (desktop UI). `jam-metronome.js` is orphaned (loaded by no template): guests use the POC engine instead.

## Auto remix, MIDI companion tracks, quantize

Ported from the desktop edition; desktop library and desktop mixer only (the mobile UI
does not offer them).

| Path | Purpose |
|------|---------|
| `core/automix/engine.py` | `remix(stem_paths, out_dir, style, dereverb=None, ...)`: cleaning, per-stem tone and dynamics, style balance, stereo, master; writes stems that sum to the mix. `dsp.py` holds the numpy/scipy blocks, `styles.py` the eight styles and the stem-name to family map, `neutral_reference.json` the target spectra |
| `core/automix/job.py` | Duplicates a library song for ONE user: new `video_id` (`autoremix_...`), so a new `global_downloads` row plus the `user_downloads` row of the user who asked; folder named after the new title, analysis columns copied (`analysis_select()`: shared value first, the user's own `metronome_offset_ms` first), the source's `drums_full` copied so the mixer's beat snapping matches, MIDI tracks carried over |
| `core/automix/gate.py` | `heavy_job()`: one auto remix / pre-mix / retime / MIDI generation at a time server-wide |
| `core/automix/dereverb.py` | Optional vocal de-reverb (anvuew `dereverb_room`, GPL-3.0 weights downloaded to `core/models/dereverb/`), reuses `core.msst` |
| `routes/automix.py`, `static/js/app-automix.js` | `/api/automix` (+ `/styles`, `/status/<id>`, `/premix/<extraction_id>`), Socket.IO `automix_progress/complete/error`, `premix_complete`, wand button and dialog in the library; job states keyed by user |
| `core/midi/transcribe.py` | Stem to notes: `basic_pitch.py` (ONNX port of Spotify Basic Pitch) for pitched stems, attack detection for drums |
| `core/midi/simplify.py` | "Simplified" mode: block chords from the song's `chords_data` and beat grid |
| `core/midi/synths.py` | numba synth engines: analog, fm, wavetable, pluck, organ, drum machine. `soundfont.py` plays GeneralUser GS through tinysoundfont (bank downloaded to `core/models/soundfonts/`, player installed on first need with `pip --no-deps`: it declares PyAudio, which has no Linux wheel). `instruments.py` is the per-stem catalogue (English labels; `slug()` turns a label into the stem name of a pre-mix) |
| `core/midi/tracks.py` | The sidecar `<stems_dir>/midi/` (`tracks.json`, `<stem>.mid`, `<stem>.simple.mid`, `<stem>.mp3`, `song.mid`): `build` (`keep_notes=True` renders again without transcribing), `build_for_video`, `update`, `notes_of`, `set_notes`, `describe`, `carry_over` |
| `core/midi/seat.py` | Seats a render in the mix: `bleed_shares`, `targets` (level from a mix model, not from the stem), `process` (family EQ + room), `finish` (level, limiter), `even_velocities` |
| `routes/midi.py`, `static/js/poc/midi.js`, `midi-editor.js` | `/api/midi/<extraction_id>/tracks|track|notes|generate|file/<name>`; lanes as piano rolls, per-track popover, swap button, presets, piano-roll editor |
| `static/js/poc/premix.js` | Pre-mix dialog of the mixer toolbar (`/api/automix/premix/<extraction_id>`) |
| `core/retime/warp.py` | `beat_map` (recording time to a regular grid), `splice_plan` + `warp` (WSOLA, same splice points for every stem), `map_notes`, `map_times` |
| `core/retime/job.py`, `routes/retime.py` | `/api/retime/<extraction_id>`: the "(Retimed)" copy of a song (warped stems, pre-rendered `metronome_*.wav` next to the stems so the mixer does not snap the grid back on the drums, MIDI carried over through `carry_over(notes_map=...)`, timed analysis columns moved) |

MIDI tracks are named `<stem>_midi` in the mixer only: they are added to the meta
payload on every request (`routes/poc_mixer.py: _overlay_song_extras`, called by
`meta`), never to `stems_paths`, never to the cached `meta.json` and never to the mixer
cache signature. Anything iterating `stems_paths` therefore never sees them.

Multi-user rules of this feature set:
- The sidecar sits next to the stems, so it is shared by every user of the song, like
  the stems, the chords and the lyrics: an instrument change or a note edit by one user
  is what all of them get. Access goes through `_resolve_context(user_id, extraction_id)`
  like every mixer route.
- A remix, pre-mix or retimed copy is a new song owned by the user who asked (it then
  shows in the shared library like any other song).
- The mobile mixer, the offline download (`pwa-init.js`) and jam guests do not load the
  `<stem>_midi` tracks: `mobile-poc-engine.js` and `pwa-init.js` filter the names, and
  jam guests read the host's cached `meta.json`, which never contains them.

## Configuration

- **Secrets** (`.env`): `FLASK_SECRET_KEY` (required), `NGROK_URL` (optional). Never commit.
- **App settings** (`core/config.json`): Managed via Admin Panel. Key settings: `use_gpu_for_extraction`, `default_stem_model`, `lyrics_model_size`, `downloads_directory`. (`chords_use_madmom` / `chords_use_hybrid` remain as defaults in `core/config.py` but nothing reads them.)

## Desktop/Mobile Parity

Always verify new features work on BOTH `/` (desktop) and `/mobile` interfaces:
- API endpoints are called correctly from both `app.js` and `mobile-app.js`
- Field names match between frontend expectations and API responses (e.g., `download_id` vs `id`)
- When adding mobile features: reuse existing backend routes, never duplicate API endpoints. Only create mobile-specific code for UI/UX adaptations.

## WebSocket Events

Progress updates use Flask-SocketIO with per-user room isolation. Key events: `download_progress`, `download_complete`, `download_error`, `extraction_progress`, `extraction_complete`, `extraction_error`, `extraction_completed_global` (broadcast to all users).

Callback chain: `StemsExtractor.on_extraction_complete → UserSessionManager._emit_complete_with_room → Database persistence → WebSocket emission`.

## Jam Session

Real-time collaborative playback — host shares transport control, no audio streamed through server. Each client plays stems locally; server coordinates BPM, transport commands, and timing offsets.

### Session Lifecycle
Host creates session (`jam_create`) → gets 6-char code → guests join via `/jam/CODE` (no login required, auto-generated names). Host controls play/pause/seek; `jam-bridge.js` intercepts mixer transport to broadcast commands. Periodic sync heartbeats (5s) with drift correction (threshold: 0.5s). RTT measurement for latency compensation. 30-second grace period for host reconnection.

### Precount & Metronome
Host-only control: off, 2, 4, or 8 beats (long-press metronome dot). Host broadcasts `play` with `precount_beats` before starting local precount, so both sides count down simultaneously. Guests run the POC engine on the host's metronome and baked count-in (`precount.js`, served through the `/api/jam/poc/*` routes); sync uses a shared clock, time anchors and measured output-latency compensation. Guest mode (`window.JAM_GUEST_MODE`) blocks transport controls and settings popover.

### Stale Session Handling
Flask session flags (`jam_guest`, `jam_code`, `jam_guest_name`) auto-cleared on disconnect, on stale detection in `handle_connect()`, and on route entry. `jam_create` clears leftover guest flags.

### Key Files
`routes/jam.py` (HTTP routes + SocketIO events via `register_jam_socketio_events()`; `/jam/<code>` renders `mobile-index.html` — the mobile PWA is the single guest surface), `jam-bridge.js`, `jam-client.js`, `jam-tab.js`, `static/css/jam.css`. `templates/jam-guest-mobile.html` and `static/js/jam-metronome.js` are leftovers, no longer used.

## Interface languages

The interface is written in English and shown in 20 languages (the ones of the
website): English, French, Spanish, German, Portuguese (Brazil), Italian, Dutch,
Swedish, Polish, Russian, Ukrainian, Turkish, Arabic, Hindi, Chinese (simplified),
Japanese, Korean, Thai, Vietnamese, Indonesian.

- `static/js/i18n.js` is the first script of every template. It watches the page
  (MutationObserver) and replaces each English text by its entry in
  `static/i18n/<code>.json`, keyed by the English text as the page holds it: text
  nodes, `title` / `placeholder` / `aria-label`..., the messages of `alert()` and
  `confirm()`. The rest of the code knows nothing about it: **keep writing the
  interface in English**, in the templates, the scripts and the server messages.
- The language: `localStorage.stemtube_lang` (the list in Settings, any
  `<select data-lang-picker>`), else the browser's, else English. `?lang=xx` forces
  one for a page. `window.StemTubeI18n`: `lang`, `setLanguage(code)`, `t(text, ...values)`.
- Keys: a plain text; a text with run-time values written `{0}`, `{1}`... (matched as
  a pattern, so `"Error: {0}"` also translates the message it carries); a block that
  mixes text with `<strong>`, `<a>`... as ONE key with `<1>...</1>` tags. A
  translation may pick a form from a number: `{0|note|notes}`.
- Never translated: what belongs to the user (song titles, lyrics, chord symbols,
  user names): the `KEEP` selectors of `i18n.js`, or `translate="no"` on the element.
  A new place that shows user content must be covered by one of the two.
- Code must not read a text back from the page to decide something
  (`el.textContent === 'Yes'`): the page holds the translation. Use a class or a
  `data-` attribute.
- `python tools/i18n.py` lists the texts of the code that have no translation
  (`tools/i18n-ignore.txt`: those left as they are on purpose), `check` verifies the
  placeholders and tags of every dictionary, `stamp` writes a new `DICT_VERSION` in
  `i18n.js` (browsers keep a dictionary in localStorage until it changes: stamp after
  every edit of a dictionary). A screen opened with
  `localStorage.stemtube_i18n_debug = "1"` lists what it shows without a translation
  in `StemTubeI18n.missing`.
- A new text: write it in English, add its key to the 19 dictionaries (same key,
  one translation each), run `check` then `stamp`. A text without an entry simply
  stays in English.
- Not translated: the PDF charts (French), the names given to generated copies
  ("Retimed", "Pre-mix"...), the launcher window and the installers.

## Code Style

- **Python**: PEP 8, 4-space indent, 100-char soft / 120-char hard line limit, type hints on public functions, docstrings on classes/public methods. Import order: stdlib → third-party → local.
- **JavaScript**: ES6+, `const`/`let` (never `var`), `async/await`, class-based modules.
- **All comments and UI text in English only** (no French).
- **Commits**: Conventional format — `feat:`, `fix:`, `docs:`, `style:`, `refactor:`.
