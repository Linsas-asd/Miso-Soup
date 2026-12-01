import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { AssistCheckId, AssistRun } from "../../../packages/reviewer-contracts/src/index.ts";
import type { ContentAssistDocument, PublicContentAssist } from "../../../packages/domain/src/content-assist.ts";
import type { PuzzlePackage } from "../../../packages/domain/src/types.ts";
import { adminApi } from "./api.ts";
import { describeError, formatTime } from "./format.ts";

const checkLabels: Record<AssistCheckId, string> = {
  topic: "题材整理",
  similarity: "相似稿提示",
  consistency: "汤面与汤底矛盾",
  eyeCoverage: "汤眼与提示覆盖",
  testCoverage: "测试覆盖",
};

const allChecks = Object.keys(checkLabels) as AssistCheckId[];

interface Props {
  puzzles: PuzzlePackage[];
  selectedId: string;
}

/**
 * Content-assist configuration is deliberately separate from the host
 * configuration: enabling assisted review never changes how players are answered.
 */
export function AssistPanel({ puzzles, selectedId }: Props) {
  const [config, setConfig] = useState<PublicContentAssist | null>(null);
  const [resolved, setResolved] = useState<ContentAssistDocument["versions"][number] | null>(null);
  const [reason, setReason] = useState("征集与审查辅助配置");
  const [confirmation, setConfirmation] = useState("");
  const [draft, setDraft] = useState({
    label: "远程辅审", provider: "local-heuristic", model: "local-heuristic-v1", baseUrl: "",
    timeoutMs: 5000, checks: allChecks as AssistCheckId[], allowSolution: false, allowRights: false,
    allowTestCases: true, apiKey: "", note: "",
  });
  const [target, setTarget] = useState(selectedId);
  const [runs, setRuns] = useState<AssistRun[]>([]);
  const [testResult, setTestResult] = useState<Record<string, unknown> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function refresh(): Promise<void> {
    const data = await adminApi.assistConfig();
    setConfig(data.document); setResolved(data.resolved);
  }
  useEffect(() => {
    let active = true;
    void adminApi.assistConfig().then((data) => { if (active) { setConfig(data.document); setResolved(data.resolved); } })
      .catch((failure: unknown) => { if (active) setError(describeError(failure)); });
    return () => { active = false; };
  }, []);
  useEffect(() => { if (selectedId) setTarget(selectedId); }, [selectedId]);
  useEffect(() => {
    if (!target) { setRuns([]); return; }
    let active = true;
    void adminApi.assistRuns(target).then((list) => { if (active) setRuns(list); }).catch(() => undefined);
    return () => { active = false; };
  }, [target]);

  const targetPuzzle = useMemo(() => puzzles.find((puzzle) => puzzle.id === target) ?? null, [puzzles, target]);

  async function run(action: () => Promise<void>, success: string): Promise<void> {
    setBusy(true); setError(""); setNotice("");
    try { await action(); setNotice(success); await refresh(); }
    catch (failure) { setError(describeError(failure)); }
    finally { setBusy(false); }
  }

  function createVersion(event: FormEvent): void {
    event.preventDefault();
    void run(async () => {
      await adminApi.createAssistConfig({
        label: draft.label.trim(), provider: draft.provider, model: draft.model.trim(),
        ...(draft.baseUrl.trim() ? { baseUrl: draft.baseUrl.trim() } : {}),
        timeoutMs: draft.timeoutMs, checks: draft.checks,
        allowSolution: draft.allowSolution, allowRights: draft.allowRights, allowTestCases: draft.allowTestCases,
        enabled: true, note: draft.note,
        ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
      }, reason, confirmation);
      setDraft({ ...draft, apiKey: "", note: "" });
    }, "已保存辅审配置新版本；启用后新发起的辅审使用该版本。");
  }

  return <div className="assist-panel" data-testid="assist-panel">
    <section className="section-heading"><div><h2>征集与审查辅助</h2><p>独立于主持配置。模型只提出建议，失败自动回退本地规则，结论不改变审批或发布状态。</p></div><span className="count">{config?.versions.length ?? 0} 个版本</span></section>
    {error && <div className="message error" role="alert">{error}</div>}
    {notice && <div className="message success" role="status">{notice}</div>}
    <div className="form-grid">
      <label>操作原因<input data-testid="assist-reason" value={reason} onChange={(event) => setReason(event.target.value)} /></label>
      <label>操作确认码<input data-testid="assist-confirmation" type="password" autoComplete="off" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} /></label>
    </div>

    <div className="host-layout">
      <section className="panel" data-testid="assist-active">
        <h3>当前启用</h3>
        {resolved ? <dl className="host-summary">
          <div><dt>版本</dt><dd>v{resolved.version} · {resolved.label}</dd></div>
          <div><dt>供应商</dt><dd>{resolved.provider}</dd></div>
          <div><dt>模型</dt><dd>{resolved.model}</dd></div>
          <div><dt>检查项</dt><dd>{resolved.checks.map((check) => checkLabels[check]).join(" / ")}</dd></div>
          <div><dt>远程片段</dt><dd>{resolved.provider === "local-heuristic" ? "不外发（本地规则）" : `汤底 ${resolved.allowSolution ? "允许" : "禁止"} · 版权 ${resolved.allowRights ? "允许" : "禁止"} · 测试 ${resolved.allowTestCases ? "允许" : "禁止"}`}</dd></div>
          <div><dt>服务端密钥</dt><dd>{config?.versions.find((entry) => entry.version === resolved.version)?.hasSecret ? `已保存 ${config.versions.find((entry) => entry.version === resolved.version)?.secretHint ?? ""}` : "未配置"}</dd></div>
        </dl> : <p className="fine-print">尚未读取到辅审配置。</p>}
        <div className="inline-actions">
          <button className="secondary small" disabled={busy || !resolved || !confirmation} onClick={() => void run(async () => { setTestResult(await adminApi.testAssistConfig(resolved!.version, reason, confirmation) as Record<string, unknown>); }, "连接测试已记录到审计日志。")}>测试连接</button>
          <button className="ghost small" disabled={busy || !config?.previousActiveVersion || !confirmation} onClick={() => void run(async () => { await adminApi.rollbackAssistConfig(reason, confirmation); }, "辅审配置已回滚到上一版本。")}>回滚到上一版本</button>
        </div>
        {testResult && <pre className="host-test">{JSON.stringify(testResult, null, 2)}</pre>}
        <p className="fine-print">密钥只保存在服务端；这里只显示掩码。远程配置只发送被允许的字段，其余字段留在本机。</p>
      </section>

      <section className="panel">
        <h3>版本列表</h3>
        <div className="host-versions">{config?.versions.map((entry) => <article key={entry.version} className={entry.version === config.activeVersion ? "active" : ""} data-testid={`assist-version-${entry.version}`}>
          <div><strong>v{entry.version} · {entry.label}</strong><span>{entry.provider} · {entry.model}</span><small>{entry.checks.length} 项检查 · {entry.allowSolution ? "允许汤底外发" : "不外发汤底"} · {entry.enabled ? "可用" : "已停用"}{entry.hasSecret ? " · 已存密钥" : ""}</small></div>
          <div className="inline-actions"><button className="quiet small" disabled={busy || !confirmation} onClick={() => void run(async () => { setTestResult(await adminApi.testAssistConfig(entry.version, reason, confirmation) as Record<string, unknown>); }, "连接测试已记录。")}>测试</button><button className="secondary small" disabled={busy || !confirmation || !entry.enabled || entry.version === config.activeVersion} onClick={() => void run(async () => { await adminApi.activateAssistConfig(entry.version, reason, confirmation); }, `辅审配置已切换到 v${entry.version}。`)}>{entry.version === config.activeVersion ? "当前" : "启用"}</button></div>
        </article>)}</div>
      </section>

      <section className="panel">
        <h3>新增配置版本</h3>
        <form className="stack" onSubmit={createVersion}>
          <label>配置名称<input required value={draft.label} onChange={(event) => setDraft({ ...draft, label: event.target.value })} /></label>
          <div className="form-grid"><label>供应商<select value={draft.provider} onChange={(event) => setDraft({ ...draft, provider: event.target.value })}><option value="local-heuristic">本地规则（离线）</option><option value="openai-compatible">OpenAI 兼容服务</option></select></label><label>模型<input required value={draft.model} onChange={(event) => setDraft({ ...draft, model: event.target.value })} /></label></div>
          <label>服务地址（远程必填）<input value={draft.baseUrl} placeholder="https://…/v1" onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })} /></label>
          <fieldset className="check-grid"><legend>检查项</legend>{allChecks.map((check) => <label key={check} className="check-line"><input type="checkbox" checked={draft.checks.includes(check)} onChange={(event) => setDraft({ ...draft, checks: event.target.checked ? [...draft.checks, check] : draft.checks.filter((item) => item !== check) })} />{checkLabels[check]}</label>)}</fieldset>
          <fieldset className="check-grid"><legend>允许远程处理的稿件片段</legend>
            <label className="check-line"><input type="checkbox" checked={draft.allowSolution} onChange={(event) => setDraft({ ...draft, allowSolution: event.target.checked })} />汤底与事实名称</label>
            <label className="check-line"><input type="checkbox" checked={draft.allowRights} onChange={(event) => setDraft({ ...draft, allowRights: event.target.checked })} />版权证明</label>
            <label className="check-line"><input type="checkbox" checked={draft.allowTestCases} onChange={(event) => setDraft({ ...draft, allowTestCases: event.target.checked })} />标准测试</label>
          </fieldset>
          <label>服务端密钥（可选，保存后仅显示掩码）<input type="password" autoComplete="off" value={draft.apiKey} onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })} /></label>
          <label>超时（毫秒）<input type="number" min={200} max={30000} value={draft.timeoutMs} onChange={(event) => setDraft({ ...draft, timeoutMs: Number(event.target.value) })} /></label>
          <label>备注<input value={draft.note} onChange={(event) => setDraft({ ...draft, note: event.target.value })} /></label>
          <button className="primary" disabled={busy || !confirmation || draft.checks.length === 0}>{busy ? "处理中…" : "保存配置版本"}</button>
        </form>
      </section>
    </div>

    <section className="panel" data-testid="assist-run">
      <h3>生成辅审建议</h3>
      <div className="form-grid">
        <label>稿件<select value={target} onChange={(event) => setTarget(event.target.value)}>{puzzles.map((puzzle) => <option key={puzzle.id} value={puzzle.id}>{puzzle.title} · v{puzzle.version}</option>)}</select></label>
        <label>启用版本<dd>v{config?.activeVersion ?? "—"}（服务端当前启用）</dd></label>
      </div>
      <div className="inline-actions">
        <button className="secondary small" data-testid="assist-run-button" disabled={busy || !target || !confirmation} onClick={() => void run(async () => { await adminApi.runAssist(target, reason, confirmation); setRuns(await adminApi.assistRuns(target)); }, `已生成辅审建议：${targetPuzzle?.title ?? target}。`)}>{busy ? "分析中…" : "运行辅审"}</button>
      </div>
      {runs.length === 0 && <div className="empty">该稿件还没有辅审记录。建议只作参考，不会改变审批或发布状态。</div>}
      {runs.slice(0, 3).map((entry) => <article className="assist-run" key={entry.id} data-testid={`assist-run-${entry.id}`}>
        <header><strong>v{entry.version} · 配置 v{entry.configVersion}</strong><span>{entry.provider} / {entry.model} · {entry.mode === "remote" ? "远程" : "本地"} · {formatTime(entry.at)}</span></header>
        <p className="fine-print">外发字段：{entry.fields.join("、") || "无"}；保留本机：{entry.redactedFields.join("、") || "无"}</p>
        {entry.degraded && <div className="message error">已降级：{entry.degraded.code} · {entry.degraded.message}</div>}
        <ul className="issue-list">{entry.suggestions.map((item) => <li key={item.id} className={`suggestion-${item.severity}`}><code>{item.kind}</code><span>{item.field}</span>{item.message}<small>{item.basis.rule} · {item.basis.evidence}</small></li>)}
          {entry.suggestions.length === 0 && <li>未发现问题。</li>}
        </ul>
      </article>)}
    </section>
  </div>;
}
