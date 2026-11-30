import type { AudioSettings } from "./audio.ts";

export interface SpeechBoundary {
  charIndex: number;
  charLength: number;
  audioMs: number;
  text?: string;
}

export interface SpeechProgress {
  type: "start" | "boundary" | "segment-end" | "complete";
  charIndex?: number;
  charLength?: number;
  audioMs?: number;
  granularity?: "word" | "sentence" | "segment";
}

export interface SpeechProvider {
  id: string;
  speak(text: string, settings: AudioSettings, onProgress?: (progress: SpeechProgress) => void): Promise<boolean>;
  pause?(): Promise<boolean> | boolean;
  resume?(): Promise<boolean> | boolean;
  cancel(): void;
  voices?(): Promise<{ name: string; lang: string }[]>;
}

export interface SynthesizedSpeech {
  audioDataUrl: string;
  durationMs: number;
  granularity: "word" | "sentence" | "segment";
  timeline: SpeechBoundary[];
}

function splitSpeechSegments(text: string): { text: string; start: number }[] {
  const pieces = text.match(/[^。！？!?；;\n]+[。！？!?；;]?|[。！？!?；;]+/gu) ?? [text];
  const segments: { text: string; start: number }[] = [];
  let start = 0;
  for (const piece of pieces) {
    const index = text.indexOf(piece, start);
    const offset = index >= 0 ? index : start;
    const previous = segments.at(-1);
    if (previous && offset === previous.start + previous.text.length && previous.text.length + piece.length <= 90) previous.text += piece;
    else segments.push({ text: piece, start: offset });
    start = offset + piece.length;
  }
  return segments.length > 0 ? segments : [{ text, start: 0 }];
}

export class SystemSpeechProvider implements SpeechProvider {
  id = "system";
  private current?: SpeechSynthesisUtterance;
  private resolver?: (played: boolean) => void;
  private sequence = 0;

  async speak(text: string, settings: AudioSettings, onProgress?: (progress: SpeechProgress) => void): Promise<boolean> {
    if (!("speechSynthesis" in window)) return false;
    this.cancel();
    const sequence = ++this.sequence;
    const segments = splitSpeechSegments(text);
    return await new Promise<boolean>((resolve) => {
      let index = 0;
      const finish = (played: boolean): void => {
        if (sequence !== this.sequence) return;
        this.current = undefined;
        this.resolver = undefined;
        if (played) onProgress?.({ type: "complete", charIndex: text.length, audioMs: 0 });
        resolve(played);
      };
      const next = (): void => {
        if (sequence !== this.sequence) return;
        if (index >= segments.length) { finish(true); return; }
        const segment = segments[index++];
        if (!segment) return;
        const utterance = new SpeechSynthesisUtterance(segment.text);
        utterance.lang = "zh-CN";
        utterance.rate = settings.voiceRate;
        utterance.volume = settings.narrationVolume;
        const voice = speechSynthesis.getVoices().find((item) => item.name === settings.voiceName) ?? speechSynthesis.getVoices().find((item) => item.lang.startsWith("zh"));
        if (voice) utterance.voice = voice;
        this.current = utterance;
        this.resolver = (played) => { this.resolver = undefined; resolve(played); };
        utterance.onstart = () => {
          if (sequence !== this.sequence) return;
          onProgress?.({ type: "start", charIndex: segment.start, charLength: segment.text.length, granularity: "segment" });
        };
        utterance.onboundary = (event) => {
          if (sequence === this.sequence) onProgress?.({ type: "boundary", charIndex: segment.start + event.charIndex, charLength: event.charLength || 1, audioMs: 0, granularity: "word" });
        };
        utterance.onend = () => {
          if (sequence !== this.sequence) return;
          onProgress?.({ type: "segment-end", charIndex: segment.start + segment.text.length, charLength: 0, granularity: "segment" });
          next();
        };
        utterance.onerror = () => { if (sequence === this.sequence) finish(false); };
        speechSynthesis.speak(utterance);
      };
      onProgress?.({ type: "start", charIndex: 0, charLength: segments[0]?.text.length ?? 0, granularity: "segment" });
      next();
    });
  }

  async pause(): Promise<boolean> {
    if (!this.current) return false;
    speechSynthesis.pause();
    return true;
  }

  async resume(): Promise<boolean> {
    if (!this.current) return false;
    speechSynthesis.resume();
    return true;
  }

  cancel(): void {
    this.sequence += 1;
    if ("speechSynthesis" in window) speechSynthesis.cancel();
    const finish = this.resolver;
    this.current = undefined;
    this.resolver = undefined;
    finish?.(false);
  }

  async voices(): Promise<{ name: string; lang: string }[]> {
    if (!("speechSynthesis" in window)) return [];
    return speechSynthesis.getVoices().map((voice) => ({ name: voice.name, lang: voice.lang }));
  }
}

export class ElectronSpeechProvider implements SpeechProvider {
  id = "windows-system-timeline";
  private readonly bridge: NonNullable<Window["mitangDesktop"]>;
  private audio?: HTMLAudioElement;
  private frame?: number;
  private resolver?: (played: boolean) => void;
  private sequence = 0;
  private timeline: SpeechBoundary[] = [];
  private timelineIndex = 0;
  private paused = false;
  private onProgress?: (progress: SpeechProgress) => void;
  private granularity: SynthesizedSpeech["granularity"] = "segment";
  private durationMs = 0;

  constructor(bridge: NonNullable<Window["mitangDesktop"]>) { this.bridge = bridge; }

  async speak(text: string, settings: AudioSettings, onProgress?: (progress: SpeechProgress) => void): Promise<boolean> {
    this.cancel();
    const sequence = ++this.sequence;
    let clip: SynthesizedSpeech;
    try { clip = await this.bridge.speak(text, { rate: settings.voiceRate, volume: settings.narrationVolume, voice: settings.voiceName }); }
    catch (error) {
      if (sequence !== this.sequence) return false;
      console.warn("System speech unavailable", error instanceof Error ? error.message : "unknown");
      return false;
    }
    if (sequence !== this.sequence || !clip.audioDataUrl) return false;
    return await new Promise<boolean>((resolve) => {
      const audio = new Audio(clip.audioDataUrl);
      audio.preload = "auto";
      audio.volume = Math.max(0, Math.min(1, settings.narrationVolume));
      this.audio = audio;
      this.timeline = clip.timeline;
      this.timelineIndex = 0;
      this.paused = false;
      this.onProgress = onProgress;
      this.granularity = clip.granularity;
      this.durationMs = clip.durationMs;
      this.resolver = (played) => { this.resolver = undefined; resolve(played); };
      const finish = (played: boolean): void => {
        if (sequence !== this.sequence) return;
        if (this.frame !== undefined) cancelAnimationFrame(this.frame);
        this.frame = undefined;
        audio.pause();
        audio.removeAttribute("src");
        this.audio = undefined;
        this.resolver = undefined;
        if (played) onProgress?.({ type: "complete", charIndex: text.length, audioMs: clip.durationMs, granularity: clip.granularity });
        resolve(played);
      };
      const emitBoundaries = (): void => {
        if (sequence !== this.sequence || this.paused) return;
        const audioMs = audio.currentTime * 1000;
        while (this.timelineIndex < this.timeline.length) {
          const point = this.timeline[this.timelineIndex];
          if (!point || point.audioMs > audioMs + 16) break;
          this.timelineIndex += 1;
          onProgress?.({ type: "boundary", charIndex: point.charIndex, charLength: point.charLength, audioMs: point.audioMs, granularity: clip.granularity });
        }
        this.frame = requestAnimationFrame(emitBoundaries);
      };
      audio.addEventListener("ended", () => finish(true), { once: true });
      audio.addEventListener("error", () => { console.warn("System speech audio failed", audio.error?.code ?? "unknown", audio.error?.message ?? ""); finish(false); }, { once: true });
      audio.addEventListener("loadedmetadata", () => {
        if (sequence !== this.sequence) return;
        onProgress?.({ type: "start", charIndex: 0, charLength: 0, audioMs: 0, granularity: clip.granularity });
        emitBoundaries();
      }, { once: true });
      void audio.play().catch((error) => { console.warn("System speech playback failed", error instanceof Error ? `${error.name}: ${error.message}` : String(error)); finish(false); });
    });
  }

  async pause(): Promise<boolean> {
    if (!this.audio || this.audio.paused) return false;
    this.paused = true;
    this.audio.pause();
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    return true;
  }

  async resume(): Promise<boolean> {
    if (!this.audio || !this.paused) return false;
    this.paused = false;
    try { await this.audio.play(); } catch { this.paused = true; return false; }
    const emit = (): void => {
      if (!this.audio || this.paused || this.sequence === 0) return;
      const audioMs = this.audio.currentTime * 1000;
      while (this.timelineIndex < this.timeline.length) {
        const point = this.timeline[this.timelineIndex];
        if (!point || point.audioMs > audioMs + 16) break;
        this.timelineIndex += 1;
        this.onProgress?.({ type: "boundary", charIndex: point.charIndex, charLength: point.charLength, audioMs: point.audioMs, granularity: this.granularity });
      }
      this.frame = requestAnimationFrame(emit);
    };
    emit();
    return true;
  }

  cancel(): void {
    this.sequence += 1;
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    const audio = this.audio;
    this.audio = undefined;
    audio?.pause();
    audio?.removeAttribute("src");
    const finish = this.resolver;
    this.resolver = undefined;
    finish?.(false);
    void this.bridge.cancelSpeech();
  }
}

export function createSpeechProvider(): SpeechProvider {
  return window.mitangDesktop ? new ElectronSpeechProvider(window.mitangDesktop) : new SystemSpeechProvider();
}
