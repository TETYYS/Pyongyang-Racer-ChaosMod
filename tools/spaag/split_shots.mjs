// Splits the Flakpanzer Gepard's burst recording (fire.wav, 12 s of shots one after another) into single-shot clips for the
// "Flying american junk" effect (chaos/effects/spaag-drone.js plays one of them at random for every shot). Run:
//   node tools/spaag/split_shots.mjs <fire.wav> chaos/assets [count]
// -> chaos/assets/flak_shot_1.wav .. flak_shot_<count>.wav (16-bit stereo, as the recording) and chaos/assets/flak_shots.json (their names and lengths).
//
// A shot is a sharp rise out of a (relative) dip; it ends where the next one starts (a 12 ms fade-out hides the cut) or where its own
// tail has died away (-40 dB), at most MAX_S. The `count` clips with the most distinct lengths / peaks are kept: the last shot of each
// burst has its whole tail, the others are cut by their successor, so the set ranges from a crack to a boom with an echo.
import fs from "node:fs";
import path from "node:path";

const [src, outDir, countArg] = process.argv.slice(2);
const COUNT = Number(countArg) || 10;
const MAX_S = 1.1, FADE_S = 0.012, PRE_S = 0.004;
const b = fs.readFileSync(src);
let p = 12, rate = 44100, ch = 2, data = null;
while (p < b.length) {
  const id = b.toString("ascii", p, p + 4), n = b.readUInt32LE(p + 4);
  if (id === "fmt ") { ch = b.readUInt16LE(p + 10); rate = b.readUInt32LE(p + 12); }
  if (id === "data") data = b.subarray(p + 8, p + 8 + n);
  p += 8 + n + (n & 1);
}
const N = Math.floor(data.length / 2 / ch);
const at = (i, c) => data.readInt16LE((i * ch + c) * 2);
const mono = new Float32Array(N);
for (let i = 0; i < N; i++) { let v = 0; for (let c = 0; c < ch; c++) v += at(i, c); mono[i] = v / ch / 32768; }

// 1 ms peak envelope, widened by 1 ms each side
const win = Math.round(rate * 0.001);
const raw = [];
for (let i = 0; i + win <= N; i += win) { let m = 0; for (let j = 0; j < win; j++) m = Math.max(m, Math.abs(mono[i + j])); raw.push(m); }
const sm = raw.map((_, i) => Math.max(raw[Math.max(0, i - 1)], raw[i], raw[Math.min(raw.length - 1, i + 1)]));
const peak = Math.max(...sm);
/** Sharp rises (ms): the level is above `level` x peak and `ratio` times what it was 4-14 ms before; `gap` ms apart at least. */
function onsets(from, to, level, ratio, gap) {
  const out = [];
  for (let k = Math.max(14, from); k < Math.min(sm.length, to); k++) {
    const back = Math.max(...sm.slice(k - 14, k - 3));
    if (sm[k] > level * peak && sm[k] > ratio * back && (!out.length || k - out[out.length - 1] > gap)) out.push(k);
  }
  return out;
}
const ons = onsets(0, sm.length, 0.18, 2.0, 40);
// A clip must hold ONE shot: it starts at an onset and ends where the next one begins (or where its own tail has died away). Shots followed
// by another within MIN_GAP_MS (flutter) are left out, and a clip is cut at the next onset, so it can never hold the start of a second report
// (the recording has extra, quieter cracks between the regular ones; they are not shots themselves: see the loudness test).
const MIN_GAP_MS = 330;
const clips = [];
ons.forEach((k, i) => {
  const next = i + 1 < ons.length ? ons[i + 1] : Infinity;
  if (next - k < MIN_GAP_MS) return;
  let s = k * win;
  while (s > 0 && Math.abs(mono[s]) > 0.01 * peak) s--;
  s = Math.max(0, s - Math.round(PRE_S * rate));
  const nextS = next === Infinity ? N : next * win - Math.round(0.008 * rate);
  let e = Math.min(nextS, s + Math.round(MAX_S * rate));
  let quiet = 0;
  for (let j = s + Math.round(0.1 * rate); j < e; j++) { if (Math.abs(mono[j]) < peak * 0.01) quiet++; else quiet = 0; if (quiet > rate * 0.06) { e = j; break; } }
  let pk = 0;
  for (let j = s; j < e; j++) pk = Math.max(pk, Math.abs(mono[j]));
  // the weak bumps between the real shots (echoes, 20-30% of the loudest crack) are no shots, and a clip shorter than 0.3 s is a shot cut short
  if (pk < 0.55 * peak || (e - s) / rate < 0.3) return;
  clips.push({ s, e, len: (e - s) / rate, pk, cut: e === nextS });
});
console.log(`${ons.length} onsets, ${clips.length} candidate shots:`, clips.map((c) => `${(c.s / rate).toFixed(2)}s/${c.len.toFixed(2)}${c.cut ? "c" : ""}`).join(" "));
// keep a spread: sort by length and pick evenly, always including the longest (natural tails)
clips.sort((a, c) => a.len - c.len);
const pick = [];
for (let i = 0; i < COUNT; i++) pick.push(clips[Math.round(i * (clips.length - 1) / Math.max(1, COUNT - 1))]);
const uniq = [...new Set(pick)];

function wav(c) {
  const n = c.e - c.s, fade = Math.round(FADE_S * rate);
  const out = Buffer.alloc(44 + n * ch * 2);
  out.write("RIFF", 0); out.writeUInt32LE(36 + n * ch * 2, 4); out.write("WAVEfmt ", 8); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20);
  out.writeUInt16LE(ch, 22); out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * ch * 2, 28); out.writeUInt16LE(ch * 2, 32); out.writeUInt16LE(16, 34);
  out.write("data", 36); out.writeUInt32LE(n * ch * 2, 40);
  for (let i = 0; i < n; i++) {
    const g = i > n - fade ? (n - i) / fade : 1;
    for (let k = 0; k < ch; k++) out.writeInt16LE(Math.round(at(c.s + i, k) * g), 44 + (i * ch + k) * 2);
  }
  return out;
}
const names = [];
uniq.forEach((c, i) => {
  const name = `flak_shot_${i + 1}.wav`;
  fs.writeFileSync(path.join(outDir, name), wav(c));
  names.push({ name, len: Math.round(c.len * 1000) / 1000 });
});
fs.writeFileSync(path.join(outDir, "flak_shots.json"), JSON.stringify(names));
console.log("wrote", names.map((n) => `${n.name} ${n.len}s`).join(", "));