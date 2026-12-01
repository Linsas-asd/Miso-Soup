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
import { MemoryCommandRepository, MemoryGameRepository } from "../packages/domain/src/index.ts";
import { FileHostConfigSource } from "../services/local-api/src/host-router.ts";
import { createLocalApi } from "../services/local-api/src/server.ts";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const evidenceDirectory = join(projectRoot, "release", "verification", `admin-browser-v040-${runId}`);
const dataDirectory = join(projectRoot, "release", "admin-ui-test-data", `v040-${runId}`);
const hostConfigPath = join(dataDirectory, "host-config.json");
const hostSecretsPath = join(dataDirectory, "host-secrets.json");
const accountsPath = join(dataDirectory, "admin-accounts.json");
const chromePath = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const adminEmail = "owner.v040@example.test";
const adminPassword = `V040-owner-${randomBytes(9).toString("base64url")}`;
const rotatedPassword = `V040-rotated-${randomBytes(9).toString("base64url")}`;
const bootstrapEmail = "second.v040@example.test";
const setupToken = randomBytes(32).toString("hex");
const actionConfirmation = randomBytes(32).toString("hex");
const sessionSecret = randomBytes(32).toString("hex");
const vendorApiKey = `sk-v040-${randomBytes(12).toString("hex")}`;
const REASON = "V0.4 管理端浏览器点击验收";
const processes = [];
const vendorRequests = [];
const evidence = {
  version: "0.4.0",
  startedAt: new Date().toISOString(),
  environment: { node: process.version, chromePath, platform: process.platform },
  dataDirectory: dataDirectory.replaceAll("\\", "/"),
  steps: [],
  screenshots: [],
  browserConsole: [],
  browserErrors: [],
  apiErrors: [],
  serviceLogs: {},
  hostRouting: {},
};
let browser;
let adminProcess;
let webProcess;
let page;
let vendorServer;
let vendorBase;
let localApi;
let localBase;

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
    } catch { /* 服务尚未监听。 */ }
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

async function httpJson(url, init) {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => undefined);
  return { status: response.status, body };
}

async function startVendor() {
  vendorServer = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const entry = { method: request.method, url: request.url, authorization: request.headers.authorization, body: raw };
      vendorRequests.push(entry);
      response.setHeader("Content-Type", "application/json");
      if (request.url === "/v1/models") {
        response.end(JSON.stringify({ data: [{ id: "gpt-mock-1" }] }));
        return;
      }
      if (request.url === "/v1/chat/completions") {
        response.end(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                intent: "林舟是本案涉及的人物",
                policyId: "q_lin_is_person",
                evidenceFactIds: ["f_lin"],
                confidence: 0.95,
              }),
            },
          }],
        }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise((done) => vendorServer.listen(0, "127.0.0.1", done));
  vendorBase = `http://127.0.0.1:${vendorServer.address().port}/v1`;
  evidence.vendor = vendorBase;
  return vendorBase;
}

async function startLocalApiWithHostConfig() {
  if (localApi) return localBase;
  localApi = createLocalApi({
    puzzles: [samplePuzzle],
    games: new MemoryGameRepository(),
    commands: new MemoryCommandRepository(),
    hostConfigSource: new FileHostConfigSource(hostConfigPath, hostSecretsPath),
  });
  await new Promise((done) => localApi.server.listen(0, "127.0.0.1", done));
  localBase = `http://127.0.0.1:${localApi.server.address().port}`;
  return localBase;
}

async function startAdminApi(apiPort, webPort) {
  const env = {
    ...process.env,
    ADMIN_API_HOST: "127.0.0.1",
    ADMIN_API_PORT: String(apiPort),
    ADMIN_WEB_ORIGINS: `http://127.0.0.1:${webPort}`,
    ADMIN_DATA_DIR: dataDirectory,
    PUZZLE_PUBLISHED_CATALOG_PATH: join(dataDirectory, "published-puzzles.json"),
    PUZZLE_PRIVATE_STORE_PATH: join(dataDirectory, "private-puzzles.json"),
    PLAYER_STORE_PATH: join(dataDirectory, "player"),
    ADMIN_SESSION_SECRET: sessionSecret,
    ADMIN_ACTION_CONFIRMATION: actionConfirmation,
    ADMIN_SETUP_TOKEN: setupToken,
  };
  delete env.ADMIN_EMAIL;
  delete env.ADMIN_PASSWORD_HASH;
  adminProcess = startProcess("admin-api", process.execPath, [join(projectRoot, "services", "admin-api", "src", "server.ts")], env, join(evidenceDirectory, "admin-api.log"));
  await waitForHttp(`http://127.0.0.1:${apiPort}/api/admin/me`);
}

async function login(password) {
  await page.getByLabel("管理员邮箱").fill(adminEmail);
  await page.getByLabel("管理员密码").fill(password);
  await page.getByRole("button", { name: "进入管理网" }).click();
}

async function openTab(label) {
  await page.getByRole("button", { name: label, exact: true }).click();
}

async function main() {
  await mkdir(evidenceDirectory, { recursive: true });
  await mkdir(dataDirectory, { recursive: true });
  await startVendor();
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

  await step("未开通时登录被拒绝，且不暴露注册入口", async () => {
    await page.waitForSelector(".login-shell");
    await login(adminPassword);
    await waitText("Invalid administrator credentials");
    assert.equal(await page.getByRole("button", { name: /注册/ }).count(), 0);
    assert.equal(await page.getByRole("link", { name: /注册|忘记密码/ }).count(), 0);
    const loginText = await page.locator(".login-shell").innerText();
    assert.equal(loginText.includes("无公开注册或提权入口"), true, loginText);
    await screenshot("01-login-without-account");
  });

  await step("一次性开通令牌：错误令牌被拒绝", async () => {
    await page.getByRole("button", { name: "首次部署？开通首个管理员" }).click();
    const form = page.locator("form.bootstrap-form");
    await form.waitFor();
    await form.getByLabel("管理员邮箱").fill(adminEmail);
    await form.getByLabel("显示名称").fill("V0.4 所有者");
    await form.getByLabel("管理员密码（至少 12 位）").fill(adminPassword);
    await form.getByLabel("一次性开通令牌").fill(randomBytes(32).toString("hex"));
    await form.getByRole("button", { name: "开通并登录" }).click();
    await waitText("setup token");
    await screenshot("02-bootstrap-wrong-token");
  });

  await step("正确令牌开通首个管理员并进入工作台", async () => {
    const form = page.locator("form.bootstrap-form");
    await form.getByLabel("一次性开通令牌").fill(setupToken);
    await form.getByRole("button", { name: "开通并登录" }).click();
    await page.waitForSelector(".admin-shell", { timeout: 20000 });
    await openTab("账号与会话");
    await waitText("角色 所有者");
    const header = await page.locator("section.section-heading", { hasText: "账号与会话" }).innerText();
    assert.match(header, /会话纪元 0/);
    const table = await page.locator("table").innerText();
    assert.equal(table.includes(adminEmail), true, table);
    assert.equal(table.includes("所有者"), true, table);
    await screenshot("03-bootstrap-success");
    const stored = JSON.parse(await readFile(accountsPath, "utf8"));
    assert.equal(stored.accounts.length, 1);
    assert.equal(stored.accounts[0].role, "owner");
    assert.equal(JSON.stringify(stored).includes(adminPassword), false);
  });

  await step("重复开通被拒绝", async () => {
    const raw = await httpJson(`http://127.0.0.1:${apiPort}/api/admin/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Setup-Token": setupToken },
      body: JSON.stringify({ email: bootstrapEmail, password: adminPassword }),
    });
    assert.equal(raw.status, 409, JSON.stringify(raw.body));
    assert.equal(raw.body.error.code, "ALREADY_BOOTSTRAPPED");
  });

  await step("主持配置默认版本与本地规则就绪", async () => {
    await openTab("主持配置");
    await page.locator('[data-testid="host-active"]').waitFor();
    await waitText("本地规则");
    const active = await page.locator('[data-testid="host-active"]').innerText();
    assert.match(active, /v1/);
    assert.match(active, /local-policy/);
    const version1 = await page.locator('[data-testid="host-version-1"]').innerText();
    assert.match(version1, /可用/);
    await fillHostConfirmation();
    await page.locator('[data-testid="host-active"]').getByRole("button", { name: "测试连接" }).click();
    await waitText("LOCAL_READY");
    await screenshot("04-host-default");
  });

  await step("新增远程配置版本：错误确认码被拒绝", async () => {
    const form = page.locator("section.panel").filter({ has: page.locator("h3", { hasText: "新增配置版本" }) }).locator("form");
    await form.getByLabel("配置名称").fill("V0.4 远程候选");
    await form.getByLabel("供应商").selectOption("openai-compatible");
    await form.getByLabel("模型").fill("gpt-mock-1");
    await form.getByLabel("服务地址（远程主持必填）").fill(vendorBase);
    await form.getByLabel("服务端密钥（可选，保存后仅显示掩码）").fill(vendorApiKey);
    await form.getByLabel("备注").fill("指向本地模拟供应商，仅用于回归。");
    await form.getByLabel("操作原因").fill("新增 V0.4 远程主持配置");
    await form.getByLabel("操作确认码").fill("wrong-confirmation-code");
    await form.getByRole("button", { name: "保存配置版本" }).click();
    await waitText("must exactly match the deployment configuration");
    await screenshot("05-host-create-wrong-confirmation");
  });

  await step("保存远程版本并确认密钥只显示掩码", async () => {
    const form = page.locator("section.panel").filter({ has: page.locator("h3", { hasText: "新增配置版本" }) }).locator("form");
    await form.getByLabel("操作确认码").fill(actionConfirmation);
    await form.getByRole("button", { name: "保存配置版本" }).click();
    await waitText("已保存新的主持配置版本");
    const version2 = await page.locator('[data-testid="host-version-2"]').innerText();
    assert.match(version2, /openai-compatible/);
    assert.match(version2, /已存密钥/);
    const bodyText = await page.locator("body").innerText();
    assert.equal(bodyText.includes(vendorApiKey), false, "页面不得出现完整密钥");
    const config = await httpJson(`http://127.0.0.1:${apiPort}/api/admin/host-config`, { headers: { Authorization: `Bearer ${await currentToken()}` } });
    const serialized = JSON.stringify(config.body);
    assert.equal(serialized.includes(vendorApiKey), false, "接口不得回传完整密钥");
    assert.equal(config.body.data.document.versions[1].hasSecret, true);
    const secrets = JSON.parse(await readFile(hostSecretsPath, "utf8"));
    assert.equal(secrets.entries[0].apiKey, vendorApiKey);
    await screenshot("06-host-version-created");
  });

  await step("远程配置连接测试成功", async () => {
    await fillHostConfirmation();
    await page.locator('[data-testid="host-version-2"]').getByRole("button", { name: "测试", exact: true }).click();
    await waitText("REMOTE_OK");
    const result = await page.locator(".host-test").innerText();
    assert.equal(result.includes("gpt-mock-1"), true, result);
    await screenshot("07-host-test-ok");
  });

  await step("启用远程版本并固定到新局", async () => {
    await fillHostConfirmation();
    await page.locator('[data-testid="host-version-2"]').getByRole("button", { name: "启用", exact: true }).click();
    await waitText("主持配置已切换到 v2");
    await page.waitForFunction(() => document.querySelector('[data-testid="host-active"]')?.textContent?.includes("v2"), null, { timeout: 20000 });
    const active = await page.locator('[data-testid="host-active"]').innerText();
    assert.match(active, /openai-compatible/);
    assert.match(active, /gpt-mock-1/);
    assert.match(active, /已保存/);
    await screenshot("08-host-activated");
    const document = JSON.parse(await readFile(hostConfigPath, "utf8"));
    assert.equal(document.activeVersion, 2);
    assert.equal(document.previousActiveVersion, 1);
  });

  await step("新局走模型辅助路径：供应商只收到策略与事实标识", async () => {
    const base = await startLocalApiWithHostConfig();
    const created = await httpJson(`${base}/api/games`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ puzzleId: samplePuzzle.id, displayName: "V0.4 主持路由验收" }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const state = created.body.data.state;
    assert.equal(state.hostConfigVersion, 2);
    const answered = await httpJson(`${base}/api/games/${state.gameId}/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "SUBMIT_QUESTION", question: "林舟是本案涉及的人物吗", commandId: randomUUID(), expectedVersion: state.version, createdAt: new Date().toISOString() }),
    });
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    const answer = answered.body.data.state.answers.at(-1);
    assert.equal(answer.outcome, "YES");
    assert.equal(answer.execution.path, "assisted");
    assert.equal(answer.execution.provider, "openai-compatible");
    assert.equal(answer.execution.model, "gpt-mock-1");
    assert.equal(answer.execution.configVersion, 2);

    const chat = vendorRequests.filter((entry) => entry.url === "/v1/chat/completions");
    assert.equal(chat.length >= 1, true);
    const sent = JSON.parse(chat.at(-1).body);
    const payload = JSON.parse(sent.messages.at(-1).content);
    assert.deepEqual(Object.keys(payload.facts[0]).sort(), ["id", "type"]);
    assert.equal(JSON.stringify(sent).includes(samplePuzzle.solution.slice(0, 24)), false, "请求不得包含完整汤底");
    // 策略意图与示例本身含有物件词汇，这是裁决所必需的；隐私边界在于事实只发 id/type、不发汤眼与汤底。
    for (const forbidden of ["solution", "eyes", "clueText", "answerAnchors", "testCases"]) {
      assert.equal(JSON.stringify(payload).includes(forbidden), false, `请求不得包含 ${forbidden}`);
    }
    assert.equal(chat.at(-1).authorization, `Bearer ${vendorApiKey}`);
    evidence.hostRouting = {
      gameId: state.gameId,
      pinnedVersion: state.hostConfigVersion,
      execution: answer.execution,
      vendorFactsKeys: Object.keys(payload.facts[0]).sort(),
      vendorPolicyCount: payload.policies.length,
      solutionLeaked: false,
    };
  });

  await step("回滚到上一版本并持久化", async () => {
    await fillHostConfirmation();
    await page.locator('[data-testid="host-active"]').getByRole("button", { name: "回滚到上一版本" }).click();
    await waitText("主持配置已切换到 v1");
    await page.waitForFunction(() => document.querySelector('[data-testid="host-active"]')?.textContent?.includes("local-policy"), null, { timeout: 20000 });
    await page.reload({ waitUntil: "networkidle" });
    await openTab("主持配置");
    await page.waitForFunction(() => document.querySelector('[data-testid="host-active"]')?.textContent?.includes("local-policy"), null, { timeout: 20000 });
    const document = JSON.parse(await readFile(hostConfigPath, "utf8"));
    assert.equal(document.activeVersion, 1);
    await screenshot("09-host-rolled-back");
  });

  await step("撤销全部管理会话后旧令牌失效", async () => {
    const tokenBefore = await currentToken();
    await openTab("账号与会话");
    const header = await page.locator("section.section-heading", { hasText: "账号与会话" }).innerText();
    assert.match(header, /会话纪元 0/);
    await page.locator("section.panel").filter({ has: page.locator("h3", { hasText: "当前会话" }) }).getByLabel("操作确认码").fill(actionConfirmation);
    await page.getByRole("button", { name: "撤销全部会话" }).click();
    await page.waitForSelector(".login-shell", { timeout: 20000 });
    const reused = await httpJson(`http://127.0.0.1:${apiPort}/api/admin/overview`, { headers: { Authorization: `Bearer ${tokenBefore}` } });
    assert.equal(reused.status, 401, JSON.stringify(reused.body));
    assert.equal(reused.body.error.code, "SESSION_REVOKED");
    await screenshot("10-sessions-revoked");
  });
  await step("重新登录后会话纪元递增", async () => {
    await login(adminPassword);
    await page.waitForSelector(".admin-shell", { timeout: 20000 });
    await openTab("账号与会话");
    const header = await page.locator("section.section-heading", { hasText: "账号与会话" }).innerText();
    assert.match(header, /会话纪元 1/);
    await screenshot("11-relogin-epoch-1");
  });

  await step("修改密码：错误当前密码被拒绝", async () => {
    await page.locator("section.panel").filter({ has: page.locator("h3", { hasText: "当前会话" }) }).getByLabel("操作确认码").fill(actionConfirmation);
    const panel = page.locator("section.panel").filter({ has: page.locator("h3", { hasText: "修改密码" }) });
    await panel.getByLabel("当前密码").fill("wrong-current-password");
    await panel.getByLabel("新密码（至少 12 位）").fill(rotatedPassword);
    await panel.getByRole("button", { name: "更新密码并撤销其他会话" }).click();
    await waitText("Current password is incorrect");
    await screenshot("12-password-wrong-current");
  });

  await step("修改密码后旧密码失效、新密码可登录", async () => {
    const tokenBefore = await currentToken();
    const panel = page.locator("section.panel").filter({ has: page.locator("h3", { hasText: "修改密码" }) });
    await panel.getByLabel("当前密码").fill(adminPassword);
    await panel.getByLabel("新密码（至少 12 位）").fill(rotatedPassword);
    await panel.getByRole("button", { name: "更新密码并撤销其他会话" }).click();
    await waitText("密码已更新");
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".admin-shell", { timeout: 20000 });
    await openTab("账号与会话");
    const header = await page.locator("section.section-heading", { hasText: "账号与会话" }).innerText();
    assert.match(header, /会话纪元 2/);
    const oldToken = await httpJson(`http://127.0.0.1:${apiPort}/api/admin/overview`, { headers: { Authorization: `Bearer ${tokenBefore}` } });
    assert.equal(oldToken.status, 401, JSON.stringify(oldToken.body));

    await page.getByRole("button", { name: "退出会话" }).click();
    await page.waitForSelector(".login-shell", { timeout: 20000 });
    await login(adminPassword);
    await waitText("Invalid administrator credentials");
    await login(rotatedPassword);
    await page.waitForSelector(".admin-shell", { timeout: 20000 });
    await screenshot("13-password-rotated");
  });

  await step("审计轨迹覆盖 V0.4 动作且不含密钥", async () => {
    await openTab("审计日志");
    await waitText("首个管理员开通");
    const auditText = await page.locator(".audit-list").innerText();
    for (const label of ["新增主持配置", "测试主持连接", "启用主持配置", "回滚主持配置", "撤销管理员会话", "修改管理员密码"]) {
      assert.equal(auditText.includes(label), true, `审计缺少 ${label}`);
    }
    assert.equal(auditText.includes(vendorApiKey), false, "审计不得包含密钥");
    assert.equal(auditText.includes(rotatedPassword), false);
    assert.equal(auditText.includes(actionConfirmation), false);
    assert.equal(auditText.includes(setupToken), false);
    const rawAudit = await readFile(join(dataDirectory, "audit.jsonl"), "utf8");
    for (const secret of [vendorApiKey, rotatedPassword, adminPassword, actionConfirmation, setupToken]) {
      assert.equal(rawAudit.includes(secret), false, "审计文件不得包含敏感值");
    }
    await screenshot("14-audit-v04");
    return { auditLines: rawAudit.split("\n").filter(Boolean).length };
  });

  evidence.completedAt = new Date().toISOString();
  evidence.status = "pass";
}

async function currentToken() {
  const token = await page.evaluate(() => window.sessionStorage.getItem("turtle-admin-session-token"));
  assert.ok(token, "未找到管理令牌");
  return token;
}

async function fillHostConfirmation(value = actionConfirmation) {
  const panel = page.locator('[data-testid="host-active"]');
  await panel.getByLabel("操作确认码").fill(value);
}

try {
  await main();
  console.log(JSON.stringify({ status: "pass", evidenceDirectory, steps: evidence.steps.length }, null, 2));
} catch (error) {
  evidence.status = "fail";
  evidence.failure = error instanceof Error ? { message: error.message, stack: error.stack } : { message: String(error) };
  console.error(JSON.stringify({ status: "fail", message: evidence.failure.message, evidenceDirectory }, null, 2));
  process.exitCode = 1;
} finally {
  if (page && evidence.status === "fail") await screenshot("failure").catch(() => undefined);
  if (localApi) await localApi.close().catch(() => undefined);
  if (vendorServer) await new Promise((done) => vendorServer.close(done)).catch(() => undefined);
  await browser?.close().catch(() => undefined);
  for (const record of [...processes].reverse()) await stopProcess(record);
  evidence.completedAt ??= new Date().toISOString();
  await writeFile(join(evidenceDirectory, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
}
