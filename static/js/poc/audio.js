// audio.js — sample-accurate multi-stem playback engine (Web Audio) with
// SoundTouch time-stretch + pitch-shift (ported from StemTube R2's method).
//
// Effect chain per stem:   source(playbackRate) -> soundTouchNode(tempo,pitch) -> gain -> destination
//
// Tempo, in both directions: the SOURCE is read at the tempo ratio (native
// playbackRate) and SoundTouch only puts the pitch back (pitch = musical pitch /
// playbackRate). SoundTouch's own tempo stays at 1.0, always.
//
// Why never SoundTouch tempo: an AudioWorklet node receives 128 frames and must
// emit 128 frames per render quantum. A time-stretch changes the number of frames,
// so the difference has nowhere to go:
//   - tempo < 1 (the former slow-down path: source at 1.0, SoundTouch tempo = ratio)
//     produced 1/ratio times more audio than could be played. The surplus piled up
//     in the node's output FIFO for as long as playback lasted (5 s after 20 s at
//     0.8), each quantum moved that whole backlog (clicks once the render deadline
//     was missed), any tempo nudge flushed it (the sound jumped ahead of the
//     playhead), and what was left when the source ended was never played.
//   - tempo > 1 starves the node (held samples).
// A pitch shift keeps frames in = frames out, which is why acceleration never had
// the problem.
//
// METRONOME is special: it must FOLLOW the tempo but NEVER be pitch-shifted.
// We give it soundTouch pitch = 1.0/playbackRate, which cancels the native
// playbackRate's pitch rise (and applies no musical pitch) → same click pitch
// at any tempo. See _stPitchFor().
class AudioEngine {
  constructor(){
    this.rateTrim = 1;            // fine clock-slaving multiplier (jam guests)
    this.ctx = null;
    this.stems = {};        // name -> { buffer, source, soundTouch, gain, muted, solo, vol }
    this.playing = false;
    this.duration = 0;
    this.staticPos = 0;     // remembered position when stopped (song seconds)

    // SoundTouch worklet
    this.workletLoaded = false;

    // Tempo/pitch state (defaults = no effect)
    this.playbackRate    = 1.0;  // native source rate = the tempo ratio
    this.soundTouchTempo = 1.0;  // SoundTouch tempo: always 1.0 (see the header)
    this.soundTouchPitch = 1.0;  // SoundTouch pitch for MUSICAL stems
    this.syncRatio       = 1.0;  // effective song-time progression vs real time

    // Drift-free position anchor (song pos advances at syncRatio × real time)
    this._anchorPos  = 0;     // song position at the anchor
    this._anchorTime = null;  // ctx.currentTime at the anchor
    this._anchorRatio = 1.0;  // syncRatio in effect since the anchor

    // A/B seamless loop (native source looping)
    this.loopOn = false; this.loopA = null; this.loopB = null;
  }
  ensureCtx(){
    if(!this.ctx){
      this.ctx = new (window.AudioContext||window.webkitAudioContext)();
      // Master bus: all stems → masterGain → limiter → destination.
      // The limiter (a compressor configured as a brick-wall limiter) lets the
      // metronome be pushed loud (up to 3×) WITHOUT clipping/distortion: peaks
      // above ~ -1 dBFS are caught with a near-instant attack instead of wrapping.
      this.master = this.ctx.createGain(); this.master.gain.value = 1.0;
      this.limiter = this.ctx.createDynamicsCompressor();
      // Tuned (measured) so a ×3 metronome gets LOUDER (RMS ~+60%) without clipping:
      // a short release avoids "ducking" the brief click, a 1 ms attack still walls
      // the peak near 0 dBFS. (release 100 ms was too slow → it crushed the click.)
      this.limiter.threshold.value = 0.0;     // wall right at 0 dBFS
      this.limiter.knee.value      = 0.0;     // hard knee = true limiter
      this.limiter.ratio.value     = 20.0;    // ≥20:1 → brick wall
      this.limiter.attack.value    = 0.001;   // 1 ms — fast enough for clicks
      this.limiter.release.value   = 0.02;    // 20 ms — don't duck the transient
      this.master.connect(this.limiter);
      this.limiter.connect(this.ctx.destination);
    }
    return this.ctx;
  }
  // Where stems connect (master bus). Falls back to destination if not built yet.
  _out(){ return this.master || this.ctx.destination; }
  sampleRate(){ return this.ctx ? this.ctx.sampleRate : 0; }

  // Output cushion asked from every SoundTouch node (see "Burst scheduling" in
  // static/wasm/soundtouch-worklet.js). WebKit - Safari on macOS, every browser on
  // iOS - renders with a hard 128-frame deadline: N stems all computing their
  // SoundTouch sequence in the same quantum miss it, and playback clicks and
  // flutters about 11 times a second. 16 quanta (43 ms at 48 kHz, the same for
  // every stem and the metronome) let the nodes take turns, one per quantum, for up
  // to 17 tracks. Other engines render bigger blocks and keep 0 = unchanged.
  _stCushionQuanta(){
    if(this._stCushion === undefined){
      const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
      const webkit = /AppleWebKit/.test(ua) && !/Chrome|Chromium|Edg\/|OPR\/|Electron/.test(ua);
      this._stCushion = webkit ? 16 : 0;
    }
    return this._stCushion;
  }
  // Delay that cushion adds between "scheduled" and "heard", in seconds (0 outside
  // WebKit). It is ours, not the device's: ctx.outputLatency does not include it, so
  // the jam anchors add it (jam-bridge.js, mobile-poc-engine.js outputLatency()).
  cushionLatency(){
    if(!this.ctx || !this.workletLoaded) return 0;
    return this._stCushionQuanta() * 128 / this.ctx.sampleRate;
  }

  // ── What is HEARD ─────────────────────────────────────────────────────────
  // pos() is the song position the sources are READING. That sound reaches the
  // ears later: the SoundTouch node holds about 4850 samples (0.10 s at 48 kHz,
  // measured, the same count at any sample rate; a little less when the pitch is
  // raised), WebKit adds its output cushion, then comes the device's own output
  // latency. A display that must coincide with the music (chords, lyrics, the beat
  // pulse) reads heardPos(), or it runs a quarter of a beat ahead of the sound.
  // Transport, loop, recording and jam logic keep pos().
  static stDelaySamples(pitch){
    // Measured on the worklet with a ramp (output value = input time), tempo 1.0.
    const T = [[0.5,4785],[0.63,4988],[0.8,5023],[0.891,4983],[1.0,4851],[1.122,4670],[1.25,4525],[1.5,4300],[2.0,3969]];
    const p = Math.max(T[0][0], Math.min(T[T.length-1][0], pitch || 1));
    for(let i=1;i<T.length;i++){
      if(p <= T[i][0]){
        const [p0,d0] = T[i-1], [p1,d1] = T[i];
        return d0 + (d1 - d0) * (p - p0) / (p1 - p0);
      }
    }
    return T[T.length-1][1];
  }
  // The device's output latency in seconds. `deviceLatencyFn` lets a host that
  // knows better (the mobile bridge measures it where Safari reports nothing) answer.
  deviceOutputLatency(){
    if(typeof this.deviceLatencyFn === "function"){
      const v = this.deviceLatencyFn();
      if(typeof v === "number" && v >= 0) return v;
    }
    const c = this.ctx; if(!c) return 0;
    if(typeof c.outputLatency === "number" && c.outputLatency > 0) return c.outputLatency;
    return (typeof c.baseLatency === "number" && c.baseLatency > 0) ? c.baseLatency : 0;
  }
  // Seconds between "the sources read position p" and "p is heard".
  heardDelay(){
    if(!this.ctx) return 0;
    let d = this.deviceOutputLatency();
    if(this.workletLoaded) d += AudioEngine.stDelaySamples(this.soundTouchPitch) / this.ctx.sampleRate + this.cushionLatency();
    return d;
  }
  // Song position being heard right now (pos() when stopped).
  heardPos(){
    if(!this.playing || !this.ctx) return this.pos();
    return this.pos(this.ctx.currentTime - this.heardDelay());
  }

  // Load the SoundTouch AudioWorklet once (needs a secure context: localhost/HTTPS).
  async loadWorklet(){
    this.ensureCtx();
    if(this.workletLoaded) return true;
    if(!this.ctx.audioWorklet){
      console.warn("[audio] AudioWorklet unavailable (insecure context?) — tempo/pitch disabled");
      return false;
    }
    try{
      await this.ctx.audioWorklet.addModule("/static/wasm/soundtouch-worklet.js");
      this.workletLoaded = true;
      console.log("[audio] SoundTouch worklet loaded");
      return true;
    }catch(e){
      console.warn("[audio] Failed to load SoundTouch worklet:", e);
      this.workletLoaded = false;
      return false;
    }
  }

  // Try to start a suspended context, but never wait for it. Browsers keep resume()
  // pending until the user has clicked or typed in the page (autoplay policy): loading
  // must not depend on it, or a reloaded page would never fetch a stem. Decoding works
  // on a suspended context, so loading goes on; the context is started by the first
  // gesture (see below) or by play().
  async _wake(){
    if(!this.ctx || this.ctx.state !== "suspended") return;
    if(!this._wakeHooked){
      this._wakeHooked = true;
      const go = () => { if(this.ctx && this.ctx.state === "suspended") this.ctx.resume().catch(()=>{}); };
      ["pointerdown","keydown","touchstart"].forEach(ev => window.addEventListener(ev, go, true));
    }
    try{
      await Promise.race([this.ctx.resume(), new Promise(res => setTimeout(res, 200))]);
    }catch(e){}
  }

  // names: stem names to load. metroResolutions: optional {"0.5":path,"1":path,"2":path}
  // — when present, the metronome stem holds all 3 buffers and can switch live.
  // onReserved() fires once the (empty) tracks exist, so the UI can show the lanes and
  // the server-side waveforms while the audio is still downloading.
  // onProgress(done, total) fires after each stem is decoded.
  async setStems(job, names, metroResolutions, onProgress, onReserved){
    this.unload();
    this.ensureCtx();
    this._wake();
    // Tracks first, audio later: with 17 stems on a remote server the download is minutes,
    // and the mixer used to show nothing at all until the last byte arrived.
    names.forEach(name => {
      this.stems[name] = { name, buffer:null, source:null, soundTouch:null, gain:null,
                           // the click track starts muted; a saved session state (applied
                           // right after loading) still wins if the user unmuted it
                           // MIDI companion tracks ("<stem>_midi") start muted too
                           panNode:null, muted:(name === "metronome" || /_midi$/.test(name)),
                           solo:false, vol:1, pan:0 };
    });
    if (onReserved) onReserved();

    // Fetch in parallel (network is the slow part) but DECODE with a small
    // concurrency limit: decodeAudioData on N multi-minute stems at once is
    // fine on desktop and a memory/OOM hazard on phones - iOS Safari in
    // particular aborts the whole batch ("Failed to load stems"), which is why
    // the same session worked on Android and not on an iPhone.
    // Each stem is decoded as soon as ITS download finishes (a slot is free), so
    // decoding overlaps the downloads instead of starting after all of them.
    const CONCURRENCY = this._decodeConcurrency || 2;
    let free = CONCURRENCY; const waiting = [];
    const acquire = () => free > 0 ? (free--, Promise.resolve())
                                   : new Promise(res => waiting.push(res));
    const release = () => { const next = waiting.shift(); if (next) next(); else free++; };

    let done = 0, ok = 0;
    await Promise.all(names.map(async (name) => {
      try {
        const buf = await API.audioBuffer(job, name);
        await acquire();
        try {
          // Safari wants the callback form for some MP3s and rejects the
          // promise form; try promise first, fall back to callbacks.
          const audio = await new Promise((res, rej) => {
            let settled = false;
            try {
              const maybe = this.ctx.decodeAudioData(buf, (b) => { settled = true; res(b); }, (e) => { settled = true; rej(e || new Error('decode failed')); });
              if (maybe && typeof maybe.then === 'function') maybe.then((b) => { if (!settled) res(b); }, (e) => { if (!settled) rej(e); });
            } catch (e) { rej(e); }
          });
          if (this.stems[name]) { this.stems[name].buffer = audio; ok++; }
        } finally { release(); }
      } catch (e) {
        // One unreadable stem must not sink the whole song: log and carry on
        // (the mixer simply shows one track less).
        console.warn('[audio] stem failed to load:', name, e && e.message || e);
        delete this.stems[name];
      }
      done++;
      if (onProgress) onProgress(done, names.length);
    }));
    if (!ok) throw new Error('no stem could be decoded on this device');
    // Load the metronome's other resolution buffers (0.5 / 2); "1" == metronome.wav already loaded.
    if(metroResolutions && this.stems["metronome"]){
      const m=this.stems["metronome"]; m.buffers={ "1": m.buffer };
      await Promise.all(Object.entries(metroResolutions).map(async ([res, _path])=>{
        if(res==="1") return;
        const stemId = "metronome_"+res;            // served as /api/audio/<job>/metronome_0.5
        try{
          const buf=await API.audioBuffer(job, stemId);
          m.buffers[res]=await this.ctx.decodeAudioData(buf);
        }catch(e){ console.warn("[audio] metronome res", res, "load failed", e); }
      }));
      // apply the selected resolution (default "1")
      const sel = (this.metroRes && m.buffers[this.metroRes]) ? this.metroRes : "1";
      this.metroRes = sel; m.buffer = m.buffers[sel];
    }
  }

  // pick the right metronome buffer for a resolution, honoring precount/stop mode.
  // precount (count-in + cutoff) wins; else the stop-only track (full song, cut at
  // the End marker) when armed; else the plain original metronome.
  _metroBufFor(res){
    const m=this.stems["metronome"]; if(!m) return null;
    if(this.precountActive && m.precountBuffers && m.precountBuffers[res]) return m.precountBuffers[res];
    if(this.stopActive && m.stopBuffers && m.stopBuffers[res]) return m.stopBuffers[res];
    return m.buffers ? m.buffers[res] : m.buffer;
  }

  // Switch the active metronome resolution buffer (live-safe). res in {"0.5","1","2"}.
  setMetroResolution(res){
    const m=this.stems["metronome"];
    const buf=this._metroBufFor(res);
    if(!m || !buf){ this.metroRes=res; return; }
    this.metroRes=res; m.buffer=buf;
    if(this.playing) this._restartMetro();
  }

  // Reload the BASE metronome buffers (the 3 resolutions) after the timbre changed
  // server-side. Refetches metronome / metronome_0.5 / metronome_2 (the audio route
  // sends them no-store, and we add a cache-buster), re-decodes into m.buffers, and
  // refreshes the active buffer live. Precount/stop buffers are reloaded separately
  // by PreCount (they're re-baked with the new timbre too). `tag` busts any cache.
  async reloadMetroBuffers(job, metroResolutions, tag){
    const m=this.stems["metronome"]; if(!m) return;
    const resList = metroResolutions ? Object.keys(metroResolutions) : ["0.5","1","2"];
    const bust = tag ? ("?v="+encodeURIComponent(tag)) : "";
    const next = {};
    await Promise.all(resList.map(async res=>{
      const stemId = (res==="1") ? "metronome" : ("metronome_"+res);
      try{
        const buf=await API.audioBuffer(job, stemId + bust);
        next[res]=await this.ctx.decodeAudioData(buf);
      }catch(e){ console.warn("[audio] reload metro res", res, "failed", e); }
    }));
    if(!Object.keys(next).length) return;
    m.buffers = next;
    const sel = (this.metroRes && next[this.metroRes]) ? this.metroRes : "1";
    this.metroRes = sel;
    // refresh the active buffer respecting precount/stop mode, then restart live
    const active = this._metroBufFor(sel) || next[sel];
    if(active) m.buffer = active;
    if(this.playing) this._restartMetro();
  }

  // Reload the audio of ONE stem (a MIDI companion track rendered again with another
  // sound or mode) and, when playing, restart only that source at the current position.
  async reloadStem(job, name, tag){
    const s=this.stems[name]; if(!s) return;
    const bust = tag ? ("?v="+encodeURIComponent(tag)) : "";
    const buf = await API.audioBuffer(job, name + bust);
    s.buffer = await this.ctx.decodeAudioData(buf);
    if(this.playing){
      const pos=this.pos();
      try{ s.source&&s.source.stop(); }catch(e){}
      try{ s.soundTouch&&s.soundTouch.disconnect(); }catch(e){}
      s.source=null; s.soundTouch=null;
      this._startOneSource(s, this.ctx.currentTime+0.03, pos);
    }
  }

  // ── Precount (baked count-in) metronome ──
  // Load the 3 precount WAVs (intro erased + count-in baked) for this job.
  // leadSilence>0 means those WAVs are prepended with silence and are longer than
  // the stems; the metronome then reads at (offset + leadSilence) so the song body
  // still lines up with the stems.
  async loadPrecountMetro(job, files, leadSilence, tag){
    const m=this.stems["metronome"]; if(!m) return;
    m.precountBuffers={};
    this.metroLeadSilence = leadSilence || 0;
    const bust = tag ? ("?v="+encodeURIComponent(tag)) : "";
    await Promise.all(Object.entries(files).map(async ([res, _path])=>{
      const stemId = "metronome_precount_"+res;   // /api/audio/<job>/metronome_precount_0.5 etc.
      try{
        const buf=await API.audioBuffer(job, stemId + bust);
        m.precountBuffers[res]=await this.ctx.decodeAudioData(buf);
      }catch(e){ console.warn("[audio] precount metro", res, "load failed", e); }
    }));
  }
  // Set both metronome-mode flags then refresh the buffer ONCE. Setting the flags
  // before restarting avoids a momentary wrong-buffer restart when switching modes
  // (e.g. precount→stop) — _metroBufFor() then already sees the final state.
  setMetroMode(precountOn, stopOn){
    this.precountActive=!!precountOn;
    this.stopActive=!!stopOn;
    const m=this.stems["metronome"]; if(!m) return;
    const buf=this._metroBufFor(this.metroRes||"1"); if(buf) m.buffer=buf;
    if(this.playing) this._restartMetro();
  }
  // Switch metronome between baked-precount buffers and the originals (keeps the
  // current stop flag). Kept for callers that only toggle precount.
  usePrecountMetro(on){ this.setMetroMode(!!on, this.stopActive); }

  // ── Stop-cutoff metronome (full song, click silenced after the End marker) ──
  // Used when there is NO audible count-in but an End marker is set. Unlike the
  // precount WAVs these are sample-locked to the song from t=0 (no lead silence),
  // so they need no read offset.
  async loadStopMetro(job, files, tag){
    const m=this.stems["metronome"]; if(!m || !files) return;
    m.stopBuffers={};
    const bust = tag ? ("?v="+encodeURIComponent(tag)) : "";
    await Promise.all(Object.entries(files).map(async ([res, _path])=>{
      const stemId = "metronome_stop_"+res;   // /api/audio/<job>/metronome_stop_0.5 etc.
      try{
        const buf=await API.audioBuffer(job, stemId + bust);
        m.stopBuffers[res]=await this.ctx.decodeAudioData(buf);
      }catch(e){ console.warn("[audio] stop metro", res, "load failed", e); }
    }));
  }
  useStopMetro(on){ this.setMetroMode(this.precountActive, !!on); }
  // restart ONLY the metronome source from the current position (live-safe)
  _restartMetro(){
    const m=this.stems["metronome"]; if(!m) return;
    const pos=this.pos();
    try{ m.source&&m.source.stop(); }catch(e){}
    try{ m.soundTouch&&m.soundTouch.disconnect(); }catch(e){}
    m.source=null; m.soundTouch=null;
    this._startOneSource(m, this.ctx.currentTime+0.03, pos);
  }
  // extra read offset for a stem (precount metro is shifted by leadSilence)
  _offsetExtraFor(name){
    if(name==="metronome" && this.precountActive) return this.metroLeadSilence||0;
    return 0;
  }
  unload(){
    this.stop();
    this.stems = {}; this.staticPos = 0; this.duration = 0;
    this.loopOn = false; this.loopA = null; this.loopB = null;   // reset loop across songs
    // keep tempo/pitch state so it persists across songs (R2 caches it too)
  }

  // extraSoloProbe: optional hook returning true when a NON-stem track is
  // soloed (the mobile recording engine's tracks) so stems duck accordingly.
  anySolo(){ return Object.values(this.stems).some(s=>s.solo) || !!(this.extraSoloProbe && this.extraSoloProbe()); }
  // DAW-standard routing:
  //  - Solo is "listen to ONLY soloed tracks" (cumulative across tracks).
  //  - A manual Mute ALWAYS wins (a muted track stays silent even if soloed).
  gainFor(s){
    if(s.muted) return 0;                 // manual mute beats everything
    const solo=this.anySolo();
    const audible = solo ? s.solo : true; // with a solo active, only soloed tracks pass
    return audible ? s.vol : 0;
  }
  applyGains(){ Object.values(this.stems).forEach(s=>{ if(s.gain) s.gain.gain.value=this.gainFor(s); }); }

  // Mute and Solo are independent toggles (a track may be both; mute wins).
  setMute(name,v){ const s=this.stems[name]; if(!s) return; s.muted=v; this.applyGains(); }
  setSolo(name,v){ const s=this.stems[name]; if(!s) return; s.solo=v; this.applyGains(); }
  setVol(name,v){ const s=this.stems[name]; if(!s) return; s.vol=v; if(s.gain) s.gain.gain.value=this.gainFor(s); }
  // pan: -1 = full left, 0 = center, +1 = full right (StereoPannerNode)
  setPan(name,v){ const s=this.stems[name]; if(!s) return; s.pan=Math.max(-1,Math.min(1,v)); if(s.panNode) s.panNode.pan.value=s.pan; }

  // ── Tempo/pitch math ──────────────────────────────────────────────────────
  // Given a tempo ratio (target/base) and pitch in semitones, compute the
  // native playbackRate, the SoundTouch tempo (always 1.0, see the header), the
  // musical SoundTouch pitch, and the effective sync ratio (song-time
  // progression vs real time).
  static computeParams(tempoRatio, pitchSemitones){
    const minR=0.5, maxR=2.0;                          // safe limits
    const tempo = Math.max(minR, Math.min(maxR, tempoRatio));
    const pitchRatio = Math.pow(2, (pitchSemitones||0)/12);
    const playbackRate = tempo;                        // slower AND faster: the source does it
    const soundTouchTempo = 1.0;                       // frames in = frames out
    let soundTouchPitch = pitchRatio / playbackRate;   // musical stems: undo the rate's pitch change
    soundTouchPitch = Math.max(0.25, Math.min(4.0, soundTouchPitch));
    const syncRatio = playbackRate;
    return { playbackRate, soundTouchTempo, soundTouchPitch, syncRatio };
  }

  // SoundTouch pitch to use for a given stem.
  // Musical stems → soundTouchPitch. Metronome → 1.0/playbackRate so its pitch
  // stays at the original click frequency regardless of tempo (never pitched).
  _stPitchFor(name){
    if(name === "metronome") return 1.0 / this.playbackRate;
    return this.soundTouchPitch;
  }

  // Apply tempo (ratio = target/base) + pitch (semitones) live and to future sources.
  applyTempoPitch(tempoRatio, pitchSemitones){
    const p = AudioEngine.computeParams(tempoRatio, pitchSemitones);

    // Re-anchor position under the OLD ratio before switching, so the playhead
    // doesn't jump when the progression speed changes mid-playback.
    if(this.playing) this._reanchor();

    this.playbackRate    = p.playbackRate;
    this.soundTouchTempo = p.soundTouchTempo;
    this.soundTouchPitch = p.soundTouchPitch;
    this.syncRatio       = p.syncRatio;

    // Adopt the new ratio for subsequent position reads (trim included).
    if(this.playing) this._anchorRatio = this.syncRatio * (this.rateTrim || 1);

    // Update any live nodes immediately.
    Object.values(this.stems).forEach(s=>{
      if(s.source){ try{ s.source.playbackRate.setValueAtTime(this.playbackRate * (this.rateTrim || 1), this.ctx.currentTime); }catch(e){} }
      if(s.soundTouch){
        try{
          s.soundTouch.parameters.get("tempo").value = this.soundTouchTempo;
          s.soundTouch.parameters.get("pitch").value = this._stPitchFor(s.name);
          s.soundTouch.parameters.get("rate").value  = 1.0;
        }catch(e){}
      }
    });
  }

  /**
   * Fine playback-rate trim for clock slaving (jam guests).
   *
   * Two devices never render audio at exactly the same speed: their sound
   * cards' sample clocks differ by tens of ppm, so a guest that starts
   * perfectly aligned still slides by tens of milliseconds per minute -
   * audible a few minutes in (the classic "in sync until the bridge").
   * Re-seeking is audible; nudging the reported position is a lie (the
   * speakers keep drifting). The fix is to run slightly faster/slower until
   * the error is absorbed, like any clock-slaving loop.
   *
   * `trim` is a multiplier around 1 (clamped to +/-2%, inaudible: 2% is a
   * third of a semitone and we typically use 0.05%). It multiplies the
   * playback rate on top of the musical tempo, and the position clock uses
   * the same effective ratio so reads stay honest.
   *
   * The trim goes into the source's playbackRate ONLY. It used to be written
   * into SoundTouch's tempo as well, which a node fed in real time cannot
   * honour (see the header): below 1 the sound fell behind the reported
   * position a little more every second, above 1 the node ran dry and held
   * samples. The pitch moves with the trim, by at most a third of a semitone
   * and typically a thousandth of one.
   */
  setRateTrim(trim){
    const t = Math.max(0.98, Math.min(1.02, Number(trim) || 1));
    if(Math.abs(t - (this.rateTrim || 1)) < 1e-6) return;
    if(this.playing) this._reanchor();       // close the books at the old rate
    this.rateTrim = t;
    if(this.playing) this._anchorRatio = this.syncRatio * t;
    const rate = this.playbackRate * t;
    Object.values(this.stems).forEach(s=>{
      if(s.source){ try{ s.source.playbackRate.setValueAtTime(rate, this.ctx.currentTime); }catch(e){} }
    });
  }

  // ── Seamless A/B loop (native AudioBufferSourceNode looping) ──────────────
  // Looping is done IN the audio engine (source.loop + loopStart/loopEnd), not by
  // re-seeking, so it wraps sample-accurately with ZERO gap. loopA/loopB are in
  // SONG time (seconds); each source's loop points add its own read offset (the
  // precount metro's lead silence), exactly like srcOffset in _startOneSource.
  // pos() folds the (linearly advancing) anchor position back into [a,b] so the
  // playhead/chords/lyrics stay in sync with what the buffers actually play.
  setLoop(a, b, on){
    // Raw (unfolded) read position of the live sources, needed below: pos() folds, so
    // it cannot tell us whether the physical read head is already past the new loopEnd.
    const rawBefore = (this.playing && this._anchorTime !== null)
      ? this._anchorPos + (this.ctx.currentTime - this._anchorTime) * this._anchorRatio
      : null;
    this.loopOn = !!on && (a!=null) && (b!=null) && (b>a);
    this.loopA = a; this.loopB = b;
    // apply to every live source
    Object.values(this.stems).forEach(s=> this._applyLoopToSource(s));
    if(this.playing){
      // Loop moved behind the playhead? The live sources are past loopEnd and will
      // never wrap — restart inside the window instead of going silent.
      if(this.loopOn && rawBefore !== null && rawBefore >= this.loopB){ this.seek(this.loopA); return; }
      // re-anchor so pos() is consistent with the (possibly just-enabled) loop window
      this._reanchor();
    }
  }
  _applyLoopToSource(s){
    if(!s || !s.source) return;
    const extra = this._offsetExtraFor(s.name);   // metroLeadSilence for precount metro, else 0
    try{
      if(this.loopOn){
        s.source.loopStart = Math.max(0, this.loopA + extra);
        s.source.loopEnd   = Math.max(s.source.loopStart + 0.01, this.loopB + extra);
        s.source.loop = true;
      } else {
        s.source.loop = false;
      }
    }catch(e){}
  }

  // ── Position (anchor-based, drift-free, tempo-aware) ──────────────────────
  // pos(atCtxTime): song position now, or at a given AudioContext time (lets
  // callers schedule against a precise future audio instant without rAF jitter).
  pos(atCtxTime){
    if(!this.playing) return this.staticPos;
    if(this._anchorTime === null) return this._anchorPos;
    const t = (typeof atCtxTime === "number") ? atCtxTime : this.ctx.currentTime;
    let p = this._anchorPos + (t - this._anchorTime) * this._anchorRatio;
    // When looping, the buffer wraps b→a natively; fold the linear anchor reading
    // back into the [a,b] window so reported position matches the audio.
    if(this.loopOn && this.loopB > this.loopA && p >= this.loopA){
      const span = this.loopB - this.loopA;
      if(p >= this.loopB) p = this.loopA + ((p - this.loopA) % span);
    }
    return p;
  }
  _reanchor(position=null){
    const now = this.ctx ? this.ctx.currentTime : 0;
    this._anchorPos  = (position !== null) ? position : this.pos();
    this._anchorTime = now;
    this._anchorRatio = this.syncRatio * (this.rateTrim || 1);
  }

  // ── Transport ─────────────────────────────────────────────────────────────
  _startSources(when, offset){
    Object.values(this.stems).forEach(s=> this._startOneSource(s, when, offset));
  }
  // Build + start the audio graph for ONE stem (used by play() and live metro switch).
  // Chain: source(playbackRate) -> [soundTouch] -> gain -> panner -> master.
  //
  // `offset` is the SONG position to start reading from. When it's NEGATIVE (a lead-in
  // count-in: the song hasn't started yet, the metronome is counting in over silence),
  // each source is delayed so it enters exactly when the playhead reaches its own start:
  //   - real stems start at song time 0 → delayed by |offset| (silence before then).
  //   - the precount metronome WAV is prefixed by metroLeadSilence and its first
  //     count-in click sits at WAV time (metroLeadSilence + offset); reading from there
  //     makes the count-in begin immediately at `when`.
  _startOneSource(s, when, offset){
    if(!s.buffer) return;              // still downloading/decoding — nothing to play yet
    this._disposeStemNodes(s);         // drop any chain left over from a previous start
    const src=this.ctx.createBufferSource(); src.buffer=s.buffer;
    src.playbackRate.value = this.playbackRate * (this.rateTrim || 1);   // clock-slaving trim
    const g=this.ctx.createGain(); g.gain.value=this.gainFor(s);
    const pan=this.ctx.createStereoPanner(); pan.pan.value = s.pan||0;
    pan.connect(this._out());

    if(this.workletLoaded){
      try{
        const st=new AudioWorkletNode(this.ctx, "soundtouch-processor",
          { processorOptions: { cushionQuanta: this._stCushionQuanta() } });
        st.parameters.get("tempo").value = this.soundTouchTempo;
        st.parameters.get("pitch").value = this._stPitchFor(s.name);
        st.parameters.get("rate").value  = 1.0;
        src.connect(st); st.connect(g); g.connect(pan);
        s.soundTouch=st;
      }catch(e){
        console.warn("[audio] SoundTouch node failed for", s.name, e);
        src.connect(g); g.connect(pan); s.soundTouch=null;
      }
    } else {
      src.connect(g); g.connect(pan); s.soundTouch=null;
    }
    s.source=src; s.gain=g; s.panNode=pan;

    // If an A/B loop is armed, set the source's native loop points (seamless wrap).
    this._applyLoopToSource(s);

    // Where this source's audio sits, in SONG time, including the precount metro's
    // baked lead silence (metro reads `extra` deeper so its body lines up with stems).
    const extra = this._offsetExtraFor(s.name);          // metroLeadSilence for the precount metro, else 0
    const srcOffset = offset + extra;                    // read position in this source's buffer
    if(srcOffset >= 0){
      // normal case (offset>=0, or metro whose lead silence already covers the lead-in)
      src.start(when, srcOffset);
    } else {
      // lead-in: this source's audio starts |srcOffset| seconds AFTER `when`; until
      // then there is silence (the metronome's count-in plays over it). Delay the
      // start and read from 0. Divide by syncRatio so the wall-clock delay matches
      // the song-time gap under time-stretch.
      const delay = (-srcOffset) / (this.syncRatio || 1);
      src.start(when + delay, 0);
    }
  }
  // whenDelay: seconds from now before audio starts (default 60ms). `leadIn` (>=0)
  // starts playback at song position -leadIn (a count-in over silence before t=0);
  // pos() then climbs from -leadIn through 0 as the count-in plays. Returns the
  // absolute ctx time playback begins, so a precount can align clicks to it.
  play(whenDelay=0.06, leadIn=0){
    if(this.playing || !this.ctx) return this.ctx ? this.ctx.currentTime : 0;
    if(this.ctx.state==="suspended") this.ctx.resume();
    this.staticPos = this._foldIntoLoop(this.staticPos || 0);
    const when=this.ctx.currentTime+whenDelay;
    const offset=(this.staticPos||0) - Math.max(0, leadIn);
    this._startSources(when, offset);
    // anchor so pos() reads `offset` at ctx time `when`, advancing at syncRatio
    this._anchorPos=offset; this._anchorTime=when; this._anchorRatio=this.syncRatio;
    this.playing=true;
    return when;
  }

  // ── PRECOUNT via the REAL metronome WAV (no synthesis → no output-latency
  // double-hit). We copy the actual click audio of the N beats that FOLLOW the
  // Start out of the metronome buffer and assemble a count-in AudioBuffer at the
  // song's real local tempo, then play that buffer; when it ends the song starts
  // exactly at the Start, and follows time-stretch because the precount IS the
  // metronome track. See loadPrecountMetro/usePrecountMetro above. ──
  // Release EVERY node of one stem's chain: source → [soundTouch] → gain → pan → master.
  // Only the source and the worklet used to be released, so each play/seek left a gain
  // and a pan node connected to the master for good. With 17 stems a few playhead moves
  // piled up hundreds of live nodes and the browser's audio thread eventually gave up —
  // sound stopped until the page was reloaded (a fresh AudioContext).
  _disposeStemNodes(s){
    if(!s) return;
    try{ s.source && s.source.stop(); }catch(e){}
    try{ s.source && s.source.disconnect(); }catch(e){}
    try{ s.soundTouch && s.soundTouch.disconnect(); }catch(e){}
    // the worklet keeps a message port alive on the audio thread; close it explicitly
    try{ s.soundTouch && s.soundTouch.port && s.soundTouch.port.close(); }catch(e){}
    try{ s.gain && s.gain.disconnect(); }catch(e){}
    try{ s.panNode && s.panNode.disconnect(); }catch(e){}
    s.source=null; s.soundTouch=null; s.gain=null; s.panNode=null;
  }

  stop(){
    if(this.playing) this.staticPos=this.pos();
    Object.values(this.stems).forEach(s=> this._disposeStemNodes(s));
    this.playing=false;
    this._anchorTime=null;
  }
  // A source started PAST loopEnd never wraps: Web Audio only loops while the read
  // position is inside the window, so every stem ran to the end of its buffer and went
  // quiet while pos() — which folds — kept the playhead moving inside the loop. That is
  // the "sound disappears after moving the playhead" bug. Fold like pos() does.
  _foldIntoLoop(t){
    if(!(this.loopOn && this.loopB > this.loopA)) return t;
    if(t < this.loopB) return t;          // before or inside: the native wrap handles it
    const span = this.loopB - this.loopA;
    return this.loopA + ((t - this.loopA) % span);
  }

  seek(t){
    const was=this.playing;
    this.stop(); this.staticPos=Math.max(0, t);
    if(was){
      // Only when audio actually restarts: while paused the raw position is kept so
      // scrubbing outside the loop stays possible.
      this.staticPos = this._foldIntoLoop(this.staticPos);
      if(this.ctx.state==="suspended") this.ctx.resume();
      const when=this.ctx.currentTime+0.04;
      this._startSources(when, this.staticPos);
      this._anchorPos=this.staticPos; this._anchorTime=when; this._anchorRatio=this.syncRatio;
      this.playing=true;
    }
  }
}
