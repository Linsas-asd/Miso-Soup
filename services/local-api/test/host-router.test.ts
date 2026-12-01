import assert from "node:assert/strict";
import test from "node:test";
import { createHostConfigVersion, defaultHostConfig, samplePuzzle, type HostConfigDocument, type HostSecretsDocument } from "../../../packages/domain/src/index.ts";
import { MemoryCommandRepository, MemoryGameRepository } from "../../../packages/domain/src/index.ts";
import type { PublicGameState } from "../../../packages/domain/src/game.ts";
import { createLocalApi, type LocalApi } from "../src/server.ts";
import type { HostConfigSnapshot, HostConfigSource } from "../src/host-router.ts";

const QUESTION = "林舟是本案涉及的人物吗";

function snapshot(document: HostConfigDocument, secrets?: HostSecretsDocument): HostConfigSnapshot {
  return { document, ...(secrets ? { secrets } : {}) };
}

function remoteConfig(document: HostConfigDocument): HostConfigDocument {
  return createHostConfigVersion(document, {
    label: "远程候选", provider: "openai-compatible", model: "gpt-test", baseUrl: "https://model.example.test/v1",
    capabilities: ["narration", "question"], timeoutMs: 500, enabled: true, createdBy: "admin@example.test", note: "",
  });
}

class MutableSource implements HostConfigSource {
  current?: HostConfigSnapshot;
  constructor(initial?: HostConfigSnapshot) { this.current = initial; }
  async load(): Promise<HostConfigSnapshot | undefined> { return this.current; }
}

async function start(options: { source: HostConfigSource; useStubProvider?: boolean }): Promise<{ api: LocalApi; base: string; close(): Promise<void> }> {
  const games = new MemoryGameRepository();
  const commands = new MemoryCommandRepository();
  const api = createLocalApi({
    puzzles: [samplePuzzle], games, commands,
    hostConfigSource: options.source,
    ...(options.useStubProvider ? { useStubProvider: true } : {}),
  });
  await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", resolve));
  const address = api.server.address();
  assert.ok(address && typeof address !== "string");
  return { api, base: `http://127.0.0.1:${address.port}`, close: () => api.close() };
}

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
  const body = await response.json() as { data?: T; error?: { code: string; message: string } };
  if (!response.ok) throw new Error(`${response.status} ${body.error?.code ?? ""} ${body.error?.message ?? ""}`);
  return body.data as T;
}

async function newGame(base: string): Promise<PublicGameState> {
  const created = await json<{ state: PublicGameState }>(`${base}/api/games`, { method: "POST", body: JSON.stringify({ puzzleId: samplePuzzle.id, displayName: "测试玩家" }) });
  return created.state;
}

async function ask(base: string, state: PublicGameState, question = QUESTION): Promise<PublicGameState> {
  const result = await json<{ state: PublicGameState }>(`${base}/api/games/${state.gameId}/commands`, {
    method: "POST",
    body: JSON.stringify({ type: "SUBMIT_QUESTION", question, commandId: `cmd-${state.version}-${Date.now()}`, expectedVersion: state.version, createdAt: new Date().toISOString() }),
  });
  return result.state;
}

test("new games pin the active host version while running games keep theirs", async () => {
  const document = defaultHostConfig("2026-12-01T00:00:00.000Z");
  const source = new MutableSource(snapshot(document));
  const server = await start({ source });
  try {
    const first = await newGame(server.base);
    assert.equal(first.hostConfigVersion, 1);

    const remote = remoteConfig(document);
    source.current = snapshot({ ...remote, previousActiveVersion: 1, activeVersion: 2 });

    const second = await newGame(server.base);
    assert.equal(second.hostConfigVersion, 2);

    const firstAnswered = await ask(server.base, first);
    const firstAnswer = firstAnswered.answers.at(-1);
    assert.equal(firstAnswer?.outcome, "YES");
    assert.equal(firstAnswer?.execution?.configVersion, 1);
    assert.equal(firstAnswer?.execution?.path, "local");

    const secondAnswered = await ask(server.base, second);
    const secondAnswer = secondAnswered.answers.at(-1);
    assert.equal(secondAnswer?.outcome, "YES");
    assert.equal(secondAnswer?.execution?.configVersion, 2);
    assert.equal(secondAnswer?.execution?.path, "fallback");
    assert.equal(secondAnswer?.execution?.degradedReason, "MISSING_CREDENTIAL");
  } finally { await server.close(); }
});

test("disabled configuration degrades to the local rule host and records the reason", async () => {
  const document = defaultHostConfig("2026-12-01T00:00:00.000Z");
  const disabled: HostConfigDocument = { ...document, versions: document.versions.map((entry) => ({ ...entry, enabled: false })) };
  const server = await start({ source: new MutableSource(snapshot(disabled)) });
  try {
    const state = await newGame(server.base);
    assert.equal(state.hostConfigVersion, 1);
    const answered = await ask(server.base, state);
    const answer = answered.answers.at(-1);
    assert.equal(answer?.outcome, "YES");
    assert.equal(answer?.execution?.path, "fallback");
    assert.equal(answer?.execution?.degradedReason, "CONFIG_DISABLED");
  } finally { await server.close(); }
});

test("missing configuration source keeps every game on the legacy local path", async () => {
  const server = await start({ source: new MutableSource(undefined) });
  try {
    const state = await newGame(server.base);
    assert.equal(state.hostConfigVersion, undefined);
    const answered = await ask(server.base, state);
    assert.equal(answered.answers.at(-1)?.execution?.path, "local");
    assert.equal(answered.answers.at(-1)?.execution?.configVersion, 0);
  } finally { await server.close(); }
});

test("stub-assisted configuration exercises the candidate pipeline end to end", async () => {
  const document = remoteConfig(defaultHostConfig("2026-12-01T00:00:00.000Z"));
  const active: HostConfigDocument = { ...document, previousActiveVersion: 1, activeVersion: 2 };
  const server = await start({ source: new MutableSource(snapshot(active)), useStubProvider: true });
  try {
    const state = await newGame(server.base);
    assert.equal(state.hostConfigVersion, 2);
    const answered = await ask(server.base, state);
    const answer = answered.answers.at(-1);
    assert.equal(answer?.outcome, "YES");
    assert.equal(answer?.execution?.path, "assisted");
    assert.equal(answer?.execution?.provider, "openai-compatible");
    assert.ok(answer?.eyeIds?.length);

    const offTopic = await ask(server.base, answered, "今天午饭吃什么");
    assert.equal(offTopic.answers.at(-1)?.outcome, "IRRELEVANT");

    // 与本题词汇相关、但规则与模型都没有给出可裁决的候选，仍要求改写。
    const unmatched = await ask(server.base, offTopic, "录音设备是蓝色的吗");
    assert.equal(unmatched.answers.at(-1)?.outcome, "REPHRASE");
  } finally { await server.close(); }
});

test("catalog status exposes the active host without secrets", async () => {
  const document = defaultHostConfig("2026-12-01T00:00:00.000Z");
  const server = await start({ source: new MutableSource(snapshot(document)) });
  try {
    const status = await json<{ host: { version: number; provider: string; model: string } }>(`${server.base}/api/catalog-status`);
    assert.equal(status.host.version, 1);
    assert.equal(status.host.provider, "local-policy");
    assert.equal(JSON.stringify(status).includes("apiKey"), false);
  } finally { await server.close(); }
});
