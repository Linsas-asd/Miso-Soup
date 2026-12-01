import { getClientValue, setClientValue } from "./client-state.ts";

export type AtmosphereStage = "FOG" | "GLIMMER" | "APPROACH" | "TRUTH";

export interface AudioSettings {
  masterMuted: boolean;
  narrationMuted: boolean;
  musicVolume: number;
  sfxVolume: number;
  narrationVolume: number;
  voiceRate: number;
  voiceName: string;
  reduceMotion: boolean;
  autoReadReveal: boolean;
  fontSize: number;
  /** Eye-driven ambient layer; independent from music and narration. */
  atmosphereEnabled: boolean;
}

export const defaultAudioSettings: AudioSettings = {
  masterMuted: false,
  narrationMuted: false,
  musicVolume: 0.28,
  sfxVolume: 0.45,
  narrationVolume: 0.85,
  voiceRate: 1,
  voiceName: "",
  reduceMotion: false,
  autoReadReveal: false,
  fontSize: 16,
  atmosphereEnabled: true,
};

export function loadAudioSettings(): AudioSettings {
  try {
    const saved = JSON.parse(getClientValue("mitang-audio-settings") ?? "{}") as Partial<AudioSettings>;
    return { ...defaultAudioSettings, ...saved };
  } catch { return { ...defaultAudioSettings }; }
}

export function saveAudioSettings(settings: AudioSettings): Promise<void> {
  return setClientValue("mitang-audio-settings", JSON.stringify(settings));
}

const stageTone: Record<AtmosphereStage, { noise: number; filter: number; drone: number; shimmer: number; shimmerHz: number }> = {
  FOG: { noise: 0.05, filter: 320, drone: 0.03, shimmer: 0, shimmerHz: 640 },
  GLIMMER: { noise: 0.062, filter: 520, drone: 0.036, shimmer: 0.0035, shimmerHz: 880 },
  APPROACH: { noise: 0.075, filter: 780, drone: 0.045, shimmer: 0.006, shimmerHz: 990 },
  TRUTH: { noise: 0.05, filter: 1_240, drone: 0.05, shimmer: 0.011, shimmerHz: 1_320 },
};

/**
 * First dynamic-scene layer: a procedural ambience whose filter, drone and
 * shimmer follow confirmed key eyes. No extra audio assets are required, and
 * Reduced Motion silences the whole layer.
 */
class AtmosphereEngine {
  private context?: AudioContext;
  private master?: GainNode;
  private noiseGain?: GainNode;
  private noiseFilter?: BiquadFilterNode;
  private droneGain?: GainNode;
  private shimmerGain?: GainNode;
  private shimmer?: OscillatorNode;
  private stage: AtmosphereStage = "FOG";
  private active = false;

  get available(): boolean { return typeof AudioContext !== "undefined"; }

  ensure(): void {
    if (this.context || !this.available) return;
    try {
      const context = new AudioContext();
      const master = context.createGain();
      master.gain.value = this.active ? 0.9 : 0;
      master.connect(context.destination);

      const noiseBuffer = context.createBuffer(1, context.sampleRate * 2, context.sampleRate);
      const data = noiseBuffer.getChannelData(0);
      let last = 0;
      for (let index = 0; index < data.length; index += 1) {
        const white = Math.random() * 2 - 1;
        last = (last + 0.02 * white) / 1.02;
        data[index] = last * 3.5;
      }
      const source = context.createBufferSource();
      source.buffer = noiseBuffer;
      source.loop = true;
      const filter = context.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.value = stageTone[this.stage].filter;
      const noiseGain = context.createGain();
      noiseGain.gain.value = stageTone[this.stage].noise;
      source.connect(filter).connect(noiseGain).connect(master);
      source.start();

      const droneGain = context.createGain();
      droneGain.gain.value = stageTone[this.stage].drone;
      droneGain.connect(master);
      for (const frequency of [55, 82.5]) {
        const oscillator = context.createOscillator();
        oscillator.type = "sine";
        oscillator.frequency.value = frequency;
        oscillator.connect(droneGain);
        oscillator.start();
      }

      const shimmer = context.createOscillator();
      shimmer.type = "sine";
      shimmer.frequency.value = stageTone[this.stage].shimmerHz;
      const shimmerGain = context.createGain();
      shimmerGain.gain.value = stageTone[this.stage].shimmer;
      shimmer.connect(shimmerGain).connect(master);
      shimmer.start();

      Object.assign(this, { context, master, noiseGain, noiseFilter: filter, droneGain, shimmerGain, shimmer });
    } catch {
      this.context = undefined;
    }
  }

  setStage(stage: AtmosphereStage, active: boolean): void {
    this.stage = stage;
    this.active = active;
    this.ensure();
    const context = this.context;
    if (!context || !this.master || !this.noiseGain || !this.noiseFilter || !this.droneGain || !this.shimmerGain || !this.shimmer) return;
    const tone = stageTone[stage];
    const now = context.currentTime;
    const ramp = 0.9;
    this.master.gain.setTargetAtTime(active ? 0.9 : 0, now, 0.35);
    this.noiseGain.gain.setTargetAtTime(tone.noise, now, ramp);
    this.noiseFilter.frequency.setTargetAtTime(tone.filter, now, ramp);
    this.droneGain.gain.setTargetAtTime(tone.drone, now, ramp);
    this.shimmerGain.gain.setTargetAtTime(tone.shimmer, now, ramp);
    this.shimmer.frequency.setTargetAtTime(tone.shimmerHz, now, ramp);
    if (context.state === "suspended" && active) void context.resume().catch(() => undefined);
  }

  /** Short triad swell used when the rule state actually reveals the solution. */
  revealCue(active: boolean): void {
    if (!active) return;
    this.ensure();
    const context = this.context;
    if (!context) return;
    const now = context.currentTime;
    for (const [index, frequency] of [392, 493.88, 587.33].entries()) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = "sine";
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0, now + index * 0.06);
      gain.gain.linearRampToValueAtTime(0.05, now + index * 0.06 + 0.18);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 2.2);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(now + index * 0.06);
      oscillator.stop(now + 2.4);
    }
  }

  dispose(): void {
    void this.context?.close().catch(() => undefined);
    this.context = undefined;
  }
}

export class AudioManager {
  private readonly music = new Map<string, HTMLAudioElement>();
  private readonly effects = new Map<string, HTMLAudioElement>();
  private readonly atmosphere = new AtmosphereEngine();
  private currentMusic?: HTMLAudioElement;
  private musicPaused = false;
  private settings: AudioSettings;
  private unlocked = false;
  private ducked = false;
  private stage: AtmosphereStage = "FOG";

  constructor(settings: AudioSettings) {
    this.settings = settings;
    this.music.set("menu", this.track("/audio/ambient-rain.wav", true));
    this.music.set("game", this.track("/audio/ambient-rain.wav", true));
    this.music.set("reveal", this.track("/audio/reveal-theme.wav", false));
    this.effects.set("click", this.track("/audio/ui-click.wav", false));
    this.effects.set("answer", this.track("/audio/answer-chime.wav", false));
  }

  private track(src: string, loop: boolean): HTMLAudioElement {
    const audio = new Audio(src);
    audio.loop = loop;
    audio.preload = "auto";
    audio.addEventListener("error", () => console.warn(`Audio unavailable: ${src}`));
    return audio;
  }

  async unlock(): Promise<void> {
    this.unlocked = true;
    if (this.atmosphereActive) this.atmosphere.setStage(this.stage, true);
  }

  update(settings: AudioSettings): void {
    this.settings = settings;
    this.applyMusicVolume();
    if (settings.masterMuted) this.currentMusic?.pause();
    for (const audio of this.effects.values()) audio.volume = settings.masterMuted ? 0 : settings.sfxVolume;
    this.applyAtmosphere();
  }

  private get atmosphereActive(): boolean {
    return this.unlocked && !this.settings.masterMuted && this.settings.atmosphereEnabled && !this.settings.reduceMotion;
  }

  /** Called whenever the confirmed eye coverage changes the scene stage. */
  setAtmosphere(stage: AtmosphereStage): void {
    this.stage = stage;
    this.applyAtmosphere();
  }

  revealCue(): void {
    if (this.atmosphereActive) this.atmosphere.revealCue(true);
  }

  dispose(): void {
    this.atmosphere.dispose();
  }

  private applyAtmosphere(): void {
    this.atmosphere.setStage(this.stage, this.atmosphereActive);
  }

  private applyMusicVolume(): void {
    if (!this.currentMusic) return;
    this.currentMusic.volume = this.settings.masterMuted ? 0 : this.settings.musicVolume * (this.ducked ? 0.22 : 1);
  }

  async playMusic(scene: "menu" | "game" | "reveal"): Promise<void> {
    if (!this.unlocked || this.settings.masterMuted || (scene === "reveal" && this.settings.reduceMotion)) return;
    const next = this.music.get(scene);
    if (!next || next === this.currentMusic) { if (this.currentMusic && !this.musicPaused) await this.currentMusic.play().catch(() => undefined); return; }
    const previous = this.currentMusic;
    if (previous) { previous.pause(); previous.currentTime = 0; }
    this.currentMusic = next;
    this.musicPaused = false;
    next.currentTime = 0;
    this.applyMusicVolume();
    await next.play().catch(() => undefined);
  }

  hasCurrentMusic(): boolean { return Boolean(this.currentMusic); }
  isMusicPlaying(): boolean { return Boolean(this.currentMusic && !this.currentMusic.paused && !this.musicPaused); }

  pauseMusic(): void {
    if (!this.currentMusic) return;
    this.currentMusic.pause();
    this.musicPaused = true;
  }

  async resumeMusic(): Promise<void> {
    if (!this.currentMusic) return;
    this.musicPaused = false;
    this.applyMusicVolume();
    await this.currentMusic.play().catch(() => undefined);
  }

  stopMusic(): void {
    this.currentMusic?.pause();
    if (this.currentMusic) this.currentMusic.currentTime = 0;
    this.currentMusic = undefined;
    this.musicPaused = false;
  }

  effect(name: "click" | "answer"): void {
    if (!this.unlocked || this.settings.masterMuted || this.settings.reduceMotion) return;
    const audio = this.effects.get(name);
    if (!audio) return;
    audio.volume = this.settings.sfxVolume;
    audio.currentTime = 0;
    void audio.play().catch(() => undefined);
  }

  duck(on: boolean): void { this.ducked = on; this.applyMusicVolume(); }
}
