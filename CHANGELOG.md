# Changelog

All notable changes to StemTube are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

**On versions:** only `v3.0.0`, `v3.0.1` and `v3.0.2` exist as git tags (plus
`v2.2.0-monolithic`, which marks the last commit before the Blueprint refactor).
The long stretch between 2026-02 and 2026-08 was never tagged, so it is grouped
here by date and theme instead of behind invented version numbers. Entries cite
the commits that carry the change.

---

## [Unreleased]

### Added — the interface in 20 languages (2026-12-21)

- The interface follows the language of the system, or the one picked in Settings >
  Language: English, French, Spanish, German, Portuguese, Italian, Dutch, Swedish,
  Polish, Russian, Ukrainian, Turkish, Arabic, Hindi, Chinese, Japanese, Korean, Thai,
  Vietnamese, Indonesian. Song titles, lyrics and chord names are left as they are.
- `static/js/i18n.js` translates the page as it is shown, from `static/i18n/<code>.json`
  (about 1,660 texts per language); `tools/i18n.py` lists the texts of the code that
  have no translation and checks the dictionaries.
- Leftover French texts of the interface are now English (the base language).

### Added
- **Count-in before the voice** (`LyricsCountdown` in `static/js/follow-scroll.js`; Lyrics tab and
  full view of the desktop mixer, lyrics tab and fullscreen lyrics of the mobile app). When the
  voice comes back after an instrumental passage (6 s or 8 beats without a word, intro included),
  a small translucent badge at the top of the lyrics counts 4 3 2 1 on the four beats before the
  first word, taken from the song's beat grid, so it follows the tempo; "1" is always at least
  half a beat long. Hidden as soon as the voice is in.
- **Live chart: the whole song on one A4 page** (`core/live_chart.py`, `core/live_chart_pdf.py`;
  `GET /api/extractions/<id>/chart.pdf` now defaults to `layout=live`, the former export is
  `layout=full`; "PDF" and "Full PDF" buttons in the Chords tab, desktop and mobile). One cell
  per bar, eight bars per row with a heavier line after the fourth, a coloured band per part
  (name, bars, ×N), white cells, large bold chords, a diagonal for two chords in a bar, never a
  second page. The detection is cleaned for the stand: one chord per bar, passing and pedal
  chords dropped, anticipations written on the next bar, repeats made to agree (B in one verse
  and Bm in the next), flats spelled from the key, a `?` on a bar that stays doubtful. Parts are
  found from the repetition of the chords (phrases of 16, 8 or 4 bars), a verse that comes back
  with one or two different bars keeps its name with those bars in yellow, a short closing loop
  is written once with "tourner N fois". PDF text in French.
- **Stem activity** (`core/stem_activity.py`): for every beat, how loud each stem is against
  its own loud passages, measured once (ffmpeg, about 4 s for 7 stems) and cached next to the
  stems (`analysis/activity.json`). It tells where the song is sung, lyrics or not, and where
  an instrument takes a solo (nobody sings, one stem 8 dB above its level under the voice);
  on a fine-stem extraction the stem names the instrument. The live chart names its parts
  with it ("Solo - guitare") and drops the faded-out last bars.
- **Chords under a solo are read without the soloist** (`_reread_solos` in
  `core/chord_refiner.py`): a second pass of the chord model on a mix without the soloing
  stems replaces the raw segments inside the solo. On Sting's *It's Probably Me* the second
  bar of the guitar solo was "Am7/B" (the guitar leaning on an A); it now reads B/Bm, and the
  changes fall on the bar lines. Songs analysed earlier need Reanalyze to get it.
- **Chord chart PDF for paper** (`GET /api/extractions/<id>/chart.pdf?detail=simple|detailed&transpose=N`,
  "PDF" button in the Chords tab on desktop and mobile): each lyric line followed by the
  bars sung during it, one cell per beat, the chord printed where it is played (bold on a
  change, the bar's chord always named in its first cell), instrumental passages as rows
  of bars with their timestamp. Built from the stored beat grid, chords and lyrics
  (`core/chord_chart.py`), drawn with reportlab (`core/chord_chart_pdf.py`, new dependency).
  The first page is a musician's summary: the song's form (A · B ×5 · C · B ×6 …) and,
  for each part, the chord loop it repeats with its count — parts found from the chords
  themselves (4-bar phrases, repeated phrase sequences), not from the MSAF sections.
- **Fine-stem extraction model `mvsep_mega_fine`** (CUDA only) — a three-stage
  pipeline in `core/msst/separate.py`: `htdemucs_6s` coarse split → **DrumSep**
  (inagoy, HDemucs, MIT) on the drums stem → **MVSep Mega 53-stem BS-Roformer**
  (ZFTurbo, MIT) heads splitting the remaining stems with Wiener masks. Produces up
  to 17 stems: lead/backing vocals, drums + kick/snare/toms/cymbals, bass,
  electric/acoustic guitar, piano, organ, synth, brass, winds, strings, other.
  Weights download on first use into `core/models/msst/` (`48cb9bf`).
- **Mixer scrub** — dragging the timeline ruler moves the playhead and plays short
  audible slices (`static/js/poc/scrub.js`, ported from the desktop edition).
- **Loop controls** — Shift+drag on the ruler or a waveform, draggable bounds,
  numeric fields accepting a timecode (`1:23.45`) or a bar (`b17`), and a clear
  button; plus a shared **snap-to-beat** toggle used by loops and markers
  (`static/js/poc/snap.js`).
- **Explicit re-extraction** — re-run a song with another model (or the same one);
  the previous stems and their stale ZIP are removed.
- **`POST /api/extractions/<id>/analyze-structure`** — runs MSAF on one song and
  stores its sections; `utils/analysis/reanalyze_all_structure.py [--force] [--limit N]`
  was rewritten to backfill `structure_data` for the whole library (~30 s per song).
- **Simple / Detailed chord names** — a toggle in the desktop Chords tab header and a button
  on mobile (`#mobileChordDetailBtn`) switch between triads (`Em`) and detailed names (`Em7`,
  `A7`); the chord changes are the same either way. Stored per browser (`localStorage` key
  `stemtube_chord_detail`, default simple); the live prompter / stage window follows.
- **Reanalyze button in the desktop Chords tab** (`#regenerateChordsBtn`) — the POC mixer had
  lost it; mobile already had one.
- **Fresh chords and key in the mixer metadata**: `GET /poc-mixer/meta/<id>` overlays `chords`,
  `key`, `key_tonic`, `key_mode` and `key_confidence` from the database on every request (the
  cached `meta.json` stays valid for the audio artifacts only), so a regeneration shows up
  without rebuilding the mixer cache.
- **Chords are re-decoded after a beat regeneration**: `POST /api/extractions/<id>/beats/regenerate`
  re-runs the chord decoding on the new grid and returns the result as `chords`.
- **`POST /api/recordings/convert`** — converts a take the browser cannot decode
  (mostly iOS; WebM/Opus, MP4/AAC, Ogg) to 16-bit PCM WAV with ffmpeg, the fallback
  `recording-utils.js` already called. Errors: 400, 413 (64 MB upload / 512 MB WAV),
  415, 422, 504.
- **Auto remix** (`core/automix/`, wand button next to "Open Mixer" on the desktop UI;
  ported from the desktop edition). Turns the stems of a song — typically a rehearsal
  recorded on a phone — into a new library entry with cleaned, balanced stems in a chosen
  mixing style (pop, rock, metal, soul/funk, jazz, acoustic/folk, reggae, blues). The
  source song is left untouched; the copy inherits its tempo, key, beat grid, chords and
  lyrics, and its stems add up to the finished mix at unity gain, so the mixer opens on
  the style and every fader, the tempo and the pitch still work on top.
  Chain: empty stems dropped, bleed pushed down where another stem owns the sound,
  misfiled sparse harmonic passages given back to the main instrument, corrective EQ
  toward a neutral instrument spectrum (`neutral_reference.json`, medians measured on
  studio recordings), style tone and balance, compression or drum attack lift, stereo
  image, reverb, then a master stage (tonal balance, glue, -14 LUFS, limiter) applied to
  every stem. numpy/scipy only. Optional: the lead vocal can be dried of its room with
  anvuew's `dereverb_room` BS-Roformer model (GPL-3.0, ~118 MB, downloaded on first use
  into `core/models/dereverb/`, never shipped).
  The copy is a song of its own (`video_id` `autoremix_...`) added to the library of the
  user who asked for it, and of that user only. `POST /api/automix`,
  `GET /api/automix/styles`, `GET /api/automix/status/<download_id>`, Socket.IO
  `automix_progress` / `automix_complete` / `automix_error` in the user's room.
- **MIDI companion tracks** (`core/midi/`, desktop mixer). After the chords, the
  extraction transcribes every stem to notes and renders a companion track with an
  instrument: it shows in the mixer right under its stem as "<stem> MIDI", muted by default.
  - Transcription: Spotify's Basic Pitch model (Apache-2.0) through onnxruntime, ported in
    `core/midi/basic_pitch.py` with its 230 KB model file — no TensorFlow. Drum pieces are
    read from their attacks (kick, snare, three tom sizes, closed/open hat, crash); a
    whole kit is split by frequency band.
  - Two modes on the stems that play chords or arpeggios: **Normal** (every note) and
    **Simplified** (one block chord per chord change and per bar, from the chords already
    detected for the song, only where the instrument plays).
  - Sound chosen per track from the ♪ button: sampled General MIDI instruments and drum
    kits (TinySoundFont + GeneralUser GS, ~31 MB, downloaded on first use into
    `core/models/soundfonts/`; the `tinysoundfont` package is installed by the app itself
    with `pip --no-deps` the first time MIDI tracks are built, because it declares
    PyAudio, which has no Linux wheel) and six built-in synth engines compiled with numba —
    virtual analog (band-limited oscillators, resonant ladder filter), FM, wavetable,
    plucked string physical model (with an amp stage for the overdriven guitar),
    tonewheel organ, and an analog drum machine (808/909 voices). Changing a setting
    renders that one track again and reloads only its audio.
  - `.mid` files per stem and for the whole song (toolbar ♪ button), carrying the song
    tempo. The same button creates the tracks of a song extracted earlier.
  - The tracks live in a sidecar folder (`<stems>/midi/`), not in the database, and are
    added to `GET /poc-mixer/meta/<id>` on every request (`stems["<stem>_midi"]`, `midi`).
    Like the stems, the chords and the lyrics they belong to the song: every user who has
    the song gets the same tracks, and an instrument change or a note edit is seen by all
    of them. They take part in the mix-down export and follow their stem into an auto
    remix copy (same notes, mode and sound, levelled on the remixed stem).
  - `enable_midi_tracks` in the config switches the extraction step off.
  - **Seated in the mix** (`core/midi/seat.py`). A track is not levelled on the stem it
    doubles, which is wrong whenever that stem is not clean (on a rehearsal the toms stem
    read louder than the snare). Kit pieces follow the standard kit balance of the auto
    remix, anchored on the recorded drums as a whole; a pitched track takes the level of
    its stem minus the share of that stem that is bleed. Each render then gets a
    corrective EQ toward the neutral spectrum of its instrument family, the tone of the
    style when the song is a remix, a room, and a limiter; velocities are evened out on
    the notes.
  - **Notes shown and editable.** The lane of a MIDI track is a piano roll. A docked
    editor (`static/js/poc/midi-editor.js`, double-click the lane or the track's menu)
    moves, stretches, draws, deletes and quantizes notes on the song's own beat grid,
    with velocity and undo; an edit is rendered about a second after the last change and
    only that track is reloaded.
  - **Presets and swap.** The toolbar menu sets which tracks play as audio and which as
    MIDI (audio only, MIDI + vocals, MIDI drums + audio, vocals + MIDI on the stems that
    are mostly bleed, audio doubled by MIDI); the swap button of a track plays its MIDI
    instead of its audio.
  - **A MIDI track goes by the name of its instrument** once its sound was chosen (mixer
    row, popover, editor), instead of the name of the stem it doubles.
  - Routes: `/api/midi/<extraction_id>/tracks`, `/track`, `/notes`, `/notes/<stem>`,
    `/generate`, `/file/<name>` (`routes/midi.py`).
  - Mobile: the mobile mixer, the offline download and jam guests ignore the MIDI tracks
    (`mobile-poc-engine.js` and `pwa-init.js` skip the `<stem>_midi` names).
- **Pre-mix from the mixer** (toolbar button, `static/js/poc/premix.js`,
  `POST /api/automix/premix/<extraction_id>`). Redoes the mix of the tracks that
  currently play (mute, solo, a MIDI track standing in for its audio stem) in a chosen
  style, as a new song with independent stems: same cleaning, shaping, balance and
  placement as the auto remix, without the master stage (one plain gain to -18 LUFS for
  every stem). A MIDI track standing in for its silent stem with its default sound takes
  the name of that stem; one whose sound was chosen, or that plays next to its audio
  stem, stays a separate stem named after its instrument (`string_ensemble`), mixed as
  the stem it plays the part of and given its own MIDI track (`role` in the sidecar).
- **Quantize the song** (`core/retime/`, MIDI menu of the mixer,
  `POST /api/retime/<extraction_id>`). Creates a "(Retimed)" copy on a regular beat grid
  at the average tempo of the song: every audio stem is time-warped along the same map
  (WSOLA with shared splice points, so the stems stay aligned and the voice follows), the
  MIDI notes are moved with it and pulled onto the chosen grid, and beats, chords, lyrics
  and structure are moved too. "Every beat" puts each beat of the drummer on the grid,
  "tempo only" keeps the feel inside the bar. Measured on a rehearsal: kick hits from
  64 ms to 10 ms median distance to the grid. A source that has no MIDI tracks yet gets
  them first; MIDI tracks created later on a retimed copy are pulled onto its grid as well.
- **One heavy job at a time** (`core/automix/gate.py`): auto remix, pre-mix, quantize and
  the (re)creation of MIDI tracks from the mixer are queued server-wide, whoever asked;
  a waiting job reports "Waiting for another job to finish". Job states are kept per user.

### Changed
- **Mobile library rows**: one look for every action (Play, Mix, Offline, Files,
  Re-extract, Remove: same square icon buttons with a label, the action row under the
  thumbnail), the duplicated "Ready" label removed, and a **Re-extract** button on every
  extracted song to run another model (the extraction dialog says which stems are
  there and that they will be replaced). It used to appear only right after an
  extraction finished in the same session.
- **Manual scrolling in the lyrics and chord views during playback** (desktop Lyrics
  tab, both Stage Views, mobile Lyrics tab, mobile Grid View and fullscreen lyrics):
  scrolling by hand now pauses the auto-follow instead of being snapped back within a
  second, and a "Now" button appears bottom-right to return to the current position
  (`static/js/follow-scroll.js`, shared by the desktop mixer and the mobile app).
- **Lyrics under the chords are now a timeline of their own** (desktop Chords tab,
  Stage View chord grid, mobile chord timeline): one lane per chord row where each word
  sits where it is sung, on the same clock as the beat cells, instead of being dumped
  into the bar it starts in. Overlapping words move to a second row or slide right;
  the sung word is highlighted; the lane is not cut by beats or bars. The Stage View
  grid is now systems of 4 bars with the lane underneath; the mobile Grid View gets a
  lane under each bar. Words are positioned from the on-screen cells, so cell width
  (80 px on phones, 100 px on desktop) and bar borders cannot drift them.
- **Chords above the lyrics (songbook)** in the Lyrics tab and its Stage View: every
  chord change is placed over the syllable where it happens; changes played in a long
  gap between two lines (intro, solo, outro) appear as a dimmed chord-only row. The
  songbook already existed but never showed anything: it read the chords from a global
  that is filled after the lyrics render and used a ±0.5 s window that missed most
  changes. The lyrics box also fills the tab instead of a 300 px window.
- **Chord detection moved after stem extraction, onto the harmonic stems.** Nothing is detected
  at download any more (chords are only shown in the mixer, which needs the stems anyway);
  the download phase keeps BPM, a provisional key, Skip Intro, structure and the LRCLIB lyrics
  preview. The new `core/chord_refiner.py` runs after the madmom beat grid ("Detecting
  chords..."), on `/chords/regenerate` and in `utils/analysis/reanalyze_all_chords.py`:
  BTC on a mix of every stem but vocals and drums (full mix when none is on disk), boundaries
  snapped to the beat grid (half-tempo gaps subdivided internally, stored grid untouched), a
  Viterbi pass over beats on triads (a change is cheapest on a downbeat, and follows the bar
  position where changes pile up when the downbeat tracker is out of phase), major/minor doubts
  settled with the key, one-beat chords absorbed. On the 18 songs with stems on disk the chord
  count roughly halves (It's Probably Me 166 → 86, Virtual Insanity 262 → 121, Lose Yourself to
  Dance 111 → 53) with zero sub-beat chords; ~5-10 s per song on CPU.
- **Both chord names are stored**: `chords_data` is now
  `[{"timestamp": 19.705, "chord": "Em7", "simple": "Em"}, ...]` — the detailed name when it
  covers at least half of the segment, plus its triad; timestamps sit on beats and "N" passages
  are omitted. `/chords/regenerate` also returns `detected_key`, `key_confidence` and `source`
  (`stems` | `mix`). Songs extracted earlier keep their old chords until **Reanalyze** or
  `python utils/analysis/reanalyze_all_chords.py [--limit N] [--video-id ID]` (rewritten:
  extracted songs only, skips songs whose stems are not on disk).
- **The key comes from the chords**: after extraction `detected_key` is the best of the 24 keys
  scored on time spent on the key's chords, tonic time, dominant resolutions, first/last chord
  and the Krumhansl-Kessler correlation of the harmonic chroma; `analysis_confidence` is the
  margin over the runner-up. The download-time key is only provisional.
- **Lyrics come from LRCLIB aligned on Whisper**, replacing Musixmatch, whose unofficial
  desktop API stopped serving anonymous clients around April 2026 (all-zero user token,
  unrelated canned search results). `core/lrclib_client.py` looks the song up on
  [LRCLIB](https://lrclib.net) (free, no account; artist and track must both match,
  line-synced records preferred, closest duration wins); faster-whisper transcribes the
  vocals stem and `align_lines_with_whisper()` in `core/lyrics_merger.py` puts the LRCLIB
  words on the Whisper word timings (source `lrclib+whisper`, with `alignment_stats`).
  Below 30 % matched words the lyrics are rejected: a line-synced record falls back to its
  own line timing, plain text to Whisper alone; songs missing from LRCLIB use Whisper alone.
  Measured: 81.9 % words matched on a plain-text record, 70.7 % and 50.6 % on synced ones.
- **One lyrics pipeline**: `detect_lyrics_unified()` runs after extraction and on
  Regenerate; the post-extraction step now runs it on the vocals stem instead of Whisper
  alone. The download phase only looks LRCLIB up and stores a line-timed preview when the
  record is line-synced. `lyrics_progress` reports metadata, search, Whisper and alignment steps.
- **YouTube metadata is stored**: `core/media_metadata.py` keeps artist, track, language,
  uploader, tags and duration from yt-dlp in the new `media_metadata` column (fetched
  lazily for songs downloaded earlier) and resolves the artist/track used for the lookup.
- The Regenerate dialog (desktop and mobile) searches LRCLIB (`POST /api/lyrics/search`),
  marks results **L** (line-synced) or **T** (text only), and offers "LRCLIB timing" or
  "LRCLIB + Whisper sync"; `/lyrics/regenerate` takes `lrclib_id` and `sync_with_whisper`.
- Mixer artifacts (metronome, waveform peaks, `meta.json`) are now built at the end
  of an extraction, so the first mixer open is a cache hit instead of a ~1 min wait.
- The mixer shows its tracks and server-side waveforms immediately and decodes each
  stem as its own download finishes, with per-stem progress.
- Metronome tracks are served as MP3 (82 MB → 11 MB per song) and `meta.json` is
  gzipped (1.3 MB → 0.27 MB). Audio responses revalidate instead of hard-caching.
- Mobile no longer downloads the full mix just to draw one waveform.
- The horizontal scroll mode defaults to **Center**, and only a choice made with the
  toolbar button is remembered.
- The metronome track starts muted.

### Fixed
- **Lyrics (and chord grids) stopped following the song** after a manual scroll, after a visit
  to another tab, or when going from the full view back to the normal one (`FollowScroll`,
  `static/js/follow-scroll.js`, desktop and mobile; reported on iOS). The helper paused the
  follow on ANY scroll event it had not caused, and the browser scrolls a container by itself
  when it is shown again, resized or refilled: the follow then stayed off until the "Now"
  button was pressed, with nobody having touched anything. A pause now needs a gesture (wheel,
  touch, scrollbar, key; the momentum after a flick counts), the follow comes back by itself
  5 s after the last gesture (not while a finger rests on the screen) and at once when the view
  is shown again. "Now" still resumes immediately. Also fixed: `resume()` and the views'
  "scroll there now" code called each other until the stack ran out on every immediate scroll.
- **Chords named from the bass** (`core/chord_refiner.py`: `bass_track`, `name_over_bass`).
  The chord model hears the notes but not which one is at the bottom: on Portishead's
  *Glory Box* (D#m held over a bass walking down D#, C#, C, B) it answered D#m, **F#**,
  D#m6, B, with changes one beat late. The bass stem is now read (YIN, one note per beat,
  kept when held for about a bar) and each chord named from the note under it: `D#m/C#`
  when only the bass moves, `Cm7b5` for a D#m6 on C, `Am7` for a C on A, `G/B` for a chord
  that sits on its third from end to end. A bar-long bass note also puts a change the
  model placed a beat beside it back on the bar line, never the other way round. Walking
  lines and root-fifth patterns are ignored. Both `chord` and `simple` carry the slash
  bass; transposition moves it too (`transposeChord` in `chord-display.js`,
  `mobile-app.js`, `karaoke-display.js`; `transpose_chord` in `core/chord_chart.py`).
  Measured on the 50 extracted songs of the server: Glory Box goes from 86 % to 98 % of
  its changes on the downbeat, the other songs change on 4 % of their duration (mostly
  inversions such as `D/F#`). Songs analysed earlier need Reanalyze (or
  `utils/analysis/reanalyze_all_chords.py`) to get it.
- **Slowed-down playback no longer degrades** (`static/js/poc/audio.js`, desktop mixer,
  mobile mixer and jam guests). Slowing down used to leave the source at normal speed and
  ask SoundTouch to stretch: a node that receives and emits 128 frames per render quantum
  cannot do that, so the surplus piled up in its output buffer for as long as playback
  lasted (5 s of audio per stem after 20 s at 80 %). Each quantum moved that whole backlog
  (clicks and noise once the render deadline was missed, sooner with more stems), any
  tempo change dropped it (the sound jumped ahead of the playhead, chords and lyrics:
  2.3 s after 12 s at 80 %) and the end of the song was silent (the last 20 % at 80 %).
  The source is now read at the tempo ratio in both directions and SoundTouch only
  restores the pitch, which is what acceleration always did; SoundTouch's own tempo stays
  at 1.0. Measured in Chromium at 80 % and 50 %: the position heard follows the position
  shown to the end of the song and through tempo changes.
- **Clicks and flutter on iOS and in Safari** (`static/wasm/soundtouch-worklet.js`,
  `_stCushionQuanta()` in `static/js/poc/audio.js`; ported from the desktop edition's macOS
  work). WebKit renders with a hard 128-frame deadline, and every stem's SoundTouch node
  computed its sequence in the same render quantum. On WebKit the nodes now take turns, one
  per quantum, behind a 16-quanta output cushion (43 ms at 48 kHz, identical for every stem
  and the metronome); other browsers run the original code path, sample for sample
  (`tests/soundtouch_worklet_test.js` proves the equivalence, run it with Node after any
  change to the worklet). Jam anchors add that cushion to the device's output latency
  (`hostOutputLatency()` in `jam-bridge.js`, `outputLatency()` in `mobile-poc-engine.js`).
- **Jam clock-slaving trim** goes into the source's playback rate only. It was also written
  into SoundTouch's tempo, which made a guest's sound fall behind its reported position
  (trim below 1) or drop samples (trim above 1).
- **Chords light up on their beat** (timeline, carousel and grid view; desktop
  `static/js/mixer/chord-display.js`, mobile `static/js/mobile-app.js`). The cells' clock
  was the song time minus `beat_offset` seconds, looked up in a beat list that is already in
  absolute song time: every chord slid by a fraction of a beat, and the rounding to a cell
  then showed it up to 0.7 beat early or late depending on the song (0.57 beat early on
  one, measured). Mobile used a fixed-tempo grid, which also drifted along the song. Now cell
  `i + pad` is the i-th real beat, and the first downbeat is put on a bar line by padding
  whole cells (`_loadGridBeats`, `_realToGridTime`, `_gridToRealTime`). Over the 56 songs of
  the production server, chord changes shown within 0.05 beat of their stored time went from
  628 to 4,832 of about 6,000; the rest belong to songs whose chords predate the beat-aligned
  analysis (Reanalyze fixes those). A tap on a cell now seeks to that beat's real time.
- **Chords, lyrics and the beat pulse follow what is heard** (`AudioEngine.heardPos()` in
  `static/js/poc/audio.js`, used by `poc/main.js`, `mixer/stage-window.js` and the mobile
  animation loop). `pos()` is what the sources are reading; that sound comes out of the
  SoundTouch node about 4,850 samples later (0.10 s at 48 kHz, measured: 102 ms on real
  drums in Chromium against 101 ms computed), then through the WebKit cushion and the
  device's output latency. Every display ran that much ahead of the music, 0.13 s on a
  desktop (a quarter of a beat at 103 BPM), more on a phone. Transport, loop, recording and
  jam keep `pos()`; the waveform playhead is unchanged.
- **Bars start where the chords change** (`_barPhaseFromChords`, desktop and mobile). When
  the detected downbeat is one to three beats off, every change sat mid-bar: the bars are
  now drawn from the beat that clearly carries most of the changes (half as many again as
  the detected downbeat, plus five). On the production library, changes sitting on a bar
  line went from 30 % to 58 % (73 % on "It's Probably Me", which had them on beat 3). The
  stored downbeats are untouched: the metronome accent and the PDF chart still use them.
- **Chord carousel: the next chord shows from the first beat of the current one**
  (`static/js/mixer/chord-display.js`, mobile `static/js/mobile-app.js`). The side cards
  were picked by beat (previous beat, two beats ahead), so they repeated the current chord
  until two beats before a change; they now show the nearest different chord on each side.
  Also fixed: the cards drawn on load, on a Simple/Detailed switch and after a key change
  (the third chord of the song was shown as "next"; on mobile a beat index was read as a
  chord index).
- **Every request could end in a 500 after days of uptime.** The logging
  context swapped the process-wide log record factory on enter and put the
  previous one back on exit; two requests overlapping in two threads restored
  each other's wrapper, one more layer stayed installed each time, and after
  about a thousand layers every log call raised `RecursionError`. The context
  now lives in a context variable read by a single factory installed once.
  (Seen in production on a sister application sharing this module; delivered
  by the updater on 2026-11-23 where one exists.)
- **Faint but real stems were dropped from the mixer.** The silent-stem test compared
  each stem with a fixed -40 dB level: on a dull recording the cymbals stem, which held
  nearly all the treble at -46 dBFS, was judged empty. Stems left out by that test now
  get a second opinion relative to the song (`_rescue_quiet_stems` in
  `core/stems_extractor.py`): they come back when their level is within 30 dB of the
  song, or when they carry at least a quarter of one octave band.
- **Mix-down export left out the fine stems.** `core/poc/export_mix.py` only mixed the
  six classic stem names, so kick, snare, organ... of a 17-stem song were silently
  missing from exports. Every stem of the song is mixed now.
- **The audio context is started by the first click or key press** in the mixer
  (`AudioEngine._wake()`), not only by Play; loading never waits for it.
- **"F major" on almost every song**: the download-time key chroma was built from the tempo STFT
  (2048-point window at 44.1 kHz = 21.5 Hz bins, all multiples of a low F and wider than a
  semitone below 370 Hz) and the key was "loudest pitch class + compare triads". It now uses a
  16384-point STFT restricted to 65–2100 Hz and Krumhansl-Kessler correlation. Still
  approximate (often a fifth or a relative off) — it is replaced by the chord-based key after
  extraction.
- **Volume and pan sliders clipped at low vertical zoom** (desktop mixer): the control block
  follows the lane height (80 px × zoom, down to 40 px) but needs ~62 px stacked. Rows under
  68 px now use a one-line compact layout (`Mixer.syncRowHeights`, `.lctrl.compact`).
- **Control blocks drifting away from their lanes after restoring a saved vertical zoom**: the
  zoom was restored after the rows were built, leaving the left blocks at the default height;
  row heights are now re-synced after the restore.
- **Playback died until the page was reloaded**: every stem's gain and pan nodes
  stayed connected to the master bus on stop, so each seek leaked a full chain and
  the browser's audio thread eventually gave up.
- **Silence when moving the playhead with a loop armed**: a source started past
  `loopEnd` never wraps, so every stem ran to the end of its buffer while the
  playhead kept looping.
- **Tempo leaking between songs**: a session state saved before `TempoPitch.load()`
  stretched other songs to 120 BPM on the next open.
- Lyrics regeneration reads `stems_paths['vocals']` instead of a hard-coded path.
- A failed or cancelled re-extraction no longer relabels the existing stems with the
  new model name.
- **Structure analysis works again**: msaf 0.1.80 failed to import on modern SciPy
  (`scipy.inf`, `scipy.signal.gaussian`), so `structure_data` was NULL for every song.
  `core/msaf_structure_detector.py` restores both names before importing msaf, logs
  the real import error instead of "not installed", gives each run its own temporary
  feature cache (no more `.features_msaf_tmp.json` in the working directory) and drops
  zero-length sections. Sections are similarity clusters labelled A, B, C… in order of
  first appearance — MSAF does not name verses or choruses.
- **Structure data reaches the mixer**: `routes/pages.py` now passes `structure_data`
  in `EXTRACTION_INFO`, so the desktop mixer's structure bar shows the sections.
  `static/js/poc/main.js` handed the stored JSON text straight to `loadStructure()`, which
  cleared the bar and threw; both loaders now go through `StructureDisplay.parseSections()`,
  and sections are colored by their MSAF cluster label (the chord-based grouping never parsed
  the chords and gave every section its own color).
- **Mixer opened right after an extraction lost its analysis**: for an extraction still held
  in memory, `/mixer` read BPM, key, chords, beat grid, Skip Intro and structure from the
  in-memory item, which has none of them. The page now always takes them from the database
  record (matched by `video_id`).
- **Regenerating chords or beats no longer resets Skip Intro or the beat offset**:
  `update_download_analysis()` defaulted `beat_offset` and `music_start_time` to 0.0,
  which `COALESCE` could not protect. `/chords/regenerate` no longer writes the beat
  grid (BTC detects none) and returns the stored grid, so the metronome stays aligned;
  `/beats/regenerate` stores the new grid and keeps Skip Intro.
  The chord reanalysis script in `utils/analysis/` stores chords (and key) only, for the same reason.
- **Offline playback on mobile works**: songs are saved with the URLs the POC mixer
  actually requests (`/poc-mixer/meta` and every `/poc-mixer/audio` stem, metronome and
  count-in file from the meta, then a completion manifest); `static/sw.js` (v2.40) serves
  them network-first with the saved copy as fallback, answers `prepare`/`progress` offline,
  precaches the current mobile shell (socket.io included) one file at a time, and serves
  static files network-first so unversioned ES-module and CSS `@import` files no longer stay
  stale after a deploy. Old stem caches are removed; songs must be saved again. Removing
  `download_1` no longer also removes `download_12`.
- De-bleed leftovers (recording UI dropdown, CSS, socket call) are gone.
- **One application version**: `APP_VERSION` in `core/config.py` is `3.0.2` and is
  injected into every template (`app_version`); the mobile page shows it instead of a
  hard-coded "1.3.0 PWA".
- **French songs transcribed (or regenerated) in English**: Whisper guessed the language
  from the first 30 s, often an instrumental intro. The language is now detected on voiced
  parts only (VAD, three 30 s windows); a detection at ≥ 0.7 probability wins, otherwise
  the language YouTube declares for the audio. Taxi Girl "Paris": `nn` 0.77 before,
  `fr` 0.99 now.
- Whisper credit hallucinations over instrumentals ("Sous-titrage Société Radio-Canada",
  Amara.org, "thanks for watching"…) are dropped from the transcription.

- **Shared YouTube cookie jar** (`core/cookie_broker.py`, ported from DeezpotHiFi):
  every yt-dlp session (download, search, formats, lyrics metadata) uses one in-memory
  jar instead of `cookiefile`, which made each session rewrite the whole file on close
  and lose the rolling cookies of concurrent sessions. Atomic throttled writes (mode 600),
  reload when an upload replaces the file, keep-alive every 3 min while idle, and one
  retry after a bot check ("Sign in to confirm you're not a bot", HTTP 429).
- **Bookmarklet merges instead of replacing**: `document.cookie` has no HttpOnly cookies
  (Google's session cookies), so replacing the file logged the account out; the token
  check uses a constant-time comparison.
- **Cookie file upload keeps only youtube.com / google.com cookies** (a whole-browser
  export stored every other site's session on the server); the admin status counts
  `#HttpOnly_` lines (they were skipped as comments, hiding the auth cookies), shows the
  shared jar and keep-alive state, and warns when other sites' cookies are stored.

### Removed
- `core/chord_detector.py` (the librosa template detector and the `analyze_audio_file()` wrapper
  around BTC — no importers left), `utils/analysis/reanalyze_with_madmom.py` and
  `utils/analysis/reanalyze_neil_young.py` (both stored raw full-mix chords).
- Musixmatch: `core/musixmatch_client.py`, `core/syncedlyrics_client.py`, the
  `syncedlyrics` dependency and `POST /api/musixmatch/search` (the Regenerate body no
  longer accepts `musixmatch_track_id` or `skip_onset_sync`).
- Dead code `core/lyrics_aligner.py` and `core/vocal_onset_detector.py`, and the old
  Musixmatch `merge_lyrics()` in `core/lyrics_merger.py`.

---

## [3.0.2] - 2026-08-16

### Fixed
- Stems ZIP returned 404 for anything not extracted in the current run (`cce0f0e`).
- `create-zip` accepts `download_<id>`, not just a bare integer (`71ce67b`), and
  resolves by global id as well as `user_downloads` id (`c278daf`).
- Stacked ZIP-button click handlers caused duplicate toasts and downloads (`2c635b2`).

## [3.0.1] - 2026-08-16

### Fixed
- A fresh clone now actually installs and runs, and the setup summary reports
  honestly what works (`a7c1374`).

## [3.0.0] - 2026-08-16

### Added
- **Sample-accurate jam sync** — shared clock, time anchors and latency
  compensation (`75ecdb4`), clock slaving for long-run drift, host session surviving
  a socket reconnect (`c66a8fb`).
- Guests follow the host's tempo and key exactly (`211cca4`); guest link and QR use
  the LAN IP when the host runs on localhost (`d5ed13c`).
- `STEMTUBE_SSL=1` self-signed HTTPS for LAN device testing (`977349b`);
  `STEMTUBE_PORT` / `STEMTUBE_HOST` overrides (`2c6f212`).

### Changed
- **The mobile PWA is the single jam guest surface** — the dedicated guest page was
  dropped (`31904bc`), and the PWA now runs the POC engine (`471670a`, `ba6f21e`).
- HTML documents are served `no-store` so deployments reach users (`353a301`).

### Fixed
- iOS: jam guests could not load stems (`cef5c2e`); measured output latency, resume
  handling and faster anchors (`688b709`).
- A guest page can never reclaim the host role (`8231a37`).
- madmom on modern numpy/scipy: pinned `librosa` (`955543f`) and `scipy==1.17.1`
  (`58b02d7`), patched the ragged-array crash (`7eae9bf`), restored numpy aliases
  (`175e498`).

## 2026-08-14 → 2026-08-15 — POC engine takes over the desktop mixer

### Changed
- **Breaking: the desktop mixer front-end was replaced by the POC front**
  (`7a191b8`), on top of a multi-user rewrite of the POC mixer blueprint
  (`0c16339`). Documentation describing the pre-POC mixer internals is obsolete.
- The jam bridge was rewritten against the POC engine (`f64e468`).
- The metronome, beat and precount engine was imported from the POC (`b86c04d`).

### Added
- **Stage View** — the focus dialogs detach into a real, synchronised browser window
  (`5969b12`, `678dff1`, `4a9e202`, `8a91d62`, `6459592`, `e7a99e0`), with chord
  highlight, karaoke wipe and auto-scroll following playback (`d1ae883`).
- Stage-size Chords Grid View and Lyrics Focus popups (`381d684`), size slider
  scaling characters (`ef9ad85`), English UI throughout (`c2b960e`).
- Metronome: manual offset, Tap-to-Sync and nudge controls (`b3bfff8`), persisted
  across reloads (`2c17d2c`), per-user grid-alignment offset (`0ab2aef`).
- Beat grid detected once per song and preserved forever (`d26f973`).
- Export: metronome bake, async MP3 encode and progress yield (`8a3e6fe`).
- Enriched madmom chord detector backported from the Friend edition (`91ae1cc`),
  synthetic-grid time mapping and per-word lyrics (`f66b93a`).

### Removed
- The full-screen **Stage Prompter** was reverted the day it landed (`90a96ac` then
  `df0c1a5`); its purpose is served by Stage View instead.

## 2026-05-30 → 2026-06-07 — Deployment hardening

### Added
- Configurable WSGI server, werkzeug or gunicorn (`5455881`).
- Failed login attempts logged for fail2ban brute-force protection (`5fcef5c`).

### Changed
- **Deno is again the primary JS runtime** for yt-dlp's YouTube challenge
  (`a6c163a`), reversing the February switch to Node.js (`27d08b9`).

## 2026-03-12 → 2026-04-26 — Public website

### Added
- Landing page for GitHub Pages with i18n, hero image and contribute section
  (`7fa94c2`, `7cd8096`, `8c01782`), expanded to **20 languages** (`7923310`),
  mobile language dropdown fixes (`1fd9936`, `d0400e0`), screenshots blocks
  (`a1b493c`, `45508db`), and `publish.sh` to sync `website/` to `gh-pages`
  (`0f59114`).

### Changed
- Hero copy reworked around learning and exploration (`0ec10f8`); the "6 AI Models"
  stat became "0 Cloud Dependency" (`84cd00f`).
- **MSAF was removed from the advertised tech stack** (`ee3fabe`).

## 2026-03-07 → 2026-03-19 — Recording overhaul

### Added
- Per-track FX presets with live monitoring (`814a2da`); digital loopback fallback
  for latency calibration with headphones (`c727c1b`); recordings auto-save
  (`1c656e7`); recording controls moved to the transport bar (`7955833`).
- Mobile recording engine integrated (`1de7f80`) and synced with the playback
  transport (`5cae2b3`); Skip Intro on every mobile view (`4ee7c3c`).
- Custom neumorphic theme with spectrum colour picker (`2ef067f`).
- Inline media player in the library views (`f759031`).

### Removed
- **De-bleed removed entirely**, desktop and mobile (`8bc0983`, cleanup `82920e6`) —
  after having been moved server-side to Demucs two weeks earlier (`78d0bc4`).
- **The metronome mixer track was removed**; latency is auto-calibrated on record
  (`26c432f`).
- The manual Save button for recordings (`1c656e7`) and the yt-dlp `player_client`
  override (`dbfc724`).

### Fixed
- iOS: AudioContext kept alive across track changes (`de8eb47`), Skip Intro seeks
  without a pause/play cycle (`9344497`), SoundTouch node always created so
  tempo/pitch works without pause/play (`fdb3191`).
- Admin cleanup deletes every entry for a `video_id` (`44f5429`).

## 2026-02-16 → 2026-02-24 — Blueprint refactor, jam, recording, themes

### Added
- **Jam Session** — precount sync, metronome, guest permissions, stale session
  handling (`ea02aad`), later Skip Intro detection and bulk admin actions
  (`bfdcf39`).
- **Multi-track recording** with latency calibration (`185f81a`).
- Glassmorphism and Cyberpunk Neon themes (`ec26c35`) with popup and chord overrides
  (`686c509`, `a1c8b43`, `7c9c1b3`).
- Metronome mixer track and extraction/export fixes (`a957c13`), smoother extraction
  progress (`be7b7a4`).

### Changed
- **The monolithic `app.py` was decomposed into Flask Blueprints** (`9f913b8`), and
  the large frontend and database files were split into modules (`8fc094d`). The tag
  `v2.2.0-monolithic` (`27d08b9`) marks the last monolithic state.
- JS runtime switched from Deno to Node.js (`27d08b9`) — reversed in June.

### Fixed
- Blueprint `url_for` endpoints, idempotent setup, metronome default off (`86e79c9`).
- A long series of mobile waveform fixes: overflow, sizing, theme colours and the
  artifact at the end of a track (`7d2b2b1`, `1c17dbe`, `e4c562d`, `c5c0b19`,
  `fe48bfc`, `b7fdb8b`, `5c42d64`, `c266260`, `86e273b`, `d5afda0`).

## 2026-02-01 → 2026-02-02 — Lyrics

### Added
- **Unified lyrics system**: Musixmatch, vocal onset alignment and Whisper fallback,
  plus cookies upload (`7c7da93`); Musixmatch track selection dialog (`bfd3216`).

### Changed
- Default Whisper model is `medium`, and admin settings are respected (`8787b11`).

---

## Earlier history

The entries below predate the public repository (first commit `6ffddb8`,
2026-01-25) and are kept as they were written.

## [2.2.0] - 2026-01-25

### Added
- **Deno JavaScript runtime** - Integration for YouTube challenge solving (replaces aiotube dependency)
- **yt-dlp automatic updates** - Nightly update check at startup ensures latest YouTube compatibility
- **Cookie.txt browser export** - Admin system for YouTube authentication via browser cookies
- **LRCLIB synchronized lyrics** - Primary lyrics source with faster-whisper fallback for alignment
- **PWA support** - Installable mobile app with offline mode and audio caching
- **Mobile Settings tab** - Cache management and offline audio controls
- **Mobile admin menu** - Full admin access on mobile devices
- **YouTube search toggle** - Admin interface toggle for YouTube search functionality
- **Desktop Settings/Admin separation** - Cleaner UI with distinct settings and admin panels

### Changed
- **Admin panel reorganization** - Now organized into 4 tabs: Users, Logs, Settings, Cleanup
- **YouTube download backend** - Replaced aiotube dependency with pure yt-dlp + Deno runtime

---

## [2.1.2] - 2026-01-13

### Fixed
- **Admin cleanup session sync** - Downloads deleted via admin cleanup now immediately disappear from all active user sessions without requiring logout/login
- **Bulk delete session sync** - Bulk delete operations now also clear downloads from active user sessions
- **Mixer stems loading after extraction** - Fixed race condition where stems wouldn't load on first click after extraction completion
  - Database persistence now happens BEFORE socket events are emitted
  - Mixer route now properly parses `stems_paths` JSON from database into `output_paths`

### Added
- `remove_download_by_video_id()` method to DownloadManager for clearing specific downloads from session
- `clear_download_from_all_sessions()` method to UserSessionManager for admin cleanup operations
- Debug logging for cleanup operations to track session clearing

---

## [2.1.1] - 2026-01-11

### Added
- **GridView2 chord transposition** - Chords now update in real-time when pitch changes via `updateGridView2Chords()` method
- **Fullscreen Lyrics chord transposition** - Chords update when pitch changes via `updateFullscreenLyricsChords()` method

### Fixed
- **GridView2 Play button** - Fixed play button not working in Grid View popup by moving `initGridView2Controls()` to main initialization
- **Duplicate event listeners** - Added guards to prevent multiple event listener registration in GridView2 popup

### Changed
- **Tempo/Pitch popup style** - Converted from full-screen overlay to floating popup at bottom of screen
- **Popup backdrop** - Reduced opacity from 80% to 30% for better content visibility while adjusting tempo/pitch

---

## [2.1.0] - 2025-12-31

### Added
- **Songbook chord display** - Chords displayed above lyrics in karaoke view (desktop)
- **Pitch shift event listener** - Lyrics popup now updates chord transpositions when pitch changes
- **setPitchShift() method** - Direct semitone control (-12 to +12) for full octave range

### Fixed
- **Grid View scroll interruption** - Changed from smooth to auto scroll behavior to prevent jitter
- **Pitch slider range** - Extended from ±6 to ±12 semitones for full octave transposition
- **Pitch slider snap-back** - Fixed slider resetting to center when exceeding ±6
- **Pitch value display** - Now updates correctly when moving popup sliders
- **Lyrics popup text size** - Size slider now works using CSS transform scale
- **Lyrics popup scroll focus** - Fixed lyrics scrolling out of view in popup mode
- **Nested scroll containers** - Removed conflicting overflow-y on popup karaoke-lyrics

### Changed
- **Popup sizes increased** - Both Lyrics Focus and Grid View popups now use 98vw × 98vh
- **Lyrics popup element refresh** - Now dynamically finds lyrics element when opening popup

---

## [2.0.0] - 2025-12-28

### Added
- **BTC Transformer chord detection** (170 chord vocabulary) - Most accurate backend
- **3 chord detection backends** with automatic fallback (BTC → madmom → hybrid)
- **Complete documentation overhaul** - Reorganized into user/admin/developer/feature guides
- **French comment translation** - All ~600 French comments translated to English
- **CONTRIBUTING.md** - Comprehensive contribution guidelines
- **CHANGELOG.md** - Project history tracking

### Changed
- **Documentation structure** - Reorganized into logical categories (user-guides/, admin-guides/, developer-guides/, feature-guides/)
- **README.md** - Modernized with badges, concise quick start, correct port (5011)
- **ARCHITECTURE.md** - Updated endpoint count (69), added BTC chord detector, removed stale notes

### Fixed
- **Port references** - Corrected from 5012 to 5011 throughout documentation
- **Endpoint count** - Updated from 78 to accurate 69 endpoints

### Documentation
- Created new documentation structure with 7 categories
- Archived 12+ outdated mobile documentation files
- Updated all internal cross-references
- Added feature-specific guides for BTC, GPU setup, mobile architecture

---

## [1.2.0] - 2025-11-24

### Added
- **Automated GPU setup** - `os.execv()` in app.py for cuDNN configuration
- **Dependency conflict resolution** - Individual package installation
- **madmom auto-patching** - Numpy compatibility automatic
- Professional chord detection with madmom CRF
- Music structure analysis via MSAF
- Lyrics/karaoke system with faster-whisper
- Chord transposition in mixer
- Structure timeline visualization
- File upload system
- Silent stem detection
- Admin interface integration
- Global library system

### Changed
- Documentation consolidation - README.md comprehensive, CLAUDE.md technical-only
- Codebase cleanup - 16 obsolete files removed

### Fixed
- GPU library path configuration
- Dependency installation conflicts
- madmom numpy compatibility issues

---

## [1.1.0] - 2025-10-15

### Added
- **Mobile-optimized interface** (`/mobile` route)
  - iOS audio unlock mechanism
  - Touch-optimized controls
  - 9 mobile-specific JavaScript modules
  - Responsive timeline and chord display
  - SVG chord diagrams with guitar-chords-db-json
- **Pitch/tempo control** - SoundTouch integration
  - Independent pitch shifting (-12 to +12 semitones)
  - Tempo control (0.5x to 2.0x)
  - Hybrid SoundTouch/playbackRate engine
- **Real-time chord display** - Synchronized with playback
- **Karaoke lyrics display** - Word-level highlighting
- **Structure timeline** - Visual song section markers

### Changed
- Frontend architecture - Modular JavaScript design (11 mixer modules)
- Audio processing - Web Audio API with AudioWorklet
- State persistence - LocalStorage for mixer settings

### Fixed
- iOS audio playback restrictions
- Android touch responsiveness
- Mobile waveform rendering
- Cross-platform audio synchronization

---

## [1.0.0] - 2025-09-01

### Added
- **Core Features**
  - Audio source retrieval (yt-dlp)
  - AI stem separation with Demucs (4-stem and 6-stem models)
  - GPU acceleration support (CUDA 11.x-13.x)
  - Multi-user authentication system
  - Global file deduplication
  - Interactive web-based mixer
- **Audio Analysis**
  - BPM detection (custom autocorrelation algorithm)
  - Musical key detection
  - madmom chord recognition (24 chord types)
  - MSAF structure analysis
- **Database**
  - SQLite with 3-table design
  - Global downloads tracking
  - User access management
  - Download/extraction metadata
- **Admin Features**
  - User management interface
  - Storage statistics
  - Download cleanup tools
  - System configuration
- **API**
  - 69 REST endpoints
  - WebSocket real-time updates
  - File upload/download
  - Extraction management

### Technical Stack
- **Backend**: Flask 3.x, SocketIO, PyTorch 2.x, Demucs 4.x
- **Frontend**: Vanilla JavaScript ES6+, Web Audio API, SoundTouchJS
- **Audio**: madmom, librosa, scipy, faster-whisper, MSAF
- **Database**: SQLite3
- **Dependencies**: ~120 packages (18 essential)

---

## Version History

- **[2.2.0]** - January 2026 - PWA support, LRCLIB lyrics, Deno/yt-dlp migration, admin panel redesign
- **[2.0.0]** - December 2025 - Documentation overhaul, BTC chord detector, French translation
- **[1.2.0]** - November 2025 - GPU automation, dependency fixes, feature additions
- **[1.1.0]** - October 2025 - Mobile interface, pitch/tempo control, karaoke
- **[1.0.0]** - September 2025 - Initial release with core features

---

## Upgrade Notes

### 2.0.0 → Current
- Documentation paths updated - Update any hardcoded references to docs
- No breaking changes to code or database

### 1.2.0 → 2.0.0
- No database migrations required
- GPU setup now fully automatic
- All French comments translated (for contributors)

### 1.1.0 → 1.2.0
- Recommended: Clear browser cache for updated mixer interface
- Optional: Re-run `setup_dependencies.py` for GPU improvements

### 1.0.0 → 1.1.0
- **CRITICAL**: HTTPS now required for pitch/tempo features
- Database schema unchanged (backward compatible)
- New dependencies installed via `setup_dependencies.py`

---

## Deprecation Notices

### Removed in 2.0.0
- Old scattered mobile documentation (archived in `docs/archive/`)
- SESSION_NOTES*.md files (archived)
- Obsolete migration guides (archived)

### Removed in 1.2.0
- 16 obsolete development files
- Redundant setup scripts
- Old dependency management approach

---

## Contributors

Special thanks to all contributors who have helped improve StemTube!

**Major Contributors:**
- Core development and architecture
- GPU acceleration implementation
- Mobile interface development
- Documentation overhaul
- French translation efforts

---

## Links

- **Repository**: https://github.com/Benasterisk/StemTube_R2
- **Documentation**: [docs/](docs/)
- **Issues**: https://github.com/Benasterisk/StemTube_R2/issues
- **Contributing**: [CONTRIBUTING.md](CONTRIBUTING.md)

---

**Last Updated**: January 25, 2026
