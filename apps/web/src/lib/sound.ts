// The cabinet's sounds, synthesised with WebAudio (square and triangle voices, like the boards they recall): no files
// to load or license. On by default with a remembered mute. Browsers start audio only from a user gesture, so the
// context is created and resumed on the first press or key anywhere: a cue the timer plays later (bets closing, the
// minute starting) is then heard.
// Sound is never the only signal: every cue has a visible counterpart.
import { useSyncExternalStore } from "react";

export type Cue = "coin" | "press" | "tick" | "lock" | "go" | "reveal" | "win" | "lose" | "error";

const KEY = "parallax.muted";
const listeners = new Set<() => void>();
let muted = typeof localStorage !== "undefined" && localStorage.getItem(KEY) === "1";
let ctx: AudioContext | null = null;

function audio(): AudioContext | null {
  if (typeof AudioContext === "undefined") return null;
  ctx ??= new AudioContext();
  if (ctx.state === "suspended") void ctx.resume();
  return ctx;
}

if (typeof window !== "undefined") {
  const unlock = () => {
    audio();
    window.removeEventListener("pointerdown", unlock, true);
    window.removeEventListener("keydown", unlock, true);
  };
  window.addEventListener("pointerdown", unlock, true);
  window.addEventListener("keydown", unlock, true);
}

/** One note: frequency (Hz), start offset and length (s), voice, peak gain. */
type Note = [freq: number, at: number, len: number, type?: OscillatorType, gain?: number];

const CUES: Record<Cue, Note[]> = {
  coin: [
    [988, 0, 0.08, "square", 0.08],
    [1319, 0.08, 0.32, "square", 0.08],
  ],
  press: [[440, 0, 0.05, "square", 0.05]],
  tick: [[1760, 0, 0.03, "square", 0.035]],
  lock: [
    [523, 0, 0.09, "square", 0.07],
    [392, 0.1, 0.09, "square", 0.07],
    [262, 0.2, 0.22, "square", 0.07],
  ],
  go: [
    [784, 0, 0.07, "square", 0.08],
    [784, 0.12, 0.07, "square", 0.08],
    [1568, 0.24, 0.3, "square", 0.09],
  ],
  reveal: [
    [659, 0, 0.07, "triangle", 0.12],
    [880, 0.07, 0.12, "triangle", 0.12],
  ],
  win: [
    [523, 0, 0.1, "square", 0.08],
    [659, 0.1, 0.1, "square", 0.08],
    [784, 0.2, 0.1, "square", 0.08],
    [1047, 0.3, 0.12, "square", 0.08],
    [784, 0.42, 0.08, "square", 0.08],
    [1047, 0.5, 0.45, "square", 0.09],
  ],
  lose: [
    [392, 0, 0.18, "triangle", 0.1],
    [370, 0.18, 0.18, "triangle", 0.1],
    [349, 0.36, 0.18, "triangle", 0.1],
    [330, 0.54, 0.5, "triangle", 0.1],
  ],
  error: [
    [220, 0, 0.12, "square", 0.06],
    [175, 0.13, 0.22, "square", 0.06],
  ],
};

export function play(cue: Cue): void {
  if (muted) return;
  const a = audio();
  if (!a) return;
  const t0 = a.currentTime;
  for (const [freq, at, len, type = "square", peak = 0.08] of CUES[cue]) {
    const osc = a.createOscillator();
    const g = a.createGain();
    osc.type = type;
    osc.frequency.value = freq;
    g.gain.setValueAtTime(0, t0 + at);
    g.gain.linearRampToValueAtTime(peak, t0 + at + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + len);
    osc.connect(g).connect(a.destination);
    osc.start(t0 + at);
    osc.stop(t0 + at + len + 0.02);
  }
}

export function setMuted(m: boolean): void {
  muted = m;
  localStorage.setItem(KEY, m ? "1" : "0");
  if (!m) play("press");
  for (const l of listeners) l();
}

export const useMuted = (): boolean =>
  useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => muted,
  );
