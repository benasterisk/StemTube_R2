"""
What plays where: for every beat of a song, how loud each stem is against its own loud
passages. Measured once from the separated stems and kept next to them
(<stems_dir>/analysis/activity.json), it answers two questions nothing else in the
analysis can:

  - where the song is sung (the vocal stem sounds), lyrics or no lyrics;
  - where an instrument takes a solo: nobody sings and one stem plays well above the
    level it has under the voice. On a fine-stem extraction the stem names the
    instrument (electric guitar, winds...).

The chord analysis reads the chords under a solo without the soloing stem (its melody
otherwise drags the chord model after it); the live chart names its parts with it.
"""

import json
import logging
import os
import re
import subprocess
from typing import Dict, List, Optional, Tuple

import numpy as np

logger = logging.getLogger(__name__)

VERSION = 1
SIDE_DIR, SIDE_FILE = 'analysis', 'activity.json'
RATE, FRAME, HOP = 8000, 1024, 512

NOT_MEASURED = re.compile(r'drum|kick|snare|tom|cymbal|hihat|hi_hat|metronome|click', re.I)
# Stems that can take a solo (the vocals and the bass are measured but never "solo").
LEAD_STEMS = ('electric_guitar', 'acoustic_guitar', 'guitar', 'piano', 'organ', 'synth',
              'brass', 'winds', 'strings', 'other')

# A bar is sung when the voice sounds for this share of it, or this loud (dB against the
# stem's own loud passages).
SUNG_ACTIVE, SUNG_LEVEL = 0.25, -14.0
# Solo: no voice, and a stem this many dB above its level in the sung bars, sounding for
# at least this share of the bar and not far under its loud passages. Shorter than
# SOLO_MIN_BARS is a fill, not a solo.
SOLO_STANDOUT, SOLO_ACTIVE, SOLO_LEVEL, SOLO_MIN_BARS = 8.0, 0.5, -12.0, 4


# ---------------------------------------------------------------------------
# Measuring
# ---------------------------------------------------------------------------

def _decode(path: str, ffmpeg: str) -> Optional[np.ndarray]:
    """The file as mono float samples at RATE (ffmpeg, a fraction of a second per stem)."""
    try:
        out = subprocess.run([ffmpeg, '-v', 'error', '-i', path, '-ac', '1', '-ar', str(RATE), '-f', 'f32le', 'pipe:1'],
                             capture_output=True, timeout=300, check=True).stdout
        return np.frombuffer(out, dtype=np.float32)
    except Exception as e:
        logger.warning(f"[ACTIVITY] Could not read {os.path.basename(path)}: {e}")
        return None


def _resolved(stems_paths: Dict[str, str]) -> Dict[str, str]:
    from core.downloads_db import resolve_file_path
    found = {}
    for name, path in (stems_paths or {}).items():
        if NOT_MEASURED.search(name):
            continue
        path = resolve_file_path(path) or path
        if path and os.path.exists(path):
            found[name] = path
    return found


def measure(stems_paths: Dict[str, str], beat_times: List[float]) -> Optional[Dict]:
    """
    {'version', 'times': [beat starts..., end], 'stems': {name: {'level': [dB per beat],
    'active': [share of the beat the stem sounds]}}}. Levels are relative to the stem's
    own 95th percentile, so 0 dB is "as loud as this stem gets" whatever the mix.
    """
    from core.config import get_ffmpeg_path
    paths = _resolved(stems_paths)
    beats = [float(t) for t in beat_times or []]
    if not paths or len(beats) < 8:
        return None
    ffmpeg = get_ffmpeg_path()
    ffmpeg = ffmpeg if ffmpeg and os.path.isfile(str(ffmpeg)) else 'ffmpeg'
    period = float(np.median(np.diff(beats)))
    times = beats + [beats[-1] + period]
    stems = {}
    for name, path in sorted(paths.items()):
        y = _decode(path, ffmpeg)
        if y is None or len(y) < 4 * FRAME:
            continue
        count = 1 + (len(y) - FRAME) // HOP
        frames = np.lib.stride_tricks.sliding_window_view(y, FRAME)[::HOP][:count]
        power = np.mean(frames.astype(np.float64) ** 2, axis=1)
        loud = float(np.percentile(power, 95))
        if loud < 1e-9:
            continue        # an empty stem
        edges = np.searchsorted(np.arange(count) * HOP / RATE, times)
        level, active = [], []
        for b in range(len(beats)):
            span = power[edges[b]:edges[b + 1]]
            if not len(span):
                level.append(-90.0)
                active.append(0.0)
                continue
            level.append(round(float(10 * np.log10(max(float(span.mean()), 1e-12) / loud)), 1))
            active.append(round(float(np.mean(span > 0.01 * loud)), 2))
        stems[name] = {'level': level, 'active': active}
    if not stems:
        return None
    return {'version': VERSION, 'times': [round(t, 3) for t in times], 'stems': stems}


def _signature(paths: Dict[str, str], beat_times: List[float]) -> str:
    beats = beat_times or []
    parts = [f"{len(beats)}:{round(float(beats[0]), 3) if beats else 0}:{round(float(beats[-1]), 3) if beats else 0}"]
    for name, path in sorted(paths.items()):
        stat = os.stat(path)
        parts.append(f"{name}:{stat.st_size}:{int(stat.st_mtime)}")
    return '|'.join(parts)


def for_song(stems_paths: Dict[str, str], beat_times: List[float], measure_if_missing: bool = True) -> Optional[Dict]:
    """
    The song's activity: read from the sidecar when it matches the stems and the beat
    grid on disk, measured and saved otherwise. None when there are no stems to read.
    """
    paths = _resolved(stems_paths)
    if not paths:
        return None
    side = os.path.join(os.path.dirname(next(iter(paths.values()))), SIDE_DIR, SIDE_FILE)
    signature = _signature(paths, beat_times)
    try:
        with open(side, encoding='utf-8') as handle:
            stored = json.load(handle)
        if stored.get('version') == VERSION and stored.get('signature') == signature:
            return stored
    except (OSError, ValueError):
        pass
    if not measure_if_missing:
        return None
    activity = measure(stems_paths, beat_times)
    if not activity:
        return None
    activity['signature'] = signature
    try:
        os.makedirs(os.path.dirname(side), exist_ok=True)
        temporary = side + '.tmp'
        with open(temporary, 'w', encoding='utf-8') as handle:
            json.dump(activity, handle, separators=(',', ':'))
        os.replace(temporary, side)
    except OSError as e:
        logger.warning(f"[ACTIVITY] Could not save {side}: {e}")
    return activity


# ---------------------------------------------------------------------------
# Reading it bar by bar
# ---------------------------------------------------------------------------

def per_bar(activity: Optional[Dict], bars: List[Dict]) -> Optional[Dict[str, Dict[str, List[float]]]]:
    """{stem: {'level': [...], 'active': [...]}} for the given bars ({start, end} each)."""
    if not activity or not activity.get('stems') or not bars:
        return None
    times = np.array(activity['times'][:-1])
    out = {}
    for name, data in activity['stems'].items():
        power = 10 ** (np.array(data['level']) / 10.0)
        active = np.array(data['active'])
        level, share = [], []
        for bar in bars:
            inside = (times >= bar['start'] - 0.02) & (times < bar['end'] - 0.02)
            if not inside.any():
                level.append(-90.0)
                share.append(0.0)
                continue
            level.append(float(10 * np.log10(max(float(power[inside].mean()), 1e-9))))
            share.append(float(active[inside].mean()))
        out[name] = {'level': level, 'active': share}
    return out


def sung_flags(stems: Optional[Dict]) -> Optional[List[bool]]:
    """Per bar: the lead voice sings. None without a vocal stem."""
    voice = [v for name, v in (stems or {}).items() if 'vocal' in name.lower() and 'back' not in name.lower()]
    if not voice:
        return None
    count = len(voice[0]['level'])
    return [any(v['active'][i] >= SUNG_ACTIVE or v['level'][i] >= SUNG_LEVEL for v in voice) for i in range(count)]


def solo_flags(stems: Optional[Dict], sung: Optional[List[bool]]) -> List[List[str]]:
    """
    Per bar: the stems taking a solo there, the loudest first ([] = none). A stem solos
    where nobody sings and it plays well above the level it has under the voice.
    """
    if not stems or not sung:
        return [[] for _ in (sung or [])]
    count = len(sung)
    under_voice = [i for i in range(count) if sung[i]] or list(range(count))
    usual = {name: sorted(stems[name]['level'][i] for i in under_voice)[len(under_voice) // 2]
             for name in LEAD_STEMS if name in stems}
    flags: List[List[str]] = []
    for i in range(count):
        standing = []
        if not sung[i]:
            for name, floor in usual.items():
                data = stems[name]
                if (data['level'][i] - floor >= SOLO_STANDOUT and data['active'][i] >= SOLO_ACTIVE
                        and data['level'][i] >= SOLO_LEVEL):
                    standing.append((data['level'][i], name))
        flags.append([name for _, name in sorted(standing, reverse=True)])
    # A one-bar hole inside a solo is a breath; fewer than SOLO_MIN_BARS is a fill.
    for i in range(1, count - 1):
        if not flags[i] and flags[i - 1] and flags[i + 1] and not sung[i]:
            flags[i] = list(flags[i - 1])
    i = 0
    while i < count:
        j = i
        while j < count and bool(flags[j]) == bool(flags[i]):
            j += 1
        if flags[i] and j - i < SOLO_MIN_BARS:
            for k in range(i, j):
                flags[k] = []
        i = j
    return flags


def solo_spans(activity: Optional[Dict], beat_times: List[float], beat_positions: List[int]) -> List[Tuple[float, float, List[str]]]:
    """
    [(start, end, [stems])] of the solos, in seconds. The stems are every one that stands
    out for a quarter of the span or more, the most present first. Bars are counted from
    the stored downbeats (their phase does not matter here).
    """
    beats = [float(t) for t in beat_times or []]
    if not activity or len(beats) < 8:
        return []
    positions = [int(p) for p in beat_positions or []]
    if len(positions) != len(beats):
        positions = [(i % 4) + 1 for i in range(len(beats))]
    starts = [t for t, p in zip(beats, positions) if p == 1] or beats[::4]
    period = float(np.median(np.diff(beats)))
    bars = [{'start': a, 'end': b} for a, b in zip(starts, starts[1:] + [beats[-1] + period])]
    stems = per_bar(activity, bars)
    flags = solo_flags(stems, sung_flags(stems))
    spans, i = [], 0
    while i < len(flags):
        j = i
        while j < len(flags) and bool(flags[j]) == bool(flags[i]):
            j += 1
        if flags[i]:
            present: Dict[str, int] = {}
            for k in range(i, j):
                for name in flags[k]:
                    present[name] = present.get(name, 0) + 1
            names = [n for n, v in sorted(present.items(), key=lambda kv: -kv[1]) if v >= 0.25 * (j - i)]
            spans.append((bars[i]['start'], bars[j - 1]['end'], names))
        i = j
    return spans
