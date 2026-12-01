import assert from "node:assert/strict";
import test from "node:test";
import { MemoryAdminRepository } from "../src/repository.ts";
import { MemoryAdminAccountStore } from "../src/admin-store.ts";
import { MemoryHostConfigStore } from "../src/host-config-store.ts";
import { createAdminApi, type CreateAdminApiOptions } from "../src/server.ts";
import { hashPassword } from "../../player-api/src/password.ts";

const SESSION_SECRET = "admin-test-session-secret-at-least-32-characters";
const CONFIRMATION = "CONFIRM-ADMIN-TEST-AT-LEAST-32-BYTES";
const SETUP_TOKEN = "setup-token-for-first-administrator-0123456789";
const NOW = "2026-12-01T09:00:00.000Z";

function baseOptions(overrides: Partial<CreateAdminApiOptions> = {}): CreateAdminApiOptions {
  return {
    sessionSecret: SESSION_SECRET,
    actionConfirmation: CONFIRMATION,
    setupToken: SETUP_TOKEN,
    repository: new MemoryAdminRepository(),
    accountStore: new MemoryAdminAccountStore(),
    hostConfigStore: new MemoryHostConfigStore(),
    clock: () => new Date(NOW),
    ...overrides,
  };
}

async function withServer(run: (base: string) => Promise<void>, config: CreateAdminApiOptions): Promise<void> {
  const api = createAdminApi(config);
  await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", resolve));
  const address = api.server.address();
  assert.ok(address && typeof address !== "string");
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally { await api.close(); }
}

function request(base: string, path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${base}${path}`, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
}

function auth(token: string, confirmation?: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, ...(confirmation ? { "X-Admin-Confirmation": confirmation } : {}) };
}

async function bootstrap(base: string, email = "owner@example.test", password = "owner password 1234"): Promise<string> {
  const response = await request(base, "/api/admin/bootstrap", { method: "POST", headers: { "X-Admin-Setup-Token": SETUP_TOKEN }, body: JSON.stringify({ email, password, displayName: "项目负责人" }) });
  assert.equal(response.status, 201, await response.clone().text());
  const body = await response.json() as { data: { token: string } };
  return body.data.token;
}

async function login(base: string, email: string, password: string): Promise<Response> {
  return request(base, "/api/admin/login", { method: "POST", body: JSON.stringify({ email, password }) });
}

test("first administrator bootstrap requires the setup token and runs exactly once", async () => {
  await withServer(async (base) => {
    const denied = await request(base, "/api/admin/bootstrap", { method: "POST", headers: { "X-Admin-Setup-Token": "wrong-token-value-that-is-long-enough" }, body: JSON.stringify({ email: "owner@example.test", password: "owner password 1234" }) });
    assert.equal(denied.status, 403);

    const weak = await request(base, "/api/admin/bootstrap", { method: "POST", headers: { "X-Admin-Setup-Token": SETUP_TOKEN }, body: JSON.stringify({ email: "owner@example.test", password: "short" }) });
    assert.equal(weak.status, 400);

    const token = await bootstrap(base);
    const me = await request(base, "/api/admin/me", { headers: auth(token) });
    assert.equal(me.status, 200);
    const meBody = await me.json() as { data: { role: string; admin: { email: string } } };
    assert.equal(meBody.data.role, "owner");
    assert.equal(meBody.data.admin.email, "owner@example.test");

    const second = await request(base, "/api/admin/bootstrap", { method: "POST", headers: { "X-Admin-Setup-Token": SETUP_TOKEN }, body: JSON.stringify({ email: "other@example.test", password: "other password 1234" }) });
    assert.equal(second.status, 409);

    const duplicate = await login(base, "owner@example.test", "owner password 1234");
    assert.equal(duplicate.status, 200);
    const forged = await login(base, "owner@example.test", "wrong password 1234");
    assert.equal(forged.status, 401);
  }, baseOptions());
});

test("password change rotates the session epoch and invalidates older tokens", async () => {
  await withServer(async (base) => {
    const token = await bootstrap(base);
    const changed = await request(base, "/api/admin/password", {
      method: "POST",
      headers: auth(token, CONFIRMATION),
      body: JSON.stringify({ currentPassword: "owner password 1234", newPassword: "owner password 5678", reason: "定期更换管理员密码" }),
    });
    assert.equal(changed.status, 200, await changed.clone().text());
    const body = await changed.json() as { data: { token: string } };
    assert.ok(body.data.token);

    const stale = await request(base, "/api/admin/me", { headers: auth(token) });
    assert.equal(stale.status, 401);
    assert.equal((await stale.json() as { error: { code: string } }).error.code, "SESSION_REVOKED");

    const fresh = await request(base, "/api/admin/me", { headers: auth(body.data.token) });
    assert.equal(fresh.status, 200);

    assert.equal((await login(base, "owner@example.test", "owner password 1234")).status, 401);
    assert.equal((await login(base, "owner@example.test", "owner password 5678")).status, 200);
  }, baseOptions());
});

test("revoking all sessions invalidates tokens without changing the password", async () => {
  await withServer(async (base) => {
    const token = await bootstrap(base);
    const other = await login(base, "owner@example.test", "owner password 1234");
    assert.equal(other.status, 200);

    const revoked = await request(base, "/api/admin/sessions/revoke", { method: "POST", headers: auth(token, CONFIRMATION), body: JSON.stringify({ reason: "疑似令牌泄露" }) });
    assert.equal(revoked.status, 200, await revoked.clone().text());

    assert.equal((await request(base, "/api/admin/me", { headers: auth(token) })).status, 401);
    assert.equal((await login(base, "owner@example.test", "owner password 1234")).status, 200);
  }, baseOptions());
});

test("only an owner can revoke another administrator's sessions", async () => {
  const accountStore = new MemoryAdminAccountStore();
  await withServer(async (base) => {
    const token = await bootstrap(base);
    const operator = await accountStore.create({ email: "operator@example.test", password: "operator password 1234", role: "operator", now: NOW });
    const operatorLogin = await login(base, "operator@example.test", "operator password 1234");
    assert.equal(operatorLogin.status, 200);
    const operatorToken = (await operatorLogin.json() as { data: { token: string } }).data.token;

    const denied = await request(base, `/api/admin/accounts/${operator.id}/revoke`, { method: "POST", headers: auth(operatorToken, CONFIRMATION), body: JSON.stringify({ reason: "越权尝试" }) });
    assert.equal(denied.status, 403);

    const allowed = await request(base, `/api/admin/accounts/${operator.id}/revoke`, { method: "POST", headers: auth(token, CONFIRMATION), body: JSON.stringify({ reason: "离职撤销" }) });
    assert.equal(allowed.status, 200, await allowed.clone().text());
    assert.equal((await request(base, "/api/admin/me", { headers: auth(operatorToken) })).status, 401);
  }, baseOptions({ accountStore }));
});

test("environment administrator still logs in when no account store exists but cannot be reset", async () => {
  await withServer(async (base) => {
    const response = await login(base, "admin@example.test", "correct horse battery staple");
    assert.equal(response.status, 200);
    const token = (await response.json() as { data: { token: string } }).data.token;
    const me = await request(base, "/api/admin/me", { headers: auth(token) });
    assert.equal(me.status, 200);
    assert.equal((await me.json() as { data: { role: string } }).data.role, "owner");

    const reset = await request(base, "/api/admin/password", { method: "POST", headers: auth(token, CONFIRMATION), body: JSON.stringify({ currentPassword: "correct horse battery staple", newPassword: "another strong password", reason: "尝试重置" }) });
    assert.equal(reset.status, 409);
  }, baseOptions({ admin: { id: "deployment-admin", email: "admin@example.test", passwordHash: hashPassword("correct horse battery staple") }, setupToken: undefined }));
});

test("host configuration versions are created, tested, activated and rolled back with masked secrets", async () => {
  await withServer(async (base) => {
    const token = await bootstrap(base);
    const initial = await request(base, "/api/admin/host-config", { headers: auth(token) });
    assert.equal(initial.status, 200);
    const initialBody = await initial.json() as { data: { document: { activeVersion: number; versions: unknown[] } } };
    assert.equal(initialBody.data.document.activeVersion, 1);

    const created = await request(base, "/api/admin/host-config", {
      method: "POST",
      headers: auth(token, CONFIRMATION),
      body: JSON.stringify({
        label: "远程候选主持", provider: "openai-compatible", model: "gpt-test", baseUrl: "https://model.example.test/v1",
        capabilities: ["narration", "question"], timeoutMs: 3000, apiKey: "sk-test-secret-value-1234", note: "联调中", reason: "新增候选配置",
      }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    const createdText = await created.clone().text();
    assert.equal(createdText.includes("sk-test-secret-value-1234"), false);
    const createdBody = JSON.parse(createdText) as { data: { created: { version: number }; document: { versions: { hasSecret: boolean; secretHint: string }[] } } };
    const version = createdBody.data.created.version;
    assert.equal(version, 2);
    assert.equal(createdBody.data.document.versions[1]?.hasSecret, true);
    assert.equal(createdBody.data.document.versions[1]?.secretHint, "••••1234");

    const test1 = await request(base, "/api/admin/host-config/test", { method: "POST", headers: auth(token, CONFIRMATION), body: JSON.stringify({ version: 1, reason: "验证本地主持" }) });
    assert.equal(test1.status, 200);
    assert.equal((await test1.json() as { data: { ok: boolean; code: string } }).data.code, "LOCAL_READY");

    const activated = await request(base, "/api/admin/host-config/activate", { method: "POST", headers: auth(token, CONFIRMATION), body: JSON.stringify({ version, reason: "启用远程候选" }) });
    assert.equal(activated.status, 200, await activated.clone().text());
    assert.equal((await activated.json() as { data: { activeVersion: number } }).data.activeVersion, 2);

    const rolled = await request(base, "/api/admin/host-config/rollback", { method: "POST", headers: auth(token, CONFIRMATION), body: JSON.stringify({ reason: "远程不可用，回滚" }) });
    assert.equal(rolled.status, 200, await rolled.clone().text());
    const rolledBody = await rolled.json() as { data: { activeVersion: number; previousActiveVersion: number } };
    assert.equal(rolledBody.data.activeVersion, 1);
    assert.equal(rolledBody.data.previousActiveVersion, 2);

    const audit = await request(base, "/api/admin/audit?limit=20", { headers: auth(token) });
    const auditBody = await audit.json() as { data: { action: string; object: { type: string } }[] };
    const actions = auditBody.data.map((entry) => entry.action);
    for (const action of ["HOST_CONFIG_CREATE", "HOST_CONFIG_TEST", "HOST_CONFIG_ACTIVATE", "HOST_CONFIG_ROLLBACK", "ADMIN_BOOTSTRAP"]) assert.ok(actions.includes(action), action);
    assert.ok(auditBody.data.every((entry) => !["sk-test-secret-value-1234"].includes(JSON.stringify(entry))));
  }, baseOptions());
});

test("activating a disabled host version is rejected", async () => {
  const hostConfigStore = new MemoryHostConfigStore();
  await withServer(async (base) => {
    const token = await bootstrap(base);
    const created = await request(base, "/api/admin/host-config", {
      method: "POST",
      headers: auth(token, CONFIRMATION),
      body: JSON.stringify({ label: "停用配置", provider: "local-policy", model: "local-policy-v1", capabilities: ["question"], timeoutMs: 1000, enabled: false, reason: "备用" }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    const version = (await created.json() as { data: { created: { version: number } } }).data.created.version;
    const activate = await request(base, "/api/admin/host-config/activate", { method: "POST", headers: auth(token, CONFIRMATION), body: JSON.stringify({ version, reason: "尝试启用停用配置" }) });
    assert.equal(activate.status, 409);
  }, baseOptions({ hostConfigStore }));
});

test("CORS preflight allows every header the browser build sends", async () => {
  await withServer(async (base) => {
    for (const [path, requested] of [
      ["/api/admin/bootstrap", "x-admin-setup-token,content-type"],
      ["/api/admin/host-config/activate", "authorization,content-type,x-admin-confirmation"],
    ] as const) {
      const response = await fetch(`${base}${path}`, {
        method: "OPTIONS",
        headers: {
          Origin: "http://127.0.0.1:5173",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": requested,
        },
      });
      assert.equal(response.status, 204, path);
      assert.equal(response.headers.get("access-control-allow-origin"), "http://127.0.0.1:5173", path);
      const allowed = (response.headers.get("access-control-allow-headers") ?? "").toLowerCase();
      for (const header of requested.split(",")) assert.equal(allowed.includes(header), true, `${path} 未允许请求头 ${header}`);
    }
  }, baseOptions({ webOrigins: ["http://127.0.0.1:5173"] }));
});

test("bootstrap succeeds from an allowed browser origin", async () => {
  await withServer(async (base) => {
    const response = await request(base, "/api/admin/bootstrap", {
      method: "POST",
      headers: { "X-Admin-Setup-Token": SETUP_TOKEN, Origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({ email: "owner@example.test", password: "owner password 1234" }),
    });
    assert.equal(response.status, 201, await response.clone().text());
    assert.equal(response.headers.get("access-control-allow-origin"), "http://127.0.0.1:5173");
  }, baseOptions({ webOrigins: ["http://127.0.0.1:5173"] }));
});
