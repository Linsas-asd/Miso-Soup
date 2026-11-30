import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ApiError, api, type RevealPayload } from "./api.ts";
import type { PublicGameState } from "../../../packages/domain/src/game.ts";
import type { PublicPuzzle } from "../../../packages/domain/src/types.ts";

const difficultyNames = { beginner: "入门", easy: "简单", medium: "中等", hard: "困难", hell: "地狱" };
const tasteNames = { clear: "清汤", warm: "暖汤", red: "红汤", black: "黑汤" };
const stageNames = { FOG: "迷雾", GLIMMER: "微光", APPROACH: "逼近", TRUTH: "真相" };

type Screen = "menu" | "library" | "loading" | "game" | "reveal";

function savedGame(): string | null {
  try { return localStorage.getItem("turtle-soup-game"); } catch { return null; }
}

function savedName(): string {
  try { return localStorage.getItem("turtle-soup-name") || "推理者"; } catch { return "推理者"; }
}

export function App() {
  const [screen, setScreen] = useState<Screen>("menu");
  const [puzzles, setPuzzles] = useState<PublicPuzzle[]>([]);
  const [puzzle, setPuzzle] = useState<PublicPuzzle | null>(null);
  const [state, setState] = useState<PublicGameState | null>(null);
  const [reveal, setReveal] = useState<RevealPayload | null>(null);
  const [name, setName] = useState(savedName);
  const [question, setQuestion] = useState("");
  const [finalAnswer, setFinalAnswer] = useState("");
  const [showAnswer, setShowAnswer] = useState(false);
  const [showGiveUp, setShowGiveUp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const feedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void api.puzzles().then(setPuzzles).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "题库加载失败"));
    const gameId = savedGame();
    if (gameId) void resume(gameId);
  }, []);

  useEffect(() => {
    feedRef.current?.scrollTo({ top: feedRef.current.scrollHeight, behavior: "smooth" });
  }, [state?.answers.length, state?.revealedHints.length]);

  async function resume(gameId: string): Promise<void> {
    setScreen("loading");
    setError("");
    try {
      const current = (await api.state(gameId)).state;
      const catalog = await api.puzzles();
      setPuzzles(catalog);
      setPuzzle(catalog.find((item) => item.id === current.puzzleId) ?? null);
      setState(current);
      if (current.status === "REVEAL" || current.status === "REVIEW") await loadReveal(gameId, current);
      else setScreen("game");
    } catch (reason) {
      localStorage.removeItem("turtle-soup-game");
      setScreen("menu");
      setError(reason instanceof ApiError && reason.code === "GAME_NOT_FOUND" ? "上局已结束，请重新选汤。" : "无法恢复上局，请重新选汤。");
    }
  }

  async function loadReveal(gameId: string, current?: PublicGameState): Promise<void> {
    const data = await api.reveal(gameId);
    setReveal(data);
    setState(current ?? null);
    setScreen("reveal");
  }

  async function startGame(puzzleId: string): Promise<void> {
    if (!puzzleId) return;
    setBusy(true);
    setError("");
    try {
      const data = await api.createGame(puzzleId, name.trim() || "推理者");
      setPuzzle(data.puzzle);
      setState(data.state);
      setReveal(null);
      setQuestion("");
      setFinalAnswer("");
      localStorage.setItem("turtle-soup-game", data.state.gameId);
      localStorage.setItem("turtle-soup-name", name.trim() || "推理者");
      setScreen("game");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "开局失败");
    } finally { setBusy(false); }
  }

  async function sendCommand(command: Record<string, unknown>, success?: string): Promise<boolean> {
    if (!state) return false;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await api.command(state.gameId, { ...command, commandId: crypto.randomUUID(), expectedVersion: state.version, createdAt: new Date().toISOString() });
      setState(result.state);
      if (success) setNotice(success);
      return true;
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === "VERSION_CONFLICT") {
        setNotice("状态已同步，请按最新回合操作。");
        const current = (await api.state(state.gameId)).state;
        setState(current);
        if (current.status === "REVEAL" || current.status === "REVIEW") await loadReveal(current.gameId, current);
      } else setError(reason instanceof Error ? reason.message : "操作失败");
      return false;
    } finally { setBusy(false); }
  }

  async function submitQuestion(event?: FormEvent): Promise<void> {
    event?.preventDefault();
    const text = question.trim();
    if (!text || busy) return;
    if (await sendCommand({ type: "SUBMIT_QUESTION", question: text })) setQuestion("");
  }

  async function requestHint(): Promise<void> {
    await sendCommand({ type: "REQUEST_HINT" }, "新的提示已加入线索册");
  }

  async function submitFinal(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!finalAnswer.trim()) return;
    const ok = await sendCommand({ type: "SUBMIT_FINAL_ANSWER", answer: finalAnswer.trim() });
    if (!ok || !state) return;
    const current = (await api.state(state.gameId)).state;
    setState(current);
    if (current.status === "REVEAL" || current.status === "REVIEW") { setShowAnswer(false); await loadReveal(current.gameId, current); }
    else { setShowAnswer(false); setNotice("还差关键要素。结合已获线索，再组织一次完整答案。"); }
  }

  async function giveUp(): Promise<void> {
    const ok = await sendCommand({ type: "REVEAL_SOLUTION" });
    if (ok && state) {
      const current = (await api.state(state.gameId)).state;
      setShowGiveUp(false);
      await loadReveal(current.gameId, current);
    }
  }

  function clearSavedGame(): void {
    localStorage.removeItem("turtle-soup-game");
    setState(null);
    setReveal(null);
    setPuzzle(null);
    setNotice("");
    setError("");
  }

  function backToLibrary(): void {
    clearSavedGame();
    setScreen("library");
  }

  function nextPuzzle(): void {
    if (!puzzle) return;
    const index = puzzles.findIndex((item) => item.id === puzzle.id);
    const next = puzzles[index + 1];
    if (next) void startGame(next.id);
    else backToLibrary();
  }

  return (
    <div className={`app stage-${state?.atmosphereStage.toLowerCase() ?? "fog"}`}>
      <div className="ambient" aria-hidden="true"><span /><span /><span /><span /><span /></div>
      <header className="topbar">
        <button className="brand" onClick={() => { clearSavedGame(); setScreen("menu"); }} aria-label="返回主菜单"><span className="brand-mark">汤</span><span><strong>谜汤</strong><small>LATERAL THINKING</small></span></button>
        <div className="topbar-right"><span className="local-badge"><i />离线桌面版</span><span className="profile">{name.slice(0, 1) || "推"}</span></div>
      </header>

      {(error || notice) && <div className={`toast ${error ? "toast-error" : ""}`} role="status"><span>{error || notice}</span><button onClick={() => { setError(""); setNotice(""); }} aria-label="关闭提示">×</button></div>}

      {screen === "menu" && <MainMenu canContinue={Boolean(savedGame())} onContinue={() => { const id = savedGame(); if (id) void resume(id); }} onLibrary={() => setScreen("library")} />}
      {screen === "library" && <Library puzzles={puzzles} name={name} setName={setName} busy={busy} onBack={() => setScreen("menu")} onStart={(id) => void startGame(id)} />}
      {screen === "loading" && <div className="center-state"><div className="loader" /><h2>正在温汤…</h2><p>恢复场景与推理记录</p></div>}
      {screen === "game" && state && puzzle && (
        <main className="game-layout">
          <section className="game-main">
            <div className="scene-heading"><div><span className="eyebrow">个人挑战 · 本地规则主持</span><h1>{puzzle.title}</h1></div><div className="stage-pill"><span />{stageNames[state.atmosphereStage]}</div></div>
            <article className="surface-card"><span className="card-label">汤 面</span><p>{puzzle.surface}</p><div className="surface-footer"><span>{puzzle.metadata.estimatedMinutes} 分钟 · {tasteNames[puzzle.metadata.taste]}</span><span>进度自动保存在本机</span></div></article>
            <section className="conversation" aria-label="问答记录">
              <div className="section-title"><h2>推理记录</h2><span>{state.answers.length} 次提问</span></div>
              <div className="answer-feed" ref={feedRef}>
                {state.answers.length === 0 ? <div className="empty-feed"><div className="empty-icon">?</div><h3>从第一个问题开始</h3><p>一次只问一个可以用“是 / 不是”回答的事实。</p><div className="suggestions">{puzzle.suggestedQuestions.map((item) => <button key={item} disabled={busy} onClick={() => setQuestion(item)}>{item}</button>)}</div></div> : state.answers.map((answer) => <div className="qa-row" key={answer.questionId}><div className="question-bubble"><small>你</small><p>{answer.question}</p></div><div className={`host-answer answer-${answer.outcome.toLowerCase()}`}><small>主持人</small><strong>{answer.displayAnswer}</strong>{answer.needsReview && <span>待复核</span>}</div></div>)}
              </div>
            </section>
            <form className="question-form" onSubmit={(event) => void submitQuestion(event)}>
              <div className="turn-line"><span><i />轮到你了</span><span>单人模式 · 不限时</span></div>
              <div className="input-row"><input aria-label="输入封闭式问题" value={question} maxLength={200} disabled={busy} onChange={(event) => setQuestion(event.target.value)} placeholder="输入一个可以用是或不是回答的问题" /><button className="primary" disabled={busy || !question.trim()}>{busy ? "思考中…" : "提问"}<span>↗</span></button></div>
              <p className="input-help">Enter 提交 · 避免“是谁 / 为什么 / 如何”等开放式问题</p>
            </form>
          </section>

          <aside className="side-panel">
            <section className="clue-book"><div className="section-title"><h2>线索册</h2><span>{state.clueTexts.length} 条已确认</span></div>{state.clueTexts.length === 0 ? <div className="clue-empty"><span>◇</span><p>尚无确认线索</p><small>有效回答会自动沉淀到这里</small></div> : <ul>{state.clueTexts.map((clue, index) => <li key={clue}><span>{String(index + 1).padStart(2, "0")}</span><p>{clue}</p></li>)}</ul>}{state.revealedHints.map((hint) => <div className="hint-card" key={hint.level}><span>提示 {hint.level}</span><p>{hint.text}</p></div>)}</section>
            <div className="action-panel"><button className="secondary" disabled={busy} onClick={() => void requestHint()}><span>提示</span><small>{state.players[0]?.hintPoints ?? 0} 点</small></button><button className="secondary" disabled={busy} onClick={() => setShowAnswer(true)}><span>提交汤底</span><small>完成推理</small></button><button className="text-button" disabled={busy} onClick={() => setShowGiveUp(true)}>放弃并查看真相</button></div>
            <div className="rules-note"><strong>主持人守则</strong><p>回答只有“是 / 不是 / 是也不是 / 与此无关”。未知问题会要求拆分，不会凭空猜测。</p></div>
          </aside>
        </main>
      )}

      {screen === "reveal" && reveal && state && <Reveal reveal={reveal} state={state} onRestart={backToLibrary} onNext={nextPuzzle} hasNext={Boolean(puzzle && puzzles.findIndex((item) => item.id === puzzle.id) < puzzles.length - 1)} />}

      {showAnswer && <Modal title="提交你的汤底" onClose={() => setShowAnswer(false)}><p className="modal-intro">请还原完整因果链，而不只是猜中一个关键词。</p><form onSubmit={(event) => void submitFinal(event)}><textarea autoFocus aria-label="完整汤底答案" value={finalAnswer} onChange={(event) => setFinalAnswer(event.target.value)} maxLength={3000} placeholder="谁？发生了什么？为什么？关键证据是什么？" /><div className="modal-footer"><span>{finalAnswer.length} / 3000</span><button type="button" className="ghost" onClick={() => setShowAnswer(false)}>再想想</button><button className="primary" disabled={busy || !finalAnswer.trim()}>{busy ? "判定中…" : "提交判定"}</button></div></form></Modal>}
      {showGiveUp && <Modal title="要放弃本局吗？" onClose={() => setShowGiveUp(false)}><p className="modal-intro">汤底将被揭晓，本局会记录为放弃。</p><div className="modal-footer"><button className="ghost" onClick={() => setShowGiveUp(false)}>继续推理</button><button className="danger" disabled={busy} onClick={() => void giveUp()}>揭晓真相</button></div></Modal>}
    </div>
  );
}

function MainMenu({ canContinue, onContinue, onLibrary }: { canContinue: boolean; onContinue: () => void; onLibrary: () => void }) {
  return <main className="main-menu"><section className="menu-hero"><span className="eyebrow">一碗汤 · 一个未被说出的真相</span><h1>谜汤</h1><p>在雨声里提问，在规则中推理。<br />完整离线单人体验，进度自动保存在本机。</p><div className="menu-actions"><button className="primary" onClick={onLibrary}>开始推理 <span>→</span></button><button className="secondary" disabled={!canContinue} onClick={onContinue}>继续上局</button></div></section><section className="mode-panel"><div className="section-title"><h2>游戏模式</h2><span>V1 离线版</span></div><button className="mode-card active" onClick={onLibrary}><span className="mode-icon">独</span><span><strong>单人推理</strong><small>本地题库 · 规则主持 · 自动存档</small></span><b>已启用</b></button>{[["多人联机", "尚需房间服务与同步协议"], ["在线 AI 主持", "尚需模型适配与安全裁决"], ["语音游玩", "尚需语音识别与播放适配"], ["创意工坊", "尚需 UGC 审核与版本管理"]].map(([title, detail]) => <button className="mode-card" key={title} disabled><span className="mode-icon">{title?.slice(0, 1) ?? "未"}</span><span><strong>{title ?? "未来模式"}</strong><small>{detail}</small></span><b>尚未启用</b></button>)}</section></main>;
}

function Library({ puzzles, name, setName, busy, onBack, onStart }: { puzzles: PublicPuzzle[]; name: string; setName: (value: string) => void; busy: boolean; onBack: () => void; onStart: (puzzleId: string) => void }) {
  const [selectedId, setSelectedId] = useState(puzzles[0]?.id ?? "");
  const selected = puzzles.find((item) => item.id === selectedId) ?? puzzles[0];
  return <main className="puzzle-library"><div className="library-heading"><div><span className="eyebrow">选择今晚的一碗汤</span><h1>汤库</h1></div><button className="ghost" onClick={onBack}>返回主菜单</button></div><div className="puzzle-grid">{puzzles.map((item) => <button key={item.id} className={`puzzle-card ${selected?.id === item.id ? "selected" : ""}`} onClick={() => setSelectedId(item.id)}><span className="puzzle-card-top"><b>{difficultyNames[item.metadata.difficulty]}</b><small>{tasteNames[item.metadata.taste]} · {item.metadata.ageRating}</small></span><h2>{item.title}</h2><p>{item.surface}</p><span className="puzzle-card-footer">约 {item.metadata.estimatedMinutes} 分钟 <i>{selected?.id === item.id ? "已选择" : "选择"}</i></span></button>)}</div><section className="start-card library-start"><div className="start-card-top"><span className="eyebrow">个人挑战</span><span className="ai-tag">本地规则主持</span></div>{selected ? <><div className="puzzle-title"><div><h2>{selected.title}</h2><p>{selected.surface}</p></div><div className="difficulty">{difficultyNames[selected.metadata.difficulty]}</div></div><div className="tags"><span>{tasteNames[selected.metadata.taste]}</span><span>{selected.metadata.ageRating}</span><span>{selected.metadata.playerCount.min}–{selected.metadata.playerCount.max} 人</span><span>约 {selected.metadata.estimatedMinutes} 分钟</span></div><label className="name-field">你的称呼<input value={name} maxLength={40} onChange={(event) => setName(event.target.value)} placeholder="输入称呼" /></label><button className="primary start-button" disabled={busy || !selected} onClick={() => onStart(selected.id)}>{busy ? "正在准备…" : "开始推理"}<span>→</span></button><small className="privacy-note">无需联网 · 进度仅保存在本机</small></> : <div className="loading-puzzle"><div className="loader" /><p>正在读取题库…</p></div>}</section></main>;
}

function Reveal({ reveal, state, onRestart, onNext, hasNext }: { reveal: RevealPayload; state: PublicGameState; onRestart: () => void; onNext: () => void; hasNext: boolean }) {
  return <main className="reveal-page"><div className="reveal-heading"><span className="eyebrow">{reveal.result === "WIN" ? "真相大白" : "本局结束"}</span><h1>{reveal.title}</h1><p>{reveal.result === "WIN" ? "你已还原完整因果链" : "真相已揭晓，下一次会走得更远"}</p></div><div className="reveal-grid"><article className="solution-card"><span className="card-label">完 整 汤 底</span><p>{reveal.solution}</p></article><aside className="review-card"><div className="section-title"><h2>关键汤眼</h2><span>{reveal.keyEyes.filter((eye) => eye.hit).length} / {reveal.keyEyes.length}</span></div>{reveal.keyEyes.map((eye, index) => <div className={`eye-review ${eye.hit ? "hit" : ""}`} key={eye.clueText}><span>{eye.hit ? "✓" : index + 1}</span><p>{eye.clueText}</p></div>)}<div className="review-stats"><div><strong>{state.answers.length}</strong><span>提问次数</span></div><div><strong>{state.revealedHints.length}</strong><span>使用提示</span></div></div></aside></div><details className="replay"><summary>查看完整问答回放</summary>{reveal.answers.map((answer) => <div key={answer.questionId}><span>{answer.question}</span><strong>{answer.displayAnswer}</strong></div>)}</details><div className="reveal-actions"><button className="primary" onClick={hasNext ? onNext : onRestart}>{hasNext ? "下一碗汤" : "返回汤库"} <span>→</span></button><button className="ghost" onClick={onRestart}>返回汤库</button></div></main>;
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const handler = (event: KeyboardEvent): void => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onClose]);
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section className="modal" role="dialog" aria-modal="true" aria-label={title}><div className="modal-title"><h2>{title}</h2><button onClick={onClose} aria-label="关闭">×</button></div>{children}</section></div>;
}
