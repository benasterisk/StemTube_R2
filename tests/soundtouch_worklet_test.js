// Deterministic, browser-free test of static/wasm/soundtouch-worklet.js.
//
// The worklet has an opt-in "burst scheduling" mode (processorOptions.cushionQuanta,
// used on WebKit - see the comment in the worklet). This test proves that the mode
// changes WHEN samples are computed and emitted, never WHICH samples:
//   - N nodes fed the same input stay identical to each other, sample for sample
//     (stems stay aligned), also across live tempo / pitch changes;
//   - at most one SoundTouch sequence is computed per render quantum;
//   - the samples handed out by the SoundTouch pipe are the same, in the same order,
//     as without the option (the reference path is the untouched original code);
//   - the output starts exactly `cushionQuanta` quanta later;
//   - no "held" frame (render gap) in steady state, where the reference path has some.
//
// Run (macOS, no dependency):
//   /System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc \
//       tests/soundtouch_worklet_test.js -- static/wasm/soundtouch-worklet.js
// or with Node:  node tests/soundtouch_worklet_test.js [static/wasm/soundtouch-worklet.js]
// (written for both; verified with jsc - the Node path has not been run.)
// Exit status 1 when a check fails. Takes about a minute.

var IS_NODE = typeof process !== "undefined" && process.versions && !!process.versions.node;
var out = IS_NODE ? function (s) { console.log(s); } : print;
var workletPath = IS_NODE
  ? (process.argv[2] || require("path").join(__dirname, "..", "static", "wasm", "soundtouch-worklet.js"))
  : arguments[0];

globalThis.sampleRate = 48000;
globalThis.currentFrame = 0;
globalThis.AudioWorkletProcessor = class { constructor() { this.port = { onmessage: null, postMessage() {}, close() {} }; } };
var Processor = null;
globalThis.registerProcessor = function (name, cls) { Processor = cls; };
if (IS_NODE) require("vm").runInThisContext(require("fs").readFileSync(workletPath, "utf8"), { filename: workletPath });
else load(workletPath);

var CUSHION = 16, QUANTUM = 128;

// music-like deterministic stereo input: drifting partials + noise bursts, so WSOLA has real work to do
function makeInput(seconds) {
  var n = Math.floor(seconds * 48000), L = new Float32Array(n), R = new Float32Array(n), seed = 12345;
  function rnd() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; }
  var freqs = [82.4, 110, 164.8, 220, 329.6, 440, 554.4, 659.3, 987.8, 1318.5];
  for (var i = 0; i < n; i++) {
    var t = i / 48000, v = 0, w = 0;
    for (var k = 0; k < freqs.length; k++) {
      var a = 0.08 * (0.6 + 0.4 * Math.sin(2 * Math.PI * (0.31 + 0.07 * k) * t + k));
      v += a * Math.sin(2 * Math.PI * freqs[k] * t * (1 + 0.002 * Math.sin(2 * Math.PI * 0.5 * t + k)));
      w += a * Math.sin(2 * Math.PI * freqs[k] * 1.001 * t + 0.3 * k);
    }
    var beat = (t * 2) % 1, env = beat < 0.06 ? Math.exp(-beat * 60) : 0, nz = rnd() * env * 0.5;
    L[i] = v + nz; R[i] = w + nz * 0.8;
  }
  return [L, R];
}

// Runs `count` identical nodes side by side, quantum by quantum, as a render thread would.
// changes: [{ atQuantum, tempo, pitch }] = live parameter changes.
function run(opts, count, input, leadQuanta, params, changes) {
  var nodes = [], outs = [], produced = [];
  for (var k = 0; k < count; k++) {
    var node = new Processor(opts);
    (function (node, idx) {                       // log every sample the pipe hands out, in order
      var ob = node._pipe.outputBuffer, orig = ob.receiveSamples.bind(ob);
      produced[idx] = [];
      ob.receiveSamples = function (dst, frames) { orig(dst, frames); for (var i = 0; i < frames * 2; i++) produced[idx].push(dst[i]); };
    })(node, k);
    nodes.push(node); outs.push([]);
  }
  var Q = Math.floor(input[0].length / QUANTUM), p = { rate: [1], tempo: [params.tempo], pitch: [params.pitch], pitchSemitones: [0] };
  var zero = new Float32Array(QUANTUM), maxPerQuantum = 0, prodAtChange = null;
  for (var q = 0; q < leadQuanta + Q; q++) {
    globalThis.currentFrame = q * QUANTUM;
    (changes || []).forEach(function (c) {
      if (c.atQuantum === q) { p.tempo = [c.tempo]; p.pitch = [c.pitch]; prodAtChange = produced.map(function (a) { return a.length; }); }
    });
    var inL = zero, inR = zero;
    if (q >= leadQuanta) { var o = (q - leadQuanta) * QUANTUM; inL = input[0].subarray(o, o + QUANTUM); inR = input[1].subarray(o, o + QUANTUM); }
    var bursts = 0;
    for (var k2 = 0; k2 < count; k2++) {
      var n2 = nodes[k2], before = produced[k2].length, outBefore = n2._pipe.outputBuffer.frameCount;
      var oL = new Float32Array(QUANTUM), oR = new Float32Array(QUANTUM);
      n2.process([[inL, inR]], [[oL, oR]], p);
      var emitted = (produced[k2].length - before) / 2;
      if (n2._pipe.outputBuffer.frameCount + emitted > outBefore + 64) bursts++;       // a sequence was computed
      for (var i = 0; i < QUANTUM; i++) { outs[k2].push(oL[i]); outs[k2].push(oR[i]); }
    }
    if (bursts > maxPerQuantum) maxPerQuantum = bursts;
  }
  return { outs: outs, produced: produced, maxPerQuantum: maxPerQuantum, prodAtChange: prodAtChange };
}
function same(a, b) { if (a.length !== b.length) return false; for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; }
function prefixSame(a, b) { var n = Math.min(a.length, b.length); for (var i = 0; i < n; i++) if (a[i] !== b[i]) return i; return -1; }
function firstNonZero(a) { for (var i = 0; i < a.length; i++) if (a[i] !== 0) return i >> 1; return -1; }
function heldFrames(r, k) {      // output frames repeated from the previous one (the pipe had nothing to give)
  var o = r.outs[k], n = 0, started = false;
  for (var i = 2; i < o.length; i += 2) { if (o[i] !== 0) started = true; if (started && o[i] !== 0 && o[i] === o[i - 2] && o[i + 1] === o[i - 1]) n++; }
  return n;
}

var fails = 0;
function check(name, ok, detail) { if (!ok) fails++; out((ok ? "PASS  " : "FAIL  ") + name + (detail ? "   " + detail : "")); }
var WITH = { processorOptions: { cushionQuanta: CUSHION } }, LEAD = 23, N = 13;
var input = makeInput(6);

[
  ["neutral",                    { tempo: 1.0, pitch: 1.0 }, null],
  ["slow 0.8",                   { tempo: 0.8, pitch: 1.0 }, null],
  ["slow 0.5",                   { tempo: 0.5, pitch: 1.0 }, null],
  ["fast 1.25 (engine: rate)",   { tempo: 1.0, pitch: 1 / 1.25 }, null],
  ["pitch +3",                   { tempo: 1.0, pitch: Math.pow(2, 3 / 12) }, null],
  ["pitch -3",                   { tempo: 1.0, pitch: Math.pow(2, -3 / 12) }, null],
  ["slow 0.7, pitch +2",         { tempo: 0.7, pitch: Math.pow(2, 2 / 12) }, null],
  ["live tempo 1.0 -> 0.8",      { tempo: 1.0, pitch: 1.0 }, [{ atQuantum: 900, tempo: 0.8, pitch: 1.0 }]],
  ["live pitch 0 -> +2",         { tempo: 1.0, pitch: 1.0 }, [{ atQuantum: 900, tempo: 1.0, pitch: Math.pow(2, 2 / 12) }]],
  ["live tempo 0.8 -> 1.0",      { tempo: 0.8, pitch: 1.0 }, [{ atQuantum: 900, tempo: 1.0, pitch: 1.0 }]],
].forEach(function (c) {
  var name = c[0], params = c[1], changes = c[2];
  var ref = run(undefined, N, input, LEAD, params, changes);          // no option: the original code path
  var cu = run(WITH, N, input, LEAD, params, changes);
  out("--- " + name);
  check("explicit cushionQuanta 0 == no option", same(ref.outs[0], run({ processorOptions: { cushionQuanta: 0 } }, 1, input, LEAD, params, changes).outs[0]));
  var aligned = true; for (var k = 1; k < N; k++) if (!same(cu.outs[0], cu.outs[k])) aligned = false;
  check(N + " nodes with a cushion stay identical to each other", aligned);
  check("at most 1 sequence per quantum (without cushion: " + ref.maxPerQuantum + ")", cu.maxPerQuantum <= 1, "max " + cu.maxPerQuantum);
  if (!changes) {
    var d = prefixSame(ref.produced[0], cu.produced[0]);
    check("same samples out of the pipe, with and without cushion", d === -1, d === -1 ? "" : "first difference at frame " + (d >> 1));
  } else {
    // what was computed but not yet emitted at the change is dropped by the flush in both modes
    var a = ref.produced[0].slice(ref.prodAtChange[0]), b = cu.produced[0].slice(cu.prodAtChange[0]);
    var M = Math.min(a.length, b.length), ok = M > 48000, at = -1;
    for (var i = 0; i < M; i++) if (a[i] !== b[i]) { ok = false; at = i >> 1; break; }
    check("after the live change: same samples out of the pipe", ok, "compared " + (M >> 1) + " frames" + (at >= 0 ? ", first difference at frame " + at : ""));
  }
  var s0 = firstNonZero(ref.outs[0]), s1 = firstNonZero(cu.outs[0]);
  check("output starts exactly " + CUSHION + " quanta later", s1 - s0 === CUSHION * QUANTUM, "diff " + (s1 - s0) + " frames");
});

out("--- more nodes than the cushion can serialize, small cushions");
var one = run(undefined, 1, input, LEAD, { tempo: 1.0, pitch: 1.0 }, null);
[[20, 16], [30, 16], [7, 8], [13, 4], [5, 1]].forEach(function (c) {
  var r = run({ processorOptions: { cushionQuanta: c[1] } }, c[0], input, LEAD, { tempo: 1.0, pitch: 1.0 }, null);
  var aligned = true; for (var k = 1; k < c[0]; k++) if (!same(r.outs[0], r.outs[k])) aligned = false;
  check(c[0] + " nodes, cushion " + c[1] + ": aligned, same samples", aligned && prefixSame(one.produced[0], r.produced[c[0] - 1]) === -1,
        "max " + r.maxPerQuantum + " sequences/quantum (without cushion: " + c[0] + ")");
});

out("--- render gaps (held frames) in 6 s of neutral playback");
var cu13 = run(WITH, 13, input, LEAD, { tempo: 1.0, pitch: 1.0 }, null);
check("no held frame with a cushion (without: " + heldFrames(one, 0) + ")", heldFrames(cu13, 12) === 0);

out("--- long slowed-down runs: the output FIFO keeps a growing backlog");
var longIn = makeInput(20);
[["slow 0.8, 20 s", { tempo: 0.8, pitch: 1.0 }], ["slow 0.5, 20 s", { tempo: 0.5, pitch: 1.0 }],
 ["slow 0.7 pitch +2, 20 s", { tempo: 0.7, pitch: Math.pow(2, 2 / 12) }], ["pitch -5, 20 s", { tempo: 1.0, pitch: Math.pow(2, -5 / 12) }]].forEach(function (c) {
  var t0 = Date.now(), ref = run(undefined, 1, longIn, LEAD, c[1], null), t1 = Date.now();
  var cu = run(WITH, 3, longIn, LEAD, c[1], null), t2 = Date.now();
  check(c[0] + ": same samples, nodes aligned", prefixSame(ref.produced[0], cu.produced[2]) === -1 && same(cu.outs[0], cu.outs[1]) && same(cu.outs[0], cu.outs[2]),
        "compute time per node: " + (t1 - t0) + " ms without, " + Math.round((t2 - t1) / 3) + " ms with (logging included)");
});

out(fails === 0 ? "\nALL PASS" : "\n" + fails + " FAILURE(S)");
if (fails) { if (IS_NODE) process.exit(1); else quit(1); }
