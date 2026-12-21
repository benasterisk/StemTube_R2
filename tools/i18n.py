#!/usr/bin/env python3
"""The interface languages: what the code says, and what the dictionaries hold.

    python tools/i18n.py            texts of the interface that have no translation yet
    python tools/i18n.py check      placeholders and tags of every dictionary
    python tools/i18n.py stamp      new DICT_VERSION in static/js/i18n.js (after editing
                                    a dictionary: browsers keep theirs until it changes)
    python tools/i18n.py list       every text found, one per line

The interface is written in English; static/js/i18n.js replaces each text by its
entry in static/i18n/<language>.json, keyed by the English text as the page
holds it. This script reads the templates, the scripts they load and the
server messages, and normalises every text the way i18n.js looks it up: runs
of whitespace become one space, each run-time value becomes {0}, {1}..., and a
block mixing text with <strong>, <a>... becomes one text with <1>...</1> tags.

It cannot see everything (a text built piece by piece, a name sent by the
server): open the page with localStorage.stemtube_i18n_debug = "1" and read
StemTubeI18n.missing to list what a screen shows without a translation.
"""
import ast
import json
import os
import re
import sys
from html.parser import HTMLParser

TEXT_ATTRS = ("title", "placeholder", "aria-label", "alt", "data-tooltip",
              "data-title", "data-tip", "label", "data-label", "data-placeholder")
PH = "\x00"          # one run-time value, before numbering

NOT_TEXT_WORDS = set("""
Enter Escape Tab Backspace Delete ArrowLeft ArrowRight ArrowUp ArrowDown Space
Shift Control Alt Meta Home End PageUp PageDown Object Array String Number
Boolean Function Promise Error TypeError RangeError Symbol Map Set Date Math
JSON Infinity NaN Content Accept Authorization Bearer Basic Module Blob File
Arial Helvetica Verdana Inter Roboto Segoe Courier Georgia Tahoma Monaco Menlo
Consolas Impact Times
""".split())

SKIP_CALLS = re.compile(
    r"(^|\.)(log|warn|debug|info|error|trace|group|groupCollapsed|time|timeEnd|assert)$")
CONSOLE = re.compile(r"^(console|logger|log|Logger|window\.console)\.")
LOGGISH = re.compile(r"(^|\.)(log|debug|warn|trace|debugLog|logDebug|_log|logInfo|logError|"
                     r"logWarning|logEvent|logUserAction|logApiCall|sendLog|dbg)$")
CODE_CALLS = set("""
querySelector querySelectorAll getElementById getElementsByClassName
getElementsByTagName addEventListener removeEventListener createElement
createElementNS getAttribute hasAttribute removeAttribute closest matches
getItem setItem removeItem fetch require getContext postMessage on off once
emit dispatchEvent CustomEvent Event URL URLSearchParams RegExp get has delete
append set includes startsWith endsWith indexOf split join replace replaceAll
match test getPropertyValue setProperty removeProperty add remove toggle
contains insertAdjacentHTML insertAdjacentElement insertAdjacentText
createObjectURL open registerProcessor AudioWorkletNode addModule define
getElementsByName item namedItem import importScripts hasOwnProperty
toLocaleString toLocaleDateString toLocaleTimeString Worker postJSON getJSON
canPlayType isTypeSupported padStart padEnd localeCompare call apply bind
""".split())
STRONG_CALLS = re.compile(
    r"(^|\.)(alert|confirm|prompt|showToast|toast|showError|showSuccess|showWarning|"
    r"showStatus|setStatus|updateStatus|showMessage|notify|showNotification|"
    r"showLoading|setLoadingText|showOfflineBanner|createTextNode|setText|"
    r"showProgress|updateProgress|say|announce)$")
STRONG_ASSIGN = re.compile(
    r"\.(textContent|innerText|innerHTML|outerHTML|title|placeholder|ariaLabel|alt|"
    r"label|text|message|statusText)\s*(\+?=|\|\|=)\s*(\(?\s*[\w.$!?()\[\] ]*[?:]\s*)*$")
SET_ATTR_TEXT = re.compile(
    r"setAttribute\(\s*['\"](title|placeholder|aria-label|alt|data-tooltip|data-title)['\"]\s*,\s*$")


def norm(s):
    return re.sub(r"\s+", " ", s).strip()


def number(s):
    """Turn each PH into {0}, {1}... and tidy."""
    s = norm(s)
    out, k = [], 0
    for ch in s:
        if ch == PH:
            out.append("{%d}" % k)
            k += 1
        else:
            out.append(ch)
    return "".join(out)


def looks_like_text(raw, strong):
    """raw still carries PH markers."""
    t = norm(raw)
    core = t.replace(PH, " ")
    core_n = norm(core)
    if len(core_n) < 2:
        return False
    words = re.findall(r"[^\W\d_]+", core_n, re.UNICODE)
    if not words:
        return False
    longest = max(len(w) for w in words)
    nletters = sum(len(w) for w in words)
    if longest < 2 or nletters < 3:
        return False
    if core_n in NOT_TEXT_WORDS and not strong:
        return False
    if re.search(r"\b(class|id|style|href|src|type|data-[\w-]+)=[\"']", core_n):
        return False
    # obvious code / data
    if re.search(r"(=>|\(\)\s*[;{]|&&|\|\||===|!==|</?[a-z]+[ >/]|^\s*<|\bfunction\b\s*\(|"
                 r"\brgba?\(|\bvar\(--|\btranslate[XY]?\(|\bcalc\(|^data:|^blob:|"
                 r"\b(SELECT|INSERT INTO|UPDATE|DELETE FROM|CREATE TABLE|ALTER TABLE|PRAGMA)\b .*"
                 r"\b(FROM|VALUES|SET|TABLE|WHERE|\()|\\[dwsb]|\$\{|%\(|%[sd]\b)", core_n):
        return False
    if re.search(r"^[a-z]+://|^www\.|^/[\w.-]+/|\.(js|css|json|html|png|jpg|svg|mp3|wav|"
                 r"flac|ogg|m4a|webm|mp4|py|db|txt|onnx|ckpt|pth|yaml|yml|mid|sf2|sf3|zip)$", core_n):
        if " " not in core_n:
            return False
    if re.fullmatch(r"[\w$.:#>\[\]=\"'*~^|,()+-]+", core_n) and " " not in core_n:
        # a single token
        if re.search(r"[_#>\[\]=$]|\w\.\w|\w-\w.*-\w|[a-z][A-Z]", core_n) and not strong:
            return False
        if re.search(r"[_#>\[\]=$]|[a-z][A-Z]|\w\.\w", core_n) and "." not in core_n[-1:]:
            if not re.fullmatch(r"[A-Z][\w'’-]*", core_n):
                return False
        if strong:
            return re.fullmatch(r"[^\W\d_][\w'’./&+-]*\s?(\.\.\.|…|!|\?|:|\.)?", core_n) is not None \
                and not re.fullmatch(r"[a-z]+(-[a-z0-9]+)+", core_n)
        return re.fullmatch(r"[A-Z][a-z]{2,}(\.\.\.|…|!|\?|:)?", core_n) is not None
    # several tokens
    if re.search(r"^[.#][\w-]+|[{};]\s*$|^\s*[\w-]+\s*:\s*[\w#.-]+;?$|\bpx\b|!important|"
                 r"^\d+(px|em|rem|%|ms|s)\b|^[a-z-]+\([^)]*\)$", core_n):
        return False
    if re.fullmatch(r"([a-z][\w-]*\s+)+[a-z][\w-]*", core_n) and not strong:
        # all-lowercase word list: class lists, event lists, css values
        return False
    ratio = (nletters + core_n.count(" ")) / max(1, len(core_n))
    if ratio < 0.6:
        return False
    if strong:
        return True
    if not re.match(r"[A-Z¿¡\"'(]", core_n) and not re.match(r"[A-Z]", re.sub(r"^[^\w\s]+\s*", "", core_n)) \
            and PH not in t[:1]:
        return False
    if longest < 3:
        return False
    return True


class Collector:
    def __init__(self):
        self.items = {}      # text -> {"src": set(), "strong": bool, "kinds": set()}

    def add(self, raw, origin, strong, kind):
        if raw is None:
            return
        if not looks_like_text(raw, strong):
            return
        t = norm(raw)
        # trim placeholders glued to the edges only when nothing else is left
        text = number(t)
        if not re.search(r"[^\W\d_]{2}", re.sub(r"\{\d+\}", "", text), re.UNICODE):
            return
        if len(text) > 600:
            return
        e = self.items.setdefault(text, {"src": set(), "strong": False, "kinds": set()})
        e["src"].add(origin)
        e["strong"] = e["strong"] or strong
        e["kinds"].add(kind)

    def add_rich(self, raw, origin):
        text = norm(raw)
        e = self.items.setdefault(text, {"src": set(), "strong": True, "kinds": set()})
        e["src"].add(origin)
        e["kinds"].add("rich")


# ----------------------------------------------------------------- HTML

VOID = set("area base br col embed hr img input link meta param source track wbr".split())
RICH_INLINE = set("strong b em u code kbd mark small sub sup a i span".split())
RICH_BARE = set("i span".split())      # only without class


class _Node:
    __slots__ = ("tag", "attrs", "children", "line", "text")

    def __init__(self, tag=None, attrs=None, line=0, text=None):
        self.tag, self.attrs, self.line, self.text = tag, attrs or {}, line, text
        self.children = []


class _Tree(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = _Node("#root")
        self.stack = [self.root]
        self.raw = None

    def handle_starttag(self, tag, attrs):
        n = _Node(tag, dict((k, v if v is not None else "") for k, v in attrs), self.getpos()[0])
        self.stack[-1].children.append(n)
        if tag in ("script", "style"):
            self.raw = n
            self.stack.append(n)
        elif tag not in VOID:
            self.stack.append(n)

    def handle_startendtag(self, tag, attrs):
        n = _Node(tag, dict((k, v if v is not None else "") for k, v in attrs), self.getpos()[0])
        self.stack[-1].children.append(n)

    def handle_endtag(self, tag):
        for i in range(len(self.stack) - 1, 0, -1):
            if self.stack[i].tag == tag:
                del self.stack[i:]
                break
        self.raw = None

    def handle_data(self, data):
        self.stack[-1].children.append(_Node(None, None, self.getpos()[0], data))


def _simple_inline(n):
    """An inline element that only carries text: part of a rich block."""
    if n.tag not in RICH_INLINE or "id" in n.attrs:
        return False
    if n.tag in RICH_BARE and "class" in n.attrs:
        return False
    if not n.children or any(c.tag is not None for c in n.children):
        return False
    return bool("".join(c.text for c in n.children).strip())


def _edge_icon(n):
    return n.tag in ("i", "span", "svg", "img") and not any(
        (c.tag is None and c.text.strip()) for c in n.children) and n.tag is not None


def rich_key(el):
    """The key of a block mixing text and simple inline elements, else None."""
    kids = [c for c in el.children if not (c.tag is None and not c.text)]
    # an icon before or after the sentence stays where it is
    blank = lambda c: c.tag is None and not c.text.strip()
    icon = lambda c: c.tag is not None and not _simple_inline(c) and _edge_icon(c)
    while True:
        at = next((i for i, c in enumerate(kids) if not blank(c)), None)
        if at is not None and icon(kids[at]):
            kids = kids[at + 1:]
        else:
            break
    while True:
        at = next((i for i in range(len(kids) - 1, -1, -1) if not blank(kids[i])), None)
        if at is not None and icon(kids[at]):
            kids = kids[:at]
        else:
            break
    parts, n_el, has_text = [], 0, False
    for c in kids:
        if c.tag is None:
            parts.append(c.text)
            if c.text.strip():
                has_text = True
        elif _simple_inline(c):
            n_el += 1
            parts.append("<%d>%s</%d>" % (n_el, "".join(x.text for x in c.children), n_el))
        else:
            return None
    if n_el < 1 or not (has_text or n_el >= 2):
        return None
    return "".join(parts)


def _walk(el, col, origin, line0, strong, scripts):
    where = lambda n: "%s:%d" % (origin, line0 + max(1, n.line) - 1)
    for k in TEXT_ATTRS:
        if el.attrs.get(k):
            col.add(el.attrs[k], where(el), strong, "attr")
    if el.tag == "input" and el.attrs.get("type", "").lower() in ("button", "submit", "reset") \
            and el.attrs.get("value"):
        col.add(el.attrs["value"], where(el), strong, "attr")
    if el.tag in ("script", "style"):
        if el.tag == "script" and scripts is not None and not el.attrs.get("src") and \
                el.attrs.get("type", "").lower() in ("", "text/javascript", "module", "application/javascript"):
            scripts.append(("".join(c.text for c in el.children if c.tag is None), line0 + el.line - 1))
        return
    if el.tag in ("textarea", "noscript"):
        return
    key = rich_key(el) if el.tag != "#root" else None
    if key is not None and PH not in key and re.search(r"[^\W\d_]{2}", re.sub(r"</?\d+>", " ", key)):
        col.add_rich(key, where(el))
        for c in el.children:
            if c.tag is not None:
                for k in TEXT_ATTRS:
                    if c.attrs.get(k):
                        col.add(c.attrs[k], where(c), strong, "attr")
        return
    for c in el.children:
        if c.tag is None:
            col.add(c.text, where(c), strong, "html")
        else:
            _walk(c, col, origin, line0, strong, scripts)


def scan_html(src, origin, col, line0=1, strong=True, scripts=None):
    # a fragment cut in the middle of a tag: `" title="Arm">R</button>`
    lt, gt = src.find("<"), src.find(">")
    if gt >= 0 and (lt < 0 or gt < lt):
        src = "<x-cut " + src
    p = _Tree()
    try:
        p.feed(src)
        p.close()
    except Exception as exc:        # a fragment can be anything
        sys.stderr.write("html: %s: %s\n" % (origin, exc))
    _walk(p.root, col, origin, line0, strong, scripts)


def scan_template(path, rel, col):
    src = open(path, encoding="utf-8").read()
    keep_lines = lambda m: "\n" * m.group(0).count("\n")
    src = re.sub(r"\{#.*?#\}", keep_lines, src, flags=re.S)
    src = re.sub(r"\{%.*?%\}", keep_lines, src, flags=re.S)
    src = re.sub(r"\{\{.*?\}\}", lambda m: PH + "\n" * m.group(0).count("\n"), src, flags=re.S)
    scripts = []
    scan_html(src, rel, col, 1, True, scripts)
    for code, line in scripts:
        scan_js(code.replace(PH, "0"), rel, col, line)


# ----------------------------------------------------------------- JS

_ESC = {"n": "\n", "t": " ", "r": "", "b": "", "f": "", "v": "", "0": "", "\n": ""}


def _unescape(s):
    def rep(m):
        c = m.group(1)
        if c[0] == "u":
            try:
                if c[1] == "{":
                    return chr(int(c[2:-1], 16))
                return chr(int(c[1:5], 16))
            except Exception:
                return ""
        if c[0] == "x":
            try:
                return chr(int(c[1:3], 16))
            except Exception:
                return ""
        return _ESC.get(c, c)
    return re.sub(r"\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\n|.)", rep, s, flags=re.S)


REGEX_PREV = set("(,=:[!&|?{};+-*%<>~^")
REGEX_WORDS = ("return", "typeof", "case", "in", "of", "void", "delete", "throw", "new", "else", "do")


def js_tokens(src):
    """Split JS into ('code', text, pos) and ('str', quote, parts, pos, end).
    parts: list of ('lit', text) / ('expr', source)."""
    i, n = 0, len(src)
    out = []
    code_start = 0
    last_sig = ""
    last_word = ""

    def flush(upto):
        if upto > code_start:
            out.append(("code", src[code_start:upto], code_start))

    while i < n:
        c = src[i]
        if c == "/" and i + 1 < n and src[i + 1] == "/":
            flush(i)
            j = src.find("\n", i)
            j = n if j < 0 else j
            i = code_start = j
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "*":
            flush(i)
            j = src.find("*/", i + 2)
            j = n if j < 0 else j + 2
            i = code_start = j
            continue
        if c == "/":
            if last_sig == "" or last_sig in REGEX_PREV or last_word in REGEX_WORDS:
                # regex literal
                j, in_class = i + 1, False
                ok = False
                while j < n and src[j] != "\n":
                    ch = src[j]
                    if ch == "\\":
                        j += 2
                        continue
                    if ch == "[":
                        in_class = True
                    elif ch == "]":
                        in_class = False
                    elif ch == "/" and not in_class:
                        ok = True
                        break
                    j += 1
                if ok:
                    j += 1
                    while j < n and src[j].isalpha():
                        j += 1
                    flush(i)
                    out.append(("code", " /re/ ", i))
                    i = code_start = j
                    last_sig, last_word = ")", ""
                    continue
            i += 1
            last_sig, last_word = "/", ""
            continue
        if c in "'\"":
            flush(i)
            j = i + 1
            while j < n and src[j] != c:
                if src[j] == "\\":
                    j += 1
                elif src[j] == "\n":
                    break
                j += 1
            out.append(("str", c, [("lit", _unescape(src[i + 1:j]))], i, j + 1))
            i = code_start = j + 1
            last_sig, last_word = ")", ""
            continue
        if c == "`":
            flush(i)
            j = i + 1
            parts, lit = [], []
            while j < n and src[j] != "`":
                if src[j] == "\\":
                    lit.append(src[j:j + 2])
                    j += 2
                    continue
                if src[j] == "$" and j + 1 < n and src[j + 1] == "{":
                    parts.append(("lit", _unescape("".join(lit))))
                    lit = []
                    k, depth = j + 2, 1
                    while k < n and depth:
                        ch = src[k]
                        if ch in "'\"":
                            k += 1
                            while k < n and src[k] != ch:
                                if src[k] == "\\":
                                    k += 1
                                k += 1
                        elif ch == "`":
                            # nested template: skip it with its own expressions
                            k += 1
                            d2 = 0
                            while k < n and (src[k] != "`" or d2):
                                if src[k] == "\\":
                                    k += 1
                                elif src[k] == "$" and k + 1 < n and src[k + 1] == "{":
                                    d2 += 1
                                    k += 1
                                elif src[k] == "}" and d2:
                                    d2 -= 1
                                k += 1
                        elif ch == "{":
                            depth += 1
                        elif ch == "}":
                            depth -= 1
                        k += 1
                    parts.append(("expr", src[j + 2:k - 1]))
                    j = k
                    continue
                lit.append(src[j])
                j += 1
            parts.append(("lit", _unescape("".join(lit))))
            out.append(("str", "`", parts, i, j + 1))
            i = code_start = j + 1
            last_sig, last_word = ")", ""
            continue
        if not c.isspace():
            if c.isalnum() or c in "_$":
                m = re.compile(r"[\w$]+").match(src, i)
                last_word = m.group(0)
                last_sig = last_word[-1]
                i = m.end()
                continue
            last_sig, last_word = c, ""
        i += 1
    flush(n)
    return out


def scan_js(src, origin, col, line0=1, depth=0):
    if depth > 6:
        return
    toks = js_tokens(src)
    # --- call context
    stack = []             # (callee, argidx)
    ctx = {}               # token index -> (calls tuple, before text)
    recent = ""
    for idx, t in enumerate(toks):
        if t[0] == "code":
            code = t[1]
            for m in re.finditer(r"[()\[\]{},]", code):
                ch = m.group(0)
                if ch == "(":
                    pre = (recent + code[:m.start()])[-80:]
                    mm = re.search(r"([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*$", pre)
                    stack.append([re.sub(r"\s+", "", mm.group(1)) if mm else "", 0])
                elif ch in "[{":
                    stack.append([ch, 0])
                elif ch in ")]}":
                    if stack:
                        stack.pop()
                elif ch == ",":
                    if stack:
                        stack[-1][1] += 1
            recent = (recent + code)[-200:]
        else:
            ctx[idx] = ([tuple(s) for s in stack], recent[-160:])
            recent = (recent + " S ")[-200:]

    def line_of(pos):
        return line0 + src.count("\n", 0, pos)

    def code_between(a, b):
        """Code text between token a and token b (exclusive) or None."""
        if b != a + 2 or toks[a + 1][0] != "code":
            return "" if b == a + 1 else None
        return toks[a + 1][1]

    # --- fold concatenations: 'a ' + x + ' b'
    groups = []            # list of lists of token indexes
    str_idx = [i for i, t in enumerate(toks) if t[0] == "str"]
    used = set()
    for si in str_idx:
        if si in used:
            continue
        g = [(si, "")]
        cur = si
        while True:
            nxt = cur + 2
            if nxt >= len(toks) or toks[nxt][0] != "str" or toks[cur + 1][0] != "code":
                break
            mid = toks[cur + 1][1]
            if re.fullmatch(r"\s*\+\s*", mid):
                g.append((nxt, ""))
            elif re.fullmatch(r"\s*\+\s*[^;{}'\"`=]{1,120}?\s*\+\s*", mid) and mid.count("(") == mid.count(")"):
                g.append((nxt, PH))
            else:
                break
            used.add(nxt)
            cur = nxt
        groups.append(g)

    for g in groups:
        first, last = g[0][0], g[-1][0]
        calls, before = ctx[first]
        after = toks[last + 1][1] if last + 1 < len(toks) and toks[last + 1][0] == "code" else ""
        where = "%s:%d" % (origin, line_of(toks[first][3]))

        callee_names = [c[0] for c in calls if c[0] not in ("[", "{")]
        inner = callee_names[-1] if callee_names else ""
        inner_last = inner.split(".")[-1]
        in_console = any(CONSOLE.match(c) or c in ("print",) or LOGGISH.search(c) for c in callee_names)

        # nested literals inside ${...}
        for ti, _ in g:
            for kind, val in toks[ti][2]:
                if kind == "expr" and re.search(r"['\"`]", val):
                    scan_js(val, origin, col, line_of(toks[ti][3]), depth + 1)
        if in_console:
            continue

        raw = ""
        for ti, glue in g:
            raw += glue
            for kind, val in toks[ti][2]:
                raw += val if kind == "lit" else PH
        lead = bool(re.search(r"[\w$)\]]\s*\+\s*$", before))
        trail = bool(re.match(r"\s*\+\s*[\w$(\[!]", after))
        if lead:
            raw = PH + raw
        if trail:
            raw = raw + PH

        # an object key, a property name, a comparison operand, a case label
        last_sig = before.rstrip()[-1:] if before.rstrip() else ""
        is_key = last_sig in "{," and re.match(r"\s*:", after) and (calls and calls[-1][0] == "{")
        is_member = last_sig == "[" and re.match(r"\s*\]", after)
        compared = bool(re.search(r"(===?|!==?)\s*$", before)) or bool(re.match(r"\s*(===?|!==?)", after))
        is_case = bool(re.search(r"\bcase\s*$", before))
        if is_key or is_member or is_case:
            continue

        strong = bool(STRONG_CALLS.search(inner)) or bool(STRONG_ASSIGN.search(before)) \
            or bool(SET_ATTR_TEXT.search(before)) \
            or bool(re.search(r"\bthrow\s+new\s+\w*Error\s*\(\s*$", before)) \
            or bool(re.search(r"\b(message|msg|label|title|text|description|hint|tooltip|"
                              r"placeholder|name|error|warning|status|caption|heading|subtitle)\s*[:=]\s*"
                              r"(\(?\s*[\w.$!?()\[\] ]*[?:]\s*)*$", before))
        if compared and not strong:
            continue
        if compared:
            # x === 'Downloading' is not a text to show, but keep it flagged
            continue
        if inner_last in CODE_CALLS and not strong:
            # first/any argument of a DOM or utility call
            if not (inner_last in ("append", "set", "add", "replace", "replaceAll", "join", "open")
                    and re.search(r"\s", norm(raw.replace(PH, "")))):
                continue
            if inner_last in ("replace", "replaceAll", "set", "add", "open"):
                continue

        if "<" in raw and re.search(r"<\s*/?\s*[a-zA-Z][^<>]*>", raw):
            scan_html(raw, origin, col, line_of(toks[first][3]), True, None)
            continue
        col.add(raw, where, strong, "js")


# ----------------------------------------------------------------- Python

PY_KEYS = {"error", "message", "msg", "status_message", "detail", "warning",
           "label", "title", "description", "reason", "hint", "status_text",
           "error_message", "progress_message", "note", "details"}
PY_SKIP_CALLS = re.compile(r"(^|\.)(debug|info|warning|warn|error|exception|critical|log|print|"
                           r"execute|executemany|executescript|getenv|get|pop|setdefault|"
                           r"startswith|endswith|join|split|replace|format|strftime|strptime|"
                           r"compile|search|match|sub|findall|open|encode|decode|getattr|"
                           r"setattr|hasattr|add_argument|route|Blueprint|run|Popen|check_output|"
                           r"check_call|call|environ|import_module|exists|isfile|isdir|makedirs)$")


def _py_str(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        out = ""
        for v in node.values:
            if isinstance(v, ast.Constant) and isinstance(v.value, str):
                out += v.value
            else:
                out += PH
        return out
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        a, b = _py_str(node.left), _py_str(node.right)
        if a is None and b is None:
            return None
        return (a if a is not None else PH) + (b if b is not None else PH)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mod):
        a = _py_str(node.left)
        if a is not None:
            return re.sub(r"%[-+0-9.]*[sdifr]", PH, a)
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "format":
        a = _py_str(node.func.value)
        if a is not None:
            return re.sub(r"\{[^{}]*\}", PH, a)
    if isinstance(node, ast.IfExp):
        return None
    return None


def _callee(node):
    f = node.func
    parts = []
    while isinstance(f, ast.Attribute):
        parts.append(f.attr)
        f = f.value
    if isinstance(f, ast.Name):
        parts.append(f.id)
    return ".".join(reversed(parts))


def scan_python(path, rel, col):
    try:
        tree = ast.parse(open(path, encoding="utf-8").read())
    except Exception as exc:
        sys.stderr.write("python: %s: %s\n" % (rel, exc))
        return

    def emit(node, strong, kind="py"):
        if isinstance(node, ast.IfExp):
            emit(node.body, strong, kind)
            emit(node.orelse, strong, kind)
            return
        if isinstance(node, ast.BoolOp):
            for v in node.values:
                emit(v, strong, kind)
            return
        s = _py_str(node)
        if s is not None:
            col.add(s, "%s:%d" % (rel, getattr(node, "lineno", 0)), strong, kind)

    for node in ast.walk(tree):
        if isinstance(node, ast.Dict):
            for k, v in zip(node.keys, node.values):
                if isinstance(k, ast.Constant) and k.value in PY_KEYS:
                    emit(v, True)
        elif isinstance(node, ast.Call):
            name = _callee(node)
            last = name.split(".")[-1]
            for kw in node.keywords:
                if kw.arg in PY_KEYS:
                    emit(kw.value, True)
            if last in ("flash", "abort") or name.endswith("Error") or name.endswith("Exception"):
                for a in node.args:
                    emit(a, True)
            elif not PY_SKIP_CALLS.search(name) and last in (
                    "update_progress", "_update_progress", "progress_callback", "on_progress",
                    "emit_progress", "_emit_progress", "set_status", "_set_status", "notify",
                    "update_status", "_update_status", "report", "_report", "_progress", "progress",
                    "status", "_status", "set_stage", "_notify", "emit_status", "send_progress", "step"):
                for a in node.args:
                    emit(a, True)
        elif isinstance(node, ast.Raise) and isinstance(node.exc, ast.Call):
            for a in node.exc.args:
                emit(a, True)
        elif isinstance(node, ast.Assign):
            for tgt in node.targets:
                if isinstance(tgt, ast.Name) and re.search(r"(LABELS?|NAMES|TITLES|GROUPS|SF|SFKIT|FM|WT|PLUCK|DM|ANALOG|ORGAN)$", tgt.id):
                    for sub in ast.walk(node.value):
                        if isinstance(sub, ast.Dict):
                            for v in sub.values:
                                emit(v, True)
                        elif isinstance(sub, ast.Tuple) and len(sub.elts) == 2:
                            emit(sub.elts[1], True)
                key = None
                if isinstance(tgt, ast.Subscript):
                    sl = tgt.slice
                    if isinstance(sl, ast.Constant):
                        key = sl.value
                elif isinstance(tgt, ast.Attribute):
                    key = tgt.attr
                elif isinstance(tgt, ast.Name):
                    key = tgt.id
                if key in PY_KEYS:
                    emit(node.value, True)


# ----------------------------------------------------------------- main

def collect(root):
    col = Collector()
    for base, dirs, files in os.walk(os.path.join(root, "templates")):
        for f in sorted(files):
            if f.endswith(".html"):
                p = os.path.join(base, f)
                scan_template(p, os.path.relpath(p, root).replace("\\", "/"), col)
    # only the scripts a page loads: the rest of static/js is the former mixer
    loaded = set()
    for base, dirs, files in os.walk(os.path.join(root, "templates")):
        for f in files:
            if f.endswith(".html"):
                loaded.update(re.findall(r"filename=['\"]js/([^'\"]+\.js)['\"]",
                                         open(os.path.join(base, f), encoding="utf-8").read()))
    for rel in sorted(loaded):
        p = os.path.join(root, "static", "js", rel)
        if rel.startswith("lib/") or rel.endswith(".min.js") or rel == "i18n.js" or not os.path.isfile(p):
            continue
        scan_js(open(p, encoding="utf-8", errors="replace").read(), "static/js/" + rel, col)
    for extra in ("static/sw.js", "static/service-worker.js", "static/manifest.json"):
        p = os.path.join(root, extra)
        if os.path.isfile(p) and p.endswith(".js"):
            scan_js(open(p, encoding="utf-8", errors="replace").read(), extra, col)
    py_dirs = [os.path.join(root, "routes"), os.path.join(root, "core")]
    for f in ("app.py", "extensions.py", "mobile_routes.py"):
        p = os.path.join(root, f)
        if os.path.isfile(p):
            scan_python(p, f, col)
    seen = set()
    for d in py_dirs:
        if not os.path.isdir(d):
            continue
        for base, dirs, files in os.walk(d):
            if d == root:
                dirs[:] = []
            dirs[:] = [x for x in dirs if x not in ("__pycache__", "models", "msst", "resources",
                                                    "ffmpeg", "downloads", "db", "venv", "tests")]
            files = [f for f in files if f not in ("fetch_samples.py", "llm_structure_analyzer.py",
                                                   "logging_config.py", "request_logging.py")]
            for f in sorted(files):
                if f.endswith(".py"):
                    p = os.path.join(base, f)
                    if p in seen:
                        continue
                    seen.add(p)
                    scan_python(p, os.path.relpath(p, root).replace("\\", "/"), col)
    return col.items


# Texts that are the same in every language: names, formats, units.
SAME_EVERYWHERE = re.compile(
    r"\b(BPM|MIDI|PDF|GPU|CPU|FFmpeg|FFprobe|ffmpeg|YouTube|WhatsApp|SMS|LRCLIB|Whisper|StemTube|"
    r"MP3|MP4|WAV|ZIP|HTTP|HTTPS|CUDA|PyTorch|cu\d+|htdemucs\w*|HTDemucs|mdx_extra\w*|MDX|MVSep|Mega|"
    r"mvsep_mega_fine|Demucs|DrumSep|Claude|AI|PWA|FX|MB|GB|kbps|Hz|dB|ms|iOS|Ngrok|numba|"
    r"tinysoundfont|SoundFont|madmom|Madmom|BTC|LLM|AudioContext|AudioWorklet|SoundTouch|lamejs|"
    r"cookies\.txt|large-v3|Jazz|Blues|Rock|Pop|Reggae|Metal|Funk|Soul|Folk|Email|Web|Desktop|Mobile)\b")


def translatable(text, entry):
    rest = SAME_EVERYWHERE.sub(" ", re.sub(r"\{\d+\}|</?\d+>", " ", text))
    if not re.search(r"[^\W\d_]{2}", rest, re.UNICODE):
        return False
    kinds = set(entry["kinds"])
    if re.fullmatch(r"[a-z][a-z0-9_.-]*", text) and not ({"html", "attr"} & kinds):
        return False                      # a status word, an identifier
    if kinds == {"py"} and (re.search(r"\b[a-z]+_[a-z_]+\b", text) or
                            (re.match(r"[a-z]", text) and len(text.split()) <= 3)):
        return False                      # terse API errors
    return True


def dictionaries(root):
    folder = os.path.join(root, "static", "i18n")
    out = {}
    for name in sorted(os.listdir(folder)) if os.path.isdir(folder) else []:
        if name.endswith(".json"):
            out[name[:-5]] = json.load(open(os.path.join(folder, name), encoding="utf-8"))
    return out


def cmd_missing(root):
    dicts = dictionaries(root)
    ref = dicts.get("fr") or (next(iter(dicts.values())) if dicts else {})
    ignore = set()
    ign = os.path.join(root, "tools", "i18n-ignore.txt")
    if os.path.isfile(ign):
        ignore = set(l.rstrip("\n") for l in open(ign, encoding="utf-8") if l.strip() and not l.startswith("#"))
    items = collect(root)
    sure, unsure = [], []
    for text, e in sorted(items.items(), key=lambda kv: kv[0].lower()):
        if text in ref or text in ignore or not translatable(text, e):
            continue
        (sure if e["strong"] else unsure).append((text, sorted(e["src"])[0]))
    for title, rows in (("No translation", sure), ("To check: maybe a text of the interface", unsure)):
        if rows:
            print("%s (%d):" % (title, len(rows)))
            for text, where in rows:
                print("  %s   <%s>" % (text, where))
    print("%d texts in the code, %d without a translation, %d to check" % (len(items), len(sure), len(unsure)))
    return 1 if sure else 0


def cmd_check(root):
    dicts = dictionaries(root)
    ph = re.compile(r"\{(\d+)(?:\|[^{}]*)?\}")
    tag = re.compile(r"<(/?)(\d+)>")
    keys = set()
    for d in dicts.values():
        keys.update(d)
    bad = 0
    for lang, d in dicts.items():
        for key in sorted(keys - set(d)):
            print("%s: no entry for: %s" % (lang, key[:80])); bad += 1
        for key, value in d.items():
            if not isinstance(value, str) or not value.strip():
                print("%s: empty: %s" % (lang, key[:80])); bad += 1
                continue
            if set(ph.findall(value)) - set(ph.findall(key)):
                print("%s: unknown placeholder in: %s => %s" % (lang, key[:60], value[:60])); bad += 1
            if sorted(tag.findall(key)) != sorted(tag.findall(value)):
                print("%s: tags differ in: %s => %s" % (lang, key[:60], value[:60])); bad += 1
    print("%d languages, %d texts, %d problem(s)" % (len(dicts), len(keys), bad))
    return 1 if bad else 0


def cmd_stamp(root):
    import hashlib
    folder = os.path.join(root, "static", "i18n")
    h = hashlib.sha1()
    for name in sorted(os.listdir(folder)):
        if name.endswith(".json"):
            h.update(name.encode())
            h.update(open(os.path.join(folder, name), "rb").read().replace(b"\r\n", b"\n"))
    stamp = h.hexdigest()[:10]
    path = os.path.join(root, "static", "js", "i18n.js")
    src = open(path, encoding="utf-8", newline="").read()
    new = re.sub(r"var DICT_VERSION = '[^']*';", "var DICT_VERSION = '%s';" % stamp, src, count=1)
    if new != src:
        open(path, "w", encoding="utf-8", newline="").write(new)
    print("DICT_VERSION = %s%s" % (stamp, "" if new != src else " (unchanged)"))
    return 0


def main():
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except Exception:
            pass
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if "--root" in sys.argv:
        root = sys.argv[sys.argv.index("--root") + 1]
        args = [a for a in args if a != root]
    cmd = args[0] if args else "missing"
    if cmd == "check":
        sys.exit(cmd_check(root))
    if cmd == "stamp":
        sys.exit(cmd_stamp(root))
    if cmd == "list":
        for text, e in sorted(collect(root).items(), key=lambda kv: kv[0].lower()):
            print("%s\t%s\t%s" % ("sure" if e["strong"] else "check", text, sorted(e["src"])[0]))
        sys.exit(0)
    if cmd == "json":       # every text with its sources, for tooling
        rows = [{"text": t, "strong": e["strong"], "kinds": sorted(e["kinds"]), "src": sorted(e["src"])[:4]}
                for t, e in sorted(collect(root).items(), key=lambda kv: kv[0].lower())]
        json.dump(rows, open(args[1], "w", encoding="utf-8"), ensure_ascii=False, indent=1)
        sys.exit(0)
    sys.exit(cmd_missing(root))


if __name__ == "__main__":
    main()
