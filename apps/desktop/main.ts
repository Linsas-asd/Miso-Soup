import { app, BrowserWindow, dialog, session } from "electron";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createLocalApi, type LocalApi } from "../../services/local-api/src/server.ts";
import { FileCommandRepository, FileGameRepository } from "../../services/local-api/src/persistence.ts";

let mainWindow: BrowserWindow | null = null;
let localApi: LocalApi | undefined;
let quitting = false;
let desktopOrigin = "";

app.setAppUserModelId("com.mitang.turtle-soup");

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  void app.whenReady().then(startDesktop).catch(async (error: unknown) => {
    await dialog.showErrorBox("谜汤启动失败", error instanceof Error ? error.stack ?? error.message : String(error));
    app.quit();
  });
}

async function startDesktop(): Promise<void> {
  const saveDirectory = join(app.getPath("userData"), "save");
  await mkdir(saveDirectory, { recursive: true });
  const webRoot = join(app.getAppPath(), "dist", "web");

  localApi = createLocalApi({
    games: new FileGameRepository(join(saveDirectory, "games.json")),
    commands: new FileCommandRepository(join(saveDirectory, "commands.json")),
    webRoot,
    mode: "desktop-offline",
    isOriginAllowed: (origin) => origin === desktopOrigin,
  });

  await new Promise<void>((resolve, reject) => {
    localApi?.server.once("error", reject);
    localApi?.server.listen(0, "127.0.0.1", () => {
      localApi?.server.off("error", reject);
      resolve();
    });
  });

  const address = localApi.server.address();
  if (!address || typeof address === "string") throw new Error("本地游戏服务未能获得有效端口");
  desktopOrigin = `http://127.0.0.1:${address.port}`;

  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    backgroundColor: "#0b0e14",
    autoHideMenuBar: true,
    title: "谜汤 · 海龟汤推理",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      devTools: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  mainWindow.webContents.on("will-attach-webview", (event) => event.preventDefault());
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  await mainWindow.loadURL(`${desktopOrigin}/`);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
}

async function createWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    backgroundColor: "#0b0e14",
    autoHideMenuBar: true,
    title: "谜汤 · 海龟汤推理",
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, devTools: false },
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  mainWindow.webContents.on("will-attach-webview", (event) => event.preventDefault());
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  await mainWindow.loadURL(`${desktopOrigin}/`);
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", (event) => {
  if (!localApi || quitting) return;
  event.preventDefault();
  quitting = true;
  void localApi.close().finally(() => app.quit());
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => app.quit());
}
