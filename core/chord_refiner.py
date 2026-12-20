"""
Chord refinement: from raw BTC output to the chords a rhythm player actually plays.

BTC labels every ~0.1 s frame, so a vocal melody note, a bass passing note or a guitar
lick flips the label for a fraction of a second: on a typical song a third of the raw
"chords" last less than one beat. This module turns that into a playable chart:

  1. the detector runs on the HARMONIC stems only (no vocals, no drums), mixed to one
     temporary file - so it needs the stems and runs after extraction;
  2. raw boundaries are snapped to the beat grid, then chords are decoded over beats
     (Viterbi): a change must be backed by enough evidence to pay a transition cost,
     lower on downbeats and mid-bar, which removes sub-beat blips and A-B-A flicker
     while keeping real two-beat changes; one-beat passing chords are absorbed;
  3. decoding works on triads (root + major/minor); each resulting segment then takes
     the richest raw label that agrees with it (Bm7, A7...), so colour variants of one
     chord never create extra changes. Both names are stored: `chord` and `simple`;
  4. the key is estimated from the decoded chords and the harmonic chroma, then used to
     settle major/minor doubts (E vs Em in E minor) when the audio's thirds agree;
  5. the bass stem then names each chord from the note under it: the chord model hears
     the notes but not which one is at the bottom, so a D#m held over a bass that walks
     down to C# comes out of it as F#. A bass note held for a bar gives D#m/C# (same
     chord, new bass), Am7 for a C over an A, G/B for a G over its third;
  6. under a solo the chords are read from a mix without the soloing stem (found by
     core/stem_activity.py): the model otherwise follows the soloist's notes.
"""

import logging
import os
import re
import subprocess
import tempfile
from typing import Dict, List, Optional, Tuple

import numpy as np

logger = logging.getLogger(__name__)

NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
_FLAT_TO_SHARP = {'Db': 'C#', 'Eb': 'D#', 'Gb': 'F#', 'Ab': 'G#', 'Bb': 'A#', 'Cb': 'B', 'Fb': 'E'}
NO_CHORD = 'N'

# Stems that carry no harmony (or a melody that misleads the chord model).
NON_HARMONIC_STEM = re.compile(r'vocal|drum|kick|snare|tom|cymbal|hihat|hi_hat|metronome|click', re.I)

# A raw boundary this far into a beat (or later) belongs to the NEXT beat: chords are
# often pushed an eighth note early, never played late.
SNAP_FORWARD_FROM = 0.4

# Transition costs, in "beats of evidence" a new chord must win to be worth a change.
COST_DOWNBEAT = 0.35
COST_MIDBAR = 0.55
COST_OFFBEAT = 0.85

_CHORD_RE = re.compile(r'^([A-G](?:#|b)?)(.*)$')

# The bass stem and how it is read (YIN, B0 to C4). A frame counts when it repeats itself
# one period later (BASS_MIN_PERIODICITY: a note, not a kick drum's thud or hiss), however
# quiet - a faded-in intro is still a bass line. A beat has a bass note when such frames
# fill at least BASS_MIN_PRESENCE of it and one pitch class carries BASS_MIN_SHARE of them.
BASS_STEM = re.compile(r'bass', re.I)
BASS_FMIN, BASS_FMAX = 30.87, 262.0
BASS_MIN_PERIODICITY = 0.8
BASS_MIN_PRESENCE = 0.3
BASS_MIN_SHARE = 0.6

# Notes of each chord quality, in semitones above the root (the model's vocabulary).
_QUALITY_NOTES = {
    '': (0, 4, 7), 'm': (0, 3, 7), 'dim': (0, 3, 6), 'aug': (0, 4, 8), 'sus2': (0, 2, 7), 'sus4': (0, 5, 7),
    '6': (0, 4, 7, 9), 'm6': (0, 3, 7, 9), '7': (0, 4, 7, 10), 'maj7': (0, 4, 7, 11), 'm7': (0, 3, 7, 10),
    'm7b5': (0, 3, 6, 10), 'dim7': (0, 3, 6, 9), 'minmaj7': (0, 3, 7, 11),
}
# What a set of notes is called when its lowest note is the root.
_NAME_OF_NOTES = {frozenset(notes): quality for quality, notes in _QUALITY_NOTES.items() if quality != 'minmaj7'}
# A bass note outside the chord that still makes a chord players write: C/D, C/F, C/Bb, C/B
# (and Am/G, Am/G#). Anything else under a chord is the bass line passing by.
_SLASH_BASS = (2, 5, 10, 11)

# Krumhansl-Kessler key profiles
_KS_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
_KS_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])

# (semitones above the tonic, triad quality, weight). Borrowed chords that pop/rock/funk
# use all the time count a little: bVII in major, IV and V major in minor.
_DEGREES = {
    'major': [(0, '', 1.0), (2, 'm', 1.0), (4, 'm', 1.0), (5, '', 1.0), (7, '', 1.0), (9, 'm', 1.0),
              (10, '', 0.5)],
    'minor': [(0, 'm', 1.0), (3, '', 1.0), (5, 'm', 1.0), (7, 'm', 1.0), (8, '', 1.0), (10, '', 1.0),
              (7, '', 0.8), (5, '', 0.5)],
}


# ---------------------------------------------------------------------------
# Chord names
# ---------------------------------------------------------------------------

def split_chord(label: str) -> Tuple[Optional[int], str]:
    """'Bbm7' -> (10, 'm7'); unknown / no chord -> (None, '')."""
    match = _CHORD_RE.match(label or '')
    if not match:
        return None, ''
    root, quality = match.groups()
    root = _FLAT_TO_SHARP.get(root, root)
    if root not in NOTES:
        return None, ''
    return NOTES.index(root), quality.split('/')[0]


def simplify_chord(label: str) -> str:
    """Triad name: root + 'm' for minor-third qualities (min*, dim, m7b5), else major."""
    pc, quality = split_chord(label)
    if pc is None:
        return NO_CHORD
    minor = (quality.startswith('m') and not quality.startswith('maj')) or quality.startswith('dim')
    return NOTES[pc] + ('m' if minor else '')


# ---------------------------------------------------------------------------
# Harmonic mix
# ---------------------------------------------------------------------------

def harmonic_stem_paths(stems_paths: Dict[str, str]) -> List[str]:
    """Existing stem files that carry harmony (everything but vocals and drum parts)."""
    from core.downloads_db import resolve_file_path
    paths = []
    for name, path in (stems_paths or {}).items():
        if NON_HARMONIC_STEM.search(name):
            continue
        path = resolve_file_path(path) or path
        if path and os.path.exists(path):
            paths.append(path)
    return sorted(paths)


def mix_stems(paths: List[str], out_path: str, sample_rate: int = 22050):
    """Sum stems into one mono file (ffmpeg amix without level normalisation)."""
    from core.config import get_ffmpeg_path
    ffmpeg = get_ffmpeg_path()
    cmd = [ffmpeg if ffmpeg and os.path.isfile(str(ffmpeg)) else 'ffmpeg', '-y', '-v', 'error']
    for path in paths:
        cmd += ['-i', path]
    if len(paths) > 1:
        cmd += ['-filter_complex', f'amix=inputs={len(paths)}:normalize=0']
    cmd += ['-ac', '1', '-ar', str(sample_rate), out_path]
    subprocess.run(cmd, check=True, timeout=300)


def mean_chroma_frames(audio_path: str) -> Tuple[Optional[np.ndarray], float]:
    """(chroma [12, frames], frames per second) of an audio file, or (None, 0)."""
    try:
        import librosa
        y, sr = librosa.load(audio_path, sr=22050, mono=True)
        hop = 4096
        chroma = librosa.feature.chroma_cqt(y=y, sr=sr, hop_length=hop)
        return chroma, sr / hop
    except Exception as e:
        logger.warning(f"[CHORDS] Chroma analysis failed: {e}")
        return None, 0.0


# ---------------------------------------------------------------------------
# Beat grid
# ---------------------------------------------------------------------------

def build_grid(beat_times: List[float], beat_positions: List[int], duration: float,
               bpm: Optional[float] = None) -> Tuple[List[float], List[int]]:
    """
    Beat starts and bar positions covering [0, duration]: the detected grid, extended
    at both ends with its own period. Without a grid, a steady one from the BPM.
    """
    beats = [float(t) for t in (beat_times or [])]
    positions = [int(p) for p in (beat_positions or [])]
    if len(beats) < 8:
        period = 60.0 / bpm if bpm and bpm > 30 else 0.5
        beats = list(np.arange(0.0, max(duration, period), period))
        return beats, [(i % 4) + 1 for i in range(len(beats))]
    if len(positions) != len(beats):
        positions = [(i % 4) + 1 for i in range(len(beats))]
    per_bar = max(positions) if positions else 4

    beats, positions = _fill_long_intervals(beats, positions)

    period = float(np.median(np.diff(beats[:16])))
    while beats[0] - period > -0.05 * period and beats[0] > 0.25 * period:
        beats.insert(0, max(0.0, beats[0] - period))
        positions.insert(0, positions[0] - 1 if positions[0] > 1 else per_bar if positions[0] == 1 else 0)
    period = float(np.median(np.diff(beats[-16:])))
    while beats[-1] + period < duration:
        beats.append(beats[-1] + period)
        positions.append(0 if positions[-1] == 0 else positions[-1] + 1 if positions[-1] < per_bar else 1)
    return beats, positions


def _fill_long_intervals(beats: List[float], positions: List[int]) -> Tuple[List[float], List[int]]:
    """
    The beat tracker sometimes falls to half tempo for a section (or skips beats): those
    intervals are subdivided so a chord lasting "one beat" there is not thrown away.
    Beats of a halved section count as strong (1 or 3), inserted ones as off-beats (0).
    Internal to the chord decoding: the stored grid is left as detected.
    """
    median = float(np.median(np.diff(beats)))
    filled_beats, filled_positions = [], []
    for i, (t, p) in enumerate(zip(beats, positions)):
        parts = int(round((beats[i + 1] - t) / median)) if i + 1 < len(beats) else 1
        if parts < 2 or parts > 8:
            filled_beats.append(t)
            filled_positions.append(p)
            continue
        filled_beats.append(t)
        filled_positions.append(1 if p % 2 == 1 else 3)
        step = (beats[i + 1] - t) / parts
        for k in range(1, parts):
            filled_beats.append(t + k * step)
            filled_positions.append(0)
    return filled_beats, filled_positions


# ---------------------------------------------------------------------------
# Decoding
# ---------------------------------------------------------------------------

def snap_to_beats(segments: List[Tuple[float, float, str]], beats: List[float],
                  end_time: float) -> List[Tuple[float, float, str]]:
    """Move every raw boundary onto the beat grid; segments squeezed to nothing vanish."""
    bounds = np.array(beats + [end_time])

    def snap(t: float) -> float:
        i = int(np.searchsorted(bounds, t, side='right')) - 1
        if i < 0:
            return float(bounds[0])
        if i >= len(bounds) - 1:
            return float(bounds[-1])
        fraction = (t - bounds[i]) / max(bounds[i + 1] - bounds[i], 1e-6)
        return float(bounds[i + 1] if fraction >= SNAP_FORWARD_FROM else bounds[i])

    snapped = []
    for start, end, label in segments:
        s0, s1 = snap(start), snap(end)
        if s1 <= s0:
            continue
        if snapped and snapped[-1][2] == label and abs(snapped[-1][1] - s0) < 1e-6:
            snapped[-1] = (snapped[-1][0], s1, label)
        else:
            snapped.append((s0, s1, label))
    return snapped


def _overlaps(segments, labels_of, beats, end_time):
    """emission[b][state] = share of beat b covered by each state's raw segments."""
    states = sorted({labels_of(label) for _, _, label in segments} | {NO_CHORD})
    index = {s: i for i, s in enumerate(states)}
    bounds = beats + [end_time]
    emission = np.zeros((len(beats), len(states)))
    j = 0
    for b in range(len(beats)):
        b0, b1 = bounds[b], bounds[b + 1]
        if b1 <= b0:
            continue
        while j < len(segments) and segments[j][1] <= b0:
            j += 1
        k = j
        while k < len(segments) and segments[k][0] < b1:
            s0, s1, label = segments[k]
            emission[b, index[labels_of(label)]] += (min(s1, b1) - max(s0, b0)) / (b1 - b0)
            k += 1
        covered = emission[b].sum()
        if covered < 1.0:
            emission[b, index[NO_CHORD]] += 1.0 - covered
    return states, emission


def _viterbi(emission: np.ndarray, change_cost: np.ndarray) -> List[int]:
    """Best state per beat: maximise summed emission minus a cost for each change."""
    n_beats, n_states = emission.shape
    score = emission[0].copy()
    back = np.zeros((n_beats, n_states), dtype=int)
    for b in range(1, n_beats):
        best_prev = int(np.argmax(score))
        switch = score[best_prev] - change_cost[b]
        stay = score
        take_switch = switch > stay
        back[b] = np.where(take_switch, best_prev, np.arange(n_states))
        score = np.where(take_switch, switch, stay) + emission[b]
    path = [int(np.argmax(score))]
    for b in range(n_beats - 1, 0, -1):
        path.append(int(back[b][path[-1]]))
    return path[::-1]


def _change_costs(positions: List[int]) -> np.ndarray:
    per_bar = max(positions) if positions else 4
    mid = per_bar // 2 + 1 if per_bar % 2 == 0 else None
    return np.array([COST_DOWNBEAT if p == 1 else COST_MIDBAR if p == mid else COST_OFFBEAT
                     for p in positions])


def decode_on_beats(segments: List[Tuple[float, float, str]], beats: List[float],
                    positions: List[int], end_time: float) -> List[Dict]:
    """Raw (start, end, label) segments -> beat-aligned [{start, end, simple, chord}]."""
    if not segments or not beats:
        return []
    segments = snap_to_beats(segments, beats, end_time)
    if not segments:
        return []
    states, emission = _overlaps(segments, simplify_chord, beats, end_time)
    path = _viterbi(emission, _change_costs(_harmonic_positions(emission, positions)))
    bounds = beats + [end_time]

    runs = []
    for b, s in enumerate(path):
        if runs and runs[-1]['simple'] == states[s]:
            runs[-1]['end'] = bounds[b + 1]
        else:
            runs.append({'start': bounds[b], 'end': bounds[b + 1], 'simple': states[s]})

    for run in runs:
        run['beats'] = sum(1 for t in beats if run['start'] - 1e-6 <= t < run['end'] - 1e-6)
    return runs


def _harmonic_positions(emission: np.ndarray, positions: List[int]) -> List[int]:
    """
    Bar positions as the harmony sees them. The downbeat tracker is sometimes a beat or
    two out of phase; chords mostly change on the real downbeat, so when the snapped
    changes pile up on another position, the costs follow that one. Internal only: the
    stored beat grid is not touched.
    """
    per_bar = max(positions) if positions else 4
    labels = emission.argmax(axis=1)
    counts = np.zeros(per_bar + 1)
    for b in range(1, len(labels)):
        if labels[b] != labels[b - 1]:
            counts[positions[b]] += 1
    total = counts.sum()
    if total < 8:
        return positions
    best = int(counts.argmax())
    if best <= 1 or counts[best] < 1.5 * counts[1] or counts[best] < 0.35 * total:
        return positions
    shift = best - 1
    return [((p - 1 - shift) % per_bar) + 1 if p else 0 for p in positions]


def absorb_single_beats(runs: List[Dict]) -> List[Dict]:
    """
    A one-beat chord between two others is a passing colour, not a chord to play: it
    joins the neighbour sharing its root, else the longer neighbour.
    """
    changed = True
    while changed:
        changed = False
        for i, run in enumerate(runs):
            if run['beats'] > 1 or run['simple'] == NO_CHORD or len(runs) < 2:
                continue
            prev_run = runs[i - 1] if i > 0 else None
            next_run = runs[i + 1] if i + 1 < len(runs) else None
            root = split_chord(run['simple'])[0]
            target = None
            for neighbour in (next_run, prev_run):
                if neighbour and neighbour['simple'] != NO_CHORD and split_chord(neighbour['simple'])[0] == root:
                    target = neighbour
                    break
            if target is None:
                candidates = [n for n in (prev_run, next_run) if n and n['simple'] != NO_CHORD]
                if not candidates:
                    continue
                target = max(candidates, key=lambda n: n['beats'])
            if target is prev_run:
                prev_run['end'] = run['end']
            else:
                next_run['start'] = run['start']
            target['beats'] += run['beats']
            del runs[i]
            changed = True
            break
    return _merge_equal(runs)


def _merge_equal(runs: List[Dict]) -> List[Dict]:
    merged: List[Dict] = []
    for run in runs:
        if merged and merged[-1]['simple'] == run['simple']:
            merged[-1]['end'] = run['end']
            merged[-1]['beats'] += run['beats']
        else:
            merged.append(run)
    return merged


def _richest_label(segments, run) -> str:
    """The raw label agreeing with the run's triad that covers most of it."""
    if run['simple'] == NO_CHORD:
        return NO_CHORD
    weight: Dict[str, float] = {}
    for s0, s1, label in segments:
        overlap = min(s1, run['end']) - max(s0, run['start'])
        if overlap > 0 and simplify_chord(label) == run['simple']:
            weight[label] = weight.get(label, 0.0) + overlap
    if not weight:
        return run['simple']
    best = max(weight, key=weight.get)
    # A colour only names the chord if it is there most of the time; otherwise the triad.
    if weight[best] < 0.5 * (run['end'] - run['start']):
        return run['simple']
    return best


# ---------------------------------------------------------------------------
# Key
# ---------------------------------------------------------------------------

def _diatonic(tonic: int, mode: str) -> Dict[str, float]:
    chords: Dict[str, float] = {}
    for offset, quality, weight in _DEGREES[mode]:
        name = NOTES[(tonic + offset) % 12] + quality
        chords[name] = max(chords.get(name, 0.0), weight)
    return chords


def estimate_key(runs: List[Dict], chroma: Optional[np.ndarray] = None) -> Tuple[Optional[str], float]:
    """
    Key from the decoded chords (time spent on the key's chords, tonic counted one and a half times,
    bonuses for dominant resolutions onto the tonic and for ending on it) blended with the Krumhansl correlation of the
    harmonic chroma. Returns ('E minor', confidence 0-1) or (None, 0).
    """
    durations: Dict[str, float] = {}
    for run in runs:
        if run['simple'] != NO_CHORD:
            durations[run['simple']] = durations.get(run['simple'], 0.0) + run['end'] - run['start']
    total = sum(durations.values())
    if total <= 0:
        return None, 0.0
    sung = [r for r in runs if r['simple'] != NO_CHORD]
    last, first = sung[-1]['simple'], sung[0]['simple']

    # Dominant resolutions: a major chord falling a fifth onto the candidate tonic is the
    # strongest cue a chart gives, and the one that tells a minor key from the key of
    # its (major) dominant, which the chroma profile alone tends to pick.
    resolutions: Dict[str, float] = {}
    for a, b in zip(sung, sung[1:]):
        root_a, root_b = split_chord(a['simple'])[0], split_chord(b['simple'])[0]
        if not a['simple'].endswith('m') and (root_a - root_b) % 12 == 7:
            # I -> IV looks the same as V -> I on triads; a dominant seventh does not.
            quality = split_chord(a.get('chord', ''))[1]
            dominant = quality.startswith(('7', '9', '13'))
            resolutions[b['simple']] = resolutions.get(b['simple'], 0.0) + (1.0 if dominant else 0.3)
    changes = max(len(sung) - 1, 1)

    profile = chroma.mean(axis=1) if chroma is not None and chroma.size else None
    scores = []
    for tonic in range(12):
        for mode in ('major', 'minor'):
            chords = _diatonic(tonic, mode)
            tonic_name = NOTES[tonic] + ('m' if mode == 'minor' else '')
            fit = sum(durations.get(name, 0.0) * w for name, w in chords.items()) / total
            fit += 0.5 * durations.get(tonic_name, 0.0) / total
            fit += 0.10 * (last == tonic_name) + 0.05 * (first == tonic_name)
            fit += 1.5 * resolutions.get(tonic_name, 0.0) / changes
            if profile is not None:
                ks = np.corrcoef(np.roll(_KS_MAJOR if mode == 'major' else _KS_MINOR, tonic), profile)[0, 1]
                fit += 0.35 * max(ks, 0.0)
            scores.append((fit, f"{NOTES[tonic]} {mode}"))
    scores.sort(reverse=True)
    best, runner_up = scores[0], scores[1]
    confidence = float(min(1.0, max(0.0, (best[0] - runner_up[0]) / max(best[0], 1e-6) * 4)))
    return best[1], round(confidence, 2)


def settle_thirds(runs: List[Dict], key: Optional[str], chroma: Optional[np.ndarray],
                  frames_per_second: float) -> List[Dict]:
    """
    Major/minor doubts. A chord outside the key whose parallel (same root, other third)
    belongs to the key becomes that parallel when
      - it touches that very parallel (E between two Em: one chord, heard two ways),
        unless the audio's third clearly says otherwise, or
      - the audio's thirds lean towards the parallel.
    """
    if not key:
        return runs
    tonic_name, mode = key.split()
    in_key = _diatonic(NOTES.index(tonic_name), mode)
    for i, run in enumerate(runs):
        pc, _ = split_chord(run['simple'])
        if pc is None or run['simple'] in in_key:
            continue
        is_minor = run['simple'].endswith('m')
        parallel = NOTES[pc] + ('' if is_minor else 'm')
        if parallel not in in_key:
            continue
        heard_third = parallel_third = 1.0
        if chroma is not None and frames_per_second:
            f0 = int(run['start'] * frames_per_second)
            f1 = max(f0 + 1, int(run['end'] * frames_per_second))
            frame = chroma[:, f0:f1].mean(axis=1)
            heard_third = frame[(pc + (3 if is_minor else 4)) % 12]
            parallel_third = frame[(pc + (4 if is_minor else 3)) % 12]
        touches_parallel = any(0 <= j < len(runs) and runs[j]['simple'] == parallel for j in (i - 1, i + 1))
        if (touches_parallel and heard_third < 2.0 * parallel_third) or parallel_third >= 0.95 * heard_third:
            run['simple'] = parallel
    return _merge_equal(runs)


# ---------------------------------------------------------------------------
# Bass
# ---------------------------------------------------------------------------

def bass_stem_path(stems_paths: Dict[str, str]) -> Optional[str]:
    """The bass stem's file, when the extraction has one."""
    from core.downloads_db import resolve_file_path
    for name, path in sorted((stems_paths or {}).items()):
        if not BASS_STEM.search(name) or NON_HARMONIC_STEM.search(name):
            continue
        path = resolve_file_path(path) or path
        if path and os.path.exists(path):
            return path
    return None


def bass_track(audio_path: str) -> Optional[Dict[str, np.ndarray]]:
    """
    The bass line as frames: {'times', 'midi', 'weight'} (weight 0 where it is silent), or
    None when there is nothing to read. YIN on the isolated stem: one low instrument alone
    is where a fundamental-frequency tracker is at its best. Notes are read against the
    recording's own tuning, not against A = 440.
    """
    try:
        import librosa
        sample_rate, frame, hop = 11025, 2048, 256
        y, _ = librosa.load(audio_path, sr=sample_rate, mono=True)
        if len(y) < 4 * frame:
            return None
        f0 = librosa.yin(y, fmin=BASS_FMIN, fmax=BASS_FMAX, sr=sample_rate, frame_length=frame, hop_length=hop)
        rms = librosa.feature.rms(y=y, frame_length=frame, hop_length=hop)[0]
        count = min(len(f0), len(rms))
        f0, rms = f0[:count], rms[:count]
        loud = float(np.percentile(rms, 95))
        if loud < 0.003:
            return None     # no bass in this song: only what leaked into the stem
        # How well each frame matches itself one period later (1 = a steady note).
        padded = np.pad(y, frame // 2, mode='reflect')     # frame i is centred on i * hop
        weight = np.zeros(count)
        for i in np.flatnonzero((rms > 0.002 * loud) & (f0 > 0)):
            period = int(round(sample_rate / f0[i]))
            a = padded[i * hop:i * hop + frame - period]
            b = padded[i * hop + period:i * hop + frame]
            if len(a) != len(b) or not len(a):
                continue
            energy = float(np.dot(a, a) * np.dot(b, b))
            if energy > 0 and float(np.dot(a, b)) >= BASS_MIN_PERIODICITY * energy ** 0.5:
                weight[i] = rms[i]
        midi = 69.0 + 12.0 * np.log2(np.maximum(f0, 1e-6) / 440.0)
        offset = float(np.angle((weight * np.exp(2j * np.pi * midi)).sum()) / (2 * np.pi))
        return {'times': np.arange(count) * hop / sample_rate, 'midi': midi - offset, 'weight': weight}
    except Exception as e:
        logger.warning(f"[CHORDS] Bass analysis failed: {e}")
        return None


def bass_on_beats(track: Optional[Dict[str, np.ndarray]], beats: List[float],
                  end_time: float) -> List[Optional[int]]:
    """Pitch class of the bass on each beat; None where it rests or moves within the beat."""
    if not track or not beats:
        return [None] * len(beats)
    weight = track['weight']
    pitch_classes = np.round(track['midi']).astype(int) % 12
    edges = np.searchsorted(track['times'], list(beats) + [end_time])
    notes: List[Optional[int]] = []
    for b in range(len(beats)):
        i0, i1 = int(edges[b]), int(edges[b + 1])
        sounding = weight[i0:i1]
        if i1 - i0 < 2 or np.count_nonzero(sounding) < BASS_MIN_PRESENCE * (i1 - i0):
            notes.append(None)
            continue
        histogram = np.bincount(pitch_classes[i0:i1], weights=sounding, minlength=12)
        best = int(histogram.argmax())
        notes.append(best if histogram[best] >= BASS_MIN_SHARE * histogram.sum() else None)
    return notes


def _held_bass(bass: List[Optional[int]], per_bar: int) -> List[Optional[int]]:
    """
    The bass notes held for about a bar or longer, per beat; None everywhere else. One odd
    beat inside a held note (a passing note, a rest) or right before the next one (a
    pickup) does not end it. A line that moves every beat or two - a walking bass, a
    root-fifth pattern - says nothing about the chord over it and is left out.
    """
    notes = list(bass)
    for i in range(1, len(notes) - 1):
        note = notes[i - 1]
        if note is None or notes[i] == note or notes[i + 1] != note:
            continue
        # An odd beat between two beats of one note belongs to it only if that note is
        # already being held on one side: A F A on its own is a line on the move.
        if (i >= 2 and notes[i - 2] == note) or (i + 2 < len(notes) and notes[i + 2] == note):
            notes[i] = note

    groups: List[List] = []     # [first beat, length, note]
    for i, note in enumerate(notes):
        if groups and groups[-1][2] == note:
            groups[-1][1] += 1
        else:
            groups.append([i, 1, note])
    for k in range(1, len(groups) - 1):
        before, group, after = groups[k - 1], groups[k], groups[k + 1]
        if (group[1] == 1 and before[2] is not None and before[1] >= 2
                and after[2] is not None and after[1] >= 2):
            before[1] += 1
            group[1] = 0

    needed = per_bar if per_bar < 4 else per_bar - 1
    held: List[Optional[int]] = [None] * len(notes)
    for first, length, note in groups:
        if note is not None and length >= needed:
            held[first:first + length] = [note] * length
    return held


def _chord_notes(label: str) -> Tuple[Optional[int], Tuple[int, ...]]:
    """(root, pitch classes) of a chord name; a quality outside the table counts as its triad."""
    root, quality = split_chord(label)
    if root is None:
        return None, ()
    intervals = _QUALITY_NOTES.get(quality)
    if intervals is None:
        intervals = _QUALITY_NOTES['m' if simplify_chord(label).endswith('m') else '']
    return root, tuple((root + i) % 12 for i in intervals)


def chord_over_bass(label: str, bass: Optional[int]) -> Tuple[str, int]:
    """
    (name, fit) of a chord once the note under it is known.
      fit  2  the bass is the root: as detected, or after renaming (C over an A bass is
              Am7, D#m6 over a C bass is Cm7b5 - same notes, named from the bottom);
           1  another note in the bass, written as a slash chord (G/B, D#m/C#);
           0  no bass note known;
          -1  a bass note that does not belong with this chord: name kept as it is.
    """
    root, notes = _chord_notes(label)
    if root is None or bass is None:
        return label, 0
    if bass == root:
        return label, 2
    candidates = [notes] if bass in notes or len(notes) <= 3 else [notes, notes[:3]]
    for candidate in candidates:
        quality = _NAME_OF_NOTES.get(frozenset((n - bass) % 12 for n in candidate) | {0})
        if quality is not None:
            return NOTES[bass] + quality, 2
    if bass in notes or (bass - root) % 12 in _SLASH_BASS:
        return f"{label}/{NOTES[bass]}", 1
    return label, -1


def _simple_over_bass(name: str) -> str:
    """Triad name that keeps the slash bass: 'D#m7/C#' -> 'D#m/C#'."""
    base, _, bass = name.partition('/')
    simple = simplify_chord(base)
    return f"{simple}/{bass}" if bass and simple != NO_CHORD else simple


def _same_chord_new_bass(previous: str, triad: str, bass: int) -> bool:
    """
    True when `triad` over `bass` is just the previous chord with the bass moved: every
    note of it is either in that chord or the bass itself. D#m then "F#" over C# is
    D#m/C# - the chord model named the three notes it heard, F# A# C#, and two of them
    never moved. A triad sitting on its own root is a new chord, whatever came before.
    """
    previous_triad = simplify_chord(previous)
    if previous_triad in (NO_CHORD, triad):
        return False
    root, notes = _chord_notes(triad)
    if root is None or root == bass:
        return False
    return set(notes) <= set(_chord_notes(previous_triad)[1]) | {bass}


def _beat_strengths(runs: List[Dict], beats: List[float], positions: List[int], per_bar: int) -> List[int]:
    """
    2 on the beat of the bar where this song's chords change most (the downbeat as the
    harmony has it, which is not always the tracker's), 1 half a bar later, else 0.
    """
    starts = np.zeros(per_bar + 1)
    for run in runs[1:]:
        i = int(np.searchsorted(beats, run['start'] - 1e-6))
        if i < len(positions) and 1 <= positions[i] <= per_bar:
            starts[positions[i]] += 1
    strong = int(starts.argmax()) if starts.sum() >= 8 else 1
    middle = ((strong - 1 + per_bar // 2) % per_bar) + 1 if per_bar % 2 == 0 else None
    return [2 if p == strong else 1 if p == middle else 0 for p in positions]


def name_over_bass(runs: List[Dict], beats: List[float], positions: List[int],
                   bass: List[Optional[int]], end_time: float) -> List[Dict]:
    """
    Name the decoded chords from the bass under them, beat by beat: a chord held over a
    bass that moves is cut where the bass moves (D#m | D#m/C#), and a change the model
    put a beat or two beside the bass note joins it when that lands on a stronger beat.
    Returns runs like the ones it was given ({start, end, beats, simple, chord}), where
    `simple` keeps the slash bass.
    """
    count = len(beats)
    if not runs or count != len(bass) or all(note is None for note in bass):
        return runs
    per_bar = max(positions) if positions and max(positions) > 1 else 4
    held = _held_bass(bass, per_bar)
    bounds = list(beats) + [end_time]

    # Per beat: the chord's name, its triad, and the bass note under it.
    names = [NO_CHORD] * count
    fits = [0] * count
    previous = None      # the chord sounding right before the current one began
    for run in runs:
        i0 = int(np.searchsorted(beats, run['start'] - 1e-6))
        i1 = int(np.searchsorted(beats, run['end'] - 1e-6))
        if run['simple'] == NO_CHORD or i1 <= i0:
            previous = None
            continue
        # A chord shorter than a held note still has a bass when two thirds of it agree.
        heard = [note for note in bass[i0:i1] if note is not None]
        main = max(set(heard), key=heard.count) if heard else None
        if main is not None and (heard.count(main) < 2 or heard.count(main) < (i1 - i0) * 2 / 3):
            main = None
        label = run.get('chord') or run['simple']
        upper = label
        for i in range(i0, i1):
            under = held[i] if held[i] is not None else main
            upper = label
            if under is not None and previous and _same_chord_new_bass(previous, run['simple'], under):
                upper = simplify_chord(previous)
            # The chord's own third or fifth in the bass for part of it is the bass line at
            # work (root one bar, fifth the next), not a chord to write. An inversion is
            # one when the chord sits on that note from end to end.
            root, notes = _chord_notes(upper)
            if under != main and under != root and under in notes[:3]:
                under = None
            names[i], fits[i] = chord_over_bass(upper, under)
        previous = upper

    # A beat or two whose chord clashes with the held bass note under them, next to a
    # chord that fits that same note: the change fell beside the bass. They join it, and
    # so does a single beat that only fits the note as a slash chord - but only when that
    # puts the change on a stronger beat of the bar. A bass that pushes its note a beat
    # early (or drags it) must not pull a change off the bar line.
    strength = _beat_strengths(runs, beats, positions, per_bar)
    i = 0
    while i < count:
        j = i
        while j < count and names[j] == names[i] and fits[j] == fits[i] and held[j] == held[i]:
            j += 1
        wanted = None
        if held[i] is not None:
            if fits[i] == -1 and j - i <= max(1, per_bar // 2):
                wanted = 1
            elif fits[i] == 1 and j - i == 1:
                wanted = 2      # one beat of "D#m/C#" before a C# chord on that same C#
        if wanted is not None:
            best = None
            for at, step in ((j, 1), (i - 1, -1)):
                if not 0 <= at < count or held[at] != held[i] or fits[at] < wanted:
                    continue
                k = at
                while 0 <= k < count and names[k] == names[at] and held[k] == held[i]:
                    k += step
                length = abs(k - at)
                moved_from, moved_to = (j, i) if step == 1 else (i, j)
                if moved_to >= count or strength[moved_to] <= strength[moved_from]:
                    continue
                if length >= j - i and (best is None or length > best[1]):
                    best = (at, length)
            if best is not None:
                for k in range(i, j):
                    names[k], fits[k] = names[best[0]], fits[best[0]]
        i = j

    named: List[Dict] = []
    for i in range(count):
        if named and named[-1]['chord'] == names[i]:
            named[-1]['end'] = bounds[i + 1]
            named[-1]['beats'] += 1
        else:
            named.append({'start': bounds[i], 'end': bounds[i + 1], 'beats': 1, 'chord': names[i],
                          'simple': _simple_over_bass(names[i]) if names[i] != NO_CHORD else NO_CHORD})

    # Same triad and bass under two names (Am, Am7): one chord, called as its longer part.
    merged: List[Dict] = []
    for piece in named:
        last = merged[-1] if merged else None
        if last is not None and last['simple'] == piece['simple']:
            if piece['beats'] > last['longest']:
                last['chord'], last['longest'] = piece['chord'], piece['beats']
            last['end'] = piece['end']
            last['beats'] += piece['beats']
        else:
            merged.append(dict(piece, longest=piece['beats']))
    return absorb_single_beats(merged)


# ---------------------------------------------------------------------------
# Pipeline
# ---------------------------------------------------------------------------

def refine(segments: List[Tuple[float, float, str]], beat_times: List[float],
           beat_positions: List[int], duration: float, bpm: Optional[float] = None,
           chroma: Optional[np.ndarray] = None, frames_per_second: float = 0.0,
           bass: Optional[Dict[str, np.ndarray]] = None) -> Dict:
    """
    Raw BTC segments -> {'chords': [{timestamp, chord, simple}], 'key', 'key_confidence'}.
    `bass` is bass_track()'s result for the bass stem; without it chords keep the names
    the model gave them.
    """
    beats, positions = build_grid(beat_times, beat_positions, duration, bpm)
    runs = decode_on_beats(segments, beats, positions, duration)
    for run in runs:
        run['chord'] = _richest_label(segments, run)
    key, confidence = estimate_key(runs, chroma)
    runs = settle_thirds(runs, key, chroma, frames_per_second)
    runs = absorb_single_beats(runs)
    for run in runs:
        run['chord'] = _richest_label(segments, run)
    key, confidence = estimate_key(runs, chroma)
    if bass is not None:
        runs = name_over_bass(runs, beats, positions, bass_on_beats(bass, beats, duration), duration)
    chords = []
    for run in runs:
        if run['simple'] == NO_CHORD or (chords and chords[-1]['simple'] == run['simple']):
            continue    # a silence keeps the previous chord on screen, as the raw chart did
        chords.append({'timestamp': round(run['start'], 3), 'chord': run['chord'], 'simple': run['simple']})
    return {'chords': chords, 'key': key, 'key_confidence': confidence}


def splice_segments(base: List[Tuple[float, float, str]], other: List[Tuple[float, float, str]],
                    spans: List[Tuple[float, float]]) -> List[Tuple[float, float, str]]:
    """`base` with the passages [start, end) of `spans` taken from `other` instead."""
    out = []
    for s0, s1, label in base:
        pieces = [(s0, s1)]
        for a, b in spans:
            pieces = [q for p0, p1 in pieces for q in ((p0, min(p1, a)), (max(p0, b), p1)) if q[1] > q[0]]
        out += [(p0, p1, label) for p0, p1 in pieces]
    for a, b in spans:
        out += [(max(s0, a), min(s1, b), label) for s0, s1, label in other if min(s1, b) > max(s0, a)]
    return sorted(out)


def _reread_solos(segments: List[Tuple[float, float, str]], stems_paths: Dict[str, str], paths: List[str],
                  beat_times: List[float], beat_positions: List[int], tmp: str) -> List[Tuple[float, float, str]]:
    """
    Under a solo the chord model follows the soloist: a guitar leaning on an A over a Bm
    bar comes out as "Am7/B". The stems know who is soloing (core/stem_activity.py), so
    those passages are read again from a mix without that stem - as long as another
    stem than the bass still carries the harmony.
    """
    try:
        from core import stem_activity
        from core.btc_chord_detector import detect_segments
        from core.downloads_db import resolve_file_path
        activity = stem_activity.for_song(stems_paths, beat_times)
        spans = stem_activity.solo_spans(activity, beat_times, beat_positions)
        if not spans:
            return segments
        soloists = {name for _, _, names in spans for name in names}
        stem_of = {os.path.normcase(os.path.abspath(resolve_file_path(p) or p)): name
                   for name, p in (stems_paths or {}).items()}
        named = [(stem_of.get(os.path.normcase(os.path.abspath(p)), os.path.splitext(os.path.basename(p))[0]), p)
                 for p in paths]
        kept = [p for name, p in named if name not in soloists]
        if len(kept) == len(paths) or all(BASS_STEM.search(name) for name, p in named if name not in soloists):
            return segments
        audio = os.path.join(tmp, 'without_soloists.wav')
        mix_stems(kept, audio)
        other = detect_segments(audio)
        if not other:
            return segments
        logger.info(f"[CHORDS] {len(spans)} solo passage(s) read without {', '.join(sorted(soloists))}")
        return splice_segments(segments, other, [(a, b) for a, b, _ in spans])
    except Exception as e:
        logger.warning(f"[CHORDS] Solo passages kept as first read: {e}")
        return segments


def analyze_stems(stems_paths: Dict[str, str], beat_times: List[float], beat_positions: List[int],
                  bpm: Optional[float] = None, fallback_audio: Optional[str] = None) -> Optional[Dict]:
    """
    Chords and key of an extracted song. Uses the harmonic stems; falls back to
    `fallback_audio` (the full mix) when the extraction has none (e.g. vocals only).
    Returns refine()'s dict plus 'source' ('stems' | 'mix'), or None on failure.
    """
    from core.btc_chord_detector import detect_segments, is_available
    if not is_available():
        logger.warning("[CHORDS] BTC is not available")
        return None

    paths = harmonic_stem_paths(stems_paths)
    with tempfile.TemporaryDirectory(prefix='stemtube_chords_') as tmp:
        if paths:
            audio, source = os.path.join(tmp, 'harmonic.wav'), 'stems'
            try:
                mix_stems(paths, audio)
            except Exception as e:
                logger.warning(f"[CHORDS] Could not mix the harmonic stems ({e}), using the full mix")
                audio, source = fallback_audio, 'mix'
        else:
            audio, source = fallback_audio, 'mix'
        if not audio or not os.path.exists(audio):
            logger.warning("[CHORDS] No audio to analyze")
            return None

        segments = detect_segments(audio)
        if not segments:
            return None
        chroma, fps = mean_chroma_frames(audio)
        if source == 'stems':
            segments = _reread_solos(segments, stems_paths, paths, beat_times, beat_positions, tmp)

    bass_path = bass_stem_path(stems_paths) if source == 'stems' else None
    bass = bass_track(bass_path) if bass_path else None
    duration = max(segments[-1][1], (beat_times or [0])[-1])
    result = refine(segments, beat_times, beat_positions, duration, bpm, chroma, fps, bass)
    result['source'] = source
    logger.info(f"[CHORDS] {len(segments)} raw segments -> {len(result['chords'])} chords, "
                f"key {result['key']} ({result['key_confidence']}), from {source}")
    return result


def update_song_chords(video_id: str, stems_paths: Optional[Dict[str, str]] = None,
                       fallback_audio: Optional[str] = None) -> Optional[Dict]:
    """
    Analyze an extracted song and store its chords and key. The one entry point for the
    post-extraction pass, the Regenerate button and the backfill script.

    Reads the stems, beat grid and BPM from the database unless `stems_paths` is given;
    only `chords_data`, `detected_key` and `analysis_confidence` are written.
    Returns analyze_stems()'s result, or None when nothing could be detected.
    """
    import json
    from core.db.connection import _conn
    from core.downloads_db import resolve_file_path, update_download_analysis

    with _conn() as conn:
        row = conn.execute(
            "SELECT stems_paths, beat_times, beat_positions, detected_bpm, file_path "
            "FROM global_downloads WHERE video_id=?", (video_id,)).fetchone()
    if not row:
        logger.warning(f"[CHORDS] Unknown video_id {video_id}")
        return None

    def _load(value, default):
        try:
            return json.loads(value) if value else default
        except (TypeError, ValueError):
            return default

    stems = stems_paths or _load(row['stems_paths'], {})
    fallback = fallback_audio or resolve_file_path(row['file_path']) or row['file_path']
    result = analyze_stems(stems, _load(row['beat_times'], []), _load(row['beat_positions'], []),
                           bpm=row['detected_bpm'], fallback_audio=fallback)
    if not result or not result['chords']:
        return None
    update_download_analysis(video_id, None, result['key'], result['key_confidence'],
                             chords_data=json.dumps(result['chords']))
    return result
