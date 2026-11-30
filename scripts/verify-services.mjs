import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hashPassword } from "../services/player-api/src/password.ts";

const directory = await mkdtemp(join(tmpdir(), "mitang-services-"));
const evidence = { startedAt: new Date().toISOString(), checks: [] };
const children = [];

async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolveListen); });
  const address = server.address();
  await new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  if (!address || typeof address === "string") throw new Error("Could not allocate a test port");
  return address.port;
}

function start(entry, env) {
  const child = spawn(process.execPath, [entry], { cwd: process.cwd(), env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk) => { output += chunk.toString(); });
  return { child, output: () => output };
}

async function waitFor(processInfo, url) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (processInfo.child.exitCode !== null) throw new Error(`Service exited early: ${processInfo.output()}`);
    try {
      const response = await fetch(url);
      if (response) return response;
    } catch { /* wait for startup */ }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }
  throw new Error(`Service did not become ready: ${url}`);
}

function check(name, condition, details) {
  if (!condition) throw new Error(`Service verification failed: ${name}`);
  evidence.checks.push({ name, passed: true, ...(details !== undefined ? { details } : {}) });
}

try {
  const playerPort = await freePort();
  const adminPort = await freePort();
  const player = start("services/player-api/src/server.ts", {
    PLAYER_API_HOST: "127.0.0.1",
    PLAYER_API_PORT: String(playerPort),
    PLAYER_API_ORIGINS: "http://127.0.0.1:5173",
    PLAYER_PUBLIC_URL: `http://127.0.0.1:${playerPort}`,
    PLAYER_DATA_DIR: join(directory, "player"),
    PLAYER_SESSION_SECRET: randomBytes(32).toString("hex"),
  });
  const admin = start("services/admin-api/src/server.ts", {
    ADMIN_API_HOST: "127.0.0.1",
    ADMIN_API_PORT: String(adminPort),
    ADMIN_WEB_ORIGINS: "http://127.0.0.1:4300",
    ADMIN_DATA_DIR: join(directory, "admin"),
    PLAYER_DATA_DIR: join(directory, "player"),
    ADMIN_SESSION_SECRET: randomBytes(32).toString("hex"),
    ADMIN_EMAIL: "admin@example.com",
    ADMIN_PASSWORD_HASH: hashPassword("temporary-test-password"),
    ADMIN_ACTION_CONFIRMATION: randomBytes(24).toString("hex"),
  });
  const playerOrigin = `http://127.0.0.1:${playerPort}`;
  const adminOrigin = `http://127.0.0.1:${adminPort}`;
  await waitFor(player, `${playerOrigin}/api/health`);
  await waitFor(admin, `${adminOrigin}/api/admin/me`);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 300));
  check("player and admin use independent processes and ports", player.child.pid !== admin.child.pid && playerPort !== adminPort, { playerPid: player.child.pid, adminPid: admin.child.pid, playerPort, adminPort });

  const playerHealth = await fetch(`${playerOrigin}/api/health`);
  const adminLogin = await fetch(`${adminOrigin}/api/admin/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "admin@example.com", password: "temporary-test-password" }) });
  const loginBody = await adminLogin.json();
  check("both standalone services respond", playerHealth.ok && adminLogin.ok, { playerHealth: playerHealth.status, adminLogin: adminLogin.status });
  const adminToken = loginBody.data?.token;
  const tokenPayload = typeof adminToken === "string" ? JSON.parse(Buffer.from(adminToken.split(".")[1], "base64url").toString("utf8")) : undefined;
  check("administrator receives only admin-audience session", typeof adminToken === "string" && tokenPayload?.aud === "admin-api" && tokenPayload?.sub === "deployment-admin", { audience: tokenPayload?.aud, subject: tokenPayload?.sub });

  const playerRejectsAdminRoute = await fetch(`${playerOrigin}/api/admin/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  const adminRejectsPlayerRoute = await fetch(`${adminOrigin}/api/me`);
  check("cross-service routes are absent", playerRejectsAdminRoute.status === 404 && adminRejectsPlayerRoute.status === 404, { playerAdminRoute: playerRejectsAdminRoute.status, adminPlayerRoute: adminRejectsPlayerRoute.status });

  const adminMe = await fetch(`${adminOrigin}/api/admin/me`, { headers: { Authorization: `Bearer ${adminToken}` } });
  const playerRejectsAdminToken = await fetch(`${playerOrigin}/api/me`, { headers: { Authorization: `Bearer ${adminToken}` } });
  check("admin token works only on admin service", adminMe.ok && playerRejectsAdminToken.status === 401, { adminMe: adminMe.status, playerMe: playerRejectsAdminToken.status });
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.failure = error instanceof Error ? error.stack ?? error.message : String(error);
} finally {
  for (const child of children) if (child.exitCode === null) child.kill();
  await Promise.all(children.map((child) => child.exitCode === null ? new Promise((resolveExit) => child.once("exit", resolveExit)) : undefined));
  await writeFile(resolve("release/verification/services-process.json"), JSON.stringify(evidence, null, 2));
  await rm(directory, { recursive: true, force: true });
}

if (!evidence.passed) {
  console.error(evidence.failure);
  process.exitCode = 1;
} else console.log(JSON.stringify({ passed: true, checks: evidence.checks.length, evidence: resolve("release/verification/services-process.json") }, null, 2));
