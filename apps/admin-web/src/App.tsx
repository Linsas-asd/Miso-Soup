import { useEffect, useState, type FormEvent } from "react";
import { samplePuzzle } from "../../../packages/domain/src/sample-puzzle.ts";
import type { PuzzlePackage, PuzzleStatus } from "../../../packages/domain/src/types.ts";
import type { AdminAuditAction, AdminAuditEntry, AdminIdentity, AdminUser } from "../../../packages/admin-contracts/src/index.ts";
import { adminApi, ApiError, clearToken, storeToken, storedToken } from "./api.ts";

type Tab = "puzzles" | "audit" | "users";
type Transition = "submit" | "approve" | "publish" | "deprecate";

const statusNames: Record<PuzzleStatus, string> = {
  DRAFT: "草稿", SUBMITTED: "待审核", AUTO_CHECKING: "自动检查", AI_REVIEW: "AI 审核", HUMAN_REVIEW: "人工审核",
  PLAYTEST: "试玩", APPROVED: "已批准", PUBLISHED: "已发布", REVISION_REQUIRED: "待修订", REJECTED: "已拒绝", DEPRECATED: "已下架",
};
const auditNames: Record<AdminAuditAction, string> = {
  CREATE_DRAFT: "创建草稿", SUBMIT_PUZZLE: "提交审核", APPROVE_PUZZLE: "批准题目", PUBLISH_PUZZLE: "发布题目", DEPRECATE_PUZZLE: "下架题目",
};
const transitionNames: Record<Transition, string> = { submit: "提交审核", approve: "批准", publish: "发布", deprecate: "下架" };
const nextTransitions: Partial<Record<PuzzleStatus, Transition>> = { DRAFT: "submit", SUBMITTED: "approve", APPROVED: "publish", PUBLISHED: "deprecate" };
const starter = JSON.stringify({ ...samplePuzzle, id: "puz_new_draft", title: "新建海龟汤", status: "DRAFT" }, null, 2);

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN", { hour12: false }) : value;
}

function describeError(error: unknown): string {
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : "操作失败，请稍后重试";
  const issues = error.details?.issues;
  const details = Array.isArray(issues) ? issues.slice(0, 3).map((issue) => {
    if (typeof issue !== "object" || issue === null) return "";
    const value = issue as { path?: unknown; message?: unknown };
    return `${String(value.path ?? "")}: ${String(value.message ?? "")}`;
  }).filter(Boolean).join("；") : "";
  return `${error.message}${details ? `（${details}）` : ""}${error.traceId ? ` · trace ${error.traceId}` : ""}`;
}

export function App() {
  const [token, setToken] = useState<string | null>(storedToken);
  const [admin, setAdmin] = useState<AdminIdentity | null>(null);
  const [tab, setTab] = useState<Tab>("puzzles");
  const [puzzles, setPuzzles] = useState<PuzzlePackage[]>([]);
  const [audit, setAudit] = useState<AdminAuditEntry[]>([]);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [usersError, setUsersError] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [draftJson, setDraftJson] = useState(starter);
  const [createReason, setCreateReason] = useState("");
  const [action, setAction] = useState<{ puzzle: PuzzlePackage; transition: Transition } | null>(null);
  const [actionReason, setActionReason] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const expired = () => {
      setToken(null);
      setAdmin(null);
      setError("管理会话已失效，请重新登录。");
    };
    window.addEventListener("admin:unauthorized", expired);
    return () => window.removeEventListener("admin:unauthorized", expired);
  }, []);

  useEffect(() => {
    if (!token) { setAdmin(null); return; }
    let active = true;
    setLoading(true);
    setUsersError("");
    Promise.all([
      adminApi.me(), adminApi.puzzles(), adminApi.audit(),
      adminApi.users().catch((reason: unknown) => {
        if (active) setUsersError(`玩家目录加载失败：${describeError(reason)}`);
        return [] as AdminUser[];
      }),
    ])
      .then(([identity, puzzleList, auditList, userList]) => {
        if (!active) return;
        setAdmin(identity.admin);
        setPuzzles(puzzleList);
        setAudit(auditList);
        setUsers(userList);
      })
      .catch((reason: unknown) => { if (active) setError(describeError(reason)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [token]);

  async function login(event: FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await adminApi.login(email.trim(), password);
      storeToken(result.token);
      setToken(result.token);
      setPassword("");
      setNotice(`欢迎，${result.admin.email}`);
    } catch (reason) { setError(describeError(reason)); }
    finally { setBusy(false); }
  }

  async function logout(): Promise<void> {
    setBusy(true); setError("");
    try { await adminApi.logout(); }
    catch (reason) { setError(describeError(reason)); }
    finally {
      clearToken(); setToken(null); setAdmin(null); setPassword(""); setBusy(false);
    }
  }

  async function refresh(): Promise<void> {
    const [puzzleList, auditList] = await Promise.all([adminApi.puzzles(), adminApi.audit()]);
    setPuzzles(puzzleList); setAudit(auditList);
  }

  async function createDraft(event: FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true); setError(""); setNotice("");
    try {
      const puzzle: unknown = JSON.parse(draftJson);
      await adminApi.createDraft(puzzle, createReason, confirmation);
      setNotice("草稿已创建，可继续提交审核。");
      setCreateReason(""); setConfirmation("");
      await refresh();
    } catch (reason) {
      setError(reason instanceof SyntaxError ? "JSON 格式错误，请检查题库内容。" : describeError(reason));
    } finally { setBusy(false); }
  }

  function openAction(puzzle: PuzzlePackage, transition: Transition): void {
    setAction({ puzzle, transition });
    setActionReason(""); setConfirmation(""); setError("");
  }

  async function performAction(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!action) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await adminApi.transition(action.puzzle.id, action.transition, actionReason, confirmation);
      setNotice(`${transitionNames[action.transition]}成功。`);
      setAction(null); setConfirmation("");
      await refresh();
    } catch (reason) { setError(describeError(reason)); }
    finally { setBusy(false); }
  }

  if (!token || !admin) {
    return (
      <main className="login-shell">
        <section className="login-card">
          <div className="eyebrow">RESTRICTED OPERATIONS</div>
          <h1>谜汤 · 独立管理网</h1>
          <p className="security-callout">仅供授权管理员通过独立管理网或 VPN 访问，不是玩家功能。管理令牌不会写入玩家桌面存档。</p>
          <form onSubmit={login} className="stack">
            <label>管理员邮箱<input type="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} required /></label>
            <label>管理员密码<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label>
            {error && <div className="message error" role="alert">{error}</div>}
            {notice && <div className="message success" role="status">{notice}</div>}
            <button className="primary" disabled={busy}>{busy ? "正在验证…" : "进入管理网"}</button>
          </form>
          <p className="fine-print">管理员仅由部署环境创建，无注册或提权入口。会话令牌仅暂存于本页 sessionStorage。</p>
        </section>
      </main>
    );
  }

  return (
    <div className="admin-shell">
      <header className="topbar">
        <div><span className="eyebrow">ADMIN / VPN ONLY</span><h1>谜汤独立管理网</h1></div>
        <div className="account"><span>{admin.email}</span><button className="quiet" onClick={() => void logout()} disabled={busy}>退出会话</button></div>
      </header>
      <div className="boundary-banner">独立管理边界：此应用不属于玩家桌面。请勿复制管理令牌到玩家本地存档、聊天或工单。</div>
      <nav className="tabs" aria-label="管理栏目">
        {(["puzzles", "audit", "users"] as Tab[]).map((item) => <button key={item} className={tab === item ? "active" : ""} onClick={() => setTab(item)}>{item === "puzzles" ? "题库" : item === "audit" ? "审计日志" : "玩家目录（只读）"}</button>)}
      </nav>
      <main className="content">
        {error && <div className="message error" role="alert">{error}</div>}
        {notice && <div className="message success" role="status">{notice}</div>}
        {loading && <div className="loading">正在同步管理数据…</div>}

        {tab === "puzzles" && <>
          <section className="section-heading"><div><h2>题库与发布流程</h2><p>草稿 → 待审核 → 已批准 → 已发布 → 已下架</p></div><span className="count">{puzzles.length} 题</span></section>
          <div className="puzzle-list">
            {puzzles.map((puzzle) => {
              const transition = nextTransitions[puzzle.status];
              return <article className="puzzle-card" key={puzzle.id}>
                <div className="puzzle-title"><div><h3>{puzzle.title}</h3><code>{puzzle.id} · v{puzzle.version}</code></div><span className={`status status-${puzzle.status.toLowerCase()}`}>{statusNames[puzzle.status]}</span></div>
                <p className="surface">{puzzle.surface}</p>
                <div className="puzzle-footer"><span>更新于 {formatTime(puzzle.updatedAt)}</span>{transition && <button className={transition === "publish" ? "primary small" : "secondary small"} disabled={busy} onClick={() => openAction(puzzle, transition)}>{transitionNames[transition]}</button>}</div>
              </article>;
            })}
            {!loading && puzzles.length === 0 && <div className="empty">暂无题目，请在下方创建第一个草稿。</div>}
          </div>
          <section className="panel">
            <div className="section-heading"><div><h2>创建草稿</h2><p>提交完整题库 JSON；服务端会重置版本、时间和状态。</p></div><button className="quiet small" onClick={() => setDraftJson(starter)}>恢复模板</button></div>
            <form onSubmit={createDraft} className="stack">
              <label>题库 JSON<textarea className="code-input" spellCheck={false} value={draftJson} onChange={(event) => setDraftJson(event.target.value)} required /></label>
              <div className="form-grid"><label>操作原因<input value={createReason} maxLength={500} onChange={(event) => setCreateReason(event.target.value)} placeholder="例如：录入新题" required /></label><label>操作确认码<input value={confirmation} autoComplete="off" onChange={(event) => setConfirmation(event.target.value)} placeholder="部署环境 ADMIN_ACTION_CONFIRMATION" required /></label></div>
              <button className="primary" disabled={busy}>{busy ? "正在提交…" : "创建草稿"}</button>
            </form>
          </section>
        </>}

        {tab === "audit" && <section>
          <div className="section-heading"><div><h2>审计日志</h2><p>记录成功的关键操作，不含密码、令牌或确认码。</p></div><span className="count">最近 {audit.length} 条</span></div>
          <div className="audit-list">{audit.map((entry) => <article className="audit-card" key={entry.id}>
            <div><strong>{auditNames[entry.action]}</strong><span>{entry.object.id} · v{entry.object.version}</span></div>
            <dl><div><dt>操作者</dt><dd>{entry.actor.email}</dd></div><div><dt>时间</dt><dd>{formatTime(entry.at)}</dd></div><div><dt>原因</dt><dd>{entry.reason}</dd></div><div><dt>traceId</dt><dd><code>{entry.traceId}</code></dd></div></dl>
          </article>)}{!loading && audit.length === 0 && <div className="empty">尚无审计记录。</div>}</div>
        </section>}

        {tab === "users" && <section>
          <div className="section-heading"><div><h2>玩家目录</h2><p>只读投影，不返回密码哈希、玩家令牌或会话。</p></div><span className="count">{users.length} 位玩家</span></div>
          {usersError && <div className="message error" role="alert">{usersError}</div>}
          <div className="table-wrap"><table><thead><tr><th>玩家</th><th>邮箱</th><th>验证</th><th>创建时间</th></tr></thead><tbody>{users.map((user) => <tr key={user.id}><td>{user.displayName || user.id}</td><td>{user.email}</td><td>{user.emailVerified ? "已验证" : "未验证"}</td><td>{formatTime(user.createdAt)}</td></tr>)}</tbody></table>{!loading && users.length === 0 && <div className="empty">{usersError ? "请检查玩家目录配置后重试。" : "玩家文件不存在或目录为空。"}</div>}</div>
        </section>}
      </main>

      {action && <div className="modal-backdrop"><section className="modal" role="dialog" aria-modal="true" aria-labelledby="action-title">
        <span className="eyebrow">CONFIRM CRITICAL ACTION</span><h2 id="action-title">{transitionNames[action.transition]} · {action.puzzle.title}</h2>
        <p>此操作需要精确的部署确认码，并写入独立审计日志。</p>
        <form className="stack" onSubmit={performAction}>
          <label>操作原因<input autoFocus value={actionReason} maxLength={500} onChange={(event) => setActionReason(event.target.value)} required /></label>
          <label>操作确认码<input type="password" autoComplete="off" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} required /></label>
          {error && <div className="message error" role="alert">{error}</div>}
          <div className="modal-actions"><button type="button" className="quiet" onClick={() => setAction(null)} disabled={busy}>取消</button><button className={action.transition === "deprecate" ? "danger" : "primary"} disabled={busy}>{busy ? "处理中…" : `确认${transitionNames[action.transition]}`}</button></div>
        </form>
      </section></div>}
    </div>
  );
}
