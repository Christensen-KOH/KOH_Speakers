/** Procedural retro sound effects (Web Audio oscillators and noise). */

let context: AudioContext | null = null;
let noise: AudioBuffer | null = null;
let muted = false;

function audio(): AudioContext | null {
  if (muted) {
    return null;
  }
  if (context === null) {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) {
      return null;
    }
    context = new Ctor();
    noise = context.createBuffer(1, context.sampleRate, context.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < data.length; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }
  }
  if (context.state === 'suspended') {
    void context.resume();
  }
  return context;
}

export function setSfxMuted(value: boolean): void {
  muted = value;
}

function tone(type: OscillatorType, from: number, to: number, duration: number, volume: number): void {
  const ctx = audio();
  if (ctx === null) return;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(from, ctx.currentTime);
  osc.frequency.exponentialRampToValueAtTime(Math.max(20, to), ctx.currentTime + duration);
  gain.gain.setValueAtTime(volume, ctx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration);
  osc.connect(gain).connect(ctx.destination);
  osc.start();
  osc.stop(ctx.currentTime + duration);
}

function burst(duration: number, volume: number, cutoff: number): void {
  const ctx = audio();
  if (ctx === null || noise === null) return;
  const source = ctx.createBufferSource();
  source.buffer = noise;
  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.setValueAtTime(cutoff, ctx.currentTime);
  filter.frequency.exponentialRampToValueAtTime(60, ctx.currentTime + duration);
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(volume, ctx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration);
  source.connect(filter).connect(gain).connect(ctx.destination);
  source.start();
  source.stop(ctx.currentTime + duration);
}

// Throttle so 20 explosions in one frame don't clip
const lastPlayed = new Map<string, number>();
function throttled(key: string, gapMs: number): boolean {
  const now = performance.now();
  if (now - (lastPlayed.get(key) ?? 0) < gapMs) {
    return true;
  }
  lastPlayed.set(key, now);
  return false;
}

export const sfx = {
  shoot(big = false): void {
    if (throttled('shoot', 40)) return;
    tone('square', big ? 520 : 880, big ? 140 : 220, big ? 0.14 : 0.08, 0.05);
    burst(0.06, 0.05, 3000);
  },
  enemyShoot(): void {
    if (throttled('eshoot', 90)) return;
    tone('square', 420, 160, 0.07, 0.02);
  },
  brick(): void {
    if (throttled('brick', 60)) return;
    burst(0.09, 0.05, 1800);
  },
  hit(): void {
    if (throttled('hit', 50)) return;
    tone('triangle', 300, 120, 0.08, 0.06);
  },
  hurt(): void {
    if (throttled('hurt', 120)) return;
    tone('sawtooth', 180, 60, 0.2, 0.08);
    burst(0.12, 0.06, 900);
  },
  explode(big = true): void {
    if (throttled('boom', 70)) return;
    burst(big ? 0.55 : 0.25, big ? 0.16 : 0.08, big ? 1200 : 2200);
    tone('sine', big ? 120 : 200, 40, big ? 0.4 : 0.2, big ? 0.12 : 0.05);
  },
  cash(): void {
    if (throttled('cash', 80)) return;
    tone('square', 988, 988, 0.06, 0.04);
    window.setTimeout(() => tone('square', 1319, 1319, 0.12, 0.04), 60);
  },
  power(): void {
    tone('triangle', 330, 990, 0.3, 0.06);
  },
  alarm(): void {
    if (throttled('alarm', 900)) return;
    tone('square', 660, 440, 0.25, 0.05);
  },
  wave(): void {
    tone('sawtooth', 220, 440, 0.25, 0.05);
    window.setTimeout(() => tone('sawtooth', 330, 660, 0.3, 0.05), 180);
  },
};
