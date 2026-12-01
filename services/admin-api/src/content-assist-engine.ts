import { randomUUID } from "node:crypto";
import {
  buildAssistPayload,
  evidenceHash,
  normalizeRemoteSuggestions,
  runLocalAssistChecks,
  type ContentAssistConfigVersion,
  type PuzzlePackage,
} from "../../../packages/domain/src/index.ts";
import type { AssistCheckId, AssistRun, AssistSuggestion } from "../../../packages/reviewer-contracts/src/index.ts";

export interface AssistExecution {
  run: AssistRun;
  /** True when the configuration could not be used and local rules produced the results. */
  degraded: boolean;
}

const SYSTEM_PROMPT = [
  "你是海龟汤稿件的内容辅审助手，只能提出建议，不能做出审批结论。",
  "输入是一份稿件片段 JSON。请只输出 JSON：{\"suggestions\":[{\"kind\":\"topic|similarity|consistency|eyeCoverage|testCoverage\",\"severity\":\"info|warn|blocker\",\"field\":\"字段路径\",\"message\":\"中文建议\",\"basis\":{\"rule\":\"规则标识\",\"evidence\":\"你依据的原文片段\"}}]}。",
  "不要编造未出现在输入中的事实；不确定就不要给建议。",
].join("\n");

export async function testAssistConnection(config: Pick<ContentAssistConfigVersion, "provider" | "baseUrl" | "timeoutMs">, apiKey: string | undefined): Promise<{ ok: boolean; code: string; message: string; latencyMs: number }> {
  if (config.provider === "local-heuristic") return { ok: true, code: "LOCAL_READY", message: "本地离线辅审可直接使用，不发送任何稿件片段。", latencyMs: 0 };
  if (!config.baseUrl) return { ok: false, code: "BASE_URL_MISSING", message: "远程辅审缺少服务地址。", latencyMs: 0 };
  if (!apiKey) return { ok: false, code: "MISSING_CREDENTIAL", message: "服务端未保存该版本的密钥；辅审会回退本地规则。", latencyMs: 0 };
  const startedAt = Date.now();
  try {
    const response = await fetch(`${config.baseUrl.replace(/\/+$/, "")}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(Math.min(config.timeoutMs, 8_000)),
    });
    return {
      ok: response.ok,
      code: response.ok ? "REMOTE_OK" : `REMOTE_HTTP_${response.status}`,
      message: response.ok ? "辅审模型服务可访问。" : `辅审模型服务返回 ${response.status}；辅审会回退本地规则。`,
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false,
      code: "UNREACHABLE",
      message: `无法连接辅审模型服务：${error instanceof Error ? error.message : "unknown"}；辅审会回退本地规则。`,
      latencyMs: Date.now() - startedAt,
    };
  }
}

async function callRemoteAssist(input: {
  config: ContentAssistConfigVersion;
  apiKey: string;
  payload: unknown;
}): Promise<{ ok: true; suggestions: AssistSuggestion[] } | { ok: false; code: string; message: string }> {
  if (!input.config.baseUrl) return { ok: false, code: "BASE_URL_MISSING", message: "远程辅审缺少服务地址" };
  try {
    const response = await fetch(`${input.config.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${input.apiKey}` },
      signal: AbortSignal.timeout(input.config.timeoutMs),
      body: JSON.stringify({
        model: input.config.model,
        temperature: 0.1,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: JSON.stringify(input.payload) },
        ],
      }),
    });
    if (!response.ok) return { ok: false, code: `REMOTE_HTTP_${response.status}`, message: `辅审模型返回 ${response.status}` };
    const body = await response.json() as { choices?: { message?: { content?: unknown } }[] };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== "string") return { ok: false, code: "REMOTE_FORMAT", message: "辅审模型响应缺少内容" };
    let parsed: unknown;
    try { parsed = JSON.parse(content); }
    catch { return { ok: false, code: "REMOTE_FORMAT", message: "辅审模型响应不是合法 JSON" }; }
    const list = Array.isArray(parsed) ? parsed : (parsed as { suggestions?: unknown }).suggestions;
    const suggestions = normalizeRemoteSuggestions(list);
    return { ok: true, suggestions };
  } catch (error) {
    const timeout = error instanceof Error && /timeout|aborted/i.test(error.message);
    return { ok: false, code: timeout ? "REMOTE_TIMEOUT" : "REMOTE_ERROR", message: `辅审模型调用失败：${error instanceof Error ? error.message : "unknown"}` };
  }
}

/**
 * Produces an auditable assist run. Any remote failure degrades to the local
 * deterministic checks instead of blocking the reviewer, and nothing here
 * changes the puzzle's approval or publication state.
 */
export async function runContentAssist(input: {
  puzzle: PuzzlePackage;
  others?: readonly PuzzlePackage[];
  config: ContentAssistConfigVersion;
  apiKey?: string;
  createdBy: string;
  now: string;
}): Promise<AssistExecution> {
  const { puzzle, config } = input;
  const base = {
    id: `run_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    puzzleId: puzzle.id,
    version: puzzle.version,
    contentHash: evidenceHash(puzzle),
  };
  const payload = buildAssistPayload(puzzle, config);
  const localChecks = (checks: readonly AssistCheckId[]): AssistSuggestion[] =>
    runLocalAssistChecks({ puzzle, ...(input.others ? { others: input.others } : {}), checks });

  if (config.provider === "local-heuristic" || !input.apiKey || !config.baseUrl) {
    const degraded = config.provider === "local-heuristic" ? undefined : {
      code: !config.baseUrl ? "BASE_URL_MISSING" : "MISSING_CREDENTIAL",
      message: !config.baseUrl ? "远程辅审缺少服务地址，已改用本地规则。" : "服务端未保存该版本密钥，已改用本地规则。",
    };
    return {
      degraded: Boolean(degraded),
      run: {
        ...base,
        configVersion: config.version,
        provider: config.provider,
        model: config.model,
        mode: "local",
        at: input.now,
        createdBy: input.createdBy,
        fields: payload.fields,
        redactedFields: payload.redactedFields,
        payloadHash: payload.payloadHash,
        suggestions: localChecks(config.checks),
        ...(degraded ? { degraded } : {}),
      },
    };
  }

  const remote = await callRemoteAssist({ config, apiKey: input.apiKey, payload: payload.payload });
  if (!remote.ok) {
    return {
      degraded: true,
      run: {
        ...base,
        configVersion: config.version,
        provider: config.provider,
        model: config.model,
        mode: "local",
        at: input.now,
        createdBy: input.createdBy,
        fields: payload.fields,
        redactedFields: payload.redactedFields,
        payloadHash: payload.payloadHash,
        suggestions: localChecks(config.checks),
        degraded: { code: remote.code, message: remote.message },
      },
    };
  }

  // Model output is advisory; deterministic checks fill whatever kind the model skipped.
  const covered = new Set(remote.suggestions.map((item) => item.kind));
  return {
    degraded: false,
    run: {
      ...base,
      configVersion: config.version,
      provider: config.provider,
      model: config.model,
      mode: "remote",
      at: input.now,
      createdBy: input.createdBy,
      fields: payload.fields,
      redactedFields: payload.redactedFields,
      payloadHash: payload.payloadHash,
      suggestions: [...remote.suggestions, ...localChecks(config.checks.filter((check) => !covered.has(check)))],
    },
  };
}
