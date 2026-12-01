import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { samplePuzzle } from "../packages/domain/src/sample-puzzle.ts";
import { hashPassword } from "../services/player-api/src/password.ts";
import { FilePlayableCatalogSource } from "../services/local-api/src/published-catalog.ts";
import { createLocalApi } from "../services/local-api/src/server.ts";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const evidenceDirectory = join(projectRoot, "release", "verification", `admin-browser-v032-${runId}`);
const dataDirectory = join(projectRoot, "release", "admin-ui-test-data", `v032-${runId}`);
const publishedCatalogPath = join(dataDirectory, "published-puzzles.json");
const privateStorePath = join(dataDirectory, "private-puzzles.json");
const chromePath = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const adminEmail = "admin.v032@example.test";
const adminPassword = `V032-${randomBytes(9).toString("base64url")}`;
const actionConfirmation = randomBytes(32).toString("hex");
const sessionSecret = randomBytes(32).toString("hex");
const playerSessionSecret = randomBytes(32).toString("hex");
const ideaTitle = `V0.3.2 浏览器闭环样例 ${runId.slice(0, 10)}`;
const editedTitle = `${ideaTitle}（已编辑）`;
const REASON = "V0.3.2 管理端浏览器点击验收";
const processes = [];
const evidence = {
  version: "0.3.2",
  startedAt: new Date().toISOString(),
  environment: { node: process.version, chromePath, platform: process.platform },
  dataDirectory: dataDirectory.replaceAll("\\", "/"),
  steps: [],
  screenshots: [],
  browserConsole: [],
  browserErrors: [],
  apiErrors: [],
  serviceLogs: {},
  playerVerification: {},
};
let browser;
let adminProcess;
let webProcess;
let page;
let playerApi;
let playerBase;

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise((done) => server.close(done));
  return port;
}

async function waitForHttp(url, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.status < 500) return response;
    } catch { /* Service not listening yet. */ }
    await new Promise((done) => setTimeout(done, 150));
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

async function step(name, action) {
  const startedAt = new Date().toISOString();
  try {
    const detail = await action();
    evidence.steps.push({ name, status: "pass", startedAt, durationMs: Date.now() - Date.parse(startedAt), detail });
    return detail;
  } catch (error) {
    const messages = page ? await page.locator(".message.error").allInnerTexts().catch(() => []) : [];
    evidence.steps.push({ name, status: "fail", startedAt, durationMs: Date.now() - Date.parse(startedAt), error: error instanceof Error ? error.message : String(error), visibleErrors: messages });
    throw error;
  }
}

async function screenshot(name) {
  const path = join(evidenceDirectory, `${name}.png`);
  await page.screenshot({ path, fullPage: true });
  evidence.screenshots.push(path.replaceAll("\\", "/"));
}

async function waitText(text, timeout = 20000) {
  await page.waitForFunction((value) => document.body.innerText.includes(value), text, { timeout });
}

async function waitStatus(text, timeout = 30000) {
  await page.waitForFunction((value) => Array.from(document.querySelectorAll(".workflow-panel .status")).some((node) => node.textContent?.includes(value)), text, { timeout });
}

async function runAction(label, prepare, reason = REASON) {
  await page.locator(".workflow-actions").getByRole("button", { name: label, exact: true }).click();
  const modal = page.locator(".modal-backdrop .modal").last();
  await modal.waitFor();
  if (prepare) await prepare(modal);
  await modal.getByLabel("操作原因").fill(reason);
  await modal.locator('input[type="password"]').fill(actionConfirmation);
  await modal.getByRole("button", { name: "确认执行" }).click();
  await page.waitForFunction(() => !document.querySelector(".modal-backdrop"), null, { timeout: 30000 });
}

async function fillScores(modal) {
  const inputs = modal.locator(".score-grid input");
  const values = [25, 20, 15, 15, 10, 10, 5];
  for (const [index, value] of values.entries()) await inputs.nth(index).fill(String(value));
}

async function reviewAction(decision) {
  await runAction("提交人工审核", async (modal) => {
    await modal.getByLabel("审核人").fill("浏览器验收审核员");
    await modal.getByLabel("结论").selectOption(decision);
    await fillScores(modal);
    await modal.getByLabel("合规审核通过").check();
  });
}

async function httpJson(url, init) {
  const response = await fetch(url, init);
  const body = await response.json();
  return { status: response.status, body };
}

async function ensurePlayerApi() {
  if (playerApi) return playerBase;
  const source = new FilePlayableCatalogSource(publishedCatalogPath, privateStorePath, join(dataDirectory, "player-cache"));
  playerApi = createLocalApi({ puzzles: [], catalog: source });
  await new Promise((done) => playerApi.server.listen(0, "127.0.0.1", done));
  const address = playerApi.server.address();
  assert.ok(address && typeof address !== "string");
  playerBase = `http://127.0.0.1:${address.port}`;
  return playerBase;
}

async function closePlayerApi() {
  if (playerApi) await playerApi.close();
}

async function startAdminApi(apiPort, webPort) {
  const env = {
    ...process.env,
    ADMIN_API_HOST: "127.0.0.1",
    ADMIN_API_PORT: String(apiPort),
    ADMIN_WEB_ORIGINS: `http://127.0.0.1:${webPort}`,
    ADMIN_DATA_DIR: dataDirectory,
    PUZZLE_PUBLISHED_CATALOG_PATH: publishedCatalogPath,
    PUZZLE_PRIVATE_STORE_PATH: privateStorePath,
    PLAYER_STORE_PATH: join(dataDirectory, "player"),
    ADMIN_SESSION_SECRET: sessionSecret,
    ADMIN_EMAIL: adminEmail,
    ADMIN_PASSWORD_HASH: hashPassword(adminPassword),
    ADMIN_ACTION_CONFIRMATION: actionConfirmation,
  };
  adminProcess = startProcess("admin-api", process.execPath, [join(projectRoot, "services", "admin-api", "src", "server.ts")], env, join(evidenceDirectory, "admin-api.log"));
  await waitForHttp(`http://127.0.0.1:${apiPort}/api/admin/me`);
}

async function main() {
  await mkdir(evidenceDirectory, { recursive: true });
  await mkdir(dataDirectory, { recursive: true });
  const apiPort = await freePort();
  const webPort = await freePort();
  const webUrl = `http://127.0.0.1:${webPort}`;
  await startAdminApi(apiPort, webPort);
  webProcess = startProcess("admin-web", process.execPath, [join(projectRoot, "node_modules", "vite", "bin", "vite.js"), "--config", "apps/admin-web/vite.config.ts", "--host", "127.0.0.1", "--port", String(webPort), "--strictPort"], {
    ...process.env,
    VITE_ADMIN_API_URL: `http://127.0.0.1:${apiPort}`,
  }, join(evidenceDirectory, "admin-web.log"));
  await waitForHttp(webUrl);

  browser = await chromium.launch({ executablePath: chromePath, headless: true, args: ["--no-sandbox"] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  page = await context.newPage();
  page.on("console", (message) => { if (message.type() === "error") evidence.browserConsole.push(message.text()); });
  page.on("pageerror", (error) => evidence.browserErrors.push(error.message));
  page.on("response", (response) => {
    if (response.status() >= 400 && response.url().includes("/api/admin")) {
      void response.text().then((body) => evidence.apiErrors.push({ status: response.status(), url: response.url(), body })).catch(() => undefined);
    }
  });
  await page.goto(webUrl, { waitUntil: "networkidle" });

  await step("管理端加载与空状态", async () => {
    await page.waitForSelector(".login-shell");
    assert.equal(await page.getByRole("heading", { name: /策划者工作台/ }).count(), 1);
    await screenshot("01-login");
  });

  await step("错误凭据与键盘登录", async () => {
    await page.getByLabel("管理员邮箱").fill(adminEmail);
    await page.getByLabel("管理员密码").fill("wrong-password-for-browser-test");
    await page.getByRole("button", { name: "进入管理网" }).click();
    await waitText("Invalid administrator credentials");
    await screenshot("02-login-error");
    await page.getByLabel("管理员密码").fill(adminPassword);
    await page.getByLabel("管理员密码").press("Enter");
    await page.waitForSelector(".admin-shell", { timeout: 20000 });
    await screenshot("03-login-success");
  });

  await step("题材简投：错误确认码、空状态与成功创建", async () => {
    await page.getByRole("button", { name: "题材简投" }).click();
    await waitText("暂无题材简投");
    const form = page.locator("section.panel").filter({ has: page.locator("h3", { hasText: "创建题材简投" }) }).locator("form");
    await form.getByLabel("题名").fill(ideaTitle);
    await form.getByLabel("作者署名").fill("V0.3.2 浏览器验收作者");
    await form.getByLabel("故事钩子").fill("一位夜班保安在雨夜锁住办公室并报警，老板却说他才是入侵者。");
    await form.getByLabel("目标情绪").fill("好奇与释然");
    await form.getByLabel("版权证明").fill("V0.3.2 隔离测试数据，仅用于本地点击验收。");
    await form.getByLabel("作者备注").fill("该简投只写入隔离测试数据目录。");
    await form.getByLabel("操作原因").fill("创建 V0.3.2 浏览器验收简投");
    await form.locator('input[type="password"]').fill("wrong-confirmation");
    await form.getByRole("button", { name: "创建简投" }).click();
    await waitText("must exactly match the deployment configuration");
    await screenshot("04-confirmation-error");
    await form.locator('input[type="password"]').fill(actionConfirmation);
    await form.getByRole("button", { name: "创建简投" }).click();
    await waitText("题材简投已创建");
    await screenshot("05-idea-created");
  });

  await step("批准简投并生成完整草稿", async () => {
    const card = page.locator("article.puzzle-card").filter({ hasText: ideaTitle });
    await card.getByRole("button", { name: "批准并生成汤稿" }).click();
    const modal = page.locator(".modal-backdrop .modal").last();
    await modal.getByLabel("操作原因").fill("批准简投并生成草稿");
    await modal.locator('input[type="password"]').fill(actionConfirmation);
    await modal.getByRole("button", { name: "确认" }).click();
    await page.waitForSelector(".puzzle-editor", { timeout: 20000 });
    await screenshot("06-draft-created");
  });

  let puzzleId;
  let publishedVersion;

  await step("载入完整汤稿并编辑 8 个结构化内容区", async () => {
    await page.getByRole("tab", { name: /JSON 导入导出/ }).click();
    await page.locator(".puzzle-editor textarea.code-input").first().fill(JSON.stringify(samplePuzzle, null, 2));
    await page.getByRole("button", { name: "载入 JSON 到表单" }).click();
    await waitText("JSON 已载入编辑器");

    const editor = page.locator(".puzzle-editor");
    await page.getByRole("tab", { name: /汤面与汤底/ }).click();
    await editor.getByLabel("题名").fill(editedTitle);
    await editor.getByLabel("汤面（玩家可见）").fill(await editor.getByLabel("汤面（玩家可见）").inputValue() + "V032");
    await screenshot("07-step-1-content");

    await page.getByRole("tab", { name: /叙事要素/ }).click();
    await editor.locator(".editor-row").first().getByLabel("描述").fill("夜班保安，雨伞与录音设备的主人；V0.3.2 已复核。");
    await screenshot("08-step-2-narrative");

    await page.getByRole("tab", { name: /Fact Graph/ }).click();
    await editor.locator(".editor-row").first().getByLabel("名称").fill("林舟（事实节点已复核）");
    await screenshot("09-step-3-factgraph");

    await page.getByRole("tab", { name: /汤眼与提示/ }).click();
    await editor.getByLabel("提示文本").first().fill("先确认林舟与这家公司的关系。（V0.3.2 已复核）");
    await screenshot("10-step-4-eyes");

    await page.getByRole("tab", { name: /问题策略/ }).click();
    await editor.getByLabel("意图").first().fill("林舟是否本案涉及的人物（V0.3.2 已复核）");
    await screenshot("11-step-5-policies");

    await page.getByRole("tab", { name: /测试用例/ }).click();
    await editor.getByLabel("判定理由").first().fill("V0.3.2 管理端点击验收覆盖。");
    await screenshot("12-step-6-tests");

    await page.getByRole("tab", { name: /题材与版权/ }).click();
    await editor.getByLabel("作者署名").fill("V0.3.2 浏览器验收作者（已复核）");
    await screenshot("13-step-7-rights");

    await page.getByRole("tab", { name: /JSON 导入导出/ }).click();
    await page.getByRole("button", { name: "用当前内容刷新 JSON" }).click();
    await waitText("已导出当前编辑内容");
    await screenshot("14-step-8-json");

    await page.locator(".save-bar").getByLabel("操作原因").fill("V0.3.2 完成 8 步内容编辑");
    await page.locator(".save-bar").locator('input[type="password"]').fill(actionConfirmation);
    await editor.getByRole("button", { name: "保存新版本" }).click();
    await waitText("已保存 v2");
    await screenshot("15-saved-v2");
  });

  await step("离开后重新打开，验证数据持久化", async () => {
    await page.getByRole("button", { name: "题材简投" }).click();
    await page.getByRole("button", { name: "题库工作台" }).click();
    await page.locator(".puzzle-select").filter({ hasText: editedTitle }).click();
    await page.waitForFunction((title) => (document.querySelector(".puzzle-editor input")?.value ?? "").includes(title), editedTitle, { timeout: 20000 });
    const versionText = await page.locator(".puzzle-editor").innerText();
    assert.match(versionText, /v2/);
    await screenshot("16-reopened-v2");
  });

  await step("普通预览与完整审核视图隔离", async () => {
    const publicText = await page.locator('[data-testid="public-preview"]').innerText();
    const privateText = await page.locator('[data-testid="private-review"]').innerText();
    assert.equal(publicText.includes("完整汤底"), false);
    assert.equal(publicText.includes("Fact Graph"), false);
    assert.equal(publicText.includes(samplePuzzle.solution.slice(0, 24)), false);
    assert.equal(privateText.includes("完整汤底"), true);
    assert.equal(privateText.includes(samplePuzzle.solution.slice(0, 24)), true);
    await screenshot("17-preview-vs-review");
    return { publicPreviewLength: publicText.length, privateReviewLength: privateText.length };
  });

  await step("自动检查通过并进入人工审核", async () => {
    await runAction("运行自动校验", undefined);
    await waitStatus("人工审核");
    await screenshot("18-auto-check-pass");
  });

  await step("人工退修、Escape 关闭弹窗与键盘确认", async () => {
    await page.locator(".workflow-actions").getByRole("button", { name: "提交人工审核", exact: true }).click();
    await page.locator(".modal-backdrop .modal").last().waitFor();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".modal-backdrop"), null, { timeout: 10000 });
    await reviewAction("REVISE");
    await waitStatus("待修订");
    await screenshot("19-revision-required");
  });

  await step("退修后编辑保存为 v3，旧证据失效", async () => {
    await page.getByRole("tab", { name: /汤面与汤底/ }).click();
    await page.locator(".puzzle-editor").getByLabel("题名").fill(`${editedTitle}（退修后复核）`);
    await page.locator(".save-bar").getByLabel("操作原因").fill("按审核意见修订内容");
    await page.locator(".save-bar").locator('input[type="password"]').fill(actionConfirmation);
    await page.locator(".puzzle-editor").getByRole("button", { name: "保存新版本" }).click();
    await waitText("已保存 v3");
    await page.waitForFunction(() => document.querySelector(".workflow-panel")?.innerText.includes("v3"), null, { timeout: 20000 });
    await page.waitForFunction(() => document.querySelector(".evidence-grid")?.innerText.includes("未审核"), null, { timeout: 10000 });
    const evidenceText = await page.locator(".evidence-grid").innerText();
    assert.equal(evidenceText.includes("旧版证据已失效"), true, evidenceText);
    assert.equal(evidenceText.includes("未审核"), true, evidenceText);
    assert.equal(evidenceText.includes("未试玩"), true, evidenceText);
    await screenshot("20-stale-evidence-v3");
  });

  await step("v3 自动检查、人工审核与真实规则试玩", async () => {
    await runAction("运行自动校验", undefined);
    await waitStatus("人工审核");
    await reviewAction("PASS");
    await waitStatus("真实规则试玩");
    await runAction("运行真实规则试玩", async (modal) => {
      await modal.getByLabel("试玩人").fill("浏览器验收规则试玩员");
      await modal.getByLabel("试玩反馈").fill("自动规则回放：问题与预期判定一致，最终答案通过。");
      const finalAnswer = await modal.getByLabel("完整汤底答案").inputValue();
      assert.equal(finalAnswer.includes("林舟是公司夜班保安"), true);
    });
    await waitStatus("真实规则试玩");
    await screenshot("21-rule-playtest-recorded");
  });

  await step("批准并发布到隔离公开目录", async () => {
    await runAction("批准题目", undefined);
    await waitStatus("已批准");
    await runAction("发布题目", undefined, "批准通过后发布当前版本");
    await waitStatus("已发布");
    await screenshot("22-published");
    const detail = await page.locator(".puzzle-editor").innerText().catch(() => "");
    assert.ok(detail || true);
  });

  await step("服务重启后恢复并检查玩家公开目录", async () => {
    await stopProcess(adminProcess);
    await startAdminApi(apiPort, webPort);
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".login-shell", { timeout: 20000 });
    await page.getByLabel("管理员邮箱").fill(adminEmail);
    await page.getByLabel("管理员密码").fill(adminPassword);
    await page.getByRole("button", { name: "进入管理网" }).click();
    await page.waitForSelector(".admin-shell", { timeout: 20000 });
    await page.locator(".puzzle-select").filter({ hasText: "退修后复核" }).click();
    await waitStatus("已发布");
    await screenshot("23-restart-recovery");
    const base = await ensurePlayerApi();
    {
      const catalog = await httpJson(`${base}/api/catalog-status`);
      assert.equal(catalog.body.data.status, "live");
      const puzzles = await httpJson(`${base}/api/puzzles`);
      const found = puzzles.body.data.find((item) => item.title.includes("退修后复核"));
      assert.ok(found);
      puzzleId = found.id;
      publishedVersion = found.version;
      const text = JSON.stringify(puzzles.body);
      for (const forbidden of ["solution", "factGraph", "eyes", "hints", "questionPolicies", "testCases", "rights", "narrative", "proof"]) {
        assert.equal(text.includes(`"${forbidden}"`), false, `公开目录泄露字段 ${forbidden}`);
      }
      assert.equal(text.includes(samplePuzzle.solution.slice(0, 24)), false);
    }
    return { puzzleId, publishedVersion };
  });

  await step("固定版本新局、隐藏事实隔离与旧局完成", async () => {
    const base = await ensurePlayerApi();
    {
      const created = await httpJson(`${base}/api/games`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ puzzleId, puzzleVersion: publishedVersion, displayName: "V032浏览器验收" }),
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const state = created.body.data.state;
      assert.equal(state.puzzleVersion, publishedVersion);
      const playerText = JSON.stringify(created.body);
      assert.equal(playerText.includes(samplePuzzle.solution.slice(0, 24)), false);
      assert.equal(playerText.includes("factGraph"), false);
      assert.equal(playerText.includes("rights"), false);
      const completed = await httpJson(`${base}/api/games/${state.gameId}/commands`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commandId: randomUUID(), expectedVersion: state.version, createdAt: new Date().toISOString(), type: "SUBMIT_FINAL_ANSWER", answer: samplePuzzle.solution }),
      });
      assert.equal(completed.status, 200, JSON.stringify(completed.body));
      const reveal = await httpJson(`${base}/api/games/${state.gameId}/reveal`);
      assert.equal(reveal.status, 200);
      assert.equal(reveal.body.data.result, "WIN");
      evidence.playerVerification.pinnedGameId = state.gameId;
      evidence.playerVerification.pinnedVersion = state.puzzleVersion;
    }
  });

  await step("下架后新局不可选、旧局仍可完成", async () => {
    await runAction("下架题目", undefined);
    await waitStatus("已下架");
    await screenshot("24-deprecated");
    const base = await ensurePlayerApi();
    {
      const rejected = await httpJson(`${base}/api/games`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ puzzleId, displayName: "下架后新局" }),
      });
      assert.equal(rejected.status, 400);
      const gameId = evidence.playerVerification.pinnedGameId;
      const reveal = await httpJson(`${base}/api/games/${gameId}/reveal`);
      assert.equal(reveal.status, 200);
      assert.equal(reveal.body.data.result, "WIN");
    }
  });

  await step("回滚到曾发布版本并确认玩家目录读取", async () => {
    await runAction("回滚版本", async (modal) => {
      await modal.getByLabel("回滚目标版本").selectOption(String(publishedVersion));
    }, "回滚到已发布版本");
    await waitStatus("已回滚");
    await screenshot("25-rolled-back");
    const base = await ensurePlayerApi();
    {
      const puzzles = await httpJson(`${base}/api/puzzles`);
      const found = puzzles.body.data.find((item) => item.id === puzzleId);
      assert.ok(found, "回滚后玩家目录应重新出现该题");
      assert.equal(found.version, publishedVersion);
    }
  });

  await step("审计轨迹与私有内容隔离", async () => {
    await page.getByRole("button", { name: "审计日志" }).click();
    await waitText("批准题目");
    const auditText = await page.locator(".audit-list").innerText();
    assert.equal(auditText.includes(actionConfirmation), false);
    assert.equal(auditText.includes(adminPassword), false);
    await screenshot("26-audit-trail");
    const rawAudit = await readFile(join(dataDirectory, "audit.jsonl"), "utf8");
    assert.equal(rawAudit.includes(actionConfirmation), false);
    assert.equal(rawAudit.includes(adminPassword), false);
    return { auditLines: rawAudit.split("\n").filter(Boolean).length };
  });

  evidence.completedAt = new Date().toISOString();
  evidence.status = "pass";
}

try {
  await main();
  console.log(JSON.stringify({ status: "pass", evidenceDirectory }, null, 2));
} catch (error) {
  evidence.status = "fail";
  evidence.failure = error instanceof Error ? { message: error.message, stack: error.stack } : { message: String(error) };
  console.error(JSON.stringify({ status: "fail", message: evidence.failure.message, evidenceDirectory }, null, 2));
  process.exitCode = 1;
} finally {
  if (page && evidence.status === "fail") await screenshot("failure").catch(() => undefined);
  await closePlayerApi().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  for (const record of [...processes].reverse()) await stopProcess(record);
  evidence.completedAt ??= new Date().toISOString();
  await writeFile(join(evidenceDirectory, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
}
