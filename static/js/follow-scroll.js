/**
 * Helpers shared by the "follow the song" views (lyrics, chord grids) of the desktop
 * mixer and of the mobile app. Loaded by both templates; two globals.
 *
 * FollowScroll - lets the user scroll such a container by hand.
 *
 * Lyrics and chord views keep the current line / bar in view while the song plays,
 * which made manual scrolling impossible: every sync snapped the view back. This
 * helper pauses that auto-follow while the user scrolls (wheel, touch, scrollbar, keys)
 * and overlays a "back to now" button that resumes it at once.
 *
 * What pauses the follow is a GESTURE, never a bare scroll event: the browser also
 * scrolls a container by itself (shown again after another tab, resized, its content
 * moved into the full view), and taking those for the user left the follow off for good
 * with nobody having touched anything. The follow also comes back by itself:
 *   - RESUME_AFTER_MS after the last gesture (not while a finger rests on the screen);
 *   - as soon as the container is shown again after having been hidden.
 *
 * Usage:
 *   FollowScroll.scroll(container, top)          // instead of container.scrollTop = top
 *   FollowScroll.scroll(container, top, 'smooth') // instead of container.scrollTo({top, behavior})
 *   FollowScroll.isPaused(container)             // true while the user is browsing
 *   FollowScroll.resume(container)               // programmatic "back to now"
 *   FollowScroll.onResume(container, fn)         // what "back to now" does for this view
 * The first call attaches the listeners and the button to the container.
 *
 * LyricsCountdown - "4 3 2 1" before the voice comes in after an instrumental passage.
 *
 *   const plan = LyricsCountdown.plan(lines, beatTimes, bpm);   // once per song
 *   LyricsCountdown.show(container, LyricsCountdown.numberAt(plan, songTime));   // every sync
 * `lines` are the lyric segments ({start, end, words: [{start, end}]}), `beatTimes` the
 * song's beat grid (array or JSON string; without one the BPM is used), `songTime` the
 * position in the song as it is HEARD. The numbers fall on the four beats before the
 * first word, so they follow the tempo. The badge is pinned to the top of the view the
 * container scrolls in, small and translucent: the lyrics stay readable under it.
 */
(function () {
    // Scroll events this soon after our own scroll are ours (a smooth scroll keeps
    // firing them for up to a second on a long jump).
    const OWN_WINDOW_MS = { instant: 400, smooth: 1500 };
    // A scroll event this soon after a touch, a wheel turn, a key or a press on the
    // scrollbar is the user's; each one renews the window, which covers the momentum
    // after a flick.
    const USER_WINDOW_MS = 1200;
    // Hands off for this long: the follow comes back by itself.
    const RESUME_AFTER_MS = 5000;

    function attach(container) {
        if (container.__follow) return container.__follow;
        const state = { paused: false, ownUntil: 0, userUntil: 0, holding: false, wasHidden: false,
                        timer: null, resuming: false, button: null, onResume: null };
        container.__follow = state;

        const touched = () => {
            state.userUntil = performance.now() + USER_WINDOW_MS;
            if (state.paused) armResume(container, state);
        };
        const pause = () => {
            touched();
            if (state.paused) return;
            state.paused = true;
            showButton(container, state);
            armResume(container, state);
        };
        const release = () => { if (state.holding) { state.holding = false; touched(); } };

        container.addEventListener('wheel', pause, { passive: true });
        container.addEventListener('touchstart', () => { state.holding = true; touched(); }, { passive: true });
        container.addEventListener('touchmove', pause, { passive: true });
        container.addEventListener('touchend', release, { passive: true });
        container.addEventListener('touchcancel', release, { passive: true });
        // A press on the scrollbar only shows up as a mouse press on the container.
        container.addEventListener('mousedown', () => { state.holding = true; touched(); }, { passive: true });
        window.addEventListener('mouseup', release, { passive: true });
        container.addEventListener('keydown', touched);
        container.addEventListener('scroll', () => {
            const now = performance.now();
            if (now <= state.ownUntil) return;                     // our own follow scroll
            if (state.holding || now <= state.userUntil) pause();  // the user's, momentum included
            // Anything else is the page itself (tab shown again, view resized, lyrics
            // moved into the full view): no reason to stop following.
        }, { passive: true });

        // Shown again after another tab or view: back on the current line at once.
        if ('IntersectionObserver' in window) {
            new IntersectionObserver((entries) => {
                const shown = entries[entries.length - 1].isIntersecting;
                if (!shown) { state.wasHidden = true; return; }
                if (state.wasHidden) { state.wasHidden = false; resume(container); }
            }).observe(container);
        }
        return state;
    }

    function armResume(container, state) {
        clearTimeout(state.timer);
        const tick = () => {
            if (!state.paused) return;
            if (state.holding) { state.timer = setTimeout(tick, 1000); return; }   // a finger on the screen: still reading
            resume(container);
        };
        state.timer = setTimeout(tick, RESUME_AFTER_MS);
    }

    function showButton(container, state) {
        if (state.button) { state.button.hidden = false; return; }
        const host = container.parentElement || container;
        if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'follow-scroll-btn';
        btn.title = 'Back to the current position';
        btn.setAttribute('aria-label', 'Back to the current position');
        btn.innerHTML = '<i class="fas fa-location-crosshairs"></i><span>Now</span>';
        btn.addEventListener('click', (e) => { e.stopPropagation(); resume(container); });
        host.appendChild(btn);
        state.button = btn;
    }

    function resume(container) {
        const state = container && container.__follow;
        // Views call resume() from their own "scroll there now" code, which is also what
        // onResume runs: without this guard the two called each other until the stack ran out.
        if (!state || state.resuming) return;
        clearTimeout(state.timer);
        state.paused = false;
        state.holding = false;
        state.userUntil = 0;
        if (state.button) state.button.hidden = true;
        if (typeof state.onResume === 'function') {
            state.resuming = true;
            try { state.onResume(); } catch (e) { /* view-specific */ } finally { state.resuming = false; }
        }
    }

    // Auto-follow scroll: a no-op while the user is browsing. Returns true if scrolled.
    function scroll(container, top, behavior) {
        if (!container) return false;
        const state = attach(container);
        if (state.paused) return false;
        state.ownUntil = performance.now() + (behavior === 'smooth' ? OWN_WINDOW_MS.smooth : OWN_WINDOW_MS.instant);
        if (behavior === 'smooth') container.scrollTo({ top, behavior: 'smooth' });
        else container.scrollTop = top;
        return true;
    }

    function isPaused(container) {
        return !!(container && container.__follow && container.__follow.paused);
    }

    // What "back to now" should do for this container (re-sync the view immediately).
    function onResume(container, fn) {
        attach(container).onResume = fn;
    }

    window.FollowScroll = { scroll, resume, isPaused, onResume, attach };


    // ── Count-in before the voice ─────────────────────────────────

    // The voice "comes back" after this much silence: the longer of the two.
    const GAP_SECONDS = 6;
    const GAP_BEATS = 8;
    const COUNT = 4;

    function plan(lines, beatTimes, bpm) {
        let beats = beatTimes;
        if (typeof beats === 'string') { try { beats = JSON.parse(beats); } catch (e) { beats = []; } }
        beats = Array.isArray(beats) ? beats.map(Number).filter(Number.isFinite) : [];
        let period = bpm > 30 ? 60 / bpm : 0.5;
        if (beats.length > 8) {
            const steps = beats.slice(1).map((t, i) => t - beats[i]).sort((a, b) => a - b);
            period = steps[steps.length >> 1] || period;
        }
        const sung = [];
        (Array.isArray(lines) ? lines : []).forEach((line) => {
            const words = (line && Array.isArray(line.words) ? line.words : []).filter(w => Number.isFinite(Number(w.start)));
            const start = words.length ? Number(words[0].start) : Number(line && line.start);
            let end = words.length ? Number(words[words.length - 1].end) : Number(line && line.end);
            if (!Number.isFinite(start)) return;
            if (!Number.isFinite(end) || end < start) end = start;
            sung.push([start, end]);
        });
        sung.sort((a, b) => a[0] - b[0]);

        const entries = [];
        const gap = Math.max(GAP_SECONDS, GAP_BEATS * period);
        let silentSince = 0;
        sung.forEach(([start, end]) => {
            if (start - silentSince >= gap) {
                // "1" is the last beat at least half a beat before the first word, so it
                // stays on screen long enough to be read: a beat the voice lands on, or
                // comes in just after, is the entry itself, not a count.
                let counts = null;
                let k = -1;
                for (let i = 0; i < beats.length && beats[i] <= start - 0.5 * period; i++) k = i;
                if (k >= COUNT - 1 && start - beats[k] < 1.5 * period) counts = beats.slice(k - COUNT + 1, k + 1);
                else counts = Array.from({ length: COUNT }, (_, i) => start - (COUNT - i) * period);
                if (counts[0] >= 0) entries.push({ at: start, counts });
            }
            silentSince = Math.max(silentSince, end);
        });
        return entries;
    }

    // 4, 3, 2, 1 on the beats before an entry; 0 everywhere else.
    function numberAt(entries, time) {
        if (!entries || !Number.isFinite(time)) return 0;
        for (let e = 0; e < entries.length; e++) {
            const entry = entries[e];
            if (time < entry.counts[0]) return 0;       // entries are in song order
            if (time >= entry.at) continue;
            let n = COUNT;
            for (let i = 1; i < COUNT; i++) if (time >= entry.counts[i]) n = COUNT - i;
            return n;
        }
        return 0;
    }

    let shownOn = null;      // one badge on screen at a time (normal view OR full view)

    function ensureStyle() {
        if (document.getElementById('lyrics-count-in-style')) return;
        const style = document.createElement('style');
        style.id = 'lyrics-count-in-style';
        style.textContent = `
            .lyrics-count-in { position: absolute; top: 12px; left: 50%; margin-left: -34px; z-index: 70;
                width: 68px; height: 68px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
                font: 700 38px/1 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #fff;
                background: rgba(18, 22, 38, 0.58); border: 2px solid rgba(255, 255, 255, 0.8);
                box-shadow: 0 4px 18px rgba(0, 0, 0, 0.35); pointer-events: none; user-select: none; }
            .lyrics-count-in[hidden] { display: none; }
            .lyrics-count-in.beat { animation: lyrics-count-in-beat 0.26s ease-out; }
            @keyframes lyrics-count-in-beat { from { transform: scale(1.35); opacity: 0.55; } to { transform: scale(1); opacity: 1; } }
            @media (prefers-reduced-motion: reduce) { .lyrics-count-in.beat { animation: none; } }`;
        document.head.appendChild(style);
    }

    function show(container, n) {
        const host = container && (container.parentElement || container);
        if (!host) return;
        if (shownOn && shownOn !== host && shownOn.__countIn) shownOn.__countIn.hidden = true;
        let badge = host.__countIn;
        if (!n) {
            if (badge && !badge.hidden) badge.hidden = true;
            return;
        }
        if (!badge) {
            ensureStyle();
            if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
            badge = document.createElement('div');
            badge.className = 'lyrics-count-in';
            badge.setAttribute('aria-hidden', 'true');
            badge.hidden = true;
            host.appendChild(badge);
            host.__countIn = badge;
        }
        shownOn = host;
        const text = String(n);
        if (badge.hidden || badge.textContent !== text) {
            badge.textContent = text;
            badge.hidden = false;
            badge.classList.remove('beat');
            void badge.offsetWidth;          // restart the pulse on every number
            badge.classList.add('beat');
        }
    }

    window.LyricsCountdown = { plan, numberAt, show };
})();
