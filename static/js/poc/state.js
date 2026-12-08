// state.js — persist UI session (per-track controls, zoom, playhead) across
// normal + hard refresh, keyed by job so settings don't leak between songs.
// Every save is also pushed to the server (/poc-mixer/state/<job>, per user and
// song), so the song opens the same way on another browser or on the phone; on
// load the newer of the local and the server copy wins (savedAt, ms).
const SessionState = {
  KEY: "poc_state",
  _pushTimer: null, _pending: null,

  _all(){ try { return JSON.parse(localStorage.getItem(this.KEY) || "{}"); } catch(e){ return {}; } },
  _write(obj){ try { localStorage.setItem(this.KEY, JSON.stringify(obj)); } catch(e){} },

  // Snapshot the current view + engine state for a job.
  save(job, view, engine){
    if(!job) return;
    const tracks = {};
    Object.values(engine.stems).forEach(s=>{
      tracks[s.name] = { muted:s.muted, solo:s.solo, vol:s.vol, pan:s.pan||0 };
    });
    const all = this._all();
    const prev = all[job] || {};
    all[job] = {
      label: prev.label || (window.Loader && Loader._label) || job,
      pxPerSec: view.pxPerSec,
      zoomV: view.zoomV,
      scrollMode: view.scrollModePref || view.scrollMode || "center",   // the button choice, not a stray manual scroll
      snapEnabled: window.Snap ? Snap.enabled : undefined,   // shared snap-to-beat toggle
      pos: engine.pos(),            // playhead position (seconds)
      // tempo/pitch (BPM time-stretch + Key pitch-shift). bpmBase identifies WHICH song
      // the target belongs to: without it a target saved before TempoPitch.load() ran
      // (module default 120) would stretch another song to 120 BPM on the next open.
      bpmBase: window.TempoPitch ? TempoPitch.bpmBase : undefined,
      bpmTarget: window.TempoPitch ? TempoPitch.bpmTarget : undefined,
      // shared with the mobile mixer, whose base BPM is not rounded the same way
      tempoRatio: (window.TempoPitch && TempoPitch.bpmBase) ? TempoPitch.bpmTarget / TempoPitch.bpmBase : undefined,
      pitchSemitones: window.TempoPitch ? TempoPitch.pitchSemitones : undefined,
      metroRes: engine.metroRes || "1",      // metronome click resolution
      // count-in: Start marker + number of precount beats + baked-precount active
      startTime: window.PreCount ? PreCount.startTime : undefined,
      precountBeats: window.PreCount ? PreCount.beats : undefined,
      precountActive: window.PreCount ? PreCount.active : undefined,
      // metronome-stop marker (null = click runs to the end)
      stopTime: window.PreCount ? PreCount.stopTime : undefined,
      // A/B loop region + enabled state
      loopA: window.LoopSel ? LoopSel.a : undefined,
      loopB: window.LoopSel ? LoopSel.b : undefined,
      loopEnabled: window.LoopSel ? LoopSel.enabled : undefined,
      tracks,
    };
    // savedAt only moves (and the server copy is only replaced) when a setting really
    // changed: re-saving an unchanged state, e.g. on page unload, must not overwrite
    // a newer change made on another device. The playhead alone does not count.
    const changed = this._content(all[job]) !== this._content(prev);
    all[job].savedAt = changed || !prev.savedAt ? Date.now() : prev.savedAt;
    all._lastJob = job;
    this._write(all);
    if(changed) this._schedulePush(job, all[job]);
  },

  _content(st){
    if(!st) return "";
    const { pos, savedAt, label, ...rest } = st;
    return JSON.stringify(rest);
  },

  // ── server copy ─────────────────────────────────────────────────────────────
  _url(job){ return "/poc-mixer/state/" + encodeURIComponent(job); },

  // Debounced PUT of a changed state
  _schedulePush(job, state){
    if(window.JAM_GUEST_MODE) return;
    this._pending = { job, state };
    clearTimeout(this._pushTimer);
    this._pushTimer = setTimeout(() => this.flush(), 1000);
  },
  flush(){
    clearTimeout(this._pushTimer); this._pushTimer = null;
    const p = this._pending; if(!p) return;
    this._pending = null;
    try {
      fetch(this._url(p.job), { method: "PUT", credentials: "same-origin", keepalive: true,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(p.state) })
        .catch(() => {});
    } catch(e) {}
  },
  // Before apply(): adopt the server copy when it is newer than the local one.
  async pull(job){
    if(!job || window.JAM_GUEST_MODE) return;
    try {
      const r = await fetch(this._url(job), { credentials: "same-origin" });
      if(!r.ok) return;
      const server = (await r.json()).state;
      if(!server || typeof server !== "object") return;
      const all = this._all();
      const local = all[job];
      if(local && (local.savedAt || 0) >= (server.savedAt || 0)) return;
      all[job] = Object.assign({}, server, { label: (local && local.label) || server.label });
      this._write(all);
    } catch(e) { /* offline: the local copy stays */ }
  },

  get(job){ return this._all()[job] || null; },
  lastJob(){ return this._all()._lastJob || null; },

  // Apply a saved state to the freshly-loaded view/engine + sync the DOM controls.
  apply(job, view, engine){
    const st = this.get(job);
    if(!st) return false;
    if(typeof st.pxPerSec === "number") view.pxPerSec = st.pxPerSec;
    if(typeof st.zoomV === "number") view.zoomV = st.zoomV;
    view.scrollMode = view.scrollModePref = st.scrollMode || "center";
    // snapEnabled may legitimately be false, so test for undefined
    if(window.Snap && st.snapEnabled !== undefined) Snap.set(st.snapEnabled);
    // per-track controls
    if(st.tracks){
      Object.entries(st.tracks).forEach(([name, t])=>{
        const s = engine.stems[name]; if(!s) return;
        s.muted = !!t.muted; s.solo = !!t.solo;
        if(typeof t.vol === "number") s.vol = t.vol;
        if(typeof t.pan === "number") s.pan = t.pan;
      });
      engine.applyGains();
    }
    // playhead position (engine is stopped, so set staticPos)
    if(typeof st.pos === "number") engine.staticPos = Math.max(0, Math.min(st.pos, engine.duration||st.pos));
    // tempo/pitch — stash as pending; TempoPitch.load() consumes these after base BPM is known
    if(window.TempoPitch){
      if(typeof st.bpmTarget === "number") TempoPitch._pendingTarget = st.bpmTarget;
      TempoPitch._pendingBase = (typeof st.bpmBase === "number") ? st.bpmBase : undefined;
      TempoPitch._pendingRatio = (typeof st.tempoRatio === "number" && st.tempoRatio > 0) ? st.tempoRatio : undefined;
      if(typeof st.pitchSemitones === "number") TempoPitch._pendingPitch = st.pitchSemitones;
    }
    // metronome resolution (buffers already loaded by setStems → switch live-safe)
    if(st.metroRes && engine.setMetroResolution) engine.setMetroResolution(st.metroRes);
    // count-in — stash as pending; PreCount.load() consumes after meta is known
    if(window.PreCount){
      if(typeof st.startTime === "number") PreCount._pendingStart = st.startTime;
      if(typeof st.precountBeats === "number") PreCount._pendingBeats = st.precountBeats;
      if(typeof st.precountActive === "boolean") PreCount._pendingActive = st.precountActive;
      // stopTime may be a number OR null (explicitly no cutoff); both override meta.
      if("stopTime" in st && (typeof st.stopTime === "number" || st.stopTime === null)) PreCount._pendingStop = st.stopTime;
    }
    // A/B loop — stash as pending; LoopSel.load() consumes after meta is known
    if(window.LoopSel){
      if(typeof st.loopA === "number") LoopSel._pendingA = st.loopA;
      if(typeof st.loopB === "number") LoopSel._pendingB = st.loopB;
      if(typeof st.loopEnabled === "boolean") LoopSel._pendingEnabled = st.loopEnabled;
    }
    return true;
  },

  // Reflect restored state onto the on-screen widgets (sliders, buttons).
  syncControls(view, engine){
    // (zoom is now stepped −/+ buttons; nothing to sync — value lives in view.*)
    // scroll-mode button label + highlight
    const sb = document.getElementById("scrollModeBtn");
    if(sb && typeof SCROLL_LABELS !== "undefined"){
      sb.innerHTML=SCROLL_LABELS[view.scrollMode]||SCROLL_LABELS.center; sb.classList.toggle("on", view.scrollMode!=="manual"); }
    // Row heights follow the restored vertical zoom: the tracks were built before
    // apply() restored it, so the left blocks would otherwise keep the default
    // height and drift away from their lanes.
    if(window.Mixer && Mixer.syncRowHeights) Mixer.syncRowHeights(view);
    // track buttons + volume sliders
    document.querySelectorAll("#left-tracks .lctrl").forEach(lc=>{
      const volEl = lc.querySelector("input.vol"); const n = volEl && volEl.dataset.n; if(!n) return;
      const s = engine.stems[n]; if(!s) return;
      volEl.value = s.vol;
      const panEl = lc.querySelector("input.panrange"); if(panEl) panEl.value = s.pan||0;
      lc.querySelectorAll("button[data-act='mute'],button[data-act='solo']").forEach(b=>{
        b.classList.toggle("on", b.dataset.act==="mute" ? s.muted : s.solo);
      });
    });
    // metronome resolution selector
    const cur = engine.metroRes || "1";
    document.querySelectorAll("#left-tracks .metrores button[data-res]").forEach(b=>{
      b.classList.toggle("on", b.dataset.res===cur);
    });
    // the "MIDI instead of audio" buttons are derived from the mutes just restored
    if(window.MidiTracks && MidiTracks.engine) MidiTracks.refreshSwapButtons();
  },
};

// The last change before leaving the page (switching songs reloads the mixer) must
// still reach the server: keepalive lets the request outlive the page.
window.addEventListener("pagehide", () => SessionState.flush());
