import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const installer = resolve(process.argv[2] ?? "");
const portable = resolve(process.argv[3] ?? "");
const outputDirectory = resolve("release/verification");
const debuggingPort = 9338;
if (!installer || !portable) throw new Error("Usage: node scripts/verify-nsis.mjs <installer.exe> <portable.exe>");
await mkdir(outputDirectory, { recursive: true });
const testDirectory = await mkdtemp(join(tmpdir(), "mitang-nsis-test-"));
const installDirectory = join(testDirectory, "install");
const profile = join(testDirectory, "profile");
const installedExecutable = join(installDirectory, "谜汤.exe");
const evidence = { startedAt: new Date().toISOString(), installer, portable, installDirectory, profile, checks: [], exceptions: [] };
let child;
let socket;
let sequence = 0;
const pending = new Map();
let output = "";

function appEnvironment() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  return env;
}

function check(name, condition, details) {
  if (!condition) throw new Error(`NSIS verification failed: ${name}${details ? ` (${JSON.stringify(details)})` : ""}`);
  evidence.checks.push({ name, passed: true, ...(details !== undefined ? { details } : {}) });
}

async function exists(path) { try { await access(path); return true; } catch { return false; } }

async function runInstaller(executable, args) {
  const process = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"], env: appEnvironment() });
  process.stdout.on("data", (chunk) => { output += chunk.toString(); });
  process.stderr.on("data", (chunk) => { output += chunk.toString(); });
  let timer;
  const timeout = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Installer timed out")), 60_000); });
  const exit = new Promise((resolveExit, reject) => process.once("error", reject).once("exit", (code) => resolveExit(code)));
  let code;
  try { code = await Promise.race([exit, timeout]); } finally { clearTimeout(timer); }
  check("installer process exits successfully", code === 0, { code });
}

async function connect(url) {
  socket = new WebSocket(url);
  await new Promise((resolveOpen, reject) => {
    socket.addEventListener("open", resolveOpen, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  socket.addEventListener("close", () => {
    for (const waiter of pending.values()) waiter.reject(new Error("App debugging connection closed"));
    pending.clear();
  });
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8"));
    if (message.id) {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    } else if (message.method === "Runtime.exceptionThrown") evidence.exceptions.push(message.params.exceptionDetails);
  });
}

async function send(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolveSend, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15_000);
    pending.set(id, { resolve: resolveSend, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(fn, ...args) {
  const result = await send("Runtime.evaluate", { expression: `(${fn.toString()})(${args.map((value) => JSON.stringify(value)).join(",")})`, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}

async function waitFor(fn, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { const value = await fn(); if (value) return value; } catch { /* app is starting */ }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function launch(executable, expectedScreen = ".main-menu") {
  child = spawn(executable, [`--remote-debugging-port=${debuggingPort}`, `--user-data-dir=${profile}`], { stdio: ["ignore", "pipe", "pipe"], env: appEnvironment() });
  child.stdout.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk) => { output += chunk.toString(); });
  let page;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null && child.exitCode !== 0) throw new Error(`App exited early: ${output.slice(-2000)}`);
    try {
      const targets = await (await fetch(`http://127.0.0.1:${debuggingPort}/json/list`)).json();
      page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
      if (page) break;
    } catch { /* wait for Chromium */ }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
  }
  if (!page) throw new Error("Chromium debugging endpoint did not start");
  await connect(page.webSocketDebuggerUrl);
  await send("Runtime.enable");
  await waitFor(() => evaluate((selector) => document.querySelector(selector) !== null, expectedScreen), expectedScreen);
}

async function closeApp() {
  if (socket) {
    try { await Promise.race([send("Browser.close"), new Promise((_resolve, reject) => setTimeout(() => reject(new Error("Browser.close timed out")), 2_000))]); } catch { /* target already closed */ }
    socket.close();
  }
  socket = undefined;
  if (child?.pid) await new Promise((resolveKill) => execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], () => resolveKill()));
  for (let attempt = 0; attempt < 50 && child?.exitCode === null && child?.signalCode === null; attempt += 1) await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  if (child?.exitCode === null && child?.signalCode === null) child?.kill();
}

async function sha256(path) { return createHash("sha256").update(await readFile(path)).digest("hex"); }

try {
  await runInstaller(installer, ["/S", `/D=${installDirectory}`]);
  await waitFor(() => exists(installedExecutable), "installed executable");
  check("silent NSIS installation", true, installedExecutable);

  await launch(installedExecutable);
  const created = await evaluate(async () => {
    const catalog = await (await fetch("/api/puzzles")).json();
    const puzzle = catalog.data.find((item) => item.isTutorial);
    const response = await fetch("/api/games", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ puzzleId: puzzle.id, displayName: "NSIS 独立测试" }) });
    const body = await response.json();
    const gameId = body.data.state.gameId;
    await window.mitangDesktop.setClientState("turtle-soup-game", gameId);
    await window.mitangDesktop.setClientState("mitang-notes", JSON.stringify({ [puzzle.id]: "NSIS 覆盖安装与卸载保留测试" }));
    const hint = await fetch(`/api/games/${gameId}/commands`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ commandId: crypto.randomUUID(), expectedVersion: 0, createdAt: new Date().toISOString(), type: "REQUEST_HINT" }) });
    return { gameId, puzzleId: puzzle.id, hintStatus: hint.status, catalogCount: catalog.data.length, hasNewPuzzle: catalog.data.some((item) => item.id === "puz_0015") };
  });
  check("installed app creates an independent test save", created.hintStatus === 200, created);
  check("installed app reads all fifteen puzzles including the new publication", created.catalogCount === 15 && created.hasNewPuzzle, created);
  await closeApp();

  await runInstaller(installer, ["/S", `/D=${installDirectory}`]);
  check("same-version NSIS reinstall completes", await exists(installedExecutable));
  await launch(installedExecutable);
  const restored = await evaluate(async (gameId) => {
    const response = await fetch(`/api/games/${gameId}`);
    const body = await response.json();
    return { status: response.status, version: body.data.state.version, hints: body.data.state.revealedHints.length, notes: JSON.parse(window.mitangDesktop.getClientState()["mitang-notes"]) };
  }, created.gameId);
  check("reinstall preserves game operations and local notes", restored.status === 200 && restored.version === 1 && restored.hints === 1 && Object.values(restored.notes).includes("NSIS 覆盖安装与卸载保留测试"), restored);
  await closeApp();

  const uninstaller = join(installDirectory, "Uninstall 谜汤.exe");
  check("NSIS uninstaller exists", await exists(uninstaller), uninstaller);
  await runInstaller(uninstaller, ["/S", `_?=${installDirectory}`]);
  await waitFor(async () => !(await exists(installedExecutable)), "installed executable removal", 45_000);
  check("silent NSIS uninstall removes application files", true);
  check("uninstall retains external test save", await exists(join(profile, "save", "games.json")) && await exists(join(profile, "client-state.json")));

  await launch(portable, ".game-layout");
  check("portable automatically restores the retained save after uninstall", await evaluate(() => document.querySelector(".game-layout") !== null));
  const restoredNote = await evaluate(() => document.querySelector("textarea[aria-label='推理笔记']")?.value ?? "");
  await evaluate(() => document.querySelector("button[aria-label='返回主菜单']")?.click());
  await waitFor(() => evaluate(() => document.querySelector(".main-menu") !== null), "menu after automatic restore");
  const afterUninstall = await evaluate(async (gameId) => {
    const savedId = window.mitangDesktop.getClientState()["turtle-soup-game"];
    const response = await fetch(`/api/games/${gameId}`);
    const body = await response.json();
    const continueButton = [...document.querySelectorAll(".main-menu button")].find((button) => button.textContent?.includes("继续上局"));
    const canContinue = Boolean(continueButton && !continueButton.disabled);
    continueButton?.click();
    return { savedId, status: response.status, version: body.data.state.version, continueAvailable: canContinue };
  }, created.gameId);
  await waitFor(() => evaluate(() => document.querySelector(".game-layout") !== null), "restored game after uninstall");
  const noteAfterUninstall = await evaluate(() => document.querySelector("textarea[aria-label='推理笔记']")?.value ?? "");
  check("portable can resume save retained after uninstall", afterUninstall.savedId === created.gameId && afterUninstall.status === 200 && afterUninstall.version === 1 && afterUninstall.continueAvailable && restoredNote.includes("卸载保留测试") && noteAfterUninstall.includes("卸载保留测试"), { ...afterUninstall, restoredNote, noteAfterUninstall });
  check("no renderer exceptions during NSIS lifecycle", evidence.exceptions.length === 0, evidence.exceptions);
  evidence.sha256 = { installer: await sha256(installer), portable: await sha256(portable) };
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.failure = error instanceof Error ? error.stack ?? error.message : String(error);
} finally {
  await closeApp();
  await writeFile(join(outputDirectory, "desktop-nsis.json"), JSON.stringify(evidence, null, 2));
  await writeFile(join(outputDirectory, "desktop-nsis.log"), output);
  await rm(testDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}

if (!evidence.passed) {
  console.error(evidence.failure);
  process.exitCode = 1;
} else console.log(JSON.stringify({ passed: true, checks: evidence.checks.length, sha256: evidence.sha256, evidence: join(outputDirectory, "desktop-nsis.json") }, null, 2));
