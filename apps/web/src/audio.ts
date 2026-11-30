import { getClientValue, setClientValue } from "./client-state.ts";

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

export class AudioManager {
  private readonly music = new Map<string, HTMLAudioElement>();
  private readonly effects = new Map<string, HTMLAudioElement>();
  private currentMusic?: HTMLAudioElement;
  private musicPaused = false;
  private settings: AudioSettings;
  private unlocked = false;
  private ducked = false;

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

  async unlock(): Promise<void> { this.unlocked = true; }

  update(settings: AudioSettings): void {
    this.settings = settings;
    this.applyMusicVolume();
    if (settings.masterMuted) this.currentMusic?.pause();
    for (const audio of this.effects.values()) audio.volume = settings.masterMuted ? 0 : settings.sfxVolume;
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
