import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const artifact = resolve(process.argv[2] ?? "");
const degradedAudio = process.argv.includes("--degraded-audio");
const speechFailure = process.argv.includes("--speech-failure");
const expectedVersion = JSON.parse(await readFile(resolve("package.json"), "utf8")).version;
const outputDirectory = resolve("release/verification");
const privateStore = JSON.parse(await readFile(resolve("data/admin/private-puzzles.json"), "utf8"));
const newPuzzle = privateStore.puzzles.find((puzzle) => puzzle.id === "puz_0015");
if (!newPuzzle) throw new Error("Packaged verification requires published puz_0015");
const newPolicy = newPuzzle.questionPolicies.find((policy) => policy.standard);
const expectedVerdicts = { YES: "是", NO: "否", UNDETERMINED: "无法判断", IRRELEVANT: "无关", REPHRASE: "需要改写" };
const debuggingPortBase = 9337;
let debuggingPort = debuggingPortBase;
if (!artifact || !/\.exe$/i.test(artifact)) throw new Error("Usage: node scripts/verify-desktop.mjs <portable.exe> [--degraded-audio] [--speech-failure]");
await mkdir(outputDirectory, { recursive: true });
const profile = await mkdtemp(join(tmpdir(), "mitang-packaged-"));
const reportName = speechFailure ? "desktop-speech-failure" : degradedAudio ? "desktop-degraded-audio" : "desktop-offline";
const evidence = { artifact, degradedAudio, speechFailure, startedAt: new Date().toISOString(), checks: [], exceptions: [], console: [], remoteRequests: [], blockedAudioRequests: 0, apiResponses: [] };
let child;
let cdp;
let log = "";

function appEnvironment(extra = {}) {
  const env = { ...process.env, ELECTRON_ENABLE_LOGGING: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  return { ...env, ...extra };
}

function check(name, condition, details) {
  if (!condition) throw new Error(`Verification failed: ${name}${details ? ` (${JSON.stringify(details)})` : ""}`);
  evidence.checks.push({ name, passed: true, ...(details !== undefined ? { details } : {}) });
}

async function launch(expectedScreen = ".main-menu") {
  debuggingPort = debuggingPortBase + (evidence.runs?.length ?? 0) * 2;
  child = spawn(artifact, [`--remote-debugging-port=${debuggingPort}`, `--user-data-dir=${profile}`], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], env: appEnvironment(speechFailure ? { PATH: join(profile, "missing-bin") } : {}) });
  child.stdout.on("data", (chunk) => { log += chunk.toString(); });
  child.stderr.on("data", (chunk) => { log += chunk.toString(); });
  let targets;
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (child.exitCode !== null && child.exitCode !== 0) throw new Error(`Packaged app exited early (${child.exitCode}): ${log.slice(-2000)}`);
    try {
      const response = await fetch(`http://127.0.0.1:${debuggingPort}/json/list`);
      targets = await response.json();
      const page = targets.find((target) => target.type === "page");
      if (page?.webSocketDebuggerUrl) {
        cdp = await connect(page.webSocketDebuggerUrl);
        break;
      }
    } catch { /* wait for the Chromium debugging endpoint */ }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
  }
  if (!cdp) throw new Error("Timed out waiting for packaged Electron debugging endpoint");
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Network.enable");
  await cdp.send("Accessibility.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  await waitFor(() => evaluate((selector) => document.querySelector(selector) !== null, expectedScreen), 30_000, `packaged screen ${expectedScreen}`);
  const url = await evaluate(() => location.origin);
  evidence.runs ??= [];
  evidence.runs.push({ url });
  return url;
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolveOpen, reject) => {
    socket.addEventListener("open", resolveOpen, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener("close", () => {
    for (const waiter of pending.values()) waiter.reject(new Error("Packaged app debugging connection closed"));
    pending.clear();
  });
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8"));
    if (message.id) {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(`${message.error.message}: ${JSON.stringify(message.error.data)}`));
      else waiter.resolve(message.result);
      return;
    }
    if (message.method === "Runtime.exceptionThrown") evidence.exceptions.push(message.params.exceptionDetails);
    if (message.method === "Runtime.consoleAPICalled") evidence.console.push({ type: message.params.type, text: message.params.args.map((arg) => arg.value ?? arg.description ?? "").join(" ") });
    if (message.method === "Network.responseReceived" && message.params.response.url.includes("/api/")) evidence.apiResponses.push({ url: message.params.response.url, status: message.params.response.status });
    if (message.method === "Network.loadingFailed" && message.params.requestId) evidence.apiResponses.push({ requestId: message.params.requestId, error: message.params.errorText, canceled: message.params.canceled });
    if (message.method === "Fetch.requestPaused") {
      const request = message.params.request;
      const hostname = new URL(request.url).hostname;
      const local = hostname === "127.0.0.1" || hostname === "localhost";
      const audio = new URL(request.url).pathname.startsWith("/audio/");
      if (!local) {
        evidence.remoteRequests.push(request.url);
        void cdp?.send("Fetch.failRequest", { requestId: message.params.requestId, errorReason: "InternetDisconnected" });
      } else if (degradedAudio && audio) {
        evidence.blockedAudioRequests += 1;
        void cdp?.send("Fetch.failRequest", { requestId: message.params.requestId, errorReason: "BlockedByClient" });
      } else void cdp?.send("Fetch.continueRequest", { requestId: message.params.requestId });
    }
  });
  return {
    send(method, params = {}) {
      const id = ++sequence;
      return new Promise((resolveSend, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15_000);
        pending.set(id, { resolve: resolveSend, reject, timer });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    async close() { socket.close(); },
  };
}

async function evaluate(fn, ...args) {
  const result = await cdp.send("Runtime.evaluate", { expression: `(${fn.toString()})(${args.map((value) => JSON.stringify(value) ?? "undefined").join(",")})`, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}

async function waitFor(fn, timeout = 15_000, label = "condition") {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { const value = await fn(); if (value) return value; } catch { /* retry while the document changes */ }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function rect(selector, text) {
  return evaluate((selector, text) => {
    const element = [...document.querySelectorAll(selector)].find((candidate) => candidate.getBoundingClientRect().width > 0 && (!text || candidate.textContent?.includes(text)));
    if (!element) return null;
    element.scrollIntoView({ block: "center", inline: "center" });
    const rect = element.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }, selector, text);
}

async function click(selector, text) {
  let point;
  let stable = false;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    point = await waitFor(async () => await rect(selector, text), 10_000, `${selector} ${text ?? ""}`);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
    stable = await evaluate((selector, text, x, y) => {
      const candidate = [...document.querySelectorAll(selector)].find((element) => element.getBoundingClientRect().width > 0 && (!text || element.textContent?.includes(text)));
      const bounds = candidate?.getBoundingClientRect();
      const hit = document.elementFromPoint(x, y);
      return Boolean(bounds && hit && candidate?.contains(hit) && Math.abs(bounds.x + bounds.width / 2 - x) < 2 && Math.abs(bounds.y + bounds.height / 2 - y) < 2);
    }, selector, text, point.x, point.y);
    if (stable) break;
  }
  if (!stable) throw new Error(`Click target moved or is obscured: ${selector} ${text ?? ""}`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
}

async function fill(selector, value, composed = false) {
  await waitFor(() => evaluate((selector) => document.querySelector(selector) !== null, selector), 10_000, selector);
  await click(selector);
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 });
  if (composed) {
    await cdp.send("Input.imeSetComposition", { text: value, selectionStart: value.length, selectionEnd: value.length });
    check("Chinese IME composition remains unsubmitted", (await evaluate((selector) => document.querySelector(selector).value, selector)) === value);
    await cdp.send("Input.insertText", { text: value });
    await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
  } else await cdp.send("Input.insertText", { text: value });
}

async function text(selector) { return evaluate((selector) => [...document.querySelectorAll(selector)].at(-1)?.textContent?.trim() ?? "", selector); }

async function gameState() {
  return evaluate(async () => {
    const gameId = window.mitangDesktop?.getClientState()["turtle-soup-game"];
    if (!gameId) return null;
    const response = await fetch(`/api/games/${encodeURIComponent(gameId)}`);
    const body = await response.json();
    return response.ok ? body.data.state : null;
  });
}

async function formalCount() {
  const state = await gameState();
  return state ? state.answers.filter((answer) => answer.formal).length : 0;
}

async function readingState() {
  return evaluate(() => {
    const page = document.querySelector(".reading-page");
    return page ? {
      progress: Number(page.getAttribute("data-progress")),
      length: page.querySelector(".reading-copy")?.textContent?.length ?? 0,
      granularity: page.getAttribute("data-sync-granularity"),
      speaking: page.getAttribute("data-speaking") === "true",
      paused: page.getAttribute("data-paused") === "true",
      fontSize: Number.parseFloat(getComputedStyle(page.querySelector(".reading-copy")).fontSize),
      degraded: page.querySelector(".reading-degraded")?.textContent?.trim() ?? "",
      box: page.querySelector(".reading-copy") ? { width: page.querySelector(".reading-copy").getBoundingClientRect().width, height: page.querySelector(".reading-copy").getBoundingClientRect().height } : null,
    } : null;
  });
}

async function installSpeechAudioProbe() {
  await evaluate(() => {
    if (window.__mitangSpeechAudioProbe) return;
    const probe = { instances: [] };
    let mediaSequence = 0;
    let eventSequence = 0;
    window.__mitangSpeechAudioProbe = probe;
    const snapshot = (audio, type) => ({
      sequence: ++eventSequence,
      mediaId: audio.__mitangSpeechMediaId,
      type,
      currentTime: audio.currentTime,
      duration: Number.isFinite(audio.duration) ? audio.duration : null,
      paused: audio.paused,
      ended: audio.ended,
      readyState: audio.readyState,
      error: audio.error ? { code: audio.error.code, message: audio.error.message } : null,
    });
    const observe = (audio) => {
      if (!audio.src?.startsWith("data:audio/wav")) return;
      if (!audio.__mitangSpeechMediaId) {
        audio.__mitangSpeechMediaId = ++mediaSequence;
        const record = { id: audio.__mitangSpeechMediaId, audio, events: [] };
        audio.__mitangSpeechAudioRecord = record;
        probe.instances.push(record);
        record.events.push(snapshot(audio, "created"));
      }
      const record = audio.__mitangSpeechAudioRecord;
      if (record.observed) return;
      record.observed = true;
      for (const type of ["playing", "pause", "ended", "error", "emptied"]) {
        audio.addEventListener(type, () => record.events.push(snapshot(audio, type)));
      }
    };
    const originalPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
      observe(this);
      const record = this.__mitangSpeechAudioRecord;
      record?.events.push(snapshot(this, "play-called"));
      return originalPlay.apply(this, args).then(
        (result) => { record?.events.push(snapshot(this, "play-resolved")); return result; },
        (error) => { record?.events.push(snapshot(this, "play-rejected")); throw error; }
      );
    };
    const originalPause = HTMLMediaElement.prototype.pause;
    HTMLMediaElement.prototype.pause = function (...args) {
      observe(this);
      const record = this.__mitangSpeechAudioRecord;
      record?.events.push(snapshot(this, "pause-called"));
      return originalPause.apply(this, args);
    };
  });
}

async function speechAudioEvents() {
  return evaluate(() => window.__mitangSpeechAudioProbe?.instances.flatMap((record) => record.events) ?? []);
}

async function waitForSpeechEvent(type, mediaId, afterSequence = 0) {
  return waitFor(() => evaluate((type, mediaId, afterSequence) => {
    return window.__mitangSpeechAudioProbe?.instances
      .flatMap((record) => record.events)
      .find((event) => event.type === type && event.sequence > afterSequence && (!mediaId || event.mediaId === mediaId)) ?? null;
  }, type, mediaId, afterSequence), 10_000, `speech audio ${type} event`);
}

async function speechAudioTime() {
  return evaluate(() => {
    const record = window.__mitangSpeechAudioProbe?.instances.at(-1);
    return record?.audio.currentTime ?? null;
  });
}

async function drawerLayout() {
  return evaluate(() => {
    const panel = document.querySelector(".side-panel");
    const children = [...panel.children].filter((element) => element.getClientRects().length > 0 && element.getBoundingClientRect().height > 0);
    const clues = document.querySelector(".clue-book");
    return {
      display: getComputedStyle(panel).display,
      noOverlap: children.slice(1).every((child, index) => child.getBoundingClientRect().top >= children[index].getBoundingClientRect().bottom - 1),
      clueScrolling: !clues || getComputedStyle(clues).overflowY === "auto" || clues.scrollHeight <= clues.clientHeight + 1,
      noHorizontalOverflow: document.documentElement.scrollWidth <= innerWidth,
    };
  });
}

async function writeEvidence(path, content) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, content);
  await rename(temporary, path);
}

async function closeSpeech() {
  if (await rect(".speech-bar button", "关闭")) {
    await click(".speech-bar button", "关闭");
    await waitFor(() => evaluate(() => document.querySelector(".speech-bar") === null), 5_000, "narration stopped");
  }
}

async function ask(question, expected, expectedCount, useEnter = false, composed = false) {
  const beforeComposition = composed ? await formalCount() : 0;
  await fill(".question-form input", question, composed);
  await waitFor(() => evaluate(() => {
    const button = document.querySelector(".question-form .primary");
    return Boolean(button && !button.disabled);
  }), 5_000, "question submit button ready after composition");
  if (composed) check("IME composition does not submit the question early", (await formalCount()) === beforeComposition);
  if (useEnter) {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r", isComposing: false });
    await cdp.send("Input.dispatchKeyEvent", { type: "char", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r", isComposing: false });
  } else await click(".question-form .primary");
  if (useEnter) await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, isComposing: false });
  await waitFor(async () => (await text(".latest-answer .verdict-block > strong")) === expected, 10_000, `answer ${expected}`);
  await waitFor(async () => (await text(".speech-bar p")) === `${question}。${expected}`, 5_000, `question and verdict subtitle ${expected}`);
  await waitFor(async () => (await formalCount()) === expectedCount, 10_000, "formal question count");
  check(`formal answer ${expected}`, true, { question, subtitleMatches: true, enteredWithKeyboard: useEnter });
  await closeSpeech();
}

async function crashApp() {
  await cdp?.close().catch(() => undefined);
  cdp = undefined;
  if (child?.pid) await new Promise((resolveKill) => execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], () => resolveKill()));
  child?.kill();
  for (let attempt = 0; attempt < 50 && child?.exitCode === null && child?.signalCode === null; attempt += 1) await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  if (child?.exitCode === null && child?.signalCode === null) child?.kill();
}

async function closeApp() {
  if (!cdp) return;
  try {
    await Promise.race([
      cdp.send("Browser.close"),
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error("Browser.close timed out")), 2_000)),
    ]);
  } catch { child?.kill(); }
  for (let attempt = 0; attempt < 50 && child?.exitCode === null && child?.signalCode === null; attempt += 1) await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  if (child?.exitCode === null && child?.signalCode === null) child?.kill();
  await cdp.close().catch(() => undefined);
  cdp = undefined;
}

try {
  const firstOrigin = await launch();
  check("packaged executable launched", true);
  check("local API uses a dynamic loopback origin", /^http:\/\/127\.0\.0\.1:\d+$/.test(firstOrigin), firstOrigin);

  if (speechFailure) {
    check("speech backend failure is reproducible", await evaluate(async () => { try { await window.mitangDesktop.speak("probe", { rate: 1, volume: 1, voice: "" }); return false; } catch { return true; } }));
  }

  const ax = await cdp.send("Accessibility.getFullAXTree");
  const menuNames = ax.nodes.filter((node) => node.role?.value === "button").map((node) => node.name?.value).filter(Boolean);
  check("main menu is accessible", menuNames.some((name) => name.includes("开始推理")) && menuNames.includes("新手教学"), menuNames);
  check(`V${expectedVersion} menu label`, (await text(".mode-panel"))?.includes(`V${expectedVersion} 离线版`));
  if (!degradedAudio) {
    await click(".topbar button[aria-label='播放背景音乐']");
    await waitFor(() => evaluate(() => document.querySelector(".topbar button[aria-label='暂停背景音乐']") !== null), 5_000, "first menu music playback");
    check("menu music starts on its first user gesture", true);
  }

  await click(".account-button");
  check("offline guest promise in account UI", (await text(".modal"))?.includes("未登录也可完整离线游玩"));
  await click(".modal-title button[aria-label='关闭']");

  await click("button", "设置");
  const ranges = await evaluate(() => [...document.querySelectorAll(".settings-grid input[type='range']")].map((input) => input.getAttribute("aria-label") || input.parentElement?.textContent?.trim()));
  check("independent audio and speech controls", ["背景音乐", "提示音效", "旁白音量", "语速"].every((label) => ranges.some((range) => range?.includes(label))) && (await evaluate(() => document.querySelectorAll(".settings-grid select").length)) === 1, ranges);
  const narrationSlider = await evaluate(() => {
    const label = [...document.querySelectorAll(".range-line")].find((item) => item.textContent?.includes("旁白音量"));
    const input = label?.querySelector("input");
    if (!input) return null;
    const rect = input.getBoundingClientRect();
    return { x: rect.x + rect.width * 0.75, y: rect.y + rect.height / 2 };
  });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...narrationSlider, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...narrationSlider, button: "left", clickCount: 1 });
  await waitFor(async () => {
    const raw = await evaluate(() => window.mitangDesktop.getClientState()["mitang-audio-settings"]);
    return raw ? JSON.parse(raw).narrationVolume !== 0.85 : false;
  }, 5_000, "audio setting written to disk");
  const narrationVolume = await evaluate(() => JSON.parse(window.mitangDesktop.getClientState()["mitang-audio-settings"]).narrationVolume);
  check("audio setting persists to local storage", narrationVolume > 0 && narrationVolume < 1, narrationVolume);
  const atmosphereToggle = await evaluate(() => {
    const label = [...document.querySelectorAll(".check-line")].find((item) => item.textContent?.includes("环境音与光影"));
    const input = label?.querySelector("input");
    return input ? { present: true, checked: input.checked } : null;
  });
  check("V0.4 atmosphere follows the key-eye stage and defaults on", Boolean(atmosphereToggle?.present) && atmosphereToggle.checked === true, atmosphereToggle);
  await click(".check-line", "减少动态效果与刺激音效");
  await waitFor(async () => {
    const raw = await evaluate(() => window.mitangDesktop.getClientState()["mitang-audio-settings"]);
    return raw ? JSON.parse(raw).reduceMotion === true : false;
  }, 5_000, "reduced stimulation setting written");
  check("reduced stimulation suppresses effects and motion", await evaluate(() => document.documentElement.classList.contains("reduce-motion")));
  await click(".modal-title button[aria-label='关闭']");

  const assets = await evaluate(async () => Promise.all(["ambient-rain.wav", "ui-click.wav", "answer-chime.wav", "reveal-theme.wav"].map(async (name) => {
    try {
      const response = await fetch(`/audio/${name}`);
      return { name, ok: response.ok, bytes: response.ok ? (await response.arrayBuffer()).byteLength : 0 };
    } catch { return { name, ok: false, bytes: 0 }; }
  })));
  if (degradedAudio) check("offline audio requests fail in degraded mode", assets.every((asset) => !asset.ok), assets);
  else check("packaged offline audio assets", assets.every((asset) => asset.ok && asset.bytes > 1000), assets);
  const panorama = await evaluate(async () => { const response = await fetch("/assets/study-panorama.png"); return { ok: response.ok, bytes: response.ok ? (await response.arrayBuffer()).byteLength : 0 }; });
  check("packaged study panorama asset", panorama.ok && panorama.bytes > 100_000, panorama);
  const publishedCatalog = await evaluate(async () => {
    const [catalogResponse, statusResponse] = await Promise.all([fetch("/api/puzzles"), fetch("/api/catalog-status")]);
    return { status: catalogResponse.status, puzzles: await catalogResponse.json(), catalogStatus: await statusResponse.json() };
  });
  check("packaged app reads the fifteen-puzzle shared publication catalog", publishedCatalog.status === 200 && publishedCatalog.puzzles.data?.length === 15 && publishedCatalog.catalogStatus.data?.status === "live", publishedCatalog.catalogStatus.data);
  check("new V0.3.1 puzzle is visible in the player catalog", publishedCatalog.puzzles.data.some((puzzle) => puzzle.id === "puz_0015" && puzzle.title === "凌晨三点的盲文书"));
  check("player catalog has no private solution or graph", !JSON.stringify(publishedCatalog.puzzles).includes("factGraph") && !JSON.stringify(publishedCatalog.puzzles).includes(newPuzzle.solution));

  await installSpeechAudioProbe();
  await click("button", "新手教学");
  await waitFor(() => evaluate(() => document.querySelector(".reading-page") !== null), 15_000, "independent reading page");
  check("new game opens on the independent reading page", await evaluate(() => !document.querySelector(".game-layout") && document.querySelector(".archive-context")?.textContent?.includes("主持人开场")));
  const initialReading = await readingState();
  check("reading page exposes a stable full-length text box", initialReading.length >= 50 && initialReading.progress >= 0, initialReading);

  await click(".topbar .ghost", "设置");
  const fontSlider = await evaluate(() => {
    const label = [...document.querySelectorAll(".range-line")].find((item) => item.textContent?.includes("字号"));
    const input = label?.querySelector("input");
    if (!input) return null;
    const bounds = input.getBoundingClientRect();
    return { x: bounds.x + bounds.width * 0.75, y: bounds.y + bounds.height / 2 };
  });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...fontSlider, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...fontSlider, button: "left", clickCount: 1 });
  await waitFor(async () => {
    const raw = await evaluate(() => window.mitangDesktop.getClientState()["mitang-audio-settings"]);
    return raw ? JSON.parse(raw).fontSize === 20 : false;
  }, 5_000, "larger V2 font setting written");
  const enlargedReading = await readingState();
  check("V2 reading text honors the font-size setting", enlargedReading.fontSize > initialReading.fontSize * 1.15, { initial: initialReading.fontSize, enlarged: enlargedReading.fontSize });
  await click(".modal-title button[aria-label='关闭']");
  await click(".topbar .ghost", "设置");
  const resetFontSlider = await evaluate(() => {
    const label = [...document.querySelectorAll(".range-line")].find((item) => item.textContent?.includes("字号"));
    const input = label?.querySelector("input");
    if (!input) return null;
    const bounds = input.getBoundingClientRect();
    return { x: bounds.x + bounds.width * 0.25, y: bounds.y + bounds.height / 2 };
  });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...resetFontSlider, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...resetFontSlider, button: "left", clickCount: 1 });
  await waitFor(async () => {
    const raw = await evaluate(() => window.mitangDesktop.getClientState()["mitang-audio-settings"]);
    return raw ? JSON.parse(raw).fontSize === 16 : false;
  }, 5_000, "default V2 font setting restored");
  await click(".modal-title button[aria-label='关闭']");
  check("V2 font size returns to its original scale", Math.abs((await readingState()).fontSize - initialReading.fontSize) < 0.5);

  if (speechFailure) {
    await waitFor(async () => (await readingState())?.degraded.includes("系统语音不可用"), 15_000, "speech failure degradation");
    const failedReading = await readingState();
    check("speech failure reveals the complete surface without blocking entry", failedReading.progress === failedReading.length && failedReading.granularity === "segment", failedReading);
  } else {
    await waitFor(async () => (await readingState())?.granularity === "word", 20_000, "real Windows word timeline");
    const beforeProgress = await readingState();
    if (!beforeProgress.speaking || beforeProgress.progress >= beforeProgress.length) {
      // 设置面板交互可能已经超过开场朗读时长；重听一次以获得可观测的进度窗口。
      await click(".reading-button", "重听");
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
    }
    await waitFor(async () => { const state = await readingState(); return state.progress > 0 && state.progress < state.length; }, 15_000, "timeline-driven subtitle progress");
    const openingAudio = await waitForSpeechEvent("playing");
    const activeReading = await readingState();
    check("opening subtitles use real Windows word boundaries", activeReading.granularity === "word", activeReading);
    check("packaged narration plays a synthesized WAV timeline", openingAudio.duration > 5 && openingAudio.currentTime >= 0, openingAudio);
    check("subtitle box keeps a stable size during playback", Math.abs(activeReading.box.width - initialReading.box.width) < 1 && Math.abs(activeReading.box.height - initialReading.box.height) < 1, { initial: initialReading.box, active: activeReading.box });

    await click(".reading-button", "暂停");
    const pausedAudio = await waitForSpeechEvent("pause", openingAudio.mediaId, openingAudio.sequence);
    await waitFor(async () => (await readingState())?.paused === true, 5_000, "narration paused");
    const pausedAt = (await readingState()).progress;
    const pausedAudioTime = await speechAudioTime();
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 700));
    const frozenAudioTime = await speechAudioTime();
    check("pause freezes subtitles and the real audio timeline", (await readingState()).progress === pausedAt && Math.abs(frozenAudioTime - pausedAudioTime) < 0.12, { pausedAt, after: (await readingState()).progress, pausedAudioTime, frozenAudioTime, event: pausedAudio });
    await click(".reading-button", "继续");
    const resumedAudio = await waitForSpeechEvent("playing", openingAudio.mediaId, pausedAudio.sequence);
    await waitFor(async () => { const state = await readingState(); return !state.paused && state.progress > pausedAt; }, 8_000, "narration resumed");
    check("resume continues from the actual audio position", Math.abs(resumedAudio.currentTime - pausedAudioTime) < 1, { pausedAt, pausedAudioTime, resumedAudioTime: resumedAudio.currentTime, event: resumedAudio });

    await click(".reading-button", "查看全文");
    await waitFor(async () => { const state = await readingState(); return state.progress === state.length; }, 5_000, "full surface shown");
    check("full text can be revealed during narration", true);
    await click(".reading-button", "收起全文");
    await click(".reading-button", "重听");
    await waitFor(async () => { const state = await readingState(); return state.progress < pausedAt; }, 8_000, "replay from the beginning");
    const replayAudio = await waitForSpeechEvent("playing", undefined, resumedAudio.sequence);
    check("replay starts a new audio clip from the beginning", replayAudio.mediaId !== openingAudio.mediaId && replayAudio.currentTime < 1, { progress: (await readingState()).progress, event: replayAudio });

    await waitFor(async () => (await speechAudioTime()) > 0.2, 8_000, "replay audio advances before mute");
    await click(".reading-button", "静音");
    const mutedAudio = await waitForSpeechEvent("pause", replayAudio.mediaId, replayAudio.sequence);
    await waitFor(async () => (await readingState())?.degraded.includes("旁白已静音"), 5_000, "mute degradation");
    const mutedReading = await readingState();
    check("mute pauses the real audio and reveals the complete surface", mutedReading.progress === mutedReading.length && mutedAudio.currentTime > 0 && mutedAudio.currentTime < mutedAudio.duration - 0.5, { reading: mutedReading, event: mutedAudio });
    await click(".reading-button", "取消静音");
    await waitFor(async () => (await readingState())?.speaking === true, 10_000, "unmuted narration restarted");
    const unmutedAudio = await waitForSpeechEvent("playing", undefined, mutedAudio.sequence);
    check("unmute starts a fresh playable speech clip", unmutedAudio.mediaId !== replayAudio.mediaId && unmutedAudio.currentTime < 1, unmutedAudio);
    await waitFor(async () => { const state = await readingState(); return state.progress > 0 && state.progress < state.length; }, 8_000, "visible subtitle after unmute");
    evidence.speechAudio = await speechAudioEvents();
  }

  const readingScreenshot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  await writeFile(join(outputDirectory, `${reportName}-reading.png`), Buffer.from(readingScreenshot.data, "base64"));
  evidence.readingScreenshot = join(outputDirectory, `${reportName}-reading.png`);
  await click(".reading-enter");
  await waitFor(() => evaluate(() => document.querySelector(".game-layout") !== null), 10_000, "reasoning room");
  check("skip enters the reasoning room without another question", (await formalCount()) === 0);
  const stageState = await evaluate(() => {
    const app = document.querySelector(".app");
    const stageClass = [...app.classList].find((name) => name.startsWith("stage-"));
    const statusText = document.querySelector(".room-status")?.textContent ?? "";
    return { stageClass, statusText };
  });
  const stageNameByClass = { "stage-fog": "迷雾", "stage-glimmer": "微光", "stage-approach": "逼近", "stage-truth": "真相" };
  check(
    "V0.4 atmosphere stage matches the key-eye indicator",
    Boolean(stageState.stageClass) && stageNameByClass[stageState.stageClass] !== undefined && stageState.statusText.includes(stageNameByClass[stageState.stageClass]),
    stageState,
  );

  const desktopLayout = await evaluate(() => {
    const grid = document.querySelector(".room-grid");
    const columns = getComputedStyle(grid).gridTemplateColumns.split(" ").map(Number.parseFloat);
    const boxes = [".surface-paper", ".reasoning-core", ".side-panel"].map((selector) => document.querySelector(selector).getBoundingClientRect());
    const surface = document.querySelector(".surface-scroll");
    return {
      columnCount: columns.length,
      columnWidths: columns,
      noOverlap: boxes[0].right <= boxes[1].left + 1 && boxes[1].right <= boxes[2].left + 1,
      noHorizontalOverflow: document.documentElement.scrollWidth <= innerWidth,
      surfaceScrollsIndependently: getComputedStyle(surface).overflowY === "auto",
      studyBackground: getComputedStyle(document.querySelector(".app")).backgroundImage.includes("study-panorama.png"),
      surfaceSource: document.querySelector(".surface-source")?.textContent?.trim() ?? "",
      topbarHeight: document.querySelector(".topbar").getBoundingClientRect().height,
    };
  });
  check("1440 desktop uses the V2 three-column study room", desktopLayout.columnCount === 3 && desktopLayout.noOverlap && desktopLayout.noHorizontalOverflow && desktopLayout.studyBackground && desktopLayout.surfaceScrollsIndependently && desktopLayout.topbarHeight === 72, desktopLayout);
  check("V2 columns follow the 28/44/28 proportion", Math.abs(desktopLayout.columnWidths[0] / desktopLayout.columnWidths[1] - 28 / 44) < 0.08 && Math.abs(desktopLayout.columnWidths[2] / desktopLayout.columnWidths[1] - 28 / 44) < 0.08, desktopLayout.columnWidths);
  check("surface panel shows the public puzzle source", desktopLayout.surfaceSource.includes("·") && desktopLayout.surfaceSource.length >= 4, desktopLayout.surfaceSource);
  const gameScreenshot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  await writeFile(join(outputDirectory, `${reportName}-game.png`), Buffer.from(gameScreenshot.data, "base64"));
  evidence.gameScreenshot = join(outputDirectory, `${reportName}-game.png`);

  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1.5, mobile: false });
  const fullHdLayout = await evaluate(() => {
    const columns = getComputedStyle(document.querySelector(".room-grid")).gridTemplateColumns.split(" ").map(Number.parseFloat);
    const boxes = [".surface-paper", ".reasoning-core", ".side-panel"].map((selector) => document.querySelector(selector).getBoundingClientRect());
    return { width: innerWidth, height: innerHeight, scale: devicePixelRatio, columns: columns.length, columnWidths: columns, noOverlap: boxes[0].right <= boxes[1].left + 1 && boxes[1].right <= boxes[2].left + 1, noHorizontalOverflow: document.documentElement.scrollWidth <= innerWidth };
  });
  check("1920x1080 high-DPI room preserves columns and proportions", fullHdLayout.width === 1920 && fullHdLayout.height === 1080 && fullHdLayout.scale === 1.5 && fullHdLayout.columns === 3 && fullHdLayout.noOverlap && fullHdLayout.noHorizontalOverflow && Math.abs(fullHdLayout.columnWidths[0] / fullHdLayout.columnWidths[1] - 28 / 44) < 0.08, fullHdLayout);
  const fullHdScreenshot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  await writeFile(join(outputDirectory, `${reportName}-game-1920-high-dpi.png`), Buffer.from(fullHdScreenshot.data, "base64"));
  evidence.fullHdScreenshot = join(outputDirectory, `${reportName}-game-1920-high-dpi.png`);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false });

  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 720, deviceScaleFactor: 1.5, mobile: false });
  const compactLayout = await evaluate(() => ({ width: innerWidth, height: innerHeight, scale: devicePixelRatio, noHorizontalOverflow: document.documentElement.scrollWidth <= innerWidth, columns: getComputedStyle(document.querySelector(".room-grid")).gridTemplateColumns.split(" ").length }));
  check("1280x720 high-DPI layout remains three-column without overflow", compactLayout.width === 1280 && compactLayout.height === 720 && compactLayout.scale === 1.5 && compactLayout.noHorizontalOverflow && compactLayout.columns === 3, compactLayout);
  const highDpiScreenshot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  await writeFile(join(outputDirectory, `${reportName}-game-1280-high-dpi.png`), Buffer.from(highDpiScreenshot.data, "base64"));
  evidence.highDpiScreenshot = join(outputDirectory, `${reportName}-game-1280-high-dpi.png`);

  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 720, deviceScaleFactor: 1, mobile: false });
  await waitFor(() => evaluate(() => getComputedStyle(document.querySelector(".clue-drawer-toggle")).display !== "none"), 5_000, "responsive clue trigger");
  await waitFor(() => evaluate(() => window.matchMedia("(max-width: 1180px)").matches && document.querySelector(".side-panel")?.getAttribute("role") === "dialog"), 5_000, "compact drawer semantics");
  const drawerClosed = await evaluate(() => document.querySelector(".side-panel").getBoundingClientRect().left >= innerWidth);
  await click(".clue-drawer-toggle");
  await waitFor(() => evaluate(() => document.querySelector(".side-panel").getBoundingClientRect().right <= innerWidth + 1), 5_000, "clue drawer opened");
  const drawerSemantics = await evaluate(() => {
    const drawer = document.querySelector(".side-panel");
    return { dialog: drawer.getAttribute("role") === "dialog", modal: drawer.getAttribute("aria-modal") === "true", focusInside: drawer.contains(document.activeElement) };
  });
  check("1080x720 drawer is a focused modal", drawerClosed && drawerSemantics.dialog && drawerSemantics.modal && drawerSemantics.focusInside && (await evaluate(() => document.documentElement.scrollWidth <= innerWidth)), drawerSemantics);
  const mediumDrawerLayout = await drawerLayout();
  check("1080x720 drawer sections do not overlap", mediumDrawerLayout.display === "flex" && mediumDrawerLayout.noOverlap && mediumDrawerLayout.clueScrolling && mediumDrawerLayout.noHorizontalOverflow, mediumDrawerLayout);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  check("drawer Tab focus stays contained", await evaluate(() => document.querySelector(".side-panel").contains(document.activeElement)));
  const narrowScreenshot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  await writeFile(join(outputDirectory, `${reportName}-game-1080.png`), Buffer.from(narrowScreenshot.data, "base64"));
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await waitFor(() => evaluate(() => !document.querySelector(".side-panel").classList.contains("open")), 5_000, "drawer closed with Escape");
  check("Escape closes drawer and restores trigger focus", await evaluate(() => document.activeElement?.classList.contains("clue-drawer-toggle")));
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 718, height: 772, deviceScaleFactor: 1.5, mobile: false });
  await click(".clue-drawer-toggle");
  await waitFor(() => evaluate(() => document.querySelector(".side-panel").classList.contains("open")), 5_000, "narrow clue drawer opened");
  const narrowDrawerLayout = await drawerLayout();
  check("718x772 narrow drawer uses non-overlapping scrolling sections", narrowDrawerLayout.display === "flex" && narrowDrawerLayout.noOverlap && narrowDrawerLayout.clueScrolling && narrowDrawerLayout.noHorizontalOverflow, narrowDrawerLayout);
  const narrowDrawerScreenshot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  await writeFile(join(outputDirectory, `${reportName}-clue-drawer-718.png`), Buffer.from(narrowDrawerScreenshot.data, "base64"));
  evidence.narrowDrawerScreenshot = join(outputDirectory, `${reportName}-clue-drawer-718.png`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await waitFor(() => evaluate(() => !document.querySelector(".side-panel").classList.contains("open")), 5_000, "narrow drawer closed");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false });

  const questions = [
    ["老人夜间看不清吗", "是"],
    ["最后一盏灯是红色的吗", "无法判断"],
    ["当天正在下雨吗", "不重要"],
    ["老人是来借钱的吗", "否"],
  ];
  for (const [index, [question, expected]] of questions.entries()) await ask(question, expected, index + 1, index === 1, index === 0);

  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 718, height: 772, deviceScaleFactor: 1.5, mobile: false });
  await click(".clue-drawer-toggle");
  await waitFor(() => evaluate(() => document.querySelector(".side-panel").classList.contains("open")), 5_000, "populated narrow clue drawer opened");
  const populatedDrawerLayout = await drawerLayout();
  check("718x772 populated clue drawer remains non-overlapping", populatedDrawerLayout.display === "flex" && populatedDrawerLayout.noOverlap && populatedDrawerLayout.clueScrolling && populatedDrawerLayout.noHorizontalOverflow, populatedDrawerLayout);
  const populatedDrawerScreenshot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  await writeFile(join(outputDirectory, `${reportName}-clue-drawer-718.png`), Buffer.from(populatedDrawerScreenshot.data, "base64"));
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await waitFor(() => evaluate(() => !document.querySelector(".side-panel").classList.contains("open")), 5_000, "populated narrow drawer closed");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false });

  await click(".study-tabs button", "提问记录");
  await waitFor(() => evaluate(() => document.querySelectorAll(".answer-record").length === 4), 5_000, "question history tab");
  check("history tab shows all four formal questions", (await evaluate(() => document.querySelectorAll(".answer-record").length)) === 4);
  await click(".answer-record:last-child .record-foot button");
  await waitFor(async () => (await text(".speech-bar p")) === "老人是来借钱的吗。否", 5_000, "history replay subtitle");
  check("history replay does not add a question", (await formalCount()) === 4 && (await text(".speech-bar p")) === "老人是来借钱的吗。否");
  await closeSpeech();
  await click(".topbar button[aria-label='重播旁白']");
  await waitFor(async () => (await text(".speech-bar p")) === "老人是来借钱的吗。否", 5_000, "top-bar narration replay");
  check("stopped narration button explicitly replays question and verdict", true);
  await closeSpeech();
  await click(".study-tabs button", "线索");
  check("categorized clue book", (await text(".clue-book"))?.includes("人物"));
  await click(".study-secondary summary", "推理笔记");
  await fill("textarea[aria-label='推理笔记']", "老人看不清路牌；关灯与留凳都是善意。");
  await waitFor(async () => {
    const raw = await evaluate(() => window.mitangDesktop.getClientState()["mitang-notes"]);
    return raw?.includes("善意") ?? false;
  }, 5_000, "reasoning notes written to disk");
  check("reasoning notes saved locally", (await evaluate(() => JSON.parse(window.mitangDesktop.getClientState()["mitang-notes"])["puz_tutorial_light"]))?.includes("善意"));

  const beforeRewrite = await formalCount();
  await fill(".question-form input", "老人为什么站在门口");
  await click(".question-form .primary");
  await waitFor(async () => (await text(".toast"))?.includes("请改成是非问题"), 10_000, "open question rewrite guidance");
  check("open question is not a formal decision", (await formalCount()) === beforeRewrite);
  await closeSpeech();

  await crashApp();
  const crashExitCode = child?.exitCode;
  const secondOrigin = await launch(".game-layout");
  check("abnormal exit preserves confirmed game operations", true, { exitCode: crashExitCode });
  check("save restores directly to the reasoning room", await evaluate(() => !document.querySelector(".reading-page") && document.querySelector(".game-layout") !== null));
  const diagnostics = await readFile(join(profile, "diagnostics.log"), "utf8").catch(() => "");
  check("sanitized diagnostics exist without questions, notes or credentials", diagnostics.length > 0 && !diagnostics.includes("老人夜间看不清吗") && !diagnostics.includes("善意") && !/password|token|secret/i.test(diagnostics), diagnostics.slice(-500));
  check("local API port is reallocated after restart", secondOrigin !== firstOrigin, { firstOrigin, secondOrigin });
  await click(".topbar .ghost", "设置");
  await waitFor(() => evaluate(() => document.querySelector(".modal-title button[aria-label='关闭']") !== null), 5_000, "settings reopened after restart");
  check("audio setting survives packaged restart", (await evaluate(() => JSON.parse(window.mitangDesktop.getClientState()["mitang-audio-settings"]).narrationVolume)) === narrationVolume);
  await click(".modal-title button[aria-label='关闭']");
  check("packaged save restores formal history", (await formalCount()) === 4);
  await click(".study-tabs button", "提问记录");
  check("restored history tab renders four records", (await evaluate(() => document.querySelectorAll(".answer-record").length)) === 4);
  await click(".study-tabs button", "线索");
  await click(".study-secondary summary", "推理笔记");
  check("packaged save restores notes", (await evaluate(() => document.querySelector("textarea[aria-label='推理笔记']")?.value))?.includes("善意"));

  if (degradedAudio || speechFailure) {
    await click(".room-give-up");
    await click(".modal .danger", "揭晓真相");
    await waitFor(() => evaluate(() => document.querySelector(".reveal-page") !== null), 15_000, "degraded mode reveal");
    check("audio or speech failure does not block game completion", (await text(".reveal-page"))?.includes("本局结束"));
  } else {
    await click(".room-actions .secondary", "获取提示");
    await click(".modal .primary", "使用 1 点提示");
    await waitFor(() => evaluate(() => document.querySelectorAll(".hint-card").length === 1), 10_000, "hint");
    check("hint point deducted", (await text(".room-actions button:first-child small"))?.includes("2"));
    await click(".room-actions .submit-reasoning");
    await fill("textarea[aria-label='完整汤底答案']", "老人夜间看不清路牌，店员善意帮助老人，关灯表示打烊并留凳照顾路人，第二天旧书是感谢。");
    await click(".modal .primary", "提交判定");
    await waitFor(() => evaluate(() => document.querySelector(".reveal-page") !== null), 20_000, "reveal settlement");
    const stats = await evaluate(() => [...document.querySelectorAll(".stats-grid strong")].map((node) => node.textContent));
    check("settlement statistics", stats[0] === "4" && stats[1] === "1", stats);
    check("full solution won", (await text(".reveal-heading"))?.includes("真相大白"));
    check("key eye review present", (await evaluate(() => document.querySelectorAll(".eye-review.hit").length)) === 3);
    await click(".replay summary");
    await waitFor(() => evaluate(() => document.querySelectorAll(".replay button").length === 4), 5_000, "expanded answer replay");
    check("answer replay present", (await evaluate(() => document.querySelectorAll(".replay button").length)) === 4);
    const screenshot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
    await writeFile(join(outputDirectory, `${reportName}-reveal.png`), Buffer.from(screenshot.data, "base64"));
    evidence.screenshot = join(outputDirectory, `${reportName}-reveal.png`);
    await click(".reveal-page .ghost", "返回汤库");
    await waitFor(() => evaluate(() => document.querySelector(".puzzle-library") !== null), 10_000, "return to fifteen-puzzle library");
    const styleFilter = await evaluate(() => {
      const label = [...document.querySelectorAll(".filter-bar label")].find((item) => item.textContent?.includes("本格"));
      const select = label?.querySelector("select");
      if (!select) return null;
      return { options: [...select.options].map((option) => option.value), total: document.querySelectorAll(".puzzle-card").length };
    });
    check("V0.4 library offers a honkaku/henkaku filter", Boolean(styleFilter) && styleFilter.options.join(",") === "all,honkaku,henkaku" && styleFilter.total > 0, styleFilter);
    const filteredCounts = await evaluate(async () => {
      const label = [...document.querySelectorAll(".filter-bar label")].find((item) => item.textContent?.includes("本格"));
      const select = label.querySelector("select");
      const dispatch = (value) => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); };
      const settle = () => new Promise((done) => setTimeout(done, 120));
      dispatch("henkaku");
      await settle();
      const henkaku = document.querySelectorAll(".puzzle-card").length;
      const emptyState = document.querySelector(".empty-library")?.textContent?.trim() ?? "";
      dispatch("honkaku");
      await settle();
      const honkaku = document.querySelectorAll(".puzzle-card").length;
      dispatch("all");
      await settle();
      return { henkaku, honkaku, all: document.querySelectorAll(".puzzle-card").length, emptyState };
    });
    // 当前 15 道题库的 taste 只有 clear/warm，因此全部是本格；变格筛选应为空并给出空状态。
    check(
      "V0.4 style filter narrows the library, explains the empty case and restores it",
      filteredCounts.henkaku === 0 && filteredCounts.honkaku === filteredCounts.all && filteredCounts.all === styleFilter.total && filteredCounts.emptyState.includes("没有符合条件的题目"),
      filteredCounts,
    );
    await click(".puzzle-card", "凌晨三点的盲文书");
    await click(".start-button");
    await waitFor(() => evaluate(() => document.querySelector(".reading-page") !== null), 15_000, "new puzzle reading page");
    await closeSpeech();
    await click(".reading-enter");
    await waitFor(() => evaluate(() => document.querySelector(".game-layout") !== null), 15_000, "new puzzle reasoning room");
    const newGameState = await gameState();
    check("new published puzzle starts at its pinned version", newGameState?.puzzleId === "puz_0015" && newGameState.puzzleVersion === 1, { puzzleId: newGameState?.puzzleId, puzzleVersion: newGameState?.puzzleVersion });
    await ask(newPolicy.examples[0], expectedVerdicts[newPolicy.expectedAnswer], 1);
    check("new published puzzle answers with the real rule kernel", (await formalCount()) === 1);
  }

  check("no uncaught renderer exceptions", evidence.exceptions.length === 0, evidence.exceptions.map((entry) => entry.exception?.description ?? entry.text));
  check("offline guest made no remote requests", evidence.remoteRequests.length === 0, evidence.remoteRequests);
  if (degradedAudio) check("audio failures were actually exercised", evidence.blockedAudioRequests >= 4, evidence.blockedAudioRequests);
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.failure = error instanceof Error ? error.stack ?? error.message : String(error);
  if (cdp) {
    if (!speechFailure && await evaluate(() => document.querySelector(".reading-page") !== null).catch(() => false)) {
      evidence.speechProbe = await evaluate(async () => {
        try {
          const clip = await window.mitangDesktop.speak("系统语音诊断。", { rate: 1, volume: 0.75, voice: "" });
          const audioProbe = await new Promise((resolveProbe) => {
            const audio = new Audio(clip.audioDataUrl);
            audio.volume = 0.75;
            const timer = setTimeout(() => resolveProbe({ timeout: true, currentTime: audio.currentTime, readyState: audio.readyState }), 4000);
            audio.addEventListener("loadedmetadata", () => {
              audio.play().then(() => {
                setTimeout(() => { clearTimeout(timer); const result = { played: true, currentTime: audio.currentTime, duration: audio.duration, paused: audio.paused }; audio.pause(); resolveProbe(result); }, 300);
              }).catch((error) => { clearTimeout(timer); resolveProbe({ played: false, error: String(error) }); });
            }, { once: true });
            audio.addEventListener("error", () => { clearTimeout(timer); resolveProbe({ played: false, code: audio.error?.code, message: audio.error?.message }); }, { once: true });
          });
          return { durationMs: clip.durationMs, granularity: clip.granularity, timelinePoints: clip.timeline.length, audioBytes: clip.audioDataUrl.length, audioProbe };
        } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
      }).catch((error) => ({ probeError: String(error) }));
    }
    evidence.failureState = await evaluate(async () => {
      const gameId = window.mitangDesktop?.getClientState()["turtle-soup-game"];
      if (!gameId) return { gameId: null };
      try {
        const response = await fetch(`/api/games/${gameId}`);
        const body = await response.json();
        return { gameId, status: response.status, version: body.data?.state?.version, answers: body.data?.state?.answers, error: body.error };
      } catch (error) { return { gameId, fetchError: String(error) }; }
    }).catch((error) => ({ diagnosticError: String(error) }));
    evidence.buttons = await evaluate(() => [...document.querySelectorAll("button")].map((button) => ({ text: button.textContent?.trim(), className: button.className, rect: button.getBoundingClientRect().toJSON() }))).catch(() => []);
    try { const screenshot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true }); await writeFile(join(outputDirectory, `${reportName}-failure.png`), Buffer.from(screenshot.data, "base64")); } catch { /* app may already be closed */ }
  }
} finally {
  await closeApp();
  await writeEvidence(join(outputDirectory, `${reportName}.json`), JSON.stringify(evidence, null, 2));
  await writeEvidence(join(outputDirectory, `${reportName}.log`), log);
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch((error) => {
    evidence.cleanupWarning = `Temporary profile retained after process shutdown: ${String(error)}`;
  });
}

if (!evidence.passed) {
  console.error(evidence.failure);
  process.exitCode = 1;
} else {
  const hash = createHash("sha256").update(await readFile(artifact)).digest("hex");
  console.log(JSON.stringify({ passed: true, artifact, sha256: hash, checks: evidence.checks.length, runs: evidence.runs, evidence: join(outputDirectory, `${reportName}.json`) }, null, 2));
}
