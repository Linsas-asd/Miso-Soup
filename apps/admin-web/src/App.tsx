import { useEffect, useMemo, useState, type FormEvent } from "react";
import { samplePuzzle } from "../../../packages/domain/src/sample-puzzle.ts";
import type { PlaytestTranscriptItem, ReviewScores, TopicIdea } from "../../../packages/domain/src/knowledge.ts";
import type { JudgeOutcome, PuzzlePackage, PuzzleStatus, ValidationIssue } from "../../../packages/domain/src/types.ts";
import type { AdminAuditAction, AdminAuditEntry, AdminIdentity, AdminUser } from "../../../packages/admin-contracts/src/index.ts";
import { PuzzleEditor } from "./PuzzleEditor.tsx";
import { ReviewersPanel } from "./ReviewersPanel.tsx";
import { AssistPanel } from "./AssistPanel.tsx";
import { describeError, formatTime, statusNames } from "./format.ts";
import { adminApi, ApiError, clearToken, storeToken, storedToken, type AdminAccountSummary, type HostConfigVersion, type PublicHostConfig, type StoredKnowledgeRecord } from "./api.ts";

type Tab = "ideas" | "workbench" | "reviewers" | "assist" | "host" | "audit" | "users" | "security";
type Action = "auto-check" | "human-review" | "playtest" | "approve" | "publish" | "deprecate" | "rollback";

const auditNames: Record<AdminAuditAction, string> = {
  CREATE_DRAFT: "创建草稿", SAVE_DRAFT: "保存新版本", SUBMIT_PUZZLE: "提交审核", AUTO_CHECK_PUZZLE: "自动检查", HUMAN_REVIEW_PUZZLE: "人工审核", PLAYTEST_PUZZLE: "真实规则试玩",
  APPROVE_PUZZLE: "批准题目", PUBLISH_PUZZLE: "发布题目", DEPRECATE_PUZZLE: "下架题目", ROLLBACK_PUZZLE: "回滚版本", CREATE_IDEA: "创建简投", APPROVE_IDEA: "批准简投", REJECT_IDEA: "拒绝简投",
  ADMIN_BOOTSTRAP: "首个管理员开通", ADMIN_PASSWORD_CHANGE: "修改管理员密码", ADMIN_REVOKE_SESSIONS: "撤销管理员会话",
  HOST_CONFIG_CREATE: "新增主持配置", HOST_CONFIG_TEST: "测试主持连接", HOST_CONFIG_ACTIVATE: "启用主持配置", HOST_CONFIG_ROLLBACK: "回滚主持配置",
  REVIEWER_INVITE: "邀请审查员", REVIEWER_APPLICATION_REJECT: "拒绝审查申请", REVIEWER_ACTIVATE: "审查员激活账号", REVIEWER_AUTHORIZE: "授权审查员",
  REVIEWER_PAUSE: "暂停审查员", REVIEWER_REVOKE: "撤销审查员", REVIEWER_ASSIGN: "审查分稿", REVIEWER_TRANSFER: "审查转派", REVIEWER_WITHDRAW: "撤回分稿",
  REVIEWER_DECISION: "审查结论", ASSIST_CONFIG_CREATE: "新增辅审配置", ASSIST_CONFIG_TEST: "测试辅审连接", ASSIST_CONFIG_ACTIVATE: "启用辅审配置",
  ASSIST_CONFIG_ROLLBACK: "回滚辅审配置", ASSIST_RUN: "生成辅审建议",
};
const actionNames: Record<Action, string> = { "auto-check": "运行自动校验", "human-review": "提交人工审核", playtest: "运行真实规则试玩", approve: "批准题目", publish: "发布题目", deprecate: "下架题目", rollback: "回滚版本" };
const answerNames: Record<JudgeOutcome, string> = { YES: "是", NO: "否", UNDETERMINED: "未知", IRRELEVANT: "无关", REPHRASE: "需改写" };
const REVIEW_MAXIMUMS: Readonly<Record<keyof ReviewScores, number>> = { logic: 25, deducibility: 20, twist: 15, answerStability: 15, narrative: 10, compliance: 10, replayability: 5 };
const emptyScores: ReviewScores = { logic: 0, deducibility: 0, twist: 0, answerStability: 0, narrative: 0, compliance: 0, replayability: 0 };
const scoreNames: Record<keyof ReviewScores, string> = { logic: "逻辑自洽", deducibility: "可推理性", twist: "反转质量", answerStability: "回答稳定性", narrative: "叙事语言", compliance: "合规分级", replayability: "可复玩性" };
const starter = JSON.stringify({ ...samplePuzzle, id: "puz_new_draft", title: "新建海龟汤", status: "DRAFT" }, null, 2);

function reviewTotal(scores: ReviewScores): number { return Object.values(scores).reduce((total, value) => total + value, 0); }
function availableActions(status: PuzzleStatus): Action[] {
  const transitions: Record<PuzzleStatus, Action[]> = {
    IDEA: [], DRAFT: ["auto-check"], AUTO_CHECKING: [], REVISION_REQUIRED: ["auto-check"], HUMAN_REVIEW: ["human-review"], PLAYTEST: ["playtest", "approve", "human-review"],
    APPROVED: ["publish", "human-review"], PUBLISHED: ["deprecate"], DEPRECATED: ["rollback"], ROLLED_BACK: [],
  };
  return transitions[status];
}

export function App() {
  const [token, setToken] = useState<string | null>(storedToken);
  const [admin, setAdmin] = useState<AdminIdentity | null>(null);
  const [tab, setTab] = useState<Tab>("workbench");
  const [puzzles, setPuzzles] = useState<PuzzlePackage[]>([]);
  const [ideas, setIdeas] = useState<TopicIdea[]>([]);
  const [audit, setAudit] = useState<AdminAuditEntry[]>([]);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [usersError, setUsersError] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [editor, setEditor] = useState<PuzzlePackage | null>(null);
  const [record, setRecord] = useState<StoredKnowledgeRecord | null>(null);
  const [draftJson, setDraftJson] = useState(starter);
  const [createReason, setCreateReason] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [reason, setReason] = useState("");
  const [idea, setIdea] = useState({ title: "", hook: "", targetEmotion: "", difficulty: "beginner" as TopicIdea["difficulty"], taste: "warm" as TopicIdea["taste"], ageRating: "ALL" as TopicIdea["ageRating"], sourceType: "original" as TopicIdea["sourceType"], proof: "", authorNote: "", authorLabel: "" });
  const [action, setAction] = useState<{ kind: Action; id: string } | null>(null);
  const [scores, setScores] = useState<ReviewScores>(emptyScores);
  const [reviewDecision, setReviewDecision] = useState<"PASS" | "REVISE" | "REJECT">("PASS");
  const [compliancePassed, setCompliancePassed] = useState(false);
  const [reviewer, setReviewer] = useState("");
  const [playtester, setPlaytester] = useState("");
  const [feedback, setFeedback] = useState("");
  const [playQuestions, setPlayQuestions] = useState("");
  const [expectedOutcomes, setExpectedOutcomes] = useState("");
  const [targetVersion, setTargetVersion] = useState(1);
  const [ideaDecision, setIdeaDecision] = useState<{ idea: TopicIdea; decision: "APPROVED" | "REJECTED" } | null>(null);
  const [playFinal, setPlayFinal] = useState("");
  const [result, setResult] = useState<Record<string, unknown> | null>(null);
  const [issues, setIssues] = useState<ValidationIssue[]>([]);
  const [transcript, setTranscript] = useState<PlaytestTranscriptItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [hostConfig, setHostConfig] = useState<PublicHostConfig | null>(null);
  const [hostResolved, setHostResolved] = useState<HostConfigVersion | null>(null);
  const [accounts, setAccounts] = useState<AdminAccountSummary[]>([]);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [role, setRole] = useState<"owner" | "operator">("operator");
  const [hostDraft, setHostDraft] = useState({ label: "备用主持配置", provider: "local-policy", model: "local-policy-v1", baseUrl: "", timeoutMs: 5000, narration: true, question: true, apiKey: "", note: "" });
  const [security, setSecurity] = useState({ currentPassword: "", newPassword: "" });
  const [securityReason, setSecurityReason] = useState("管理员安全操作");
  const [securityConfirmation, setSecurityConfirmation] = useState("");
  const [hostReason, setHostReason] = useState("切换主持配置");
  const [hostConfirmation, setHostConfirmation] = useState("");
  const [testResult, setTestResult] = useState<Record<string, unknown> | null>(null);
  const [bootstrapForm, setBootstrapForm] = useState({ open: false, email: "", password: "", displayName: "", token: "" });

  useEffect(() => {
    const expired = () => { setToken(null); setAdmin(null); setError("管理会话已失效，请重新登录。"); };
    window.addEventListener("admin:unauthorized", expired);
    return () => window.removeEventListener("admin:unauthorized", expired);
  }, []);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (action) { setAction(null); return; }
      if (ideaDecision) setIdeaDecision(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [action, ideaDecision]);
  useEffect(() => {
    if (!token) { setAdmin(null); return; }
    let active = true;
    setLoading(true); setUsersError("");
    Promise.all([
      adminApi.me(), adminApi.puzzles(), adminApi.ideas(), adminApi.audit(),
      adminApi.users().catch((reason: unknown) => { if (active) setUsersError(`玩家目录加载失败：${describeError(reason)}`); return [] as AdminUser[]; }),
      adminApi.hostConfig().catch(() => null),
      adminApi.accounts().catch(() => [] as AdminAccountSummary[]),
    ]).then(([identity, puzzleList, ideaList, auditList, userList, host, accountList]) => {
      if (!active) return;
      setAdmin(identity.admin); setPuzzles(puzzleList); setIdeas(ideaList); setAudit(auditList); setUsers(userList);
      setRole(identity.role); setSessionEpoch(identity.epoch); setAccounts(accountList);
      if (host) { setHostConfig(host.document); setHostResolved(host.resolved); }
      if (!selectedId && puzzleList[0]) void openPuzzle(puzzleList[0].id);
    }).catch((reason: unknown) => { if (active) setError(describeError(reason)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [token]);

  const selected = useMemo(() => puzzles.find((puzzle) => puzzle.id === selectedId) ?? null, [puzzles, selectedId]);
  async function refresh(): Promise<void> {
    const [puzzleList, ideaList, auditList] = await Promise.all([adminApi.puzzles(), adminApi.ideas(), adminApi.audit()]);
    setPuzzles(puzzleList); setIdeas(ideaList); setAudit(auditList);
    if (selectedId) await openPuzzle(selectedId);
  }
  async function openPuzzle(id: string): Promise<void> {
    const response = await adminApi.puzzle(id);
    setSelectedId(id); setEditor(response.puzzle); setRecord(response.record); setResult(null); setIssues([]); setTranscript([]); setReason(""); setConfirmation("");
  }
  async function login(event: FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try { const value = await adminApi.login(email.trim(), password); storeToken(value.token); setToken(value.token); setPassword(""); setNotice(`欢迎，${value.admin.email}`); }
    catch (reason) { setError(describeError(reason)); } finally { setBusy(false); }
  }
  async function runBootstrap(event: FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try {
      const value = await adminApi.bootstrap(bootstrapForm.email.trim(), bootstrapForm.password, bootstrapForm.displayName.trim(), bootstrapForm.token);
      storeToken(value.token); setToken(value.token); setPassword(""); setNotice("首个管理员已开通。请立即记录登录方式并撤销开通令牌。");
      setBootstrapForm({ open: false, email: "", password: "", displayName: "", token: "" });
    } catch (reason) { setError(describeError(reason)); } finally { setBusy(false); }
  }
  async function logout(): Promise<void> {
    setBusy(true); setError("");
    try { await adminApi.logout(); } catch (reason) { setError(describeError(reason)); }
    finally { clearToken(); setToken(null); setAdmin(null); setPassword(""); setBusy(false); }
  }
  async function createDraft(event: FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try {
      const value: unknown = JSON.parse(draftJson);
      const created = await adminApi.createDraft(value, createReason, confirmation) as PuzzlePackage;
      setNotice("草稿已创建，可继续结构化编辑。"); setCreateReason(""); setConfirmation(""); await refresh(); await openPuzzle(created.id);
    } catch (reason) { setError(reason instanceof SyntaxError ? "JSON 格式错误，请检查题库内容。" : describeError(reason)); } finally { setBusy(false); }
  }
  async function saveDraft(): Promise<void> {
    if (!editor) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const saved = await adminApi.saveDraft(editor.id, editor, reason, confirmation) as PuzzlePackage;
      setNotice(`已保存 v${saved.version}；旧版本仍保留在知识库。`); await refresh();
    } catch (reason) { setError(describeError(reason)); } finally { setBusy(false); }
  }
  async function createIdea(event: FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try {
      await adminApi.createIdea(idea, createReason, confirmation);
      setNotice("题材简投已创建。批准后将自动生成完整汤稿草稿。"); setCreateReason(""); setConfirmation(""); setIdea({ ...idea, title: "", hook: "", targetEmotion: "", proof: "", authorNote: "" }); await refresh();
    } catch (reason) { setError(describeError(reason)); } finally { setBusy(false); }
  }
  async function decideIdea(value: TopicIdea, decision: "APPROVED" | "REJECTED"): Promise<void> {
    setBusy(true); setError(""); setNotice("");
    try {
      const response = await adminApi.decideIdea(value.id, decision, reason, confirmation) as { idea: TopicIdea; puzzle?: PuzzlePackage };
      setNotice(decision === "APPROVED" ? "简投已批准并生成汤稿。" : "简投已拒绝。"); setIdeaDecision(null); setReason(""); setConfirmation(""); await refresh();
      if (response.puzzle) { setTab("workbench"); await openPuzzle(response.puzzle.id); }
    } catch (reason) { setError(describeError(reason)); } finally { setBusy(false); }
  }
  function openIdeaDecision(value: TopicIdea, decision: "APPROVED" | "REJECTED"): void {
    setIdeaDecision({ idea: value, decision }); setReason(""); setConfirmation(""); setError("");
  }
  function openAction(kind: Action, id: string): void {    const puzzle = puzzles.find((candidate) => candidate.id === id);
    setAction({ kind, id }); setReason(""); setConfirmation(""); setResult(null); setIssues([]); setTranscript([]); setScores(emptyScores); setCompliancePassed(false);
    setPlayQuestions(puzzle?.testCases.slice(0, 30).map((test) => test.question).join("\n") ?? "");
    setExpectedOutcomes(puzzle?.testCases.slice(0, 30).map((test) => test.expectedOutcome).join("\n") ?? "");
    setTargetVersion(record?.publishedVersions[0]?.version ?? 1);
    setPlayFinal(editor?.solution ?? "");
  }
  async function performAction(event: FormEvent): Promise<void> {
    event.preventDefault(); if (!action) return;
    setBusy(true); setError(""); setNotice("");
    try {
      let payload: Record<string, unknown> = {};
      if (action.kind === "human-review") payload = { reviewer, decision: reviewDecision, compliancePassed, scores };
      if (action.kind === "playtest") {
        const questions = playQuestions.split("\n").map((value) => value.trim()).filter(Boolean);
        const expected = expectedOutcomes.split("\n").map((value) => value.trim()).filter(Boolean);
        payload = { questions, expectedOutcomes: expected, playtester, feedback, finalAnswer: playFinal };
      }
      if (action.kind === "rollback") payload = { targetVersion };
      const response = await adminApi.transition(action.id, action.kind, reason, confirmation, payload) as Record<string, unknown>;
      setResult(response);
      if (Array.isArray(response.issues)) setIssues(response.issues as ValidationIssue[]);
      if (Array.isArray(response.transcript)) setTranscript(response.transcript as PlaytestTranscriptItem[]);
      setNotice(`${actionNames[action.kind]}已执行。`); setConfirmation(""); await refresh(); setAction(null);
    } catch (reason) { setError(describeError(reason)); } finally { setBusy(false); }
  }

  async function refreshHost(): Promise<void> {
    const host = await adminApi.hostConfig();
    setHostConfig(host.document); setHostResolved(host.resolved);
  }
  async function createHostVersion(event: FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try {
      await adminApi.createHostConfig({
        label: hostDraft.label, provider: hostDraft.provider, model: hostDraft.model,
        ...(hostDraft.baseUrl.trim() ? { baseUrl: hostDraft.baseUrl.trim() } : {}),
        capabilities: [...(hostDraft.narration ? ["narration"] : []), ...(hostDraft.question ? ["question"] : [])],
        timeoutMs: hostDraft.timeoutMs, enabled: true, note: hostDraft.note,
        ...(hostDraft.apiKey.trim() ? { apiKey: hostDraft.apiKey.trim() } : {}),
      }, hostReason, hostConfirmation);
      setNotice("已保存新的主持配置版本；启用后新局生效，旧局保持原版本。");
      setHostDraft({ ...hostDraft, apiKey: "", note: "" }); setHostConfirmation(""); await refreshHost();
    } catch (reason) { setError(describeError(reason)); } finally { setBusy(false); }
  }
  async function testHost(version: number): Promise<void> {
    setBusy(true); setError(""); setNotice("");
    try { setTestResult(await adminApi.testHostConfig(version, hostReason, hostConfirmation) as Record<string, unknown>); setNotice("连接测试已记录到审计日志。"); }
    catch (reason) { setError(describeError(reason)); } finally { setBusy(false); }
  }
  async function activateHost(version: number, rollback = false): Promise<void> {
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await (rollback ? adminApi.rollbackHostConfig(hostReason, hostConfirmation) : adminApi.activateHostConfig(version, hostReason, hostConfirmation)) as { activeVersion: number };
      setNotice(`主持配置已切换到 v${result.activeVersion}；新局绑定该版本，进行中的旧局继续使用原版本。`);
      setHostConfirmation(""); await refreshHost();
    } catch (reason) { setError(describeError(reason)); } finally { setBusy(false); }
  }
  async function changePassword(event: FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try {
      const result = await adminApi.changePassword(security.currentPassword, security.newPassword, securityReason, securityConfirmation) as { token: string };
      if (result.token) storeToken(result.token);
      setNotice("密码已更新，其他会话已全部撤销。"); setSecurity({ currentPassword: "", newPassword: "" }); setSecurityConfirmation("");
    } catch (reason) { setError(describeError(reason)); } finally { setBusy(false); }
  }
  async function revokeSessions(): Promise<void> {
    setBusy(true); setError(""); setNotice("");
    try {
      await adminApi.revokeSessions(securityReason, securityConfirmation);
      clearToken(); setToken(null); setAdmin(null);
      setNotice("全部管理会话已撤销，请重新登录。");
    } catch (reason) { setError(describeError(reason)); } finally { setBusy(false); }
  }
  async function revokeAccount(id: string): Promise<void> {
    setBusy(true); setError(""); setNotice("");
    try { await adminApi.revokeAccount(id, securityReason, securityConfirmation); setNotice("该管理员的会话已撤销。"); setAccounts(await adminApi.accounts()); }
    catch (reason) { setError(describeError(reason)); } finally { setBusy(false); }
  }

  if (!token || !admin) return <main className="login-shell"><section className="login-card">
    <div className="eyebrow">RESTRICTED OPERATIONS</div><h1>谜汤 · 策划者工作台</h1><p className="security-callout">仅供授权管理员通过独立管理网或 VPN 访问。管理令牌不会写入玩家桌面存档。</p>
    <form onSubmit={login} className="stack"><label>管理员邮箱<input type="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} required /></label><label>管理员密码<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label>{error && <div className="message error" role="alert">{error}</div>}{notice && <div className="message success" role="status">{notice}</div>}<button className="primary" disabled={busy}>{busy ? "正在验证…" : "进入管理网"}</button></form>
    {bootstrapForm.open ? <form className="stack bootstrap-form" onSubmit={runBootstrap}><h2>开通首个管理员</h2><p className="fine-print">仅在尚未创建任何管理员时可用，需要部署方配置的一次性开通令牌。开通后请立即移除该令牌。</p><label>管理员邮箱<input type="email" required value={bootstrapForm.email} onChange={(event) => setBootstrapForm({ ...bootstrapForm, email: event.target.value })} /></label><label>显示名称<input value={bootstrapForm.displayName} onChange={(event) => setBootstrapForm({ ...bootstrapForm, displayName: event.target.value })} /></label><label>管理员密码（至少 12 位）<input type="password" required minLength={12} value={bootstrapForm.password} onChange={(event) => setBootstrapForm({ ...bootstrapForm, password: event.target.value })} /></label><label>一次性开通令牌<input type="password" required value={bootstrapForm.token} onChange={(event) => setBootstrapForm({ ...bootstrapForm, token: event.target.value })} /></label><div className="inline-actions"><button type="button" className="quiet" onClick={() => setBootstrapForm({ ...bootstrapForm, open: false })}>返回登录</button><button className="primary" disabled={busy}>{busy ? "正在开通…" : "开通并登录"}</button></div></form> : <>
      <p className="fine-print">管理员仅由部署环境或一次性开通令牌创建，无公开注册或提权入口。会话令牌仅暂存于本页 sessionStorage。</p>
      <button type="button" className="quiet small bootstrap-toggle" onClick={() => { setBootstrapForm({ ...bootstrapForm, open: true }); setError(""); }}>首次部署？开通首个管理员</button>
    </>}
  </section></main>;

  const editable = editor && ["DRAFT", "REVISION_REQUIRED", "DEPRECATED", "ROLLED_BACK"].includes(editor.status);
  const latestAutoCheck = record?.autoChecks?.at(-1);
  const actions = selected ? availableActions(selected.status) : [];
  return <div className="admin-shell">
    <header className="topbar"><div><span className="eyebrow">ADMIN / VPN ONLY</span><h1>谜汤独立管理网 · 策划者工作台</h1></div><div className="account"><span>{admin.email}</span><button className="quiet" onClick={() => void logout()} disabled={busy}>退出会话</button></div></header>
    <div className="boundary-banner">独立管理边界：完整汤底、Fact Graph、版权证明和审核证据仅在本应用显示；玩家端只接收已发布安全投影。</div>
    <nav className="tabs" aria-label="管理栏目">{([["workbench", "题库工作台"], ["ideas", "题材简投"], ["reviewers", "受邀审查员"], ["assist", "征集与审查辅助"], ["host", "主持配置"], ["audit", "审计日志"], ["users", "玩家目录（只读）"], ["security", "账号与会话"]] as [Tab, string][]).map(([value, label]) => <button key={value} className={tab === value ? "active" : ""} onClick={() => setTab(value)}>{label}</button>)}</nav>
    <main className="content">{error && <div className="message error" role="alert">{error}</div>}{notice && <div className="message success" role="status">{notice}</div>}{loading && <div className="loading">正在同步知识库…</div>}

      {tab === "ideas" && <>
        <section className="section-heading"><div><h2>题材简投</h2><p>先确认故事价值与授权来源，再批准生成完整汤稿。</p></div><span className="count">{ideas.length} 个简投</span></section>
        <div className="idea-layout"><section className="panel"><h3>创建题材简投</h3><form className="stack" onSubmit={createIdea}>
          <div className="form-grid"><label>题名<input required value={idea.title} onChange={(event) => setIdea({ ...idea, title: event.target.value })} /></label><label>作者署名<input required value={idea.authorLabel} onChange={(event) => setIdea({ ...idea, authorLabel: event.target.value })} /></label></div>
          <label>故事钩子<textarea required rows={4} value={idea.hook} onChange={(event) => setIdea({ ...idea, hook: event.target.value })} /></label><label>目标情绪<input required value={idea.targetEmotion} onChange={(event) => setIdea({ ...idea, targetEmotion: event.target.value })} /></label>
          <div className="form-grid three"><label>难度<select value={idea.difficulty} onChange={(event) => setIdea({ ...idea, difficulty: event.target.value as TopicIdea["difficulty"] })}><option value="beginner">入门</option><option value="easy">简单</option><option value="medium">中等</option><option value="hard">困难</option><option value="hell">地狱</option></select></label><label>口味<select value={idea.taste} onChange={(event) => setIdea({ ...idea, taste: event.target.value as TopicIdea["taste"] })}>{["clear", "warm", "red", "black"].map((value) => <option key={value}>{value}</option>)}</select></label><label>年龄分级<select value={idea.ageRating} onChange={(event) => setIdea({ ...idea, ageRating: event.target.value as TopicIdea["ageRating"] })}><option value="ALL">全年龄</option><option value="12+">12+</option><option value="16+">16+</option><option value="18+">18+</option></select></label></div>
          <label>原创 / 授权来源<select value={idea.sourceType} onChange={(event) => setIdea({ ...idea, sourceType: event.target.value as TopicIdea["sourceType"] })}><option value="original">原创</option><option value="licensed">已授权</option><option value="adapted">改编</option></select></label><label>版权证明<textarea required rows={3} value={idea.proof} onChange={(event) => setIdea({ ...idea, proof: event.target.value })} /></label><label>作者备注<textarea rows={3} value={idea.authorNote} onChange={(event) => setIdea({ ...idea, authorNote: event.target.value })} /></label>
          <div className="form-grid"><label>操作原因<input required value={createReason} onChange={(event) => setCreateReason(event.target.value)} /></label><label>操作确认码<input type="password" autoComplete="off" required value={confirmation} onChange={(event) => setConfirmation(event.target.value)} /></label></div><button className="primary" disabled={busy}>创建简投</button>
        </form></section><section className="idea-list">{ideas.map((value) => <article className="puzzle-card" key={value.id}><div className="puzzle-title"><div><h3>{value.title}</h3><code>{value.id} · {value.authorLabel}</code></div><span className="status">{value.status}</span></div><p className="surface">{value.hook}</p><p>目标情绪：{value.targetEmotion} · {value.difficulty} · {value.ageRating}</p><div className="puzzle-footer"><span>{formatTime(value.createdAt)}</span>{value.status === "IDEA" && <div className="inline-actions"><button className="quiet small" disabled={busy} onClick={() => { setReason("批准：故事与授权来源已核验"); setConfirmation(""); }}>准备批准</button><button className="secondary small" disabled={busy} onClick={() => openIdeaDecision(value, "APPROVED")}>批准并生成汤稿</button><button className="quiet small" onClick={() => openIdeaDecision(value, "REJECTED")}>拒绝</button></div>}</div></article>)}{!ideas.length && <div className="empty">暂无题材简投。</div>}</section></div>
        {ideaDecision && <div className="modal-backdrop"><section className="modal" role="dialog" aria-modal="true"><h2>{ideaDecision.decision === "APPROVED" ? "批准" : "拒绝"}简投 · {ideaDecision.idea.title}</h2><form className="stack" onSubmit={(event) => { event.preventDefault(); void decideIdea(ideaDecision.idea, ideaDecision.decision); }}><label>操作原因<input required value={reason} onChange={(event) => setReason(event.target.value)} /></label><label>操作确认码<input type="password" required value={confirmation} onChange={(event) => setConfirmation(event.target.value)} /></label><div className="modal-actions"><button type="button" className="quiet" onClick={() => setIdeaDecision(null)}>取消</button><button className="primary" disabled={busy}>确认</button></div></form></section></div>}
      </>}

      {tab === "workbench" && <>
        <section className="section-heading"><div><h2>题库与发布流程</h2><p>IDEA → DRAFT → AUTO_CHECKING → HUMAN_REVIEW → PLAYTEST → APPROVED → PUBLISHED → DEPRECATED → ROLLED_BACK</p></div><span className="count">{puzzles.length} 题</span></section>
        <div className="workbench-grid"><aside className="puzzle-list">{puzzles.map((puzzle) => <button className={`puzzle-select ${selectedId === puzzle.id ? "selected" : ""}`} key={puzzle.id} onClick={() => void openPuzzle(puzzle.id)}><span>{puzzle.title}</span><code>{puzzle.id} · v{puzzle.version}</code><span className={`status status-${puzzle.status.toLowerCase()}`}>{statusNames[puzzle.status]}</span></button>)}</aside><div className="workbench-main">
          {selected && editor && record ? <>
            <section className="panel workflow-panel"><div className="puzzle-title"><div><h3>{selected.title}</h3><code>{selected.id} · v{selected.version}</code></div><span className={`status status-${selected.status.toLowerCase()}`}>{statusNames[selected.status]}</span></div><p className="surface">{selected.surface}</p><div className="inline-actions workflow-actions">{actions.map((kind) => <button key={kind} className={kind === "publish" ? "primary small" : kind === "deprecate" || kind === "rollback" ? "danger small" : "secondary small"} onClick={() => openAction(kind, selected.id)}>{actionNames[kind]}</button>)}</div>
              <div className="evidence-grid"><div><dt>当前自动检查</dt><dd>{latestAutoCheck ? (latestAutoCheck.version === selected.version ? `${latestAutoCheck.issues.length} 个问题` : "旧版证据已失效") : "未运行"}</dd></div><div><dt>人工审核总分</dt><dd>{record.review ? (record.reviewVersion === selected.version ? `${reviewTotal(record.review.scores)} / 100` : "旧版证据已失效") : "未审核"}</dd></div><div><dt>真实试玩</dt><dd>{record.playtest ? (record.playtestVersion === selected.version ? `${record.playtest.score} 分 · 误判 ${record.playtest.misjudgments}` : "旧版证据已失效") : "未试玩"}</dd></div><div><dt>批准状态</dt><dd>{record.approval?.version === selected.version ? `v${record.approval.version} 已批准` : "未批准或已失效"}</dd></div><div><dt>发布版本</dt><dd>{record.publishedVersions.map((version) => `v${version.version}${record.activePublishedVersion === version.version ? "（当前）" : ""}`).join("、") || "无"}</dd></div></div>
            </section>
            {issues.length > 0 && <section className="panel"><h3>自动校验问题</h3><ul className="issue-list">{issues.map((issue, index) => <li key={index}><code>{issue.path}</code><span>{issue.code}</span>{issue.message}</li>)}</ul></section>}
            {transcript.length > 0 && <section className="panel"><h3>最近真实规则试玩记录</h3><div className="table-wrap"><table><thead><tr><th>问题</th><th>预期</th><th>实际</th><th>命中汤眼</th></tr></thead><tbody>{transcript.map((item, index) => <tr key={index}><td>{item.question}</td><td>{item.expected ? answerNames[item.expected] : "—"}</td><td>{answerNames[item.outcome]}</td><td>{item.eyeIds.join(", ") || "—"}</td></tr>)}</tbody></table></div><details><summary>最终答案、提示与时长</summary><pre>{JSON.stringify({ finalAnswer: record.playtestFinalAnswer, revealedHints: record.playtestHints, metrics: record.playtest }, null, 2)}</pre></details></section>}
            <section className="panel preview-compare" data-testid="preview-compare"><div className="section-heading"><div><h3>普通玩家预览 / 完整审核视图</h3><p>左栏只呈现公开安全字段；右栏仅在管理端呈现私有内容。</p></div></div><div className="preview-grid"><div data-testid="public-preview"><h4>普通玩家预览</h4><p><strong>{selected.title}</strong></p><p>{selected.surface}</p><p className="fine-print">只包含公开题名、汤面、标签与作者署名；私有内容仅在右栏显示。</p></div><div data-testid="private-review"><h4>完整审核视图（仅管理端）</h4><p><strong>完整汤底：</strong>{selected.solution}</p><details><summary>Fact Graph 与私有结构化内容</summary><pre>{JSON.stringify({ factGraph: selected.factGraph, narrative: selected.narrative, eyes: selected.eyes, hints: selected.hints, questionPolicies: selected.questionPolicies, testCases: selected.testCases, rights: selected.rights }, null, 2)}</pre></details></div></div></section>
            {editable ? <>
              <section className="panel save-bar"><h3>保存为下一版本</h3><div className="form-grid"><label>操作原因<input value={reason} placeholder="说明本次修订" onChange={(event) => setReason(event.target.value)} /></label><label>操作确认码<input type="password" autoComplete="off" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} /></label></div></section>
              <PuzzleEditor key={`${editor.id}-v${editor.version}`} puzzle={editor} onChange={setEditor} onSave={() => void saveDraft()} saving={busy} />
            </> : <section className="panel review-content"><h3>完整审核内容（仅管理端）</h3><p><strong>完整汤底：</strong>{selected.solution}</p><details open><summary>Fact Graph</summary><pre>{JSON.stringify(selected.factGraph, null, 2)}</pre></details><details open><summary>叙事、汤眼、提示与问题策略</summary><pre>{JSON.stringify({ narrative: selected.narrative, eyes: selected.eyes, hints: selected.hints, questionPolicies: selected.questionPolicies, testCases: selected.testCases, rights: selected.rights }, null, 2)}</pre></details><details><summary>普通玩家预览（隐藏汤底）</summary><p>{selected.surface}</p></details><details><summary>状态与审计轨迹</summary><pre>{JSON.stringify(record.transitions, null, 2)}</pre></details></section>}
          </> : <div className="empty">请选择一道汤稿。</div>}
        </div></div>
        <section className="panel"><div className="section-heading"><div><h2>JSON 创建完整草稿</h2><p>用于迁移已有题库；创建后可继续使用结构化分步表单。</p></div><button className="quiet small" onClick={() => setDraftJson(starter)}>恢复模板</button></div><form onSubmit={createDraft} className="stack"><label>题库 JSON<textarea className="code-input" spellCheck={false} value={draftJson} onChange={(event) => setDraftJson(event.target.value)} required /></label><div className="form-grid"><label>操作原因<input value={createReason} onChange={(event) => setCreateReason(event.target.value)} required /></label><label>操作确认码<input type="password" autoComplete="off" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} required /></label></div><button className="primary" disabled={busy}>创建草稿</button></form></section>
      </>}

      {tab === "reviewers" && <ReviewersPanel puzzles={puzzles} onChanged={async () => { setPuzzles(await adminApi.puzzles()); setAudit(await adminApi.audit()); }} />}

      {tab === "assist" && <AssistPanel puzzles={puzzles} selectedId={selectedId} />}

      {tab === "host" && <>
        <section className="section-heading"><div><h2>主持配置</h2><p>版本化保存供应商、模型与朗读/问答能力。新局绑定当前版本，进行中的旧局保持原版本。</p></div><span className="count">{hostConfig?.versions.length ?? 0} 个版本</span></section>
        <div className="host-layout">
          <section className="panel" data-testid="host-active">
            <h3>当前启用</h3>
            {hostResolved ? <dl className="host-summary">
              <div><dt>版本</dt><dd>v{hostResolved.version} · {hostResolved.label}</dd></div>
              <div><dt>供应商</dt><dd>{hostResolved.provider}</dd></div>
              <div><dt>模型</dt><dd>{hostResolved.model}</dd></div>
              <div><dt>能力</dt><dd>{hostResolved.capabilities.join(" / ") || "未配置"}</dd></div>
              <div><dt>服务端密钥</dt><dd>{hostConfig?.versions.find((entry) => entry.version === hostResolved.version)?.hasSecret ? `已保存 ${hostConfig.versions.find((entry) => entry.version === hostResolved.version)?.secretHint ?? ""}` : "未配置"}</dd></div>
            </dl> : <p className="fine-print">尚未读取到主持配置。</p>}
            <div className="form-grid"><label>操作原因<input value={hostReason} onChange={(event) => setHostReason(event.target.value)} /></label><label>操作确认码<input type="password" autoComplete="off" value={hostConfirmation} onChange={(event) => setHostConfirmation(event.target.value)} /></label></div>
            <div className="inline-actions"><button className="secondary small" disabled={busy || !hostResolved} onClick={() => { if (hostResolved) void testHost(hostResolved.version); }}>测试连接</button><button className="ghost small" disabled={busy || !hostConfig?.previousActiveVersion} onClick={() => void activateHost(0, true)}>回滚到上一版本</button></div>
            {testResult && <pre className="host-test">{JSON.stringify(testResult, null, 2)}</pre>}
            <p className="fine-print">密钥只保存在服务端；这里只显示掩码。缺少密钥或服务不可达时，游戏按本地规则继续，并在玩家端记录回退原因。</p>
          </section>
          <section className="panel">
            <h3>版本列表</h3>
            <div className="host-versions">{hostConfig?.versions.map((entry) => <article key={entry.version} className={entry.version === hostConfig.activeVersion ? "active" : ""} data-testid={`host-version-${entry.version}`}>
              <div><strong>v{entry.version} · {entry.label}</strong><span>{entry.provider} · {entry.model}</span><small>{entry.capabilities.join(" / ") || "无能力"} · 超时 {entry.timeoutMs}ms · {entry.enabled ? "可用" : "已停用"}{entry.hasSecret ? " · 已存密钥" : ""}</small></div>
              <div className="inline-actions"><button className="quiet small" disabled={busy} onClick={() => void testHost(entry.version)}>测试</button><button className="secondary small" disabled={busy || !entry.enabled || entry.version === hostConfig.activeVersion} onClick={() => void activateHost(entry.version)}>{entry.version === hostConfig.activeVersion ? "当前" : "启用"}</button></div>
            </article>)}</div>
            {!hostConfig?.versions.length && <div className="empty">尚无主持配置。</div>}
          </section>
          <section className="panel">
            <h3>新增配置版本</h3>
            <form className="stack" onSubmit={createHostVersion}>
              <label>配置名称<input required value={hostDraft.label} onChange={(event) => setHostDraft({ ...hostDraft, label: event.target.value })} /></label>
              <div className="form-grid"><label>供应商<select value={hostDraft.provider} onChange={(event) => setHostDraft({ ...hostDraft, provider: event.target.value })}><option value="local-policy">本地规则（离线）</option><option value="openai-compatible">OpenAI 兼容服务</option></select></label><label>模型<input required value={hostDraft.model} onChange={(event) => setHostDraft({ ...hostDraft, model: event.target.value })} /></label></div>
              <label>服务地址（远程主持必填）<input value={hostDraft.baseUrl} placeholder="https://…/v1" onChange={(event) => setHostDraft({ ...hostDraft, baseUrl: event.target.value })} /></label>
              <label>服务端密钥（可选，保存后仅显示掩码）<input type="password" autoComplete="off" value={hostDraft.apiKey} onChange={(event) => setHostDraft({ ...hostDraft, apiKey: event.target.value })} /></label>
              <div className="form-grid three"><label className="check-line"><input type="checkbox" checked={hostDraft.narration} onChange={(event) => setHostDraft({ ...hostDraft, narration: event.target.checked })} />朗读能力</label><label className="check-line"><input type="checkbox" checked={hostDraft.question} onChange={(event) => setHostDraft({ ...hostDraft, question: event.target.checked })} />问答能力</label><label>超时（毫秒）<input type="number" min={200} max={30000} value={hostDraft.timeoutMs} onChange={(event) => setHostDraft({ ...hostDraft, timeoutMs: Number(event.target.value) })} /></label></div>
              <label>备注<input value={hostDraft.note} onChange={(event) => setHostDraft({ ...hostDraft, note: event.target.value })} /></label>
              <div className="form-grid"><label>操作原因<input required value={hostReason} onChange={(event) => setHostReason(event.target.value)} /></label><label>操作确认码<input type="password" autoComplete="off" required value={hostConfirmation} onChange={(event) => setHostConfirmation(event.target.value)} /></label></div>
              <button className="primary" disabled={busy}>保存配置版本</button>
            </form>
          </section>
        </div>
      </>}

      {tab === "security" && <>
        <section className="section-heading"><div><h2>账号与会话</h2><p>首个管理员由部署环境或一次性开通令牌建立；重置密码与撤销会话会立即失效旧令牌。</p></div><span className="count">会话纪元 {sessionEpoch}</span></section>
        <div className="host-layout">
          <section className="panel"><h3>当前会话</h3><p>管理员 <strong>{admin.email}</strong> · 角色 {role === "owner" ? "所有者" : "操作员"}</p><div className="form-grid"><label>操作原因<input value={securityReason} onChange={(event) => setSecurityReason(event.target.value)} /></label><label>操作确认码<input type="password" autoComplete="off" value={securityConfirmation} onChange={(event) => setSecurityConfirmation(event.target.value)} /></label></div><div className="inline-actions"><button className="danger small" disabled={busy} onClick={() => void revokeSessions()}>撤销全部会话</button></div><p className="fine-print">撤销后本页立即退出，所有旧令牌失效；重新登录即可继续。</p></section>
          <section className="panel"><h3>修改密码</h3><form className="stack" onSubmit={changePassword}><label>当前密码<input type="password" required autoComplete="current-password" value={security.currentPassword} onChange={(event) => setSecurity({ ...security, currentPassword: event.target.value })} /></label><label>新密码（至少 12 位）<input type="password" required minLength={12} autoComplete="new-password" value={security.newPassword} onChange={(event) => setSecurity({ ...security, newPassword: event.target.value })} /></label><button className="primary" disabled={busy || security.newPassword.length < 12}>更新密码并撤销其他会话</button></form></section>
          <section className="panel"><h3>管理员账号</h3><div className="table-wrap"><table><thead><tr><th>账号</th><th>角色</th><th>状态</th><th>会话</th></tr></thead><tbody>{accounts.map((account) => <tr key={account.id}><td>{account.displayName}<br /><small>{account.email}</small></td><td>{account.role === "owner" ? "所有者" : "操作员"}</td><td>{account.disabled ? "已停用" : "正常"}</td><td>{account.id === admin.id ? <span className="fine-print">当前账号</span> : <button className="quiet small" disabled={busy || role !== "owner"} onClick={() => void revokeAccount(account.id)}>撤销会话</button>}</td></tr>)}{!accounts.length && <tr><td colSpan={4}>当前部署使用环境变量管理员，未启用账号存储。</td></tr>}</tbody></table></div><p className="fine-print">只有所有者可以撤销其他管理员的会话。玩家账号与管理账号完全隔离，玩家令牌无法访问本后台。</p></section>
        </div>
      </>}

      {tab === "audit" && <section><div className="section-heading"><div><h2>审计日志</h2><p>记录成功的关键操作，不含密码、令牌或确认码。</p></div><span className="count">最近 {audit.length} 条</span></div><div className="audit-list">{audit.map((entry) => <article className="audit-card" key={entry.id}><div><strong>{auditNames[entry.action]}</strong><span>{entry.object.id} · v{entry.object.version}</span></div><dl><div><dt>操作者</dt><dd>{entry.actor.email}</dd></div><div><dt>时间</dt><dd>{formatTime(entry.at)}</dd></div><div><dt>原因</dt><dd>{entry.reason}</dd></div><div><dt>traceId</dt><dd><code>{entry.traceId}</code></dd></div></dl></article>)}</div></section>}
      {tab === "users" && <section><div className="section-heading"><div><h2>玩家目录</h2><p>只读投影，不返回密码哈希、玩家令牌或会话。</p></div><span className="count">{users.length} 位玩家</span></div>{usersError && <div className="message error">{usersError}</div>}<div className="table-wrap"><table><thead><tr><th>玩家</th><th>邮箱</th><th>验证</th><th>创建时间</th></tr></thead><tbody>{users.map((user) => <tr key={user.id}><td>{user.displayName || user.id}</td><td>{user.email}</td><td>{user.emailVerified ? "已验证" : "未验证"}</td><td>{formatTime(user.createdAt)}</td></tr>)}</tbody></table></div></section>}
    </main>

    {action && <div className="modal-backdrop"><section className="modal action-modal" role="dialog" aria-modal="true" aria-labelledby="action-title"><span className="eyebrow">CONFIRM WORKFLOW ACTION</span><h2 id="action-title">{actionNames[action.kind]}</h2><p>此操作需要部署确认码，并写入独立审计日志。</p><form className="stack" onSubmit={performAction}>
      {action.kind === "human-review" && <><label>审核人<input required value={reviewer} onChange={(event) => setReviewer(event.target.value)} /></label><label>结论<select value={reviewDecision} onChange={(event) => setReviewDecision(event.target.value as typeof reviewDecision)}><option value="PASS">通过</option><option value="REVISE">退回修订</option><option value="REJECT">拒绝</option></select></label><div className="score-grid">{Object.entries(REVIEW_MAXIMUMS).map(([key, maximum]) => <label key={key}>{scoreNames[key as keyof ReviewScores]} / {maximum}<input type="number" min={0} max={maximum} value={scores[key as keyof ReviewScores]} onChange={(event) => setScores({ ...scores, [key]: Number(event.target.value) })} /></label>)}</div><strong>总分：{reviewTotal(scores)} / 100（≥80 且合规≥8才可试玩）</strong><label className="check-line"><input type="checkbox" checked={compliancePassed} onChange={(event) => setCompliancePassed(event.target.checked)} />合规审核通过</label></>}
      {action.kind === "playtest" && <><label>试玩人<input required value={playtester} onChange={(event) => setPlaytester(event.target.value)} /></label><label>标准问题（每行一个）<textarea required rows={7} value={playQuestions} onChange={(event) => setPlayQuestions(event.target.value)} /></label><label>预期判定（每行一个：YES / NO / UNDETERMINED / IRRELEVANT / REPHRASE）<textarea required rows={7} value={expectedOutcomes} onChange={(event) => setExpectedOutcomes(event.target.value)} /></label><label>完整汤底答案<textarea required rows={4} value={playFinal} onChange={(event) => setPlayFinal(event.target.value)} /></label><label>试玩反馈<input required value={feedback} onChange={(event) => setFeedback(event.target.value)} /></label></>}
      {action.kind === "rollback" && <label>回滚目标版本<select value={targetVersion} onChange={(event) => setTargetVersion(Number(event.target.value))}>{record?.publishedVersions.map((version) => <option key={version.version} value={version.version}>v{version.version} · {formatTime(version.publishedAt)}</option>)}</select></label>}
      <label>操作原因<input required value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} /></label><label>操作确认码<input type="password" autoComplete="off" required value={confirmation} onChange={(event) => setConfirmation(event.target.value)} /></label>{error && <div className="message error">{error}</div>}<div className="modal-actions"><button type="button" className="quiet" onClick={() => setAction(null)} disabled={busy}>取消</button><button className={action.kind === "deprecate" || action.kind === "rollback" ? "danger" : "primary"} disabled={busy}>确认执行</button></div>
    </form></section></div>}
  </div>;
}
