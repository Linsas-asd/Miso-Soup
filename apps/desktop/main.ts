import { app, BrowserWindow, dialog, ipcMain, safeStorage, session } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createLocalApi, type LocalApi } from "../../services/local-api/src/server.ts";
import { FileCommandRepository, FileGameRepository } from "../../services/local-api/src/persistence.ts";
import { FilePlayableCatalogSource } from "../../services/local-api/src/published-catalog.ts";
import { FileHostConfigSource } from "../../services/local-api/src/host-router.ts";
import { loadPuzzleStorageConfig } from "../../packages/domain/src/storage-config.ts";

let mainWindow: BrowserWindow | null = null;
let localApi: LocalApi | undefined;
let quitting = false;
let desktopOrigin = "";
let speechProcess: ChildProcess | undefined;
let clientStateQueue: Promise<void> = Promise.resolve();
let diagnosticQueue: Promise<void> = Promise.resolve();

app.setAppUserModelId("com.mitang.turtle-soup");
app.setName("谜汤");

function safeDiagnosticDetails(details: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details).slice(0, 20)) {
    if (/token|password|secret|email|session|solution|answer|question|surface|narration/i.test(key)) continue;
    if (typeof value === "string") safe[key] = value.replace(/Bearer\s+\S+/gi, "[redacted]").replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]").slice(0, 500);
    else if (typeof value === "number" || typeof value === "boolean") safe[key] = value;
  }
  return safe;
}

function log(level: "info" | "warn" | "error", event: string, details: Record<string, unknown> = {}): void {
  const entry = JSON.stringify({ at: new Date().toISOString(), level, event, ...safeDiagnosticDetails(details) });
  console[level](entry);
  diagnosticQueue = diagnosticQueue.catch(() => undefined).then(async () => {
    const filePath = join(app.getPath("userData"), "diagnostics.log");
    await mkdir(app.getPath("userData"), { recursive: true });
    try { if ((await stat(filePath)).size > 1_048_576) await rename(filePath, `${filePath}.old`); } catch { /* first run */ }
    await appendFile(filePath, `${entry}\n`, "utf8");
  }).catch(() => undefined);
}

function ttsScript(extra: string): string {
  return `Add-Type -AssemblyName System.Speech; [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ${extra}`;
}

async function runPowerShell(script: string, text?: string, wavePath?: string): Promise<string> {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return new Promise<string>((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, MITANG_TTS_TEXT: text ?? "", MITANG_TTS_WAV: wavePath ?? "" },
    });
    speechProcess = child;
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("系统语音超时")); }, 90_000);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timer);
      if (speechProcess === child) speechProcess = undefined;
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`系统语音不可用${stderr ? `：${stderr.trim().slice(0, 200)}` : ""}`));
    });
  });
}

async function sessionFile(): Promise<string> {
  const directory = join(app.getPath("userData"), "secure");
  await mkdir(directory, { recursive: true });
  return join(directory, "player-session.bin");
}

function clientStateFile(): string {
  return join(app.getPath("userData"), "client-state.json");
}

function readClientState(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(clientStateFile(), "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch { return {}; }
}

async function writeClientState(key: string, value: string): Promise<void> {
  if (!/^[a-z0-9-]{1,80}$/i.test(key) || value.length > 65_536) throw new Error("客户端偏好参数无效");
  const state = readClientState();
  if (value) state[key] = value;
  else delete state[key];
  const directory = app.getPath("userData");
  await mkdir(directory, { recursive: true });
  const filePath = clientStateFile();
  const temporary = `${filePath}.tmp`;
  await writeFile(temporary, JSON.stringify(state), "utf8");
  for (let attempt = 0; ; attempt += 1) {
    try { await rename(temporary, filePath); break; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== "EBUSY" && code !== "EPERM") || attempt >= 4) throw error;
      await new Promise((resolveRetry) => setTimeout(resolveRetry, 100 * (attempt + 1)));
    }
  }
}

function registerIpc(): void {
  ipcMain.handle("diagnostic:write", async (_event, event: unknown, details: unknown) => {
    if (typeof event !== "string" || !/^[a-z_]{1,40}$/i.test(event) || typeof details !== "object" || details === null || Array.isArray(details)) throw new Error("诊断参数无效");
    log("warn", event, details as Record<string, unknown>);
  });
  ipcMain.on("client-state:get", (event) => { event.returnValue = readClientState(); });
  ipcMain.handle("client-state:set", async (_event, key: unknown, value: unknown) => {
    if (typeof key !== "string" || typeof value !== "string") throw new Error("客户端偏好参数无效");
    const operation = clientStateQueue.then(() => writeClientState(key, value));
    clientStateQueue = operation.catch(() => undefined);
    await operation;
  });
  ipcMain.handle("tts:speak", async (_event, text: unknown, options: unknown) => {
    if (typeof text !== "string" || !text.trim() || text.length > 5000 || typeof options !== "object" || options === null) throw new Error("语音参数无效");
    const value = options as { rate?: unknown; volume?: unknown; voice?: unknown };
    const requestedRate = Number(value.rate);
    const requestedVolume = Number(value.volume);
    const rate = Math.max(-10, Math.min(10, Math.round(((Number.isFinite(requestedRate) ? requestedRate : 1) - 1) * 6)));
    const volume = Math.max(0, Math.min(100, Math.round((Number.isFinite(requestedVolume) ? requestedVolume : 0.85) * 100)));
    const voice = typeof value.voice === "string" ? value.voice.replace(/['";$`\\]/g, "").slice(0, 120) : "";
    const voiceScript = voice ? `try { $s.SelectVoice('${voice}') } catch {}` : `try { $s.SelectVoice(($s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -like 'zh*' } | Select-Object -First 1).VoiceInfo.Name) } catch {}`;
    const directory = await mkdtemp(join(tmpdir(), "mitang-tts-"));
    const wavePath = join(directory, `${randomUUID()}.wav`);
    speechProcess?.kill();
    try {
      const progressScript = `$handler = [System.EventHandler[System.Speech.Synthesis.SpeakProgressEventArgs]] { param($sender,$e) $payload = @{ type='boundary'; charIndex=[int]$e.CharacterPosition; charLength=[int]$e.CharacterCount; audioMs=[long]$e.AudioPosition.TotalMilliseconds; text=[string]$e.Text; state=[string]$e.State }; [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress)) }; $s.Add_SpeakProgress($handler); $s.SetOutputToWaveFile($env:MITANG_TTS_WAV); $s.Speak($env:MITANG_TTS_TEXT);`;
      const output = await runPowerShell(ttsScript(`$ErrorActionPreference = 'Stop'; $s.Rate = ${rate}; $s.Volume = ${volume}; ${voiceScript}; ${progressScript}`), text, wavePath);
      const wave = await readFile(wavePath);
      if (wave.length < 44 || wave.toString("ascii", 0, 4) !== "RIFF") throw new Error("系统语音未生成有效音频");
      let byteRate = 0;
      let dataSize = 0;
      let chunkOffset = 12;
      while (chunkOffset + 8 <= wave.length) {
        const chunkId = wave.toString("ascii", chunkOffset, chunkOffset + 4);
        const chunkSize = wave.readUInt32LE(chunkOffset + 4);
        if (chunkId === "fmt " && chunkOffset + 24 <= wave.length) byteRate = wave.readUInt32LE(chunkOffset + 16);
        if (chunkId === "data") dataSize = chunkSize;
        chunkOffset += 8 + chunkSize + (chunkSize % 2);
      }
      if (byteRate <= 0 || dataSize <= 0) throw new Error("系统语音音频头无效");
      const timeline = output.split(/\r?\n/).flatMap((line) => {
        try {
          const point = JSON.parse(line) as { charIndex?: unknown; charLength?: unknown; audioMs?: unknown; text?: unknown; state?: unknown };
          const charIndex = Number(point.charIndex);
          const textLength = typeof point.text === "string" ? point.text.length : 0;
          const charLength = Number(point.charLength) || textLength || 1;
          const audioMs = Number(point.audioMs);
          if (!Number.isInteger(charIndex) || charIndex < 0 || charIndex >= text.length || !Number.isFinite(audioMs) || audioMs < 0) return [];
          return [{ charIndex, charLength: Math.min(charLength, text.length - charIndex), audioMs, ...(typeof point.text === "string" ? { text: point.text } : {}) }];
        } catch { return []; }
      }).sort((left, right) => left.audioMs - right.audioMs || left.charIndex - right.charIndex);
      const granularity = output.includes('"state":"Sentence"') ? "sentence" : timeline.length > 0 ? "word" : "segment";
      return {
        audioDataUrl: `data:audio/wav;base64,${wave.toString("base64")}`,
        durationMs: byteRate > 0 ? Math.round(dataSize / byteRate * 1000) : 0,
        granularity,
        timeline,
      };
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  });
  ipcMain.handle("tts:cancel", async () => { speechProcess?.kill(); speechProcess = undefined; });
  ipcMain.handle("tts:voices", async () => {
    const output = await runPowerShell(ttsScript(`$s.GetInstalledVoices() | ForEach-Object { @{ name = $_.VoiceInfo.Name; lang = $_.VoiceInfo.Culture.Name } } | ConvertTo-Json -Compress`));
    try { const parsed: unknown = JSON.parse(output || "[]"); return Array.isArray(parsed) ? parsed : [parsed]; } catch { return []; }
  });
  ipcMain.handle("player-session:get", async () => {
    if (!safeStorage.isEncryptionAvailable()) return null;
    try { const encrypted = await readFile(await sessionFile()); return safeStorage.decryptString(encrypted); } catch { return null; }
  });
  ipcMain.handle("player-session:set", async (_event, token: unknown) => {
    if (typeof token !== "string" || token.length > 4096) throw new Error("会话无效");
    if (!safeStorage.isEncryptionAvailable()) throw new Error("系统安全存储不可用");
    await writeFile(await sessionFile(), safeStorage.encryptString(token), { mode: 0o600 });
  });
  ipcMain.handle("player-session:clear", async () => { try { await unlink(await sessionFile()); } catch { /* already absent */ } });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  registerIpc();
  void app.whenReady().then(startDesktop).catch(async (error: unknown) => {
    log("error", "startup_failed", { message: error instanceof Error ? error.message : String(error) });
    await dialog.showErrorBox("谜汤启动失败", error instanceof Error ? error.stack ?? error.message : String(error));
    app.quit();
  });
}

async function startDesktop(): Promise<void> {
  const saveDirectory = join(app.getPath("userData"), "save");
  await mkdir(saveDirectory, { recursive: true });
  const webRoot = join(app.getAppPath(), "dist", "web");
  const commands = new FileCommandRepository(join(saveDirectory, "commands.json"));
  const games = new FileGameRepository(join(saveDirectory, "games.json"), commands);
  const storage = loadPuzzleStorageConfig({
    ...process.env,
    PUZZLE_PUBLISHED_CATALOG_PATH: process.env.PUZZLE_PUBLISHED_CATALOG_PATH?.trim() || join(app.getAppPath(), "data", "admin", "published-puzzles.json"),
    PUZZLE_PRIVATE_STORE_PATH: process.env.PUZZLE_PRIVATE_STORE_PATH?.trim() || join(app.getAppPath(), "data", "admin", "private-puzzles.json"),
    PLAYER_STORE_PATH: process.env.PLAYER_STORE_PATH?.trim() || saveDirectory,
  });
  const hostConfigPath = process.env.HOST_CONFIG_PATH?.trim() || join(app.getAppPath(), "data", "admin", "host-config.json");
  const hostSecretsPath = process.env.HOST_SECRETS_PATH?.trim() || join(app.getAppPath(), "data", "admin", "host-secrets.json");
  localApi = createLocalApi({
    games, commands, webRoot, mode: "desktop-offline",
    catalog: new FilePlayableCatalogSource(storage.publishedCatalogPath, storage.privateStorePath, storage.playerStorePath),
    hostConfigSource: new FileHostConfigSource(hostConfigPath, hostSecretsPath),
    useStubProvider: process.env.HOST_PROVIDER_STUB === "1",
    isOriginAllowed: (origin) => origin === desktopOrigin,
    storage: {
      health: async () => ({ ...await games.health(), ...await commands.health(), ok: (await games.health()).ok && (await commands.health()).ok, hasBackup: (await games.health()).hasBackup || (await commands.health()).hasBackup }),
      recover: async () => { await games.recoverFromBackup(); await commands.recoverFromBackup(); },
      clear: async () => { await games.clear(); await commands.clear(); },
    },
  });

  await new Promise<void>((resolve, reject) => {
    localApi?.server.once("error", reject);
    localApi?.server.listen(0, "127.0.0.1", () => { localApi?.server.off("error", reject); resolve(); });
  });
  const address = localApi.server.address();
  if (!address || typeof address === "string") throw new Error("本地游戏服务未能获得有效端口");
  desktopOrigin = `http://127.0.0.1:${address.port}`;
  log("info", "local_api_ready", { host: "127.0.0.1", port: address.port, saveDirectory });

  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  await createWindow();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) void createWindow(); });
}

async function createWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1440, height: 920, minWidth: 1080, minHeight: 700, show: false,
    backgroundColor: "#0b0e14", autoHideMenuBar: true, title: "谜汤 · 海龟汤推理",
    icon: join(app.getAppPath(), "dist", "web", "assets", "icon.png"),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, autoplayPolicy: "no-user-gesture-required", devTools: false, preload: join(app.getAppPath(), "dist", "desktop", "preload.cjs") },
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  mainWindow.webContents.on("will-attach-webview", (event) => event.preventDefault());
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  await mainWindow.loadURL(`${desktopOrigin}/`);
}

app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
app.on("before-quit", (event) => {
  speechProcess?.kill();
  if (!localApi || quitting) return;
  event.preventDefault();
  quitting = true;
  log("info", "shutting_down");
  void localApi.close().finally(() => app.quit());
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => app.quit());
