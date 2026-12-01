import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { ReviewAssignment, ReviewerApplication, ReviewerStatus, ReviewerSummary } from "../../../packages/reviewer-contracts/src/index.ts";
import type { PuzzlePackage } from "../../../packages/domain/src/types.ts";
import { adminApi } from "./api.ts";
import { describeError, formatTime, statusNames } from "./format.ts";

const statusLabels: Record<ReviewerStatus, string> = {
  INVITED: "待激活/待授权",
  AUTHORIZED: "已授权",
  PAUSED: "已暂停",
  REVOKED: "已撤销",
};

const assignmentLabels: Record<ReviewAssignment["status"], string> = {
  ASSIGNED: "待审",
  PASS: "通过",
  REVISE: "退修",
  REJECT: "拒绝",
  WITHDRAWN: "已撤回",
};

interface Props {
  puzzles: PuzzlePackage[];
  onChanged: () => Promise<void> | void;
}

/**
 * Administrator-only pilot roster: invitations, authorization, suspension,
 * revocation and assignment. Reviewers themselves never reach this panel.
 */
export function ReviewersPanel({ puzzles, onChanged }: Props) {
  const [reviewers, setReviewers] = useState<ReviewerSummary[]>([]);
  const [applications, setApplications] = useState<ReviewerApplication[]>([]);
  const [assignments, setAssignments] = useState<ReviewAssignment[]>([]);
  const [reason, setReason] = useState("受邀审查员试点操作");
  const [confirmation, setConfirmation] = useState("");
  const [invite, setInvite] = useState({ email: "", displayName: "", applicationId: "", note: "" });
  const [inviteResult, setInviteResult] = useState<{ email: string; inviteCode: string; invitationExpiresAt?: string } | null>(null);
  const [assign, setAssign] = useState({ reviewerId: "", puzzleId: "", dueAt: "", note: "" });
  const [transfer, setTransfer] = useState({ assignmentId: "", reviewerId: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function refresh(): Promise<void> {
    const data = await adminApi.reviewers();
    setReviewers(data.reviewers);
    setApplications(data.applications);
    setAssignments(data.assignments);
  }

  useEffect(() => {
    let active = true;
    void adminApi.reviewers().then((data) => {
      if (!active) return;
      setReviewers(data.reviewers); setApplications(data.applications); setAssignments(data.assignments);
    }).catch((failure: unknown) => { if (active) setError(describeError(failure)); });
    return () => { active = false; };
  }, []);

  const reviewable = useMemo(() => puzzles.filter((puzzle) => puzzle.status === "HUMAN_REVIEW"), [puzzles]);
  const authorized = reviewers.filter((reviewer) => reviewer.status === "AUTHORIZED");
  const invitedApplicationIds = new Set(reviewers.map((reviewer) => reviewer.applicationId).filter(Boolean));

  async function run(action: () => Promise<void>, success: string): Promise<void> {
    setBusy(true); setError(""); setNotice("");
    try { await action(); setNotice(success); setConfirmation(""); await refresh(); await onChanged(); }
    catch (failure) { setError(describeError(failure)); }
    finally { setBusy(false); }
  }

  function submitInvite(event: FormEvent): void {
    event.preventDefault();
    void run(async () => {
      const result = await adminApi.inviteReviewer({
        email: invite.email.trim(),
        ...(invite.displayName.trim() ? { displayName: invite.displayName.trim() } : {}),
        ...(invite.applicationId ? { applicationId: invite.applicationId } : {}),
        note: invite.note,
      }, reason, confirmation) as { inviteCode: string; invitationExpiresAt?: string; reviewer: ReviewerSummary };
      setInviteResult({ email: result.reviewer.email, inviteCode: result.inviteCode, ...(result.invitationExpiresAt ? { invitationExpiresAt: result.invitationExpiresAt } : {}) });
      setInvite({ email: "", displayName: "", applicationId: "", note: "" });
    }, "邀请已创建。邀请码只显示一次，请通过管理外渠道交付。");
  }

  return <div className="reviewer-panel" data-testid="reviewers-panel">
    <section className="section-heading"><div><h2>受邀审查员（试点名单）</h2><p>邀请 → 激活 → 授权 → 分稿。审查员只能看到分给她的稿件版本，不能配置模型、发布、下架或回滚。</p></div><div className="inline-actions"><button className="quiet small" data-testid="reviewers-refresh" disabled={busy} onClick={() => void refresh().catch((failure: unknown) => setError(describeError(failure)))}>刷新名单</button><span className="count">{reviewers.length} 位审查员 · {applications.length} 份申请</span></div></section>
    {error && <div className="message error" role="alert">{error}</div>}
    {notice && <div className="message success" role="status">{notice}</div>}
    <div className="form-grid">
      <label>操作原因<input data-testid="review-reason" value={reason} onChange={(event) => setReason(event.target.value)} /></label>
      <label>操作确认码<input data-testid="review-confirmation" type="password" autoComplete="off" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} /></label>
    </div>

    {inviteResult && <section className="panel invite-result" data-testid="invite-result">
      <h3>邀请码（仅显示一次）</h3>
      <p>{inviteResult.email} · 到期 {inviteResult.invitationExpiresAt ? formatTime(inviteResult.invitationExpiresAt) : "—"}</p>
      <code className="invite-code">{inviteResult.inviteCode}</code>
      <p className="fine-print">请通过外部安全渠道把邀请码交给本人。审查入口是独立应用（默认 4400 端口），玩家桌面不会出现审查入口。</p>
      <button className="quiet small" onClick={() => setInviteResult(null)}>我已记录</button>
    </section>}

    <div className="host-layout">
      <section className="panel">
        <h3>发放邀请</h3>
        <form className="stack" onSubmit={submitInvite}>
          <label>审查员邮箱<input data-testid="invite-email" type="email" required value={invite.email} onChange={(event) => setInvite({ ...invite, email: event.target.value })} /></label>
          <label>显示名称<input data-testid="invite-name" value={invite.displayName} placeholder="留空则使用申请或邮箱前缀" onChange={(event) => setInvite({ ...invite, displayName: event.target.value })} /></label>
          <label>关联申请<select value={invite.applicationId} onChange={(event) => setInvite({ ...invite, applicationId: event.target.value })}><option value="">不关联（直接邀请）</option>{applications.filter((application) => !invitedApplicationIds.has(application.id)).map((application) => <option key={application.id} value={application.id}>{application.displayName} · {application.email}</option>)}</select></label>
          <label>备注<input value={invite.note} onChange={(event) => setInvite({ ...invite, note: event.target.value })} /></label>
          <button className="primary" data-testid="invite-submit" disabled={busy || !confirmation}>{busy ? "处理中…" : "创建邀请"}</button>
        </form>
      </section>

      <section className="panel">
        <h3>试点申请</h3>
        {applications.length === 0 && <div className="empty">暂无玩家申请。玩家可在游戏账户页提交申请；申请本身不授予任何权限。</div>}
        {applications.map((application) => <article className="audit-card" key={application.id} data-testid={`application-${application.id}`}>
          <div><strong>{application.displayName}</strong><span>{application.email} · {formatTime(application.createdAt)}</span></div>
          <p className="surface">{application.statement}</p>
          <p className="fine-print">可投入时间：{application.availability || "未填写"}{invitedApplicationIds.has(application.id) ? " · 已发邀请" : ""}</p>
          <div className="inline-actions">
            <button className="secondary small" disabled={busy || !confirmation} onClick={() => setInvite({ ...invite, email: application.email, displayName: application.displayName, applicationId: application.id })}>填入邀请</button>
            <button className="quiet small" disabled={busy || !confirmation} onClick={() => void run(async () => { await adminApi.rejectApplication(application.id, reason, confirmation); }, "申请已拒绝；玩家可在账户页重新申请。")}>拒绝申请</button>
          </div>
        </article>)}
      </section>

      <section className="panel">
        <h3>分稿</h3>
        <form className="stack" onSubmit={(event) => { event.preventDefault(); void run(async () => { await adminApi.assignReviewer(assign.reviewerId, { puzzleId: assign.puzzleId, ...(assign.dueAt ? { dueAt: assign.dueAt } : {}), note: assign.note }, reason, confirmation); }, "已分稿；审查员只能看到该版本。"); }}>
          <label>审查员<select data-testid="assign-reviewer" required value={assign.reviewerId} onChange={(event) => setAssign({ ...assign, reviewerId: event.target.value })}><option value="">选择已授权审查员</option>{authorized.map((reviewer) => <option key={reviewer.id} value={reviewer.id}>{reviewer.displayName} · {reviewer.email}</option>)}</select></label>
          <label>稿件（仅人工审核中）<select data-testid="assign-puzzle" required value={assign.puzzleId} onChange={(event) => setAssign({ ...assign, puzzleId: event.target.value })}><option value="">选择稿件</option>{reviewable.map((puzzle) => <option key={puzzle.id} value={puzzle.id}>{puzzle.title} · v{puzzle.version}</option>)}</select></label>
          <label>截止时间（可选）<input type="datetime-local" value={assign.dueAt} onChange={(event) => setAssign({ ...assign, dueAt: event.target.value ? new Date(event.target.value).toISOString() : "" })} /></label>
          <label>分稿说明<input value={assign.note} onChange={(event) => setAssign({ ...assign, note: event.target.value })} /></label>
          <button className="primary" data-testid="assign-submit" disabled={busy || !confirmation || !assign.reviewerId || !assign.puzzleId}>{busy ? "处理中…" : "分稿"}</button>
          {authorized.length === 0 && <p className="fine-print">尚未有已授权审查员；先邀请并授权。</p>}
        </form>
        {transfer.assignmentId && <form className="stack transfer-form" onSubmit={(event) => { event.preventDefault(); void run(async () => { await adminApi.transferAssignment(transfer.assignmentId, transfer.reviewerId, "转派", reason, confirmation); setTransfer({ assignmentId: "", reviewerId: "" }); }, "已转派；原审查员立即失去该稿件权限。"); }}>
          <label>转派给<select required value={transfer.reviewerId} onChange={(event) => setTransfer({ ...transfer, reviewerId: event.target.value })}><option value="">选择审查员</option>{authorized.map((reviewer) => <option key={reviewer.id} value={reviewer.id}>{reviewer.displayName}</option>)}</select></label>
          <div className="inline-actions"><button className="secondary small" disabled={busy || !confirmation}>确认转派</button><button type="button" className="quiet small" onClick={() => setTransfer({ assignmentId: "", reviewerId: "" })}>取消</button></div>
        </form>}
      </section>
    </div>

    <section className="panel">
      <h3>审查员名单</h3>
      <div className="table-wrap"><table><thead><tr><th>审查员</th><th>状态</th><th>激活</th><th>会话纪元</th><th>操作</th></tr></thead><tbody>
        {reviewers.map((reviewer) => <tr key={reviewer.id} data-testid={`reviewer-${reviewer.id}`}>
          <td>{reviewer.displayName}<br /><small>{reviewer.email}</small>{reviewer.applicationId && <><br /><small>申请 {reviewer.applicationId}</small></>}</td>
          <td><span className={`status status-${reviewer.status.toLowerCase()}`}>{statusLabels[reviewer.status]}</span></td>
          <td>{reviewer.activated ? "已激活" : "未激活"}{reviewer.invitationExpiresAt ? <><br /><small>邀请至 {formatTime(reviewer.invitationExpiresAt)}</small></> : null}</td>
          <td>{reviewer.sessionEpoch}</td>
          <td><div className="inline-actions">
            <button className="secondary small" disabled={busy || !confirmation || !reviewer.activated || reviewer.status === "AUTHORIZED" || reviewer.status === "REVOKED"} onClick={() => void run(async () => { await adminApi.setReviewerStatus(reviewer.id, "AUTHORIZED", reviewer.note, reason, confirmation); }, "已授权。审查员可登录独立工作台。")}>授权</button>
            <button className="quiet small" disabled={busy || !confirmation || reviewer.status !== "AUTHORIZED"} onClick={() => void run(async () => { await adminApi.setReviewerStatus(reviewer.id, "PAUSED", reviewer.note, reason, confirmation); }, "已暂停；该审查员的旧会话立即失效。")}>暂停</button>
            <button className="danger small" disabled={busy || !confirmation || reviewer.status === "REVOKED"} onClick={() => void run(async () => { await adminApi.setReviewerStatus(reviewer.id, "REVOKED", reviewer.note, reason, confirmation); }, "已撤销；旧会话与后续登录均被拒绝。")}>撤销</button>
          </div></td>
        </tr>)}
        {reviewers.length === 0 && <tr><td colSpan={5}>暂无受邀审查员。</td></tr>}
      </tbody></table></div>
    </section>

    <section className="panel">
      <h3>分稿记录</h3>
      <div className="table-wrap"><table><thead><tr><th>稿件</th><th>版本</th><th>审查员</th><th>状态</th><th>时效</th><th>操作</th></tr></thead><tbody>
        {assignments.map((assignment) => {
          const puzzle = puzzles.find((candidate) => candidate.id === assignment.puzzleId);
          const stale = Boolean(puzzle) && (puzzle?.version !== assignment.puzzleVersion || assignment.status === "ASSIGNED" && puzzle?.status !== "HUMAN_REVIEW");
          return <tr key={assignment.id} data-testid={`assignment-${assignment.id}`}>
            <td>{puzzle?.title ?? assignment.puzzleId}<br /><small>{assignment.puzzleId}</small></td>
            <td>v{assignment.puzzleVersion}</td>
            <td>{reviewers.find((reviewer) => reviewer.id === assignment.reviewerId)?.email ?? assignment.reviewerId}</td>
            <td>{assignmentLabels[assignment.status]}</td>
            <td>{assignment.status === "ASSIGNED" ? (stale ? "版本已变化 · 需重新分稿" : "有效") : "仅追溯"}</td>
            <td><div className="inline-actions">
              <button className="quiet small" disabled={busy || assignment.status !== "ASSIGNED" || !confirmation} onClick={() => setTransfer({ assignmentId: assignment.id, reviewerId: "" })}>转派</button>
              <button className="quiet small" disabled={busy || assignment.status !== "ASSIGNED" || !confirmation} onClick={() => void run(async () => { await adminApi.withdrawAssignment(assignment.id, "管理员撤回分稿", reason, confirmation); }, "分稿已撤回。")}>撤回</button>
            </div></td>
          </tr>;
        })}
        {assignments.length === 0 && <tr><td colSpan={6}>尚无分稿记录。</td></tr>}
      </tbody></table></div>
      <p className="fine-print">稿件一旦保存为新版本，旧分稿自动失效，必须重新分稿；审查员对旧版本的结论只保留为追溯证据。</p>
    </section>
  </div>;
}
