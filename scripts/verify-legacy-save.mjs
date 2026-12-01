import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const legacyArtifact = resolve(process.argv[2] ?? "");
const currentArtifact = resolve(process.argv[3] ?? "");
if (!legacyArtifact || !currentArtifact) throw new Error("Usage: node scripts/verify-legacy-save.mjs <v0.2-portable.exe> <current-portable.exe>");
const outputDirectory = resolve("release/verification");
await mkdir(outputDirectory, { recursive: true });
const profile = await mkdtemp(join(tmpdir(), "mitang-legacy-save-"));
const evidence = { startedAt: new Date().toISOString(), legacyArtifact, currentArtifact, profile, checks: [] };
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

function check(name, passed, details) {
  if (!passed) throw new Error(`Legacy save verification failed: ${name} ${JSON.stringify(details ?? {})}`);
  evidence.checks.push({ name, passed, details });
}

async function launch(artifact, port) {
  child = spawn(artifact, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], { stdio: ["ignore", "pipe", "pipe"], env: appEnvironment() });
  child.stdout.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk) => { output += chunk.toString(); });
  let page;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
      if (page) break;
    } catch { /* wait for Chromium */ }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
  }
  if (!page) throw new Error(`Debugging endpoint did not start: ${output.slice(-2000)}`);
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolveOpen, reject) => {
    socket.addEventListener("open", resolveOpen, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  socket.addEventListener("close", () => {
    for (const waiter of pending.values()) waiter.reject(new Error("Debugging connection closed"));
    pending.clear();
  });
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });
  await send("Runtime.enable");
  await waitFor(() => evaluate(() => document.querySelector(".main-menu") !== null), "main menu");
}

function send(method, params = {}) {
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
  await launch(legacyArtifact, 9340);
  const legacy = await evaluate(async () => {
    const catalog = await (await fetch("/api/puzzles")).json();
    const puzzle = catalog.data.find((item) => item.isTutorial);
    const created = await (await fetch("/api/games", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ puzzleId: puzzle.id, displayName: "旧版迁移测试" }) })).json();
    const gameId = created.data.state.gameId;
    const command = await fetch(`/api/games/${gameId}/commands`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ commandId: crypto.randomUUID(), expectedVersion: 0, createdAt: new Date().toISOString(), type: "SUBMIT_QUESTION", question: "老人夜间看不清吗" }) });
    return { gameId, puzzleId: puzzle.id, commandStatus: command.status };
  });
  check("V0.2 packaged app creates a real save", legacy.commandStatus === 200, legacy);
  await closeApp();
  const clientStatePath = join(profile, "client-state.json");
  await writeFile(clientStatePath, JSON.stringify({ "turtle-soup-game": legacy.gameId, "turtle-soup-name": "旧版迁移测试", "mitang-notes": JSON.stringify({ [legacy.puzzleId]: "V0.2 独立测试笔记" }) }), "utf8");
  evidence.legacySave = { clientStatePath, gamesPath: join(profile, "save", "games.json") };

  await launch(currentArtifact, 9342);
  await waitFor(() => evaluate(() => document.querySelector(".game-layout") !== null), "current packaged app automatic legacy restore");
  const restored = await evaluate(async (gameId) => {
    const response = await fetch(`/api/games/${gameId}`);
    const body = await response.json();
    return { status: response.status, version: body.data.state.version, answers: body.data.state.answers.length, note: document.querySelector("textarea[aria-label='推理笔记']")?.value ?? "" };
  }, legacy.gameId);
  check("current packaged app restores V0.2 game operations and notes", restored.status === 200 && restored.version === 1 && restored.answers === 1 && restored.note === "V0.2 独立测试笔记", restored);
  evidence.sha256 = { legacy: await sha256(legacyArtifact), current: await sha256(currentArtifact) };
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.failure = error instanceof Error ? error.stack ?? error.message : String(error);
} finally {
  await closeApp();
  await writeFile(join(outputDirectory, "legacy-save.json"), JSON.stringify(evidence, null, 2));
  await writeFile(join(outputDirectory, "legacy-save.log"), output);
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}

if (!evidence.passed) {
  console.error(evidence.failure);
  process.exitCode = 1;
} else console.log(JSON.stringify({ passed: true, checks: evidence.checks.length, evidence: join(outputDirectory, "legacy-save.json") }, null, 2));
