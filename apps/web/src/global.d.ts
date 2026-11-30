import type { SynthesizedSpeech } from "./speech.ts";

export {};

declare global {
  interface Window {
    mitangDesktop?: {
      getClientState(): Record<string, string>;
      setClientState(key: string, value: string): Promise<void>;
      speak(text: string, options: { rate: number; volume: number; voice: string }): Promise<SynthesizedSpeech>;
      cancelSpeech(): Promise<void>;
      voices(): Promise<{ name: string; lang: string }[]>;
      getPlayerSession(): Promise<string | null>;
      setPlayerSession(token: string): Promise<void>;
      clearPlayerSession(): Promise<void>;
      diagnostic(event: string, details?: Record<string, unknown>): Promise<void>;
    };
  }
}
