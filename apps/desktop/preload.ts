import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("mitangDesktop", {
  getClientState: () => ipcRenderer.sendSync("client-state:get") as Record<string, string>,
  setClientState: (key: string, value: string) => ipcRenderer.invoke("client-state:set", key, value),
  speak: (text: string, options: { rate: number; volume: number; voice: string }) => ipcRenderer.invoke("tts:speak", text, options),
  cancelSpeech: () => ipcRenderer.invoke("tts:cancel"),
  voices: () => ipcRenderer.invoke("tts:voices"),
  getPlayerSession: () => ipcRenderer.invoke("player-session:get"),
  setPlayerSession: (token: string) => ipcRenderer.invoke("player-session:set", token),
  clearPlayerSession: () => ipcRenderer.invoke("player-session:clear"),
  diagnostic: (event: string, details?: Record<string, unknown>) => ipcRenderer.invoke("diagnostic:write", event, details),
});
