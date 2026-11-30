import type { AudioSettings } from "./audio.ts";

export interface SpeechProvider {
  id: string;
  speak(text: string, settings: AudioSettings): Promise<boolean>;
  cancel(): void;
  voices?(): Promise<{ name: string; lang: string }[]>;
}

export class SystemSpeechProvider implements SpeechProvider {
  id = "system";
  private current?: SpeechSynthesisUtterance;
  private resolver?: (played: boolean) => void;

  async speak(text: string, settings: AudioSettings): Promise<boolean> {
    if (!("speechSynthesis" in window)) return false;
    this.cancel();
    return await new Promise<boolean>((resolve) => {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = "zh-CN";
      utterance.rate = settings.voiceRate;
      utterance.volume = settings.narrationVolume;
      const voice = speechSynthesis.getVoices().find((item) => item.name === settings.voiceName) ?? speechSynthesis.getVoices().find((item) => item.lang.startsWith("zh"));
      if (voice) utterance.voice = voice;
      this.current = utterance;
      this.resolver = resolve;
      utterance.onend = () => { this.current = undefined; this.resolver = undefined; resolve(true); };
      utterance.onerror = () => { this.current = undefined; this.resolver = undefined; resolve(false); };
      speechSynthesis.speak(utterance);
    });
  }

  cancel(): void {
    if ("speechSynthesis" in window) speechSynthesis.cancel();
    this.current = undefined;
    this.resolver?.(false);
    this.resolver = undefined;
  }

  async voices(): Promise<{ name: string; lang: string }[]> {
    if (!("speechSynthesis" in window)) return [];
    return speechSynthesis.getVoices().map((voice) => ({ name: voice.name, lang: voice.lang }));
  }
}

export class ElectronSpeechProvider implements SpeechProvider {
  id = "windows-system";
  private readonly bridge: NonNullable<Window["mitangDesktop"]>;
  constructor(bridge: NonNullable<Window["mitangDesktop"]>) { this.bridge = bridge; }

  async speak(text: string, settings: AudioSettings): Promise<boolean> {
    try { await this.bridge.speak(text, { rate: settings.voiceRate, volume: settings.narrationVolume, voice: settings.voiceName }); return true; } catch (error) { console.warn("System speech unavailable", error instanceof Error ? error.message : "unknown"); return false; }
  }

  cancel(): void { void this.bridge.cancelSpeech(); }
  async voices(): Promise<{ name: string; lang: string }[]> { return this.bridge.voices(); }
}

export function createSpeechProvider(): SpeechProvider {
  return window.mitangDesktop ? new ElectronSpeechProvider(window.mitangDesktop) : new SystemSpeechProvider();
}
