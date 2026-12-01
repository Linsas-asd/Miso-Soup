import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { AssistRun, AssignmentListItem, ReviewScores, ReviewerAssignmentView, ReviewerStatus, TopicIdea } from "./api.ts";
import { ReviewerApiError, clearToken, reviewerApi, storeToken, storedToken } from "./api.ts";

type Screen = "login" | "activate" | "workbench";

const statusLabels: Record<ReviewerStatus, string> = {
  INVITED: "待授权", AUTHORIZED: "已授权", PAUSED: "已暂停", REVOKED: "已撤销",
};
const assignmentLabels: Record<ReviewerAssignmentView["assignment"]["status"], string> = {
  ASSIGNED: "待审", PASS: "通过", REVISE: "退修", REJECT: "拒绝", WITHDRAWN: "已撤回",
};
const REVIEW_MAXIMUMS: Record<keyof ReviewScores, number> = { logic: 25, deducibility: 20, twist: 15, answerStability: 15, narrative: 10, compliance: 10, replayability: 5 };
const scoreNames: Record<keyof ReviewScores, string> = { logic: "逻辑自洽", deducibility: "可推理性", twist: "反转质量", answerStability: "回答稳定性", narrative: "叙事语言", compliance: "合规分级", replayability: "可复玩性" };
const emptyScores: ReviewScores = { logic: 0, deducibility: 0, twist: 0, answerStability: 0, narrative: 0, compliance: 0, replayability: 0 };

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN", { hour12: false }) : value;
}
function describeError(error: unknown): string {
  if (!(error instanceof ReviewerApiError)) return error instanceof Error ? error.message : "操作失败";
  const issues = error.details?.issues;
  const details = Array.isArray(issues) ? issues.slice(0, 3).map((issue) => typeof issue === "object" && issue !== null ? `${String((issue as { path?: unknown }).path ?? "")}: ${String((issue as { message?: unknown }).message ?? "")}` : "").filter(Boolean).join("；") : "";
  return `${error.message}${details ? `（${details}）` : ""}${error.traceId ? ` · trace ${error.traceId}` : ""}`;
}
function total(scores: ReviewScores): number { return Object.values(scores).reduce((sum, value) => sum + value, 0); }

/**
 * Independent reviewer workspace. There is no model configuration, no
 * authorization, no publishing, deprecation or rollback control here by design.
 */
export function App() {
  const [token, setToken] = useState<string | null>(storedToken);
  const [screen, setScreen] = useState<Screen>(storedToken() ? "workbench" : "login");
  const [identity, setIdentity] = useState<{ id: string; email: string; displayName: string } | null>(null);
  const [status, setStatus] = useState<ReviewerStatus | null>(null);
  const [assignments, setAssignments] = useState<AssignmentListItem[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [detail, setDetail] = useState<ReviewerAssignmentView | null>(null);
  const [runs, setRuns] = useState<AssistRun[]>([]);
  const [ideas, setIdeas] = useState<TopicIdea[]>([]);
  const [tab, setTab] = useState<"tasks" | "history" | "ideas">("tasks");
  const [scores, setScores] = useState<ReviewScores>(emptyScores);
  const [decision, setDecision] = useState<"PASS" | "REVISE" | "REJECT">("PASS");
  const [opinion, setOpinion] = useState("");
  const [compliancePassed, setCompliancePassed] = useState(false);
  const [credentials, setCredentials] = useState({ email: "", password: "", inviteCode: "" });
  const [ideaForm, setIdeaForm] = useState({ title: "", hook: "", targetEmotion: "", difficulty: "beginner", taste: "warm", ageRating: "ALL", sourceType: "original", proof: "", authorNote: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const expired = (): void => { setToken(null); setIdentity(null); setScreen("login"); setError("审查会话已失效，请重新登录。"); };
    window.addEventListener("reviewer:unauthorized", expired);
    return () => window.removeEventListener("reviewer:unauthorized", expired);
  }, []);

  useEffect(() => {
    if (!token) return;
    let active = true;
    setBusy(true); setError("");
    Promise.all([reviewerApi.me(), reviewerApi.assignments(), reviewerApi.ideas().catch(() => [] as TopicIdea[])])
      .then(([me, list, ideaList]) => {
        if (!active) return;
        setIdentity(me.reviewer); setStatus(me.status); setAssignments(list); setIdeas(ideaList);
        const firstOpen = list.find((item) => item.assignment.status === "ASSIGNED" && !item.stale) ?? list[0];
        if (firstOpen) void open(firstOpen.assignment.id);
      })
      .catch((failure: unknown) => { if (active) setError(describeError(failure)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [token]);

  async function refresh(): Promise<void> {
    const [list, ideaList] = await Promise.all([reviewerApi.assignments(), reviewerApi.ideas().catch(() => [] as TopicIdea[])]);
    setAssignments(list); setIdeas(ideaList);
    if (selectedId) await open(selectedId);
  }

  async function open(id: string): Promise<void> {
    const value = await reviewerApi.assignment(id);
    setSelectedId(id); setDetail(value); setRuns([]); setOpinion(""); setScores(emptyScores); setDecision("PASS"); setCompliancePassed(false);
    const assist = await reviewerApi.assistRuns(id).catch(() => [] as AssistRun[]);
    setRuns(assist);
  }

  async function login(event: FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try {
      const value = await reviewerApi.login(credentials.email.trim(), credentials.password);
      storeToken(value.token); setToken(value.token); setIdentity(value.reviewer); setStatus(value.status); setScreen("workbench"); setCredentials({ ...credentials, password: "" });
    } catch (failure) {
      const reason = failure instanceof ReviewerApiError ? failure.message : "登录失败";
      setError(reason);
      if (failure instanceof ReviewerApiError && failure.code === "REVIEWER_NOT_ACTIVATED") setScreen("activate");
    } finally { setBusy(false); }
  }

  async function activate(event: FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try {
      const result = await reviewerApi.activate(credentials.email.trim(), credentials.inviteCode.trim(), credentials.password);
      setNotice(result.message); setScreen("login"); setCredentials({ ...credentials, password: "", inviteCode: "" });
    } catch (failure) { setError(describeError(failure)); } finally { setBusy(false); }
  }

  async function logout(): Promise<void> {
    try { await reviewerApi.logout(); } catch { /* Session may already be gone. */ }
    finally { clearToken(); setToken(null); setIdentity(null); setDetail(null); setScreen("login"); }
  }

  async function runAssist(): Promise<void> {
    if (!detail) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await reviewerApi.runAssist(detail.assignment.id);
      setRuns(await reviewerApi.assistRuns(detail.assignment.id));
      setNotice("已生成辅审建议；建议只作参考，不改变审批状态。");
    } catch (failure) { setError(describeError(failure)); } finally { setBusy(false); }
  }

  async function submitDecision(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!detail) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await reviewerApi.decide(detail.assignment.id, { decision, scores, compliancePassed, opinion });
      setNotice(decision === "PASS" ? "已提交通过结论；管理员可继续试玩与发布。" : decision === "REVISE" ? "已退回修订；新版本需要重新分稿。" : "已提交拒绝结论。");
      await refresh();
    } catch (failure) { setError(describeError(failure)); } finally { setBusy(false); }
  }

  async function submitIdea(event: FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try {
      await reviewerApi.createIdea(ideaForm);
      setNotice("题材简投已提交；管理员批准后会生成完整汤稿草稿。");
      setIdeaForm({ ...ideaForm, title: "", hook: "", proof: "", authorNote: "" });
      setIdeas(await reviewerApi.ideas());
    } catch (failure) { setError(describeError(failure)); } finally { setBusy(false); }
  }

  const openTasks = useMemo(() => assignments.filter((item) => item.assignment.status === "ASSIGNED" && !item.stale), [assignments]);
  const history = useMemo(() => assignments.filter((item) => item.assignment.status !== "ASSIGNED" || item.stale), [assignments]);
  const latestRun = runs[0];

  if (screen !== "workbench" || !token || !identity) {
    return <main className="login-shell">
      <section className="login-card">
        <div className="eyebrow">INVITED REVIEWER ONLY</div>
        <h1>谜汤 · 独立审查台</h1>
        <p className="security-callout">仅限受邀且已授权的审查员。审查台与玩家端、管理端完全分离：这里没有模型配置、授权、发布、下架或回滚入口。</p>
        <div className="tabs">
          <button className={screen === "login" ? "active" : ""} onClick={() => { setScreen("login"); setError(""); }}>登录</button>
          <button className={screen === "activate" ? "active" : ""} onClick={() => { setScreen("activate"); setError(""); }}>激活邀请</button>
        </div>
        {error && <div className="message error" role="alert">{error}</div>}
        {notice && <div className="message success" role="status">{notice}</div>}
        {screen === "activate" ? <form className="stack" onSubmit={activate} data-testid="activate-form">
          <label>邀请邮箱<input type="email" required autoComplete="email" value={credentials.email} onChange={(event) => setCredentials({ ...credentials, email: event.target.value })} /></label>
          <label>邀请码<input required value={credentials.inviteCode} onChange={(event) => setCredentials({ ...credentials, inviteCode: event.target.value })} /></label>
          <label>设置密码（至少 12 位）<input type="password" required minLength={12} autoComplete="new-password" value={credentials.password} onChange={(event) => setCredentials({ ...credentials, password: event.target.value })} /></label>
          <button className="primary" disabled={busy}>{busy ? "激活中…" : "激活邀请"}</button>
          <p className="fine-print">激活后仍需管理员授权才能进入工作台。邀请码由管理员通过外部渠道交付，不会出现在玩家端。</p>
        </form> : <form className="stack" onSubmit={login} data-testid="login-form">
          <label>审查员邮箱<input type="email" required autoComplete="username" value={credentials.email} onChange={(event) => setCredentials({ ...credentials, email: event.target.value })} /></label>
          <label>密码<input type="password" required autoComplete="current-password" value={credentials.password} onChange={(event) => setCredentials({ ...credentials, password: event.target.value })} /></label>
          <button className="primary" disabled={busy}>{busy ? "验证中…" : "进入审查台"}</button>
          <p className="fine-print">审查员的会话独立于玩家与管理会话；被暂停或撤销后旧会话立即失效。</p>
        </form>}
      </section>
    </main>;
  }

  return <div className="reviewer-shell">
    <header className="topbar">
      <div><span className="eyebrow">REVIEW WORKSPACE</span><h1>谜汤 · 独立审查台</h1></div>
      <div className="account"><span>{identity.displayName} · {identity.email} · {status ? statusLabels[status] : ""}</span><button className="quiet" onClick={() => void logout()} disabled={busy}>退出</button></div>
    </header>
    <div className="boundary-banner">审查边界：只能查看分给你的稿件版本；不参与模型配置、授权、发布、下架与回滚。</div>
    <nav className="tabs" aria-label="审查栏目">
      {([["tasks", `待办（${openTasks.length}）`], ["history", "历史结论"], ["ideas", "题材简投"]] as const).map(([value, label]) => <button key={value} className={tab === value ? "active" : ""} onClick={() => setTab(value)}>{label}</button>)}
    </nav>
    <main className="content">
      {error && <div className="message error" role="alert">{error}</div>}
      {notice && <div className="message success" role="status">{notice}</div>}
      {busy && <div className="loading">正在同步…</div>}

      {tab === "tasks" && <div className="workbench-grid">
        <aside className="assignment-list">
          {openTasks.map((item) => <button key={item.assignment.id} className={`puzzle-select ${selectedId === item.assignment.id ? "selected" : ""}`} onClick={() => void open(item.assignment.id)} data-testid={`task-${item.assignment.id}`}>
            <span>{item.title}</span><code>v{item.assignment.puzzleVersion} · 分稿 {formatTime(item.assignment.assignedAt)}</code>
            <span className="status">待审</span>
          </button>)}
          {openTasks.length === 0 && <div className="empty">暂无待办。管理员分稿后会出现在这里。</div>}
        </aside>
        <div className="assignment-main">
          {!detail && <div className="empty">请选择一份待审稿件。</div>}
          {detail && <section className="panel" data-testid="assignment-detail">
            <div className="puzzle-title"><div><h2>{detail.puzzle?.title ?? "稿件"}</h2><code>{detail.assignment.puzzleId} · v{detail.assignment.puzzleVersion}</code></div><span className="status">{assignmentLabels[detail.assignment.status]}</span></div>
            {detail.stale ? <div className="message error">该分稿已过期（{detail.staleReason === "VERSION_CHANGED" ? "稿件已生成新版本" : detail.staleReason === "CONTENT_CHANGED" ? "内容哈希已变化" : "稿件已不存在"}）。请等待管理员重新分稿；结论仅作追溯。</div> : detail.puzzle && <>
              <h3>汤面</h3><p className="surface">{detail.puzzle.surface}</p>
              <h3>完整汤底（仅审查可见）</h3><p className="surface">{detail.puzzle.solution}</p>
              <details><summary>汤眼、提示与问题策略</summary><pre>{JSON.stringify({ eyes: detail.puzzle.eyes, hints: detail.puzzle.hints, questionPolicies: detail.puzzle.questionPolicies, testCases: detail.puzzle.testCases }, null, 2)}</pre></details>
              <details><summary>Fact Graph 与叙事</summary><pre>{JSON.stringify({ factGraph: detail.puzzle.factGraph, narrative: detail.puzzle.narrative, rights: detail.puzzle.rights }, null, 2)}</pre></details>
              <h3>自动检查结果（v{detail.assignment.puzzleVersion}）</h3>
              {"autoCheck" in detail && detail.autoCheck ? <ul className="issue-list">{(detail.autoCheck as { issues: { path: string; code: string; message: string }[] }).issues.map((issue, index) => <li key={index}><code>{issue.path}</code><span>{issue.code}</span>{issue.message}</li>)}{((detail.autoCheck as { issues: unknown[] }).issues.length === 0) && <li>自动检查未发现问题。</li>}</ul> : <p className="fine-print">该版本暂无自动检查记录。</p>}

              <div className="assist-block" data-testid="assist-block">
                <div className="section-heading"><div><h3>内容辅审建议</h3><p>建议由服务端配置的辅审模型或本地规则产生，只作复核依据，不改变审批与发布状态。</p></div><button className="secondary small" disabled={busy} onClick={() => void runAssist()}>{busy ? "分析中…" : "生成建议"}</button></div>
                {!latestRun && <p className="fine-print">尚未生成建议。可以基于稿件内容请求一次辅审。</p>}
                {latestRun && <div className="assist-run">
                  <p className="fine-print">配置 v{latestRun.configVersion} · {latestRun.provider}/{latestRun.model} · {latestRun.mode === "remote" ? "远程" : "本地"} · {formatTime(latestRun.at)}</p>
                  {latestRun.degraded && <div className="message error">已降级：{latestRun.degraded.code} · {latestRun.degraded.message}</div>}
                  <p className="fine-print">外发字段：{latestRun.fields.join("、") || "无"}；保留本机：{latestRun.redactedFields.join("、") || "无"}</p>
                  <ul className="issue-list">{(latestRun.suggestions ?? []).map((item) => <li key={item.id} className={`suggestion-${item.severity}`}><code>{item.kind}</code><span>{item.field}</span>{item.message}<small>{item.basis.rule} · {item.basis.evidence}</small></li>)}{latestRun.suggestions.length === 0 && <li>未发现问题。</li>}</ul>
                </div>}
              </div>

              <form className="stack decision-form" onSubmit={submitDecision} data-testid="decision-form">
                <h3>提交审查结论</h3>
                <label>结论<select data-testid="decision-select" value={decision} onChange={(event) => setDecision(event.target.value as typeof decision)}><option value="PASS">通过（进入真实规则试玩）</option><option value="REVISE">退回修订</option><option value="REJECT">拒绝</option></select></label>
                <div className="score-grid">{Object.entries(REVIEW_MAXIMUMS).map(([key, maximum]) => <label key={key}>{scoreNames[key as keyof ReviewScores]} / {maximum}<input type="number" min={0} max={maximum} value={scores[key as keyof ReviewScores]} onChange={(event) => setScores({ ...scores, [key]: Number(event.target.value) })} /></label>)}</div>
                <strong>总分：{total(scores)} / 100（通过需 ≥80 且合规 ≥8 并勾选合规通过）</strong>
                <label className="check-line"><input type="checkbox" checked={compliancePassed} onChange={(event) => setCompliancePassed(event.target.checked)} />合规审核通过</label>
                <label>审查意见（至少 10 字，将写入审计）<textarea data-testid="opinion" required rows={5} value={opinion} onChange={(event) => setOpinion(event.target.value)} placeholder="指出具体问题与修改方向；通过时说明可推理路径是否成立。" /></label>
                <button className="primary" data-testid="decision-submit" disabled={busy || opinion.trim().length < 10}>{busy ? "提交中…" : "提交结论"}</button>
                <p className="fine-print">结论只对 v{detail.assignment.puzzleVersion} 生效；稿件一旦保存新版本，本结论自动失效。</p>
              </form>
            </>}
          </section>}
        </div>
      </div>}

      {tab === "history" && <section className="panel">
        <h3>历史结论</h3>
        <p className="fine-print">已撤回、已作出结论或版本已变化的记录只用于追溯，不能再次提交意见。</p>
        <div className="table-wrap"><table><thead><tr><th>稿件</th><th>版本</th><th>结论</th><th>时间</th><th>时效</th></tr></thead><tbody>
          {history.map((item) => <tr key={item.assignment.id}><td>{item.title}</td><td>v{item.assignment.puzzleVersion}</td><td>{assignmentLabels[item.assignment.status]}</td><td>{item.assignment.decidedAt ? formatTime(item.assignment.decidedAt) : formatTime(item.assignment.assignedAt)}</td><td>{item.assignment.status === "ASSIGNED" ? "版本已变化 · 仅追溯" : "仅追溯"}</td></tr>)}
          {history.length === 0 && <tr><td colSpan={5}>暂无历史结论。</td></tr>}
        </tbody></table></div>
      </section>}

      {tab === "ideas" && <div className="host-layout">
        <section className="panel">
          <h3>提交题材简投</h3>
          <form className="stack" onSubmit={submitIdea}>
            <label>题名<input required value={ideaForm.title} onChange={(event) => setIdeaForm({ ...ideaForm, title: event.target.value })} /></label>
            <label>故事钩子<textarea required rows={4} value={ideaForm.hook} onChange={(event) => setIdeaForm({ ...ideaForm, hook: event.target.value })} /></label>
            <label>目标情绪<input required value={ideaForm.targetEmotion} onChange={(event) => setIdeaForm({ ...ideaForm, targetEmotion: event.target.value })} /></label>
            <div className="form-grid three"><label>难度<select value={ideaForm.difficulty} onChange={(event) => setIdeaForm({ ...ideaForm, difficulty: event.target.value })}><option value="beginner">入门</option><option value="easy">简单</option><option value="medium">中等</option><option value="hard">困难</option><option value="hell">地狱</option></select></label><label>口味<select value={ideaForm.taste} onChange={(event) => setIdeaForm({ ...ideaForm, taste: event.target.value })}>{["clear", "warm", "red", "black"].map((value) => <option key={value}>{value}</option>)}</select></label><label>分级<select value={ideaForm.ageRating} onChange={(event) => setIdeaForm({ ...ideaForm, ageRating: event.target.value })}><option value="ALL">全年龄</option><option value="12+">12+</option><option value="16+">16+</option><option value="18+">18+</option></select></label></div>
            <label>来源<select value={ideaForm.sourceType} onChange={(event) => setIdeaForm({ ...ideaForm, sourceType: event.target.value })}><option value="original">原创</option><option value="licensed">已授权</option><option value="adapted">改编</option></select></label>
            <label>版权证明<textarea required rows={3} value={ideaForm.proof} onChange={(event) => setIdeaForm({ ...ideaForm, proof: event.target.value })} /></label>
            <label>作者备注<textarea rows={3} value={ideaForm.authorNote} onChange={(event) => setIdeaForm({ ...ideaForm, authorNote: event.target.value })} /></label>
            <button className="primary" disabled={busy}>{busy ? "提交中…" : "提交简投"}</button>
          </form>
        </section>
        <section className="panel">
          <h3>我的简投</h3>
          {ideas.length === 0 && <div className="empty">还没有提交过题材。</div>}
          {ideas.map((idea) => <article className="audit-card" key={idea.id} data-testid={`idea-${idea.id}`}><div><strong>{idea.title}</strong><span>{idea.status} · {formatTime(idea.createdAt)}</span></div><p className="surface">{idea.hook}</p></article>)}
        </section>
      </div>}
    </main>
  </div>;
}
