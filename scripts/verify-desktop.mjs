import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const artifact = resolve(process.argv[2] ?? "");
const degradedAudio = process.argv.includes("--degraded-audio");
const expectedVersion = JSON.parse(await readFile(resolve("package.json"), "utf8")).version;
const outputDirectory = resolve("release/verification");
const debuggingPort = 9337;
if (!artifact || !/\.exe$/i.test(artifact)) throw new Error("Usage: node scripts/verify-desktop.mjs <portable.exe> [--degraded-audio]");
await mkdir(outputDirectory, { recursive: true });
const profile = await mkdtemp(join(tmpdir(), "mitang-packaged-"));
const evidence = { artifact, degradedAudio, startedAt: new Date().toISOString(), checks: [], exceptions: [], remoteRequests: [], blockedAudioRequests: 0 };
let child;
let cdp;
let log = "";

function check(name, condition, details) {
  if (!condition) throw new Error(`Verification failed: ${name}${details ? ` (${JSON.stringify(details)})` : ""}`);
  evidence.checks.push({ name, passed: true, ...(details !== undefined ? { details } : {}) });
}

async function launch() {
  child = spawn(artifact, [`--remote-debugging-port=${debuggingPort}`, `--user-data-dir=${profile}`], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1" } });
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
  await waitFor(() => evaluate(() => document.querySelector(".main-menu") !== null), 30_000);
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
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8"));
    if (message.id) {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${message.error.message}: ${JSON.stringify(message.error.data)}`));
      else waiter.resolve(message.result);
      return;
    }
    if (message.method === "Runtime.exceptionThrown") evidence.exceptions.push(message.params.exceptionDetails);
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
        pending.set(id, { resolve: resolveSend, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    async close() { socket.close(); },
  };
}

async function evaluate(fn, ...args) {
  const result = await cdp.send("Runtime.evaluate", { expression: `(${fn.toString()})(${args.map((value) => JSON.stringify(value)).join(",")})`, awaitPromise: true, returnByValue: true });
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
    const rect = element.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }, selector, text);
}

async function click(selector, text) {
  const point = await waitFor(async () => await rect(selector, text), 10_000, `${selector} ${text ?? ""}`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
}

async function fill(selector, value) {
  await waitFor(() => evaluate((selector) => document.querySelector(selector) !== null, selector), 10_000, selector);
  await click(selector);
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 });
  await cdp.send("Input.insertText", { text: value });
}

async function text(selector) { return evaluate((selector) => [...document.querySelectorAll(selector)].at(-1)?.textContent?.trim() ?? "", selector); }

async function ask(question, expected, formalCount, useEnter = false) {
  await fill(".question-form input", question);
  if (useEnter) await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  else await click(".question-form .primary");
  if (useEnter) await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await waitFor(async () => (await text(".latest-answer .answer-content > strong")) === expected, 10_000, `answer ${expected}`);
  await waitFor(async () => (await text(".speech-bar p")) === expected, 5_000, `subtitle ${expected}`).catch(() => {
    if (!degradedAudio) throw new Error(`Missing matching narration subtitle for ${expected}`);
  });
  await waitFor(async () => (await text(".conversation .section-title span")) === `${formalCount} 次正式提问`, 10_000, "formal question count");
  check(`formal answer ${expected}`, true, { question, subtitleMatches: await text(".speech-bar p") === expected, enteredWithKeyboard: useEnter });
  if (await rect(".speech-bar button", "关闭")) {
    await click(".speech-bar button", "关闭");
    await waitFor(() => evaluate(() => document.querySelector(".speech-bar") === null), 5_000, "narration stopped");
  }
}

async function closeApp() {
  if (!cdp) return;
  try {
    await Promise.race([
      cdp.send("Browser.close"),
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error("Browser.close timed out")), 2_000)),
    ]);
  } catch { child?.kill(); }
  for (let attempt = 0; attempt < 50 && child?.exitCode === null; attempt += 1) await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  if (child?.exitCode === null) child?.kill();
  await cdp.close().catch(() => undefined);
  cdp = undefined;
}

try {
  const firstOrigin = await launch();
  check("packaged executable launched", true);
  check("local API uses a dynamic loopback origin", /^http:\/\/127\.0\.0\.1:\d+$/.test(firstOrigin), firstOrigin);
  const ax = await cdp.send("Accessibility.getFullAXTree");
  const menuNames = ax.nodes.filter((node) => node.role?.value === "button").map((node) => node.name?.value).filter(Boolean);
  check("main menu is accessible", menuNames.some((name) => name.includes("开始推理")) && menuNames.includes("新手教学"), menuNames);
  check("V0.2 menu label", (await text(".mode-panel"))?.includes("V0.2 离线版"));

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
  await click(".modal-title button[aria-label='关闭']");

  const assets = await evaluate(async () => Promise.all(["ambient-rain.wav", "ui-click.wav", "answer-chime.wav", "reveal-theme.wav"].map(async (name) => {
    try {
      const response = await fetch(`/audio/${name}`);
      return { name, ok: response.ok, bytes: response.ok ? (await response.arrayBuffer()).byteLength : 0 };
    } catch { return { name, ok: false, bytes: 0 }; }
  })));
  if (degradedAudio) check("offline audio requests fail in degraded mode", assets.every((asset) => !asset.ok), assets);
  else check("packaged offline audio assets", assets.every((asset) => asset.ok && asset.bytes > 1000), assets);

  await click("button", "新手教学");
  await waitFor(() => evaluate(() => document.querySelector(".game-layout") !== null), 15_000, "tutorial game");
  check("solo is unlimited", (await text(".turn-line"))?.includes("单人模式 · 不限时"));
  const surface = await text(".surface-card p");
  if (!degradedAudio) {
    const openingSubtitleObserved = await waitFor(async () => (await text(".speech-bar p")) === surface, 10_000, "opening narration subtitle").then(() => true).catch(() => false);
    check("opening surface narration subtitle", openingSubtitleObserved, { speechMayAlreadyHaveEnded: !openingSubtitleObserved });
  }
  if (await rect(".speech-bar button", "关闭")) {
    await click(".speech-bar button", "关闭");
    await waitFor(() => evaluate(() => document.querySelector(".speech-bar") === null), 5_000, "opening narration stopped");
  }

  const desktopLayout = await evaluate(() => {
    const topbar = document.querySelector(".topbar").getBoundingClientRect();
    const rail = document.querySelector(".side-rail").getBoundingClientRect();
    const panel = document.querySelector(".side-panel").getBoundingClientRect();
    const main = document.querySelector(".game-main");
    return { topbarHeight: topbar.height, railWidth: rail.width, panelWidth: panel.width, noHorizontalOverflow: document.documentElement.scrollWidth <= innerWidth, mainScrollable: main.scrollHeight >= main.clientHeight };
  });
  check("1440 desktop three-column layout", desktopLayout.topbarHeight === 72 && desktopLayout.railWidth === 76 && desktopLayout.panelWidth === 296 && desktopLayout.noHorizontalOverflow, desktopLayout);
  check("central reasoning stage scrolls independently", desktopLayout.mainScrollable);
  const gameScreenshot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  await writeFile(join(outputDirectory, "desktop-game.png"), Buffer.from(gameScreenshot.data, "base64"));
  evidence.gameScreenshot = join(outputDirectory, "desktop-game.png");

  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 720, deviceScaleFactor: 1, mobile: false });
  await waitFor(() => evaluate(() => getComputedStyle(document.querySelector(".clue-drawer-toggle")).display !== "none"), 5_000, "responsive clue trigger");
  const drawerClosed = await evaluate(() => document.querySelector(".side-panel").getBoundingClientRect().left >= innerWidth);
  await click(".clue-drawer-toggle");
  await waitFor(() => evaluate(() => document.querySelector(".side-panel").getBoundingClientRect().right <= innerWidth + 1), 5_000, "clue drawer opened");
  check("1080x720 uses a working clue drawer", drawerClosed && (await evaluate(() => document.documentElement.scrollWidth <= innerWidth)));
  const narrowScreenshot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  await writeFile(join(outputDirectory, "desktop-game-1080.png"), Buffer.from(narrowScreenshot.data, "base64"));
  await click(".drawer-close");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false });

  const questions = [
    ["老人夜间看不清吗", "是"],
    ["最后一盏灯是红色的吗", "无法判断"],
    ["当天正在下雨吗", "不重要"],
    ["老人是来借钱的吗", "否"],
  ];
  for (const [index, [question, expected]] of questions.entries()) await ask(question, expected, index + 1, index === 0);
  check("categorized clue book", (await text(".clue-book"))?.includes("人物"));
  await fill("textarea[aria-label='推理笔记']", "老人看不清路牌；关灯与留凳都是善意。");
  await waitFor(async () => {
    const raw = await evaluate(() => window.mitangDesktop.getClientState()["mitang-notes"]);
    return raw?.includes("善意") ?? false;
  }, 5_000, "reasoning notes written to disk");
  check("reasoning notes saved locally", (await evaluate(() => JSON.parse(window.mitangDesktop.getClientState()["mitang-notes"])["puz_tutorial_light"]))?.includes("善意"));

  const beforeRewrite = await text(".conversation .section-title span");
  await fill(".question-form input", "老人为什么站在门口");
  await click(".question-form .primary");
  await waitFor(async () => (await text(".toast"))?.includes("请改成是非问题"), 10_000, "open question rewrite guidance");
  check("open question is not a formal decision", (await text(".conversation .section-title span")) === beforeRewrite);

  await closeApp();
  const secondOrigin = await launch();
  check("local API port is reallocated after restart", secondOrigin !== firstOrigin, { firstOrigin, secondOrigin });
  await click("button", "设置");
  check("audio setting survives packaged restart", (await evaluate(() => JSON.parse(window.mitangDesktop.getClientState()["mitang-audio-settings"]).narrationVolume)) === narrationVolume);
  await click(".modal-title button[aria-label='关闭']");
  if (await rect("button", "继续上局")) await click("button", "继续上局");
  await waitFor(() => evaluate(() => document.querySelector(".game-layout") !== null), 15_000, "restored game");
  check("packaged save restores formal history", (await text(".conversation .section-title span")) === "4 次正式提问");
  check("packaged save restores notes", (await evaluate(() => document.querySelector("textarea[aria-label='推理笔记']")?.value))?.includes("善意"));

  if (degradedAudio) {
    await click(".action-panel .text-button", "放弃并查看真相");
    await click(".modal .danger", "揭晓真相");
    await waitFor(() => evaluate(() => document.querySelector(".reveal-page") !== null), 15_000, "degraded audio reveal");
    check("missing audio does not block game completion", (await text(".reveal-page"))?.includes("本局结束"));
  } else {
    await click(".action-panel .secondary", "请求提示");
    await click(".modal .primary", "使用 1 点提示");
    await waitFor(() => evaluate(() => document.querySelectorAll(".hint-card").length === 1), 10_000, "hint");
    check("hint point deducted", (await text(".action-panel button:first-child small"))?.includes("2"));
    await click(".action-panel .secondary", "提交汤底");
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
    await writeFile(join(outputDirectory, "desktop-reveal.png"), Buffer.from(screenshot.data, "base64"));
    evidence.screenshot = join(outputDirectory, "desktop-reveal.png");
  }

  check("no uncaught renderer exceptions", evidence.exceptions.length === 0, evidence.exceptions.map((entry) => entry.exception?.description ?? entry.text));
  check("offline guest made no remote requests", evidence.remoteRequests.length === 0, evidence.remoteRequests);
  if (degradedAudio) check("audio failures were actually exercised", evidence.blockedAudioRequests >= 4, evidence.blockedAudioRequests);
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.failure = error instanceof Error ? error.stack ?? error.message : String(error);
  if (cdp) {
    evidence.buttons = await evaluate(() => [...document.querySelectorAll("button")].map((button) => ({ text: button.textContent?.trim(), className: button.className, rect: button.getBoundingClientRect().toJSON() }))).catch(() => []);
    try { const screenshot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true }); await writeFile(join(outputDirectory, "desktop-failure.png"), Buffer.from(screenshot.data, "base64")); } catch { /* app may already be closed */ }
  }
} finally {
  await closeApp();
  await writeFile(join(outputDirectory, degradedAudio ? "desktop-degraded-audio.json" : "desktop-offline.json"), JSON.stringify(evidence, null, 2));
  await writeFile(join(outputDirectory, degradedAudio ? "desktop-degraded-audio.log" : "desktop-offline.log"), log);
  await rm(profile, { recursive: true, force: true });
}

if (!evidence.passed) {
  console.error(evidence.failure);
  process.exitCode = 1;
} else {
  const hash = createHash("sha256").update(await readFile(artifact)).digest("hex");
  console.log(JSON.stringify({ passed: true, artifact, sha256: hash, checks: evidence.checks.length, runs: evidence.runs, evidence: join(outputDirectory, degradedAudio ? "desktop-degraded-audio.json" : "desktop-offline.json") }, null, 2));
}
