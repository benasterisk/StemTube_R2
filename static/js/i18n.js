/**
 * StemTube in the user's language.
 *
 * The interface is written in English. This script, loaded first on every
 * page, shows it in the chosen language without the rest of the code knowing:
 * it watches the page and replaces each English text it finds in the
 * dictionary of that language (static/i18n/<code>.json, keyed by the English
 * text). A text with no entry stays in English.
 *
 * Translated: text nodes, a few attributes (title, placeholder, aria-label,
 * alt...), the label of button inputs, and the messages of alert(), confirm()
 * and prompt().
 * Never translated: what belongs to the user (song titles, lyrics, names):
 * anything inside an element matched by KEEP below, or carrying
 * translate="no".
 *
 * Dictionary keys:
 *   "Download"                        a plain text
 *   "Removed {0} download(s)"         {0}, {1}... stand for run-time values
 *   "<1>Bold words</1> and the rest"  a block with simple inline elements
 * A translation may pick a form from a number: "{0|note|notes}".
 *
 * The language is the one the user saved (localStorage 'stemtube_lang'), else
 * the browser's, else English. window.StemTubeI18n gives lang, languages,
 * setLanguage(code) and t(text, ...values). A <select data-lang-picker> placed
 * anywhere in a page becomes the language list.
 *
 * tools/i18n.py lists the texts of the code, checks the dictionaries and
 * stamps DICT_VERSION below: a dictionary is kept by the browser until that
 * stamp changes.
 */
(function () {
    'use strict';
    if (window.StemTubeI18n) return;

    var DICT_VERSION = '5de92e3766';

    var LANGUAGES = [
        ['en', 'English'], ['fr', 'Français'], ['es', 'Español'], ['de', 'Deutsch'],
        ['pt', 'Português'], ['it', 'Italiano'], ['nl', 'Nederlands'], ['sv', 'Svenska'],
        ['pl', 'Polski'], ['ru', 'Русский'], ['uk', 'Українська'], ['tr', 'Türkçe'],
        ['ar', 'العربية'], ['hi', 'हिन्दी'], ['zh', '中文'], ['ja', '日本語'],
        ['ko', '한국어'], ['th', 'ไทย'], ['vi', 'Tiếng Việt'], ['id', 'Bahasa Indonesia']
    ];

    // Where the user's own content is shown. A text in there is never looked up,
    // even when it happens to read like a text of the interface (a song called
    // "Help", a lyric line that says "Stop").
    var KEEP = [
        '[translate="no"]', '.notranslate', '[contenteditable]:not([contenteditable="false"])',
        // song, file and recording names
        '.item-title', '.compact-item-title', '.library-item-title', '.mobile-library-title',
        '.mobile-cleanup-item-title', '.cached-song-title', '.result-title', '.result-channel',
        '.mobile-result-title', '.mixer-song-title', '.mobile-mixer-title', '.file-name',
        '.recording-title', '#song-title-display', '#mixer-song-title-display',
        '.lyrics-dialog-track-name', '.lyrics-dialog-track-artist', '.lyrics-dialog-track-album',
        // lyrics
        '.karaoke-line', '.karaoke-word', '.lyrics-lane-word', '.fs-lyrics-line', '.fs-lyrics-word',
        '.mobile-lyrics-line', '.mobile-lyrics-word', '.jam-mobile-lyric-line',
        // chord symbols
        '.chord-linear-beat-name', '.chord-grid-beat-name', '.karaoke-chord', '.fs-lyrics-chord',
        '.mobile-lyrics-chord',
        // people
        '.username', '.user-name', '.mobile-user-name', '.mobile-username',
        '.jam-participant-name', '.admin-user-info'
    ].join(',');

    var ATTRS = ['title', 'placeholder', 'aria-label', 'alt', 'data-tooltip', 'data-title',
        'data-tip', 'label', 'data-label', 'data-placeholder'];
    var SKIP = { SCRIPT: 1, STYLE: 1, TEXTAREA: 1, NOSCRIPT: 1, CODE: 1, PRE: 1, IFRAME: 1,
        CANVAS: 1, TEMPLATE: 1 };
    var RICH_INLINE = { STRONG: 1, B: 1, EM: 1, U: 1, CODE: 1, KBD: 1, MARK: 1, SMALL: 1, SUB: 1,
        SUP: 1, A: 1, I: 1, SPAN: 1 };
    var RICH_BARE = { I: 1, SPAN: 1 };
    var EDGE_ICON = { I: 1, SPAN: 1, SVG: 1, IMG: 1 };
    var LETTERS = /[A-Za-z]{2}/;
    var STORE = 'stemtube_lang';
    var CACHE = 'stemtube_i18n_cache';

    var script = document.currentScript;
    var src = (script && script.src) || '';
    var base = src ? src.replace(/js\/i18n\.js.*$/, 'i18n/') : '/static/i18n/';

    function known(code) {
        for (var i = 0; i < LANGUAGES.length; i++) if (LANGUAGES[i][0] === code) return true;
        return false;
    }

    function chosen() {
        var asked = /[?&]lang=([a-z]{2})\b/.exec(location.search || '');
        if (asked && known(asked[1])) return asked[1];
        try {
            var saved = localStorage.getItem(STORE);
            if (saved && known(saved)) return saved;
        } catch (e) { /* storage refused: the browser's language decides */ }
        var list = (navigator.languages && navigator.languages.length)
            ? navigator.languages : [navigator.language || 'en'];
        for (var i = 0; i < list.length; i++) {
            var code = String(list[i] || '').toLowerCase().split('-')[0];
            if (known(code)) return code;
        }
        return 'en';
    }

    // The dictionary is needed before the page shows anything, hence one
    // blocking request the first time; after that it comes from localStorage.
    function load(code) {
        if (code === 'en') return null;
        try {
            var kept = JSON.parse(localStorage.getItem(CACHE) || 'null');
            if (kept && kept.lang === code && kept.v === DICT_VERSION && kept.d) return kept.d;
        } catch (e) { /* unreadable: fetch it again */ }
        try {
            var req = new XMLHttpRequest();
            req.open('GET', base + code + '.json?v=' + encodeURIComponent(DICT_VERSION), false);
            req.send(null);
            if (req.status >= 200 && req.status < 300) {
                var dict = JSON.parse(req.responseText);
                try {
                    localStorage.setItem(CACHE, JSON.stringify({ lang: code, v: DICT_VERSION, d: dict }));
                } catch (e) { /* storage full: fetched again next time */ }
                return dict;
            }
        } catch (e) { /* offline or missing file: English */ }
        return null;
    }

    var lang = chosen();
    var dict = load(lang);

    var exact = Object.create(null);
    var patterns = [];
    var hasRich = false;

    function compile() {
        for (var key in dict) {
            var value = dict[key];
            if (typeof value !== 'string' || !value) continue;
            if (/\{\d+\}/.test(key) && key.indexOf('<1>') < 0) {
                var parts = key.split(/\{(\d+)\}/);
                var re = '^', order = [], longest = '', total = 0;
                for (var i = 0; i < parts.length; i++) {
                    if (i % 2) {
                        re += '([\\s\\S]*?)';
                        order.push(+parts[i]);
                    } else {
                        re += parts[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                        total += parts[i].length;
                        if (parts[i].length > longest.length) longest = parts[i];
                    }
                }
                // "{0}: {1}" would match anything
                if (longest.replace(/[^A-Za-z]/g, '').length < 2) continue;
                patterns.push({ re: new RegExp(re + '$'), order: order, lit: longest, weight: total, tr: value });
            } else {
                exact[key] = value;
                if (key.indexOf('<1>') >= 0) hasRich = true;
            }
        }
        // the most specific pattern first: "Tap... {0} BPM" before "{0} BPM"
        patterns.sort(function (a, b) { return b.weight - a.weight; });
    }

    var pluralRules = null;
    function pluralForm(value, forms) {
        var n = parseFloat(String(value).replace(',', '.'));
        if (isNaN(n)) return forms[forms.length - 1];
        var cat = 'other';
        try {
            pluralRules = pluralRules || new Intl.PluralRules(lang);
            cat = pluralRules.select(n);
        } catch (e) { cat = n === 1 ? 'one' : 'other'; }
        var names = forms.length >= 6 ? ['zero', 'one', 'two', 'few', 'many', 'other']
            : forms.length === 4 ? ['one', 'few', 'many', 'other']
            : forms.length === 3 ? ['one', 'few', 'many']
            : ['one', 'other'];
        var at = names.indexOf(cat);
        return forms[at < 0 || at >= forms.length ? forms.length - 1 : at];
    }

    function fill(translation, values, depth) {
        return translation.replace(/\{(\d+)((?:\|[^{}|]*)+)?\}/g, function (all, n, forms) {
            var v = values[+n];
            if (v === undefined || v === null) return forms ? '' : all;
            v = String(v);
            if (forms) return pluralForm(v, forms.slice(1).split('|'));
            // a value can itself be a text of the interface ("Error: " + message);
            // one word alone is more likely a name, so it is left as it is
            if (depth < 2 && v.indexOf(' ') > 0) {
                var inner = translateText(v, depth + 1);
                if (inner !== null) return inner;
            }
            return v;
        });
    }

    var missed = Object.create(null);
    var missedCount = 0;

    function lookup(key, depth) {
        var hit = exact[key];
        if (hit !== undefined) return hit;
        if (missed[key]) return null;
        if (key.length <= 700) {
            for (var i = 0; i < patterns.length; i++) {
                var p = patterns[i];
                if (key.indexOf(p.lit) < 0) continue;
                var m = p.re.exec(key);
                if (!m) continue;
                var values = [];
                for (var j = 0; j < p.order.length; j++) values[p.order[j]] = m[j + 1];
                return fill(p.tr, values, depth);
            }
        }
        if (missedCount > 6000) { missed = Object.create(null); missedCount = 0; }
        missed[key] = 1;
        missedCount++;
        return null;
    }

    // The translation of a text as the page holds it (spaces around it are
    // kept), or null when there is none.
    function translateText(text, depth) {
        var m = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
        var core = m[2];
        if (core.length < 2 || !LETTERS.test(core)) return null;
        var out = lookup(core.replace(/\s+/g, ' '), depth || 0);
        return out === null ? null : m[1] + out + m[3];
    }

    function translateMessage(message) {
        var whole = translateText(message, 0);
        if (whole !== null) return whole;
        var lines = message.split('\n'), changed = false;
        for (var i = 0; i < lines.length; i++) {
            var line = translateText(lines[i], 0);
            if (line !== null) { lines[i] = line; changed = true; }
        }
        return changed ? lines.join('\n') : message;
    }

    function excluded(el) {
        return !!(el && el.closest && el.closest(KEEP));
    }

    // ---- what was put in the page, to tell our own writes from the app's ----
    var textState = new WeakMap();   // text node -> { src, out }
    var attrState = new WeakMap();   // element   -> { attribute: translated value }
    var richState = new WeakMap();   // element   -> key of its content once translated

    var debug = false;
    try { debug = localStorage.getItem('stemtube_i18n_debug') === '1'; } catch (e) { /* no storage */ }
    var missing = [];
    var missingSeen = Object.create(null);
    function noteMissing(text) {
        var key = text.replace(/\s+/g, ' ').trim();
        if (key.length < 2 || key.length > 400 || !LETTERS.test(key) || missingSeen[key]) return;
        missingSeen[key] = 1;
        missing.push(key);
    }

    function sourceOf(node) {
        var st = textState.get(node);
        return st && st.out === node.nodeValue ? st.src : node.nodeValue;
    }

    // ---- blocks made of text and simple inline elements: one sentence ----
    function simpleInline(el) {
        if (!RICH_INLINE[el.nodeName] || el.hasAttribute('id')) return false;
        if (RICH_BARE[el.nodeName] && el.hasAttribute('class')) return false;
        if (!el.firstChild) return false;
        var text = '';
        for (var c = el.firstChild; c; c = c.nextSibling) {
            if (c.nodeType !== 3) return false;
            text += sourceOf(c);
        }
        return /\S/.test(text) ? text : false;
    }

    function edgeIcon(el) {
        if (!EDGE_ICON[el.nodeName.toUpperCase()]) return false;
        for (var c = el.firstChild; c; c = c.nextSibling) {
            if (c.nodeType === 3 && /\S/.test(c.nodeValue)) return false;
        }
        return true;
    }

    function richInfo(root) {
        var kids = [];
        for (var c = root.firstChild; c; c = c.nextSibling) {
            if (c.nodeType === 8 || (c.nodeType === 3 && !c.nodeValue)) continue;
            kids.push(c);
        }
        // an icon before or after the sentence stays where it is
        var blank = function (n) { return n.nodeType === 3 && !/\S/.test(n.nodeValue); };
        var icon = function (n) { return n.nodeType === 1 && simpleInline(n) === false && edgeIcon(n); };
        var at;
        for (;;) {
            for (at = 0; at < kids.length && blank(kids[at]); at++) { /* skip */ }
            if (at < kids.length && icon(kids[at])) kids = kids.slice(at + 1); else break;
        }
        for (;;) {
            for (at = kids.length - 1; at >= 0 && blank(kids[at]); at--) { /* skip */ }
            if (at >= 0 && icon(kids[at])) kids = kids.slice(0, at); else break;
        }
        var after = kids.length ? kids[kids.length - 1].nextSibling : null;
        var parts = [], elems = [], hasText = false;
        for (var i = 0; i < kids.length; i++) {
            var k = kids[i];
            if (k.nodeType === 3) {
                var t = sourceOf(k);
                parts.push(t);
                if (/\S/.test(t)) hasText = true;
            } else if (k.nodeType === 1) {
                var inner = simpleInline(k);
                if (inner === false) return null;
                elems.push(k);
                parts.push('<' + elems.length + '>' + inner + '</' + elems.length + '>');
            } else {
                return null;
            }
        }
        if (elems.length < 1 || !(hasText || elems.length >= 2)) return null;
        var raw = parts.join('');
        var m = /^(\s*)([\s\S]*?)(\s*)$/.exec(raw);
        return { key: m[2].replace(/\s+/g, ' '), lead: m[1] ? ' ' : '', trail: m[3] ? ' ' : '',
            kids: kids, elems: elems, after: after };
    }

    function translateRich(node, parent) {
        var root = parent;
        if (RICH_INLINE[root.nodeName] && root.parentNode && root.parentNode.nodeType === 1) root = root.parentNode;
        if (!root.firstElementChild || root.childNodes.length > 24) return false;
        var info = richInfo(root);
        if (!info) return false;
        if (richState.get(root) === info.key) return true;
        var translation = exact[info.key];
        if (translation === undefined) {
            if (debug && info.key.indexOf('<1>') >= 0) noteMissing(info.key);
            return false;
        }
        if (excluded(root)) return false;
        var frag = document.createDocumentFragment();
        var re = /<(\d+)>([\s\S]*?)<\/\1>/g, last = 0, m;
        if (info.lead) frag.appendChild(document.createTextNode(info.lead));
        while ((m = re.exec(translation))) {
            if (m.index > last) frag.appendChild(document.createTextNode(translation.slice(last, m.index)));
            var el = info.elems[+m[1] - 1];
            if (el) {
                el.textContent = m[2];
                frag.appendChild(el);
            } else {
                frag.appendChild(document.createTextNode(m[2]));
            }
            last = re.lastIndex;
        }
        if (last < translation.length) frag.appendChild(document.createTextNode(translation.slice(last)));
        if (info.trail) frag.appendChild(document.createTextNode(info.trail));
        for (var i = 0; i < info.kids.length; i++) {
            if (info.kids[i].parentNode === root) root.removeChild(info.kids[i]);
        }
        root.insertBefore(frag, info.after);
        var done = richInfo(root);
        richState.set(root, done ? done.key : info.key);
        return true;
    }

    // ---- text nodes and attributes ----
    function handleText(node) {
        var parent = node.parentNode;
        if (!parent || parent.nodeType !== 1 || SKIP[parent.nodeName]) return;
        var value = node.nodeValue;
        if (!value || value.length < 2) return;
        var st = textState.get(node);
        if (st && st.out === value) return;
        if (hasRich && translateRich(node, parent)) return;
        var out = translateText(value, 0);
        if (out === null) {
            if (debug && !excluded(parent)) noteMissing(value);
            return;
        }
        if (out === value || excluded(parent)) return;
        textState.set(node, { src: value, out: out });
        node.nodeValue = out;
    }

    function handleAttr(el, name) {
        if (name === 'value') {
            if (el.nodeName !== 'INPUT' || !/^(button|submit|reset)$/i.test(el.type || '')) return;
        }
        var value = el.getAttribute(name);
        if (!value) return;
        var st = attrState.get(el);
        if (st && st[name] === value) return;
        var out = translateText(value, 0);
        if (out === null) {
            if (debug && !excluded(el)) noteMissing(value);
            return;
        }
        if (out === value || excluded(el)) return;
        if (!st) { st = {}; attrState.set(el, st); }
        st[name] = out;
        el.setAttribute(name, out);
    }

    function handleElement(el) {
        if (el.hasAttribute('data-lang-picker')) mountPicker(el);
        if (!dict || !el.attributes.length) return;
        for (var i = 0; i < ATTRS.length; i++) {
            if (el.hasAttribute(ATTRS[i])) handleAttr(el, ATTRS[i]);
        }
        if (el.nodeName === 'INPUT' && el.hasAttribute('value')) handleAttr(el, 'value');
    }

    function walk(node) {
        if (node.nodeType === 3) { if (dict) handleText(node); return; }
        if (node.nodeType !== 1 || SKIP[node.nodeName]) return;
        var found = [node];
        var walker = document.createTreeWalker(node, dict ? 5 : 1, {   // elements (+ text)
            acceptNode: function (n) {
                return n.nodeType === 1 && SKIP[n.nodeName] ? 2 : 1;   // reject : accept
            }
        });
        var n;
        while ((n = walker.nextNode())) found.push(n);
        for (var i = 0; i < found.length; i++) {
            n = found[i];
            if (n.nodeType === 3) handleText(n);
            else handleElement(n);
        }
    }

    // ---- the language list ----
    function setLanguage(code) {
        if (!known(code)) return;
        try { localStorage.setItem(STORE, code); } catch (e) { /* not kept */ }
        var url = location.href.replace(/([?&])lang=[a-z]{2}(&|$)/, function (all, a, b) { return b ? a : ''; });
        if (url !== location.href) location.replace(url); else location.reload();
    }

    function mountPicker(select) {
        if (select.nodeName !== 'SELECT' || select.getAttribute('data-lang-picker') === 'ready') return;
        select.setAttribute('data-lang-picker', 'ready');
        select.setAttribute('translate', 'no');
        select.textContent = '';
        for (var i = 0; i < LANGUAGES.length; i++) {
            var option = document.createElement('option');
            option.value = LANGUAGES[i][0];
            option.textContent = LANGUAGES[i][1];
            option.selected = LANGUAGES[i][0] === lang;
            select.appendChild(option);
        }
        select.addEventListener('change', function () { setLanguage(select.value); });
    }

    function t(text) {
        var values = Array.prototype.slice.call(arguments, 1);
        var translation = dict && typeof dict[text] === 'string' && dict[text] ? dict[text] : text;
        return fill(translation, values, 2);
    }

    window.StemTubeI18n = {
        lang: lang,
        languages: LANGUAGES.map(function (l) { return { code: l[0], name: l[1] }; }),
        setLanguage: setLanguage,
        t: t,
        translate: function (text) { return dict ? (translateText(String(text), 0) || text) : text; },
        refresh: function () { if (document.documentElement) walk(document.documentElement); },
        missing: missing
    };

    if (dict) {
        compile();
        ['alert', 'confirm', 'prompt'].forEach(function (name) {
            var native = window[name];
            if (typeof native !== 'function') return;
            window[name] = function (message) {
                var args = Array.prototype.slice.call(arguments);
                if (typeof message === 'string') args[0] = translateMessage(message);
                return native.apply(window, args);
            };
        });
    } else {
        // the dictionary could not be had: the page stays in English
        window.StemTubeI18n.lang = lang = (lang === 'en' ? 'en' : lang);
    }

    if (document.documentElement) document.documentElement.setAttribute('lang', dict ? lang : 'en');

    // Mutation observers run before the browser paints, so a text is replaced
    // before anyone sees its English form.
    var observer = new MutationObserver(function (records) {
        for (var i = 0; i < records.length; i++) {
            var r = records[i];
            if (r.type === 'childList') {
                for (var j = 0; j < r.addedNodes.length; j++) walk(r.addedNodes[j]);
            } else if (!dict) {
                continue;
            } else if (r.type === 'characterData') {
                handleText(r.target);
            } else if (r.target.nodeType === 1) {
                handleAttr(r.target, r.attributeName);
            }
        }
    });
    observer.observe(document, dict
        ? { subtree: true, childList: true, characterData: true, attributes: true,
            attributeFilter: ATTRS.concat(['value', 'data-lang-picker']) }
        : { subtree: true, childList: true });

    function finish() {
        if (document.documentElement) walk(document.documentElement);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', finish);
    else finish();
})();
