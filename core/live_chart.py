"""
Live chart: the whole song on ONE page, one cell per bar, to read on a music stand
while playing. Where core/chord_chart.py copies the detection beat by beat under the
lyrics, this one cleans it into what a band writes on paper:

  1. one chord per bar (the one that fills most of it); a passing chord shorter than a
     bar between two bars of the same chord is dropped, a change that arrives at the end
     of a bar and stays is written on the next bar, two chords are kept in a bar only
     when both belong to it;
  2. the bars are cut into phrases of 16, 8 or 4 bars at the length and offset where the
     song repeats itself most, and phrases that are the same become one part;
  3. passages that come back are made to agree: B in one verse and Bm in the next is one
     chord heard two ways (the majority wins; a contested third leaves the letter alone);
  4. parts are named from what sings and what plays: `activity` says, bar by bar, how
     loud the vocal stem and every instrument stem are. No voice and an instrument well
     above its usual level is a solo, and the stem says which instrument.

build_live_chart() returns plain data; live_chart_pdf.render_live_pdf() draws it.
"""

import re
from collections import Counter
from difflib import SequenceMatcher
from typing import Dict, List, Optional, Tuple

from core import stem_activity
from core.chord_chart import NOTES, _load, bars_from_grid, chord_at, transpose_chord

BARS_PER_ROW = 8
# Two phrases are the same part when this share of their bars has the same root.
SAME_PART = 0.8
# A part repeated with at most this many different bars keeps its name (Couplet 3).
MAX_VARIANT_BARS = 3
# A closing bar where every stem is this far under its loud passages has faded out.
FADED_OUT = -22.0

_FLAT_PC = {'Db': 1, 'Eb': 3, 'Gb': 6, 'Ab': 8, 'Bb': 10}
_NAME_RE = re.compile(r'^([A-G][#b]?)([^/]*)(?:/([A-G][#b]?))?$')
_LETTERS = 'CDEFGAB'
_NATURAL = {'C': 0, 'D': 2, 'E': 4, 'F': 5, 'G': 7, 'A': 9, 'B': 11}
_MAJOR, _MINOR = (0, 2, 4, 5, 7, 9, 11), (0, 2, 3, 5, 7, 8, 10)
_FRENCH = {'C': 'Do', 'D': 'Ré', 'E': 'Mi', 'F': 'Fa', 'G': 'Sol', 'A': 'La', 'B': 'Si'}
# What the band calls the stem that takes a solo.
_INSTRUMENT = {'electric_guitar': 'guitare', 'acoustic_guitar': 'guitare', 'guitar': 'guitare', 'piano': 'piano',
               'organ': 'orgue', 'synth': 'synthé', 'brass': 'cuivres', 'winds': 'sax', 'strings': 'cordes'}
_TITLE_NOISE = re.compile(r'official|officiel|video|vidéo|audio|lyrics?|paroles|clip|\bhd\b|\bhq\b|\b4k\b', re.I)


# ---------------------------------------------------------------------------
# Chord names
# ---------------------------------------------------------------------------

def _pc(note: str) -> Optional[int]:
    if note in _FLAT_PC:
        return _FLAT_PC[note]
    return NOTES.index(note) if note in NOTES else None


def _parts(name: str) -> Tuple[Optional[int], str, Optional[int]]:
    """'D#m/C#' -> (3, 'm', 1); '' or unknown -> (None, '', None)."""
    match = _NAME_RE.match(name or '')
    if not match:
        return None, '', None
    root, quality, bass = match.groups()
    return _pc(root), quality, _pc(bass) if bass else None


def _stage_name(name: Optional[str]) -> str:
    """
    The chord as a rhythm player needs it: its own third or fifth in the bass is the
    same chord (A/C# -> A); a foreign bass note is part of the name (D#m/C#).
    """
    root, quality, bass = _parts(name or '')
    if root is None:
        return ''
    base = NOTES[root] + quality
    if bass is None:
        return base
    third = 3 if quality.startswith('m') and not quality.startswith('maj') else 4
    return base if (bass - root) % 12 in (0, third, 7) else f"{base}/{NOTES[bass]}"


def _root(name: str) -> Optional[int]:
    return _parts(name)[0]


def _is_major(name: str) -> bool:
    return _parts(name)[1] == ''


# ---------------------------------------------------------------------------
# Spelling in the key
# ---------------------------------------------------------------------------

def _scale(tonic: str, pattern) -> Optional[Dict[int, str]]:
    """{pitch class: name} of a scale spelled one letter per degree; None if it needs double accidentals."""
    start, tonic_pc = _LETTERS.index(tonic[0]), _pc(tonic)
    names = {}
    for degree, semitones in enumerate(pattern):
        letter = _LETTERS[(start + degree) % 7]
        pitch = (tonic_pc + semitones) % 12
        accidental = (pitch - _NATURAL[letter] + 6) % 12 - 6
        if abs(accidental) > 1:
            return None
        names[pitch] = letter + ('#' if accidental == 1 else 'b' if accidental == -1 else '')
    return names


def key_spelling(key: str) -> Tuple[Dict[int, str], str]:
    """
    ({pitch class: note name}, key name in French) for 'E minor'. Notes of the key and of
    its parallel key are spelled one letter per degree; the lowered second and fifth are
    flats (Bb, not A#, in E minor). Unknown key: sharps, as stored.
    """
    plain = {i: n for i, n in enumerate(NOTES)}
    tonic, _, mode = (key or '').partition(' ')
    tonic_pc = _pc(tonic)
    if tonic_pc is None:
        return plain, ''
    minor = mode.strip().lower().startswith('min')
    flats = {v: k for k, v in _FLAT_PC.items()}
    best = None
    for name in dict.fromkeys([NOTES[tonic_pc], flats.get(tonic_pc, NOTES[tonic_pc])]):
        own = _scale(name, _MINOR if minor else _MAJOR)
        if own is None:
            continue
        rank = (sum(1 for v in own.values() if len(v) > 1), 0 if 'b' in name or len(name) == 1 else 1)
        if best is None or rank < best[0]:
            best = (rank, name, own)
    if best is None:
        return plain, ''
    _, name, own = best
    table = dict(_scale(name, _MAJOR if minor else _MINOR) or {})
    table.update(own)
    start = _LETTERS.index(name[0])
    for semitones, degree in ((1, 1), (6, 4)):
        pitch = (tonic_pc + semitones) % 12
        if pitch in table:
            continue
        letter = _LETTERS[(start + degree) % 7]
        accidental = (pitch - _NATURAL[letter] + 6) % 12 - 6
        table[pitch] = letter + {0: '', -1: 'b', 1: '#'}[accidental] if abs(accidental) <= 1 else flats.get(pitch, NOTES[pitch])
    for pitch in range(12):
        table.setdefault(pitch, flats.get(pitch, NOTES[pitch]))
        table[pitch] = {'Cb': 'B', 'Fb': 'E', 'E#': 'F', 'B#': 'C'}.get(table[pitch], table[pitch])
    french = _FRENCH[name[0]] + name[1:] + (' mineur' if minor else ' majeur')
    return table, french


def _spell(name: str, table: Dict[int, str]) -> str:
    root, quality, bass = _parts(name)
    if root is None:
        return name
    return table[root] + quality + (f"/{table[bass]}" if bass is not None else '')


# ---------------------------------------------------------------------------
# One chord per bar
# ---------------------------------------------------------------------------

def _beat_names(bars: List[Dict], chords: List[Dict], per_bar: int, transpose: int) -> List[List[str]]:
    """Chord on every beat of every bar, embellishments and passing chords removed."""
    cells = [[transpose_chord(chord_at(chords, t, 'simple') or '', transpose) for t in bar['beats']] for bar in bars]
    flat = [(i, k) for i, row in enumerate(cells) for k in range(len(row))]

    def runs_of():
        runs: List[List] = []      # [name, first, length] over the whole song
        for at, (i, k) in enumerate(flat):
            name = cells[i][k]
            if runs and runs[-1][0] == name:
                runs[-1][2] += 1
            else:
                runs.append([name, at, 1])
        return runs

    def rename(first, length, name):
        for at in range(first, first + length):
            i, k = flat[at]
            cells[i][k] = name

    # Over a pedal: Em | Am/E B/E | Em. Chords that all sit on the root of the chord
    # around them, for less than two bars, are that chord with the upper voices moving.
    runs = runs_of()
    r = 1
    while r < len(runs) - 1:
        pedal, outer = _root(runs[r - 1][0]), runs[r - 1][0]
        end = r
        while end < len(runs) and _parts(runs[end][0])[2] is not None and _parts(runs[end][0])[2] == pedal:
            end += 1
        if end > r and end < len(runs) and runs[end][0] == outer and _parts(outer)[2] is None:
            length = sum(run[2] for run in runs[r:end])
            if length < 2 * per_bar:
                rename(runs[r][1], length, outer)
                runs = runs_of()
                continue
        r += 1

    for i, row in enumerate(cells):
        cells[i] = [_stage_name(name) for name in row]
    # X Y X with Y shorter than a bar and not starting on a bar line: a neighbour chord
    # on the way back to X (a chord that starts a bar is meant, however short).
    runs = runs_of()
    for r in range(1, len(runs) - 1):
        name, first, length = runs[r]
        on_bar_line = flat[first][1] == 0
        if name and runs[r - 1][0] and runs[r - 1][0] == runs[r + 1][0] and length < per_bar and not on_bar_line:
            rename(first, length, runs[r - 1][0])
            runs[r][0] = runs[r - 1][0]
    return cells


def _main_of(cells: List[str]) -> str:
    named = [c for c in cells if c]
    return Counter(named).most_common(1)[0][0] if named else ''


def _reduce_bar(cells: List[str], before: str, after: str, in_key: Optional[set] = None) -> Dict:
    """
    {'chord', 'split', 'doubt'} of one bar. `chord` is what the bar is (and what it is
    compared by); `split` = (first, second) when two chords share it. `in_key`: the
    chords of the key, which win when one root is heard two ways for the same time.
    """
    runs: List[List] = []
    heard: List[Counter] = []
    for name in cells:
        if not name:
            continue
        if runs and _root(runs[-1][0]) == _root(name):        # B then Bm: one chord, heard two ways
            runs[-1][1] += 1
            heard[-1][name] += 1
            top = max(heard[-1].values())
            tied = [n for n, v in heard[-1].items() if v == top]
            runs[-1][0] = next((n for n in tied if in_key and n in in_key), tied[0])
        else:
            runs.append([name, 1])
            heard.append(Counter([name]))
    if not runs:
        return {'chord': '', 'split': None, 'doubt': False}
    total = sum(n for _, n in runs)
    doubt = False
    # The previous bar's chord still ringing on the first beat.
    if len(runs) > 1 and runs[0][0] == before and runs[0][1] * 2 < total:
        runs.pop(0)
    # The next bar's chord arriving early: an anticipation, it belongs to the next bar.
    if len(runs) > 1 and runs[-1][0] == after and runs[-1][1] * 2 <= total:
        doubt = runs[-1][1] * 2 == total
        runs.pop()
    if len(runs) > 2:
        keep = sorted(sorted(range(len(runs)), key=lambda i: -runs[i][1])[:2])
        runs = [runs[i] for i in keep]
        doubt = True
    if len(runs) == 1:
        return {'chord': runs[0][0], 'split': None, 'doubt': doubt}
    first, second = runs
    main = second[0] if second[1] > first[1] else first[0]
    return {'chord': main, 'split': (first[0], second[0]), 'doubt': doubt}


# ---------------------------------------------------------------------------
# Voice, instruments, solos
# ---------------------------------------------------------------------------

def _sung_from_lyrics(bars: List[Dict], lyrics: List[Dict]) -> List[Optional[bool]]:
    """Per bar: words start in it. All None when the song has no lyrics (nothing is known)."""
    words = [float(w.get('start') or 0) for line in lyrics for w in (line.get('words') or [line])]
    if not words:
        return [None] * len(bars)
    return [any(bar['start'] <= t < bar['end'] for t in words) for bar in bars]


# ---------------------------------------------------------------------------
# Parts
# ---------------------------------------------------------------------------

def _similar(a: List[Dict], b: List[Dict]) -> float:
    if not a or len(a) != len(b):
        return 0.0
    return sum(1 for x, y in zip(a, b) if _root(x['chord']) is not None and _root(x['chord']) == _root(y['chord'])) / len(a)


def _exact_twins(tokens: List[Dict], length: int, offset: int) -> int:
    """Bars lying in a `length`-bar window (cut from `offset`) that comes back with the very same roots."""
    keys = [tuple(_root(t['chord']) for t in tokens[s:s + length])
            for s in range(offset % length, len(tokens) - length + 1, length)]
    seen = Counter(keys)
    return sum(length for key in keys if seen[key] > 1 and None not in key)


def _phrase_grid(tokens: List[Dict], hints: Optional[List[int]] = None) -> Tuple[int, int]:
    """
    (phrase length, offset of the first phrase). The length is the longest one at which
    the song repeats itself; the offset is the one that cuts it into the most EXACT
    repeats, at that length and at its half and quarter: musical units come back whole,
    while a window straddling two units mixes the end of one with the start of the next
    and only ever comes back "nearly". `hints` are bars where a part starts for sure (a
    solo begins).
    """
    n = len(tokens)
    for length in (16, 8, 4):
        if n < 2 * length:
            continue
        best = None
        for offset in range(length):
            starts = list(range(offset, n - length + 1, length))
            twin = [0.0] * len(starts)
            for i in range(len(starts)):
                for j in range(i + 1, len(starts)):
                    likeness = _similar(tokens[starts[i]:starts[i] + length], tokens[starts[j]:starts[j] + length])
                    if likeness >= SAME_PART:
                        twin[i], twin[j] = max(twin[i], likeness), max(twin[j], likeness)
            covered = sum(1 for t in twin if t) * length
            if covered < 0.45 * n:
                continue
            levels = [size for size in (length, length // 2, length // 4) if size >= 4]
            score = (sum(_exact_twins(tokens, size, offset) for size in levels)
                     + length * sum(1 for h in hints or [] if (h - offset) % length == 0)
                     + 0.01 * sum(twin) * length)
            if best is None or score > best[0]:
                best = (score, offset)
        if best:
            return length, best[1]
    return (8 if n >= 16 else 4), 0


def _consensus(names: List[str], key_tonic: Optional[int], key_minor: bool, to_tonic: bool = False) -> str:
    """
    One name for the same chord heard several ways across repeats (all share a root).
    `to_tonic`: the chord leads to the tonic in most of these repeats.
    """
    counts = Counter(names)
    top, votes = counts.most_common(1)[0]
    root = _root(top)
    if root is None or len(counts) == 1:
        return top
    plain = NOTES[root]
    majors = sum(v for k, v in counts.items() if _is_major(k)) / len(names)
    # The fifth degree of a minor key is a dominant: major as soon as the takes hesitate,
    # and on a single major take when it resolves onto the tonic (a B7 with its sharp
    # ninth reads as Bm half of the time).
    if key_minor and key_tonic is not None and root == (key_tonic + 7) % 12 and majors >= (0.01 if to_tonic else 0.4):
        return plain
    if votes * 2 > len(names):
        return top
    return plain      # contested third: the letter alone, as a band writes a power chord


def _harmonise(tokens: List[Dict], groups: List[List[int]], key_tonic: Optional[int], key_minor: bool):
    """groups: bar indices that are the same bar of a repeated passage."""
    for group in groups:
        by_root: Dict[int, List[int]] = {}
        for i in group:
            root = _root(tokens[i]['chord'])
            if root is not None:
                by_root.setdefault(root, []).append(i)
        for members in by_root.values():
            if len(members) < 2:
                continue
            resolving = sum(1 for i in members if i + 1 < len(tokens) and _root(tokens[i + 1]['chord']) == key_tonic)
            name = _consensus([tokens[i]['chord'] for i in members], key_tonic, key_minor, resolving * 2 > len(members))
            for i in members:
                token = tokens[i]
                if token['split']:
                    token['split'] = tuple(name if part == token['chord'] else part for part in token['split'])
                token['chord'] = name
                token['doubt'] = False      # confirmed by another take of the same bar


def _find_loop(tokens: List[Dict]) -> Optional[Tuple[int, int]]:
    """(unit length, repeats) of a short loop the passage opens with, at least 3 turns."""
    best = None
    for unit in (2, 4, 8):
        blocks = [tokens[i:i + unit] for i in range(0, len(tokens) - unit + 1, unit)]
        if len(blocks) < 3:
            continue
        usual = [Counter(_root(b[k]['chord']) for b in blocks).most_common(1)[0][0] for k in range(unit)]
        if len(set(usual)) < 2:
            continue
        turns = 0
        for block in blocks:
            if sum(1 for k in range(unit) if _root(block[k]['chord']) == usual[k]) < 0.75 * unit:
                break
            turns += 1
        if turns >= 3 and (best is None or unit * turns > best[0] * best[1]):
            best = (unit, turns)
    return best


def _cell(token: Dict, table: Dict[int, str], diff: bool = False) -> Dict:
    return {'text': _spell(token['chord'], table),
            'split': tuple(_spell(p, table) for p in token['split']) if token['split'] else None,
            'doubt': bool(token['doubt']), 'diff': diff}


def _rows(cells: List[Dict]) -> List[List[Dict]]:
    return [cells[i:i + BARS_PER_ROW] for i in range(0, len(cells), BARS_PER_ROW)] or [[]]


def _lyrics_text(lyrics: List[Dict], start: float, end: float) -> str:
    words = []
    for line in lyrics:
        for w in line.get('words') or [{'word': line.get('text', ''), 'start': line.get('start', 0)}]:
            if start <= float(w.get('start') or 0) < end:
                words.append(re.sub(r'[^\w]+', '', str(w.get('word') or '').lower()))
    return ' '.join(w for w in words if w)


def _title_parts(title: str, meta: Dict) -> Tuple[str, str]:
    """('IT'S PROBABLY ME', 'Sting feat. Eric Clapton · Original Promo') from the stored title."""
    text = (title or '').strip()
    extras = [e.strip() for e in re.findall(r'[\(\[]([^\)\]]*)[\)\]]', text)]
    text = re.sub(r'\s*[\(\[][^\)\]]*[\)\]]', '', text).split('|')[0].strip()
    artist, _, track = text.partition(' - ')
    if not track:
        artist, track = (meta.get('artist') or ''), text
    featuring = [e for e in extras if re.match(r'(feat|ft)\b', e, re.I)]
    notes = [e for e in extras if e not in featuring and e and not _TITLE_NOISE.search(e)]
    if featuring:
        artist = f"{artist} feat. {re.sub(r'^(feat|ft)[. ]*', '', featuring[0], flags=re.I)}".strip()
    return track.strip() or text, ' · '.join([p for p in [artist.strip()] + notes if p])


# ---------------------------------------------------------------------------
# The chart
# ---------------------------------------------------------------------------

def build_live_chart(row: Dict, transpose: int = 0, activity: Optional[Dict] = None) -> Dict:
    """
    Live chart data from a global_downloads row. `activity` is the song's stem activity
    (core.stem_activity.for_song); without it the lyrics say where the song is sung and
    no solo can be told from a verse.
    """
    chords = sorted(_load(row.get('chords_data'), []), key=lambda c: c.get('timestamp', 0))
    lyrics = [s for s in _load(row.get('lyrics_data'), []) if (s.get('text') or '').strip()]
    beat_times = _load(row.get('beat_times'), [])
    beat_positions = _load(row.get('beat_positions'), [])
    meta = _load(row.get('media_metadata'), {}) or {}
    period = (beat_times[-1] - beat_times[0]) / (len(beat_times) - 1) if len(beat_times) > 1 else 0.5
    duration = (beat_times[-1] + period) if beat_times else max([c['timestamp'] for c in chords] + [0]) + 4.0
    bars, per_bar = bars_from_grid(beat_times, beat_positions, duration, row.get('detected_bpm'), chords)

    key = row.get('detected_key') or ''
    if key and transpose:
        tonic, _, mode = key.partition(' ')
        key = f"{transpose_chord(tonic, transpose)} {mode}".strip()
    table, key_french = key_spelling(key)
    key_tonic, key_minor = _pc(key.partition(' ')[0]), 'min' in key.lower()

    # 1. One chord per bar; the count-in goes.
    cells = _beat_names(bars, chords, per_bar, transpose)
    mains = [_main_of(c) for c in cells]
    in_key = set()
    if key_tonic is not None:
        degrees = ((0, 'm'), (3, ''), (5, 'm'), (7, 'm'), (8, ''), (10, '')) if key_minor else \
                  ((0, ''), (2, 'm'), (4, 'm'), (5, ''), (7, ''), (9, 'm'))
        in_key = {NOTES[(key_tonic + semitones) % 12] + quality for semitones, quality in degrees}
    tokens = []
    for i, bar_cells in enumerate(cells):
        token = _reduce_bar(bar_cells, tokens[-1]['chord'] if tokens else '',
                            mains[i + 1] if i + 1 < len(mains) else '', in_key)
        tokens.append(token)
    first = next((i for i, t in enumerate(tokens) if t['chord']), len(tokens))
    tokens, bars = tokens[first:], bars[first:]
    stems = stem_activity.per_bar(activity, bars)
    if stems:
        faded = 0
        while faded < len(tokens) - 1 and max(v['level'][len(tokens) - 1 - faded] for v in stems.values()) < FADED_OUT:
            faded += 1
        if faded:
            tokens, bars = tokens[:len(tokens) - faded], bars[:len(bars) - faded]
            stems = stem_activity.per_bar(activity, bars)
    sung = stem_activity.sung_flags(stems) or _sung_from_lyrics(bars, lyrics)
    solos = stem_activity.solo_flags(stems, sung) if stems and None not in sung else [[] for _ in bars]
    lead = [names[0] if names else '' for names in solos]
    knows_voice = any(s is not None for s in sung)

    # 2. Phrases and the parts they belong to.
    hints = [i for i in range(1, len(lead)) if lead[i] and not lead[i - 1]]      # a solo begins
    length, offset = _phrase_grid(tokens, hints)
    starts = list(range(offset, len(tokens) - length + 1, length))
    references: List[int] = []                 # first phrase of each part
    part_of: List[int] = []
    for s in starts:
        found = next((p for p, ref in enumerate(references)
                      if _similar(tokens[s:s + length], tokens[ref:ref + length]) >= SAME_PART), None)
        if found is None:
            references.append(s)
            found = len(references) - 1
        part_of.append(found)
    members = Counter(part_of)
    last_repeated = max((k for k, p in enumerate(part_of) if members[p] > 1), default=-1)
    ending_from = starts[last_repeated] + length if last_repeated >= 0 else (offset if starts else 0)
    if last_repeated < 0:
        starts, part_of = [], []
    else:
        starts, part_of = starts[:last_repeated + 1], part_of[:last_repeated + 1]

    # 3. Repeats agree with each other: bar k of every phrase of a part, and every
    #    four-bar group that comes back with the same roots anywhere in the song.
    groups = [[s + k for s, p in zip(starts, part_of) if p == part] for part in set(part_of) for k in range(length)]
    windows: Dict[Tuple, List[int]] = {}
    for s in range(offset % 4, len(tokens) - 3, 4):
        windows.setdefault(tuple(_root(t['chord']) for t in tokens[s:s + 4]), []).append(s)
    groups += [[s + k for s in found] for found in windows.values() if len(found) > 1 for k in range(4)]
    _harmonise(tokens, groups, key_tonic, key_minor)

    # 4. Blocks in song order: intro, phrases, ending.
    def share(values, a, b):
        span = values[a:b]
        return sum(1 for v in span if v) / len(span) if span else 0.0

    blocks: List[Dict] = []
    if offset and (starts or ending_from > 0):
        blocks.append({'kind': 'intro', 'a': 0, 'b': offset if starts else ending_from})
    for s, part in zip(starts, part_of):
        solo = share(lead, s, s + length) >= 0.5
        is_sung = share(sung, s, s + length) >= 0.3 if knows_voice else None
        blocks.append({'kind': 'phrase', 'a': s, 'b': s + length, 'part': part, 'solo': solo, 'sung': is_sung})
    if ending_from < len(tokens) and (starts or not blocks):
        blocks.append({'kind': 'ending', 'a': ending_from, 'b': len(tokens)})

    # 5. Names. A part sung more than once with the same words is a chorus, the first
    #    other one a verse; a part sung once is a bridge; an unsung phrase is an intro
    #    before the first words, a solo after.
    first_sung = next((k for k, b in enumerate(blocks) if b.get('sung')), None)
    part_name: Dict[int, str] = {}
    have = set()
    for part in dict.fromkeys(b['part'] for b in blocks if b['kind'] == 'phrase'):
        takes = [b for b in blocks if b['kind'] == 'phrase' and b['part'] == part and (b['sung'] or b['sung'] is None) and not b['solo']]
        if not takes:
            continue
        texts = [_lyrics_text(lyrics, bars[b['a']]['start'], bars[b['b'] - 1]['end']) for b in takes]
        same_words = len(takes) > 1 and any(
            SequenceMatcher(None, texts[i], texts[j]).ratio() >= 0.6
            for i in range(len(texts)) for j in range(i + 1, len(texts)) if texts[i] and texts[j])
        if len(takes) > 1 and same_words and 'Refrain' not in have:
            name = 'Refrain'
        elif 'Couplet' not in have and (len(takes) > 1 or not have):
            name = 'Couplet'
        elif len(takes) > 1 and 'Refrain' not in have:
            name = 'Refrain'
        else:
            name = 'Pont'
        have.add(name)
        part_name[part] = name

    sections: List[Dict] = []
    takes_seen: Counter = Counter()
    legend = []
    for k, block in enumerate(blocks):
        a, b = block['a'], block['b']
        span = tokens[a:b]
        if block['kind'] == 'intro':
            sections.append({'type': 'intro', 'name': 'Intro', 'bars': b - a, 'repeat': 1, 'tokens': span,
                             'rows': _rows([_cell(t, table) for t in span]), 'notes': {}})
            continue
        if block['kind'] == 'ending':
            section = {'type': 'outro', 'name': 'Final', 'bars': b - a, 'repeat': 1, 'tokens': span, 'notes': {}}
            loop = _find_loop(span)
            cells_out = [_cell(t, table) for t in span]
            if loop:
                unit, turns = loop
                usual = []
                for pos in range(unit):
                    names = [span[t * unit + pos]['chord'] for t in range(turns)]
                    root = Counter(_root(n) for n in names).most_common(1)[0][0]
                    name = _consensus([n for n in names if _root(n) == root], key_tonic, key_minor)
                    usual.append(_cell({'chord': name, 'split': None, 'doubt': False}, table))
                rest = span[unit * turns:]
                held = 0
                while len(rest) - held >= 2 and rest[-1 - held]['chord'] == rest[-2 - held]['chord'] and not rest[-1 - held]['split']:
                    held += 1
                rest = rest[:len(rest) - held]
                # One more turn that stops early (a fade): same chords as the loop's start.
                cut_short = 0 < len(rest) < unit and not held and all(
                    _root(t['chord']) == _root(span[k]['chord']) for k, t in enumerate(rest))
                rest_cells = [dict(usual[k]) for k in range(len(rest))] if cut_short else [_cell(t, table) for t in rest]
                section['rows'] = [usual] + (_rows(rest_cells) if rest_cells else [])
                if unit <= 4:
                    section['notes'] = {0: f"tourner {turns} fois"}     # written beside the short row
                else:
                    section['repeat'] = turns
                if rest_cells and (held or cut_short):
                    last = rest_cells[-1]['text']
                    section['notes'][len(section['rows']) - 1] = f"fin sur {last}" if cut_short else f"{last} tenu jusqu'à la fin"
                section['loop'] = True
            else:
                section['rows'] = _rows(cells_out)
            sections.append(section)
            continue

        part = block['part']
        base = part_name.get(part)
        reference = tokens[references[part]:references[part] + length]
        differs = [i for i in range(length) if span[i]['chord'] != reference[i]['chord']]
        if block['solo'] or (block['sung'] is False and first_sung is not None and k > first_sung):
            instrument = ''
            if block['solo']:
                stem = Counter(x for x in lead[a:b] if x).most_common(1)[0][0]
                instrument = _INSTRUMENT.get(stem, '')
            section = {'type': 'solo', 'name': 'Solo', 'detail': instrument, 'key': ('solo', tuple(t['chord'] for t in span))}
            cells_out = [_cell(t, table) for t in span]
        elif block['sung'] is False and (first_sung is None or k < first_sung):
            section = {'type': 'intro', 'name': 'Intro', 'key': ('intro', tuple(t['chord'] for t in span))}
            cells_out = [_cell(t, table) for t in span]
        else:
            base = base or 'Pont'
            kind = {'Couplet': 'verse', 'Refrain': 'chorus', 'Pont': 'bridge'}[base]
            takes_seen[part] += 1
            take = takes_seen[part]
            variant = 0 < len(differs) <= MAX_VARIANT_BARS and take > 1
            name = f"{base} {take}" if take > 1 and (variant or base == 'Couplet') else base
            cells_out = [_cell(t, table, diff=variant and i in differs) for i, t in enumerate(span)]
            if variant:
                changes = list(dict.fromkeys(
                    f"{_spell(span[i]['chord'], table)} au lieu de {_spell(reference[i]['chord'], table)}" for i in differs))
                article = {'Couplet': 'le couplet', 'Refrain': 'le refrain', 'Pont': 'le pont'}[base]
                legend.append(f"Différence avec {article} : {', '.join(changes)}")
            section = {'type': kind, 'name': name, 'base': base, 'key': (part, tuple(t['chord'] for t in span))}
        section.update(bars=b - a, repeat=1, tokens=span, rows=_rows(cells_out), notes={})
        previous = sections[-1] if sections else None
        if previous and previous.get('key') == section['key'] and previous['type'] == section['type']:
            previous['repeat'] += 1          # the same passage again: one part, played N times
            continue
        sections.append(section)

    form = ' · '.join(s['name'] + (f" ×{s['repeat']}" if s['repeat'] > 1 else '') for s in sections)
    for s in sections:
        s.pop('tokens', None)
        s.pop('key', None)
    title, subtitle = _title_parts(row.get('title') or row.get('video_id') or '', meta)
    bpm = row.get('detected_bpm')
    return {
        'title': title, 'subtitle': subtitle, 'key': key_french,
        'bpm': int(round(float(bpm))) if bpm else None, 'signature': f"{per_bar}/4",
        'sections': sections, 'form': form, 'legend': list(dict.fromkeys(legend)),
        'doubts': any(c['doubt'] for s in sections for r in s['rows'] for c in r),
    }
