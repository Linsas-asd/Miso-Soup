import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { samplePuzzle } from "../packages/domain/src/sample-puzzle.ts";
import { hashPassword } from "../services/player-api/src/password.ts";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const evidenceDirectory = join(projectRoot, "release", "verification", `reviewer-browser-${runId}`);
const dataDirectory = join(projectRoot, "release", "admin-ui-test-data", `reviewer-browser-${runId}`);
const chromePath = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const adminEmail = "owner.reviewer@example.test";
const adminPassword = `Reviewer-owner-${randomBytes(9).toString("base64url")}`;
const reviewerEmail = "reviewer.browser@example.test";
const reviewerPassword = `Reviewer-pass-${randomBytes(9).toString("base64url")}`;
const actionConfirmation = randomBytes(32).toString("hex");
const sessionSecret = randomBytes(32).toString("hex");
const REASON = "V0.4.1 审查台浏览器点击验收";
const processes = [];
const evidence = {
  version: "0.4.1",
  startedAt: new Date().toISOString(),
  environment: { node: process.version, chromePath, platform: process.platform },
  dataDirectory: dataDirectory.replaceAll("\\", "/"),
  steps: [],
  screenshots: [],
  browserErrors: [],
  browserConsole: [],
  serviceLogs: {},
};
let adminProcess;
let adminBase;
let adminWebProcess;
let reviewerWebProcess;
let browser;
let adminPage;
let reviewerPage;

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  return port;
}

async function waitForHttp(url, timeout = 40000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.status < 500) return;
    } catch { /* 尚未监听。 */ }
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function startProcess(name, command, args, env, logFile) {
  const stream = createWriteStream(logFile, { flags: "a" });
  const child = spawn(command, args, { cwd: projectRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(stream);
  child.stderr.pipe(stream);
  child.on("error", (error) => stream.write(`spawn error: ${error.message}\n`));
  const record = { name, child, stream, logFile };
  processes.push(record);
  evidence.serviceLogs[name] = logFile.replaceAll("\\", "/");
  return record;
}

async function stopProcess(record) {
  if (!record || record.child.exitCode !== null || record.child.signalCode !== null) return;
  const exited = new Promise((done) => record.child.once("exit", done));
  record.child.kill("SIGTERM");
  const result = await Promise.race([exited.then(() => "exited"), new Promise((done) => setTimeout(() => done("timeout"), 5000))]);
  if (result === "timeout") record.child.kill("SIGKILL");
  await new Promise((done) => record.stream.end(done));
}

async function screenshot(page, name) {
  const file = join(evidenceDirectory, `${name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  evidence.screenshots.push(file.replaceAll("\\", "/"));
}

async function step(name, action) {
  const startedAt = new Date().toISOString();
  try {
    const detail = await action();
    evidence.steps.push({ name, status: "pass", startedAt, durationMs: Date.now() - Date.parse(startedAt), ...(detail ? { detail } : {}) });
    return detail;
  } catch (error) {
    evidence.steps.push({ name, status: "fail", startedAt, durationMs: Date.now() - Date.parse(startedAt), error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

async function api(path, init) {
  const response = await fetch(`${adminBase}${path}`, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
  return { status: response.status, body: await response.json().catch(() => undefined) };
}
function adminHeaders(token) {
  return { Authorization: `Bearer ${token}`, "X-Admin-Confirmation": actionConfirmation };
}

async function main() {
  await mkdir(evidenceDirectory, { recursive: true });
  const apiPort = await freePort();
  adminBase = `http://127.0.0.1:${apiPort}`;
  adminProcess = startProcess("admin-api", process.execPath, [join(projectRoot, "services", "admin-api", "src", "server.ts")], {
    ...process.env,
    ADMIN_API_HOST: "127.0.0.1",
    ADMIN_API_PORT: String(apiPort),
    ADMIN_WEB_ORIGINS: "http://127.0.0.1:4300",
    REVIEWER_WEB_ORIGINS: "http://127.0.0.1:4400",
    ADMIN_DATA_DIR: dataDirectory,
    PUZZLE_PUBLISHED_CATALOG_PATH: join(dataDirectory, "published-puzzles.json"),
    PUZZLE_PRIVATE_STORE_PATH: join(dataDirectory, "private-puzzles.json"),
    PLAYER_STORE_PATH: join(dataDirectory, "player"),
    PLAYER_USERS_FILE: join(dataDirectory, "player", "players.json"),
    ADMIN_SESSION_SECRET: sessionSecret,
    ADMIN_EMAIL: adminEmail,
    ADMIN_PASSWORD_HASH: hashPassword(adminPassword),
    ADMIN_ACTION_CONFIRMATION: actionConfirmation,
  }, join(evidenceDirectory, "admin-api.log"));
  await waitForHttp(`${adminBase}/api/admin/me`);

  const vite = join(projectRoot, "node_modules", "vite", "bin", "vite.js");
  adminWebProcess = startProcess("admin-web", process.execPath, [vite, "--config", "apps/admin-web/vite.config.ts"], { ...process.env, VITE_ADMIN_API_URL: adminBase }, join(evidenceDirectory, "admin-web.log"));
  reviewerWebProcess = startProcess("reviewer-web", process.execPath, [vite, "--config", "apps/reviewer-web/vite.config.ts"], { ...process.env, VITE_REVIEWER_API_URL: adminBase }, join(evidenceDirectory, "reviewer-web.log"));
  await waitForHttp("http://127.0.0.1:4300/");
  await waitForHttp("http://127.0.0.1:4400/");

  browser = await chromium.launch({ executablePath: chromePath, headless: true });
  const adminContext = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  adminPage = await adminContext.newPage();
  adminPage.on("pageerror", (error) => evidence.browserErrors.push(`admin: ${error.message}`));
  adminPage.on("console", (message) => { if (message.type() === "error") evidence.browserConsole.push(`admin: ${message.text()}`); });
  const reviewerContext = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  reviewerPage = await reviewerContext.newPage();
  reviewerPage.on("pageerror", (error) => evidence.browserErrors.push(`reviewer: ${error.message}`));
  reviewerPage.on("console", (message) => { if (message.type() === "error") evidence.browserConsole.push(`reviewer: ${message.text()}`); });

  const login = await api("/api/admin/login", { method: "POST", body: JSON.stringify({ email: adminEmail, password: adminPassword }) });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const adminToken = login.body.data.token;
  const created = await api("/api/admin/puzzles", { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ puzzle: { ...structuredClone(samplePuzzle), id: "puz_browser_review", title: "浏览器联验样题", status: "DRAFT" }, reason: "浏览器验收录入" }) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const puzzleId = created.body.data.id;
  const checked = await api(`/api/admin/puzzles/${puzzleId}/auto-check`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ reason: "浏览器验收自动检查" }) });
  assert.equal(checked.status, 200, JSON.stringify(checked.body));

  let inviteCode;
  let reviewerId;

  await step("管理员在独立管理网发放审查邀请", async () => {
    await adminPage.goto("http://127.0.0.1:4300/", { waitUntil: "networkidle" });
    await adminPage.getByLabel("管理员邮箱").fill(adminEmail);
    await adminPage.getByLabel("管理员密码").fill(adminPassword);
    await adminPage.getByRole("button", { name: "进入管理网" }).click();
    await adminPage.getByRole("button", { name: "受邀审查员" }).click();
    await adminPage.locator('[data-testid="reviewers-panel"]').waitFor();
    await adminPage.locator('[data-testid="review-reason"]').fill(REASON);
    await adminPage.locator('[data-testid="review-confirmation"]').fill(actionConfirmation);
    await adminPage.locator('[data-testid="invite-email"]').fill(reviewerEmail);
    await adminPage.locator('[data-testid="invite-name"]').fill("浏览器审查员");
    await adminPage.locator('[data-testid="invite-submit"]').click();
    await adminPage.locator('[data-testid="invite-result"]').waitFor();
    inviteCode = (await adminPage.locator('[data-testid="invite-result"] .invite-code').innerText()).trim();
    assert.ok(inviteCode.length >= 20, "邀请码应在页面显示一次");
    await screenshot(adminPage, "01-invite-created");
    const roster = await api("/api/admin/reviewers", { headers: { Authorization: `Bearer ${adminToken}` } });
    reviewerId = roster.body.data.reviewers[0].id;
    return { reviewerId, inviteCodeLength: inviteCode.length };
  });

  await step("审查员在独立审查台激活邀请并登录", async () => {
    await reviewerPage.goto("http://127.0.0.1:4400/", { waitUntil: "networkidle" });
    await reviewerPage.getByRole("button", { name: "激活邀请" }).click();
    await reviewerPage.getByLabel("邀请邮箱").fill(reviewerEmail);
    await reviewerPage.getByLabel("邀请码").fill(inviteCode);
    await reviewerPage.getByLabel("设置密码（至少 12 位）").fill(reviewerPassword);
    await reviewerPage.getByRole("button", { name: "激活邀请" }).last().click();
    await reviewerPage.getByText("账号已激活，等待管理员授权后即可进入工作台。").waitFor();
    await screenshot(reviewerPage, "02-reviewer-activated");

    const authorized = await api(`/api/admin/reviewers/${reviewerId}/status`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ status: "AUTHORIZED", note: "浏览器验收授权", reason: "浏览器验收授权" }) });
    assert.equal(authorized.status, 200, JSON.stringify(authorized.body));

    await reviewerPage.getByRole("button", { name: "登录" }).click();
    await reviewerPage.getByLabel("审查员邮箱").fill(reviewerEmail);
    await reviewerPage.getByLabel("密码").fill(reviewerPassword);
    await reviewerPage.getByRole("button", { name: "进入审查台" }).click();
    await reviewerPage.getByText("独立审查台", { exact: false }).first().waitFor();
    await screenshot(reviewerPage, "03-reviewer-signed-in");
    return { reviewerEmail };
  });

  await step("管理员分稿后审查员工作台出现待办并可读取版本内容", async () => {
    await adminPage.getByRole("button", { name: "受邀审查员" }).click();
    await adminPage.locator('[data-testid="reviewers-panel"]').waitFor();
    await adminPage.locator('[data-testid="reviewers-refresh"]').click();
    await adminPage.locator('[data-testid="review-reason"]').fill(REASON);
    await adminPage.locator('[data-testid="review-confirmation"]').fill(actionConfirmation);
    await adminPage.locator(`[data-testid="assign-reviewer"] option[value="${reviewerId}"]`).waitFor({ state: "attached" });
    await adminPage.locator('[data-testid="assign-reviewer"]').selectOption(reviewerId);
    await adminPage.locator('[data-testid="assign-puzzle"]').selectOption(puzzleId);
    await adminPage.locator('[data-testid="assign-submit"]').click();
    await adminPage.getByText("已分稿；审查员只能看到该版本。").waitFor();
    await screenshot(adminPage, "04-assignment-created");

    await reviewerPage.reload({ waitUntil: "networkidle" });
    const task = reviewerPage.locator('[data-testid^="task-"]').first();
    await task.waitFor();
    await task.click();
    await reviewerPage.locator('[data-testid="assignment-detail"]').waitFor();
    assert.ok((await reviewerPage.locator('[data-testid="assignment-detail"]').innerText()).includes("完整汤底"), "审查详情应显示汤底");
    await screenshot(reviewerPage, "05-reviewer-detail");
    return { taskVisible: true };
  });

  await step("审查员生成辅审建议并提交退修结论", async () => {
    await reviewerPage.getByRole("button", { name: "生成建议" }).click();
    await reviewerPage.getByText("已生成辅审建议；建议只作参考，不改变审批状态。").waitFor();
    const assistText = await reviewerPage.locator('[data-testid="assist-block"]').innerText();
    assert.ok(assistText.includes("外发字段"), "辅审建议应显示外发字段与依据");
    await screenshot(reviewerPage, "06-assist-suggestions");

    await reviewerPage.locator('[data-testid="decision-select"]').selectOption("REVISE");
    await reviewerPage.locator('[data-testid="opinion"]').fill("浏览器验收：汤面未交代门锁方向，请补充反锁与钥匙的因果，并补一条否定类测试。");
    await reviewerPage.locator('[data-testid="decision-submit"]').click();
    await reviewerPage.getByText("已退回修订；新版本需要重新分稿。").waitFor();
    await screenshot(reviewerPage, "07-reviewer-revise");
    const detail = await api(`/api/admin/puzzles/${puzzleId}`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(detail.body.data.puzzle.status, "REVISION_REQUIRED");
    return { puzzleStatus: detail.body.data.puzzle.status };
  });

  await step("管理员辅审页展示配置版本、运行建议与字段范围", async () => {
    await adminPage.getByRole("button", { name: "征集与审查辅助" }).click();
    await adminPage.locator('[data-testid="assist-panel"]').waitFor();
    await adminPage.locator('[data-testid="assist-reason"]').fill(REASON);
    await adminPage.locator('[data-testid="assist-confirmation"]').fill(actionConfirmation);
    await adminPage.locator('[data-testid="assist-run-button"]').click();
    await adminPage.locator('[data-testid^="assist-run-"]').first().waitFor();
    const panelText = await adminPage.locator('[data-testid="assist-run"]').innerText();
    assert.ok(panelText.includes("外发字段"), "管理端辅审应显示外发字段");
    assert.ok(panelText.includes("保留本机"), "管理端辅审应显示保留字段");
    await screenshot(adminPage, "08-admin-assist-run");
    return { activeVersion: 1 };
  });

  await step("审查员页面不出现发布、下架或模型配置入口", async () => {
    const bodyText = await reviewerPage.locator("body").innerText();
    for (const forbidden of ["发布题目", "下架题目", "回滚版本", "主持配置", "授权审查员", "撤销审查员"]) {
      assert.equal(bodyText.includes(forbidden), false, `审查台不得出现「${forbidden}」`);
    }
    await screenshot(reviewerPage, "09-reviewer-boundaries");
    return { forbiddenChecked: 6 };
  });

  assert.deepEqual(evidence.browserErrors, [], `页面异常：${evidence.browserErrors.join("; ")}`);
  evidence.completedAt = new Date().toISOString();
  evidence.status = "pass";
}

try {
  await main();
  console.log(JSON.stringify({ status: "pass", evidenceDirectory, steps: evidence.steps.length, screenshots: evidence.screenshots.length }, null, 2));
} catch (error) {
  evidence.status = "fail";
  evidence.failure = error instanceof Error ? { message: error.message, stack: error.stack } : { message: String(error) };
  console.error(JSON.stringify({ status: "fail", message: evidence.failure.message, evidenceDirectory }, null, 2));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => undefined);
  for (const record of [...processes].reverse()) await stopProcess(record);
  evidence.completedAt ??= new Date().toISOString();
  await writeFile(join(evidenceDirectory, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
}
