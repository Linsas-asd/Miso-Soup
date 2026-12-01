import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { ApiError, api, type CatalogStatus, type RevealPayload, type StorageHealth } from "./api.ts";
import { getClientStorageStatus, getClientValue, removeClientValue, setClientValue, subscribeClientStorageStatus, type ClientStorageStatus } from "./client-state.ts";
import { AudioManager, loadAudioSettings, saveAudioSettings, type AudioSettings } from "./audio.ts";
import { extractVerificationToken, OnlineError, PlayerOnlineClient, type PlayerProfile, type ReviewerApplicationView } from "./online.ts";
import { createSpeechProvider, type SpeechProgress } from "./speech.ts";
import type { PublicAnswer, PublicGameState } from "../../../packages/domain/src/game.ts";
import type { PublicPuzzle } from "../../../packages/domain/src/types.ts";

const difficultyNames = { beginner: "入门", easy: "简单", medium: "中等", hard: "困难", hell: "地狱" };
const tasteNames = { clear: "清汤", warm: "暖汤", red: "红汤", black: "黑汤" };
const genreNames = { daily: "日常", campus: "校园", workplace: "职场", heartwarming: "温情", suspense: "悬疑", folklore: "民俗", scifi: "科幻" };
const stageNames = { FOG: "迷雾", GLIMMER: "微光", APPROACH: "逼近", TRUTH: "真相" };
type Screen = "menu" | "library" | "loading" | "reading" | "game" | "reveal";
type AccountMode = "login" | "register" | "verify" | "reset-request" | "reset";
type NarrationStatus = "idle" | "speaking" | "paused" | "muted" | "unavailable";
type ClueCategory = PublicGameState["clues"][number]["category"];
interface LocalHistoryEntry { puzzleId: string; result: string; questions: number; hints: number; seconds: number; at: string; }

function readLocal<T>(key: string, fallback: T): T { try { return JSON.parse(getClientValue(key) ?? "null") as T ?? fallback; } catch { return fallback; } }
function writeLocal(key: string, value: unknown): Promise<void> { return setClientValue(key, JSON.stringify(value)); }
function savedGame(): string | null { return getClientValue("turtle-soup-game"); }
function savedName(): string { return getClientValue("turtle-soup-name") || "推理者"; }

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
  const [showSettings, setShowSettings] = useState(false);
  const [showAccount, setShowAccount] = useState(false);
  const [showHint, setShowHint] = useState(false);
  const [showSave, setShowSave] = useState(false);
  const [showAchievements, setShowAchievements] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [clueDrawerOpen, setClueDrawerOpen] = useState(false);
  const [favorites, setFavorites] = useState<string[]>(() => readLocal("mitang-favorites", []));
  const [saveStatus, setSaveStatus] = useState<"saved" | "saving" | "error">("saved");
  const [clientSaveStatus, setClientSaveStatus] = useState<ClientStorageStatus>(getClientStorageStatus);
  const [musicPlaying, setMusicPlaying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [settings, setSettings] = useState(loadAudioSettings);
  const [voices, setVoices] = useState<{ name: string; lang: string }[]>([]);
  const [subtitle, setSubtitle] = useState("");
  const [readingProgress, setReadingProgress] = useState(0);
  const [readingGranularity, setReadingGranularity] = useState<SpeechProgress["granularity"]>("segment");
  const [speaking, setSpeaking] = useState(false);
  const [narrationStatus, setNarrationStatus] = useState<NarrationStatus>("idle");
  const [lastNarration, setLastNarration] = useState<{ text: string; kind: "surface" | "answer" | "reveal"; answerId?: string }>({ text: "", kind: "surface" });
  const [spokenAnswerId, setSpokenAnswerId] = useState("");
  const [completed, setCompleted] = useState<string[]>(() => readLocal("mitang-completed", []));
  const [notes, setNotes] = useState<Record<string, string>>(() => readLocal("mitang-notes", {}));
  const [token, setToken] = useState<string | null>(null);
  const [profile, setProfile] = useState<PlayerProfile | null>(null);
  const [reviewerStatus, setReviewerStatus] = useState<ReviewerApplicationView | null>(null);
  const [storage, setStorage] = useState<StorageHealth>();
  const [catalogStatus, setCatalogStatus] = useState<CatalogStatus>();
  const [startedAt, setStartedAt] = useState<number>(Date.now());
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const feedRef = useRef<HTMLDivElement>(null);
  const audioRef = useRef<AudioManager | null>(null);
  const speechRef = useRef(createSpeechProvider());
  const speechSequence = useRef(0);
  const composing = useRef(false);
  const questionRef = useRef<HTMLInputElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const drawerTriggerRef = useRef<HTMLButtonElement>(null);
  const [stageBanner, setStageBanner] = useState("");
  const stageRef = useRef<string>("");
  const [compactLayout, setCompactLayout] = useState(() => window.matchMedia("(max-width: 1180px)").matches);
  const drawerHidden = compactLayout && !clueDrawerOpen;
  if (!audioRef.current) audioRef.current = new AudioManager(settings);

  useEffect(() => {
    void Promise.all([api.puzzles(), api.catalogStatus().catch(() => undefined)]).then(([list, status]) => { setPuzzles(list); if (status) setCatalogStatus(status); }).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "题库加载失败"));
    void api.health().then((health) => setStorage(health.storage)).catch(() => undefined);
    const gameId = savedGame();
    if (gameId) void resume(gameId);
    const unlock = (): void => { void audioRef.current?.unlock(); };
    window.addEventListener("pointerdown", unlock, { once: true });
    void speechRef.current.voices?.().then(setVoices).catch(() => undefined);
    return () => { window.removeEventListener("pointerdown", unlock); speechRef.current.cancel(); audioRef.current?.dispose(); };
  }, []);

  useEffect(() => {
    const stage = state?.atmosphereStage;
    if (!stage) return;
    audioRef.current?.setAtmosphere(stage);
    if (stageRef.current && stageRef.current !== stage) {
      setStageBanner({ FOG: "迷雾重新聚拢", GLIMMER: "微光浮现", APPROACH: "逼近真相", TRUTH: "真相在望" }[stage]);
    }
    stageRef.current = stage;
  }, [state?.atmosphereStage]);

  useEffect(() => {
    if (!stageBanner) return;
    const timer = window.setTimeout(() => setStageBanner(""), 2600);
    return () => window.clearTimeout(timer);
  }, [stageBanner]);

  useEffect(() => {
    audioRef.current?.update(settings);
    void saveAudioSettings(settings).catch(() => undefined);
    document.documentElement.style.setProperty("--font-scale", String(settings.fontSize / 16));
    document.documentElement.classList.toggle("reduce-motion", settings.reduceMotion);
  }, [settings]);

  useEffect(() => {
    if ((settings.masterMuted || settings.narrationMuted) && speaking) {
      stopSpeech("muted");
      setReadingProgress((lastNarration.text || puzzle?.surface || "").length);
    }
  }, [settings.masterMuted, settings.narrationMuted, speaking]);

  useEffect(() => subscribeClientStorageStatus(setClientSaveStatus), []);

  useEffect(() => {
    const media = window.matchMedia("(max-width: 1180px)");
    const update = (): void => setCompactLayout(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (!clueDrawerOpen) return;
    const previous = document.activeElement as HTMLElement | null;
    drawerRef.current?.querySelector<HTMLElement>("button, summary, input, textarea, select")?.focus();
    const handler = (event: KeyboardEvent): void => {
      if (event.key === "Escape") { event.preventDefault(); setClueDrawerOpen(false); return; }
      if (event.key !== "Tab" || !drawerRef.current) return;
      const focusable = [...drawerRef.current.querySelectorAll<HTMLElement>("button:not(:disabled), summary, input, textarea, select, a[href]")];
      const first = focusable[0], last = focusable.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    window.addEventListener("keydown", handler);
    return () => {
      window.removeEventListener("keydown", handler);
      const target = previous?.isConnected ? previous : drawerTriggerRef.current;
      target?.focus();
    };
  }, [clueDrawerOpen]);

  useEffect(() => {
    const scene = screen === "reveal" ? "reveal" : screen === "game" || screen === "reading" ? "game" : "menu";
    void audioRef.current?.playMusic(scene).then(() => setMusicPlaying(audioRef.current?.isMusicPlaying() ?? false));
  }, [screen, settings.masterMuted]);

  useEffect(() => { feedRef.current?.scrollTo({ top: feedRef.current.scrollHeight, behavior: settings.reduceMotion ? "auto" : "smooth" }); }, [state?.answers.length, state?.revealedHints.length, settings.reduceMotion]);

  useEffect(() => {
    if (screen !== "game") return;
    const update = (): void => setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    update(); const timer = window.setInterval(update, 1000); return () => window.clearInterval(timer);
  }, [screen, startedAt]);

  useEffect(() => {
    let cancelled = false;
    const restore = async (): Promise<void> => {
      try {
        const stored = window.mitangDesktop ? await window.mitangDesktop.getPlayerSession() : getClientValue("mitang-player-token");
        if (!stored || cancelled) return;
        const user = await new PlayerOnlineClient(stored).me();
        if (!cancelled) { setToken(stored); setProfile(user.user); }
      } catch { if (window.mitangDesktop) await window.mitangDesktop.clearPlayerSession(); else removeClientValue("mitang-player-token"); }
    };
    void restore();
    return () => { cancelled = true; };
  }, []);

  async function narrate(text: string, kind: "surface" | "answer" | "reveal" = "answer", answerId?: string, onProgress?: (progress: SpeechProgress) => void, settingsOverride?: AudioSettings): Promise<void> {
    if (!text.trim()) return;
    const activeSettings = settingsOverride ?? settings;
    const sequence = ++speechSequence.current;
    setSubtitle(text); setLastNarration({ text, kind, ...(answerId ? { answerId } : {}) });
    setReadingProgress(0); setReadingGranularity("segment");
    if (activeSettings.masterMuted || activeSettings.narrationMuted) {
      setSpeaking(false); setNarrationStatus("muted"); setReadingProgress(text.length); onProgress?.({ type: "complete", charIndex: text.length });
      return;
    }
    setSpeaking(true); setNarrationStatus("speaking"); audioRef.current?.duck(true);
    try {
      const played = await speechRef.current.speak(text, activeSettings, (progress) => {
        if (sequence !== speechSequence.current) return;
        if (progress.granularity) setReadingGranularity(progress.granularity);
        if (progress.type === "boundary" && progress.charIndex !== undefined) {
          const end = Math.min(text.length, progress.charIndex + (progress.charLength ?? 1));
          setReadingProgress((current) => Math.max(current, end));
        } else if (progress.type === "segment-end" && progress.charIndex !== undefined) setReadingProgress((current) => Math.max(current, progress.charIndex!));
        else if (progress.type === "complete") setReadingProgress(text.length);
        onProgress?.(progress);
      });
      if (sequence === speechSequence.current) { setNarrationStatus(played ? "idle" : "unavailable"); if (played) { setReadingProgress(text.length); setSpokenAnswerId(answerId ?? ""); } }
    } catch {
      if (sequence === speechSequence.current) setNarrationStatus("unavailable");
    } finally { if (sequence === speechSequence.current) { setSpeaking(false); audioRef.current?.duck(false); } }
  }

  function stopSpeech(status: NarrationStatus = "idle"): void {
    speechSequence.current += 1; speechRef.current.cancel(); setSpeaking(false); audioRef.current?.duck(false); setNarrationStatus(status);
  }

  function cancelSpeech(): void { stopSpeech(lastNarration.text ? "paused" : "idle"); }

  async function toggleNarration(): Promise<void> {
    if (speaking) {
      if (narrationStatus === "paused") {
        const resumed = await speechRef.current.resume?.();
        if (resumed) setNarrationStatus("speaking");
      } else {
        const paused = await speechRef.current.pause?.();
        if (paused) setNarrationStatus("paused");
      }
      return;
    }
    const text = lastNarration.text || puzzle?.surface || "";
    void narrate(text, lastNarration.kind, lastNarration.answerId);
  }

  function toggleNarrationMute(): void {
    const next = !settings.narrationMuted;
    if (next) { stopSpeech("muted"); setReadingProgress((lastNarration.text || puzzle?.surface || "").length); }
    updateSetting("narrationMuted", next);
    setNarrationStatus(next ? "muted" : "idle");
    if (!next && screen === "reading" && puzzle) void narrate(puzzle.surface, "surface", undefined, undefined, { ...settings, narrationMuted: false });
  }

  function dismissSpeech(): void { stopSpeech(); setSubtitle(""); }

  function replaySurface(): void {
    if (!puzzle) return;
    setScreen("reading"); setReadingProgress(0); void narrate(puzzle.surface, "surface");
  }

  function finishReading(): void {
    stopSpeech(); setSubtitle(""); setScreen("game");
  }

  function toggleMusic(): void { void (async () => {
    await audioRef.current?.unlock();
    if (settings.masterMuted) { updateSetting("masterMuted", false); await audioRef.current?.playMusic(screen === "reveal" ? "reveal" : screen === "game" || screen === "reading" ? "game" : "menu"); }
    else if (audioRef.current?.isMusicPlaying()) audioRef.current?.pauseMusic();
    else if (!audioRef.current?.hasCurrentMusic()) await audioRef.current?.playMusic(screen === "reveal" ? "reveal" : screen === "game" || screen === "reading" ? "game" : "menu");
    else await audioRef.current?.resumeMusic();
    setMusicPlaying(audioRef.current?.isMusicPlaying() ?? false);
  })(); }

  async function resume(gameId: string): Promise<void> {
    setScreen("loading"); setError("");
    try {
      const current = (await api.state(gameId)).state;
      const catalog = await api.puzzles();
      setPuzzles(catalog); setPuzzle(catalog.find((item) => item.id === current.puzzleId) ?? null); setState(current);
      const started = Date.parse(current.createdAt);
      setStartedAt(Number.isFinite(started) && started <= Date.now() ? started : Date.now()); setElapsedSeconds(0); setSaveStatus("saved");
      if (current.status === "REVEAL" || current.status === "REVIEW") await loadReveal(gameId, current);
      else setScreen("game");
    } catch (reason) {
      await removeClientValue("turtle-soup-game").catch(() => undefined);
      setScreen("menu"); setError(reason instanceof ApiError && reason.code === "GAME_NOT_FOUND" ? "上局已结束，请重新选汤。" : "无法恢复上局，请重新选汤或检查存档。");
    }
  }

  async function loadReveal(gameId: string, current?: PublicGameState): Promise<void> {
    const data = await api.reveal(gameId);
    setReveal(data); setState(current ?? null); setScreen("reveal");
    audioRef.current?.effect("answer");
    audioRef.current?.revealCue();
    if (settings.autoReadReveal && !settings.masterMuted && !settings.narrationMuted) void narrate(data.solution, "reveal");
  }

  async function startGame(puzzleId: string): Promise<void> {
    if (!puzzleId) return;
    setBusy(true); setError(""); cancelSpeech();
    try {
      await audioRef.current?.unlock();
      const selected = puzzles.find((item) => item.id === puzzleId);
      const data = await api.createGame(puzzleId, name.trim() || "推理者", selected?.version);
      setPuzzle(data.puzzle); setState(data.state); setReveal(null); setQuestion(""); setFinalAnswer(""); setReviewOpen(false);
      setStartedAt(Date.parse(data.state.createdAt)); setElapsedSeconds(0); setSaveStatus("saved"); setSpokenAnswerId("");
      try { await Promise.all([setClientValue("turtle-soup-game", data.state.gameId), setClientValue("turtle-soup-name", name.trim() || "推理者"), setClientValue("mitang-started-at", String(Date.now()))]); }
      catch { setNotice("本局已保存，但续玩入口写入失败；请检查磁盘权限，暂时不要关闭程序。"); }
      setScreen("reading"); audioRef.current?.effect("click");
      void narrate(data.puzzle.surface, "surface");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "开局失败"); }
    finally { setBusy(false); }
  }

  async function sendCommand(command: Record<string, unknown>, success?: string): Promise<boolean> {
    if (!state) return false;
    setBusy(true); setSaveStatus("saving"); setError(""); setNotice("");
    try {
      const result = await api.command(state.gameId, { ...command, commandId: crypto.randomUUID(), expectedVersion: state.version, createdAt: new Date().toISOString() });
      setState(result.state); setSaveStatus("saved");
      if (command.type === "SUBMIT_QUESTION" && !result.duplicate) {
        const answer = result.state.answers.at(-1);
        if (answer) {
          if (answer.formal) audioRef.current?.effect("answer");
          void narrate(`${answer.question}。${answer.displayAnswer}`, "answer", answer.questionId);
        }
      }
      if (success) setNotice(success);
      return true;
    } catch (reason) {
      setSaveStatus("error");
      if (reason instanceof ApiError && reason.code === "QUESTION_REJECTED") { setError(reason.message); if (!settings.masterMuted) void narrate(reason.message); }
      else if (reason instanceof ApiError && reason.code === "VERSION_CONFLICT") {
        setNotice("状态已同步，请按最新回合操作。");
        const current = (await api.state(state.gameId)).state; setState(current);
        if (current.status === "REVEAL" || current.status === "REVIEW") await loadReveal(current.gameId, current);
      } else setError(reason instanceof Error ? reason.message : "操作失败");
      return false;
    } finally { setBusy(false); setSaveStatus((current) => current === "saving" ? "error" : current); }
  }

  async function submitQuestion(event?: FormEvent): Promise<void> {
    event?.preventDefault(); const text = question.trim(); if (busy || composing.current) return;
    if (!text) { setError("请输入一个问题，推荐问题可直接填入。"); questionRef.current?.focus(); return; }
    if (await sendCommand({ type: "SUBMIT_QUESTION", question: text })) setQuestion("");
  }
  function openHint(): void { audioRef.current?.effect("click"); setShowHint(true); }
  async function requestHint(): Promise<void> { setShowHint(false); audioRef.current?.effect("click"); await sendCommand({ type: "REQUEST_HINT" }, "新的提示已加入线索册"); }
  async function submitFinal(event: FormEvent): Promise<void> {
    event.preventDefault(); if (!finalAnswer.trim() || !state) return;
    const ok = await sendCommand({ type: "SUBMIT_FINAL_ANSWER", answer: finalAnswer.trim() }); if (!ok) return;
    const current = (await api.state(state.gameId)).state; setState(current); setElapsedSeconds(Math.max(1, Math.round((Date.now() - startedAt) / 1000)));
    if (current.status === "REVEAL" || current.status === "REVIEW") { setShowAnswer(false); await loadReveal(current.gameId, current); }
    else { setShowAnswer(false); setNotice("还差关键要素。结合已获线索，再组织一次完整答案。"); }
  }
  async function giveUp(): Promise<void> {
    if (!state) return;
    const ok = await sendCommand({ type: "REVEAL_SOLUTION" }); if (!ok) return;
    const current = (await api.state(state.gameId)).state; setElapsedSeconds(Math.max(1, Math.round((Date.now() - startedAt) / 1000))); setShowGiveUp(false); await loadReveal(current.gameId, current);
  }

  async function clearSavedGame(): Promise<void> { stopSpeech(); await Promise.all([removeClientValue("turtle-soup-game"), removeClientValue("mitang-started-at")]).catch(() => undefined); setState(null); setReveal(null); setPuzzle(null); setNotice(""); setError(""); }
  function backToLibrary(): void { void clearSavedGame().then(() => setScreen("library")); }
  function nextPuzzle(): void { if (!puzzle) return; const next = puzzles[puzzles.findIndex((item) => item.id === puzzle.id) + 1]; if (next) void startGame(next.id); else backToLibrary(); }

  useEffect(() => {
    if (screen !== "reveal" || !reveal || !puzzle) return;
    const next = completed.includes(puzzle.id) ? completed : [...completed, puzzle.id];
    setCompleted(next); void writeLocal("mitang-completed", next).catch(() => undefined);
    const history = readLocal<LocalHistoryEntry[]>("mitang-history", []);
    void writeLocal("mitang-history", [...history.slice(-49), { puzzleId: puzzle.id, result: reveal.result, questions: state?.answers.filter((answer) => answer.formal).length ?? 0, hints: state?.revealedHints.length ?? 0, seconds: elapsedSeconds, at: new Date().toISOString() }]).catch(() => undefined);
  }, [screen]);

  async function authenticated(action: (client: PlayerOnlineClient) => Promise<void>): Promise<void> {
    setBusy(true); setError("");
    try { await action(new PlayerOnlineClient(token)); setNotice("账户操作成功"); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "账户操作失败"); }
    finally { setBusy(false); }
  }

  async function saveToken(value: string): Promise<void> {
    if (window.mitangDesktop) await window.mitangDesktop.setPlayerSession(value); else await setClientValue("mitang-player-token", value);
    setToken(value);
  }
  async function refreshReviewerStatus(): Promise<void> {
    if (!token) { setReviewerStatus(null); return; }
    try { setReviewerStatus(await new PlayerOnlineClient(token).reviewerApplication()); }
    catch { setReviewerStatus(null); }
  }
  useEffect(() => { void refreshReviewerStatus(); }, [token, showAccount]);
  async function login(email: string, password: string): Promise<void> {
    const result = await new PlayerOnlineClient(null).login(email, password); await saveToken(result.token); setProfile(result.user); setShowAccount(false); setNotice(`欢迎回来，${result.user.nickname}`);
  }
  async function logout(): Promise<void> {
    try { if (token) await new PlayerOnlineClient(token).logout(); } finally { if (window.mitangDesktop) await window.mitangDesktop.clearPlayerSession(); else await removeClientValue("mitang-player-token"); setToken(null); setProfile(null); setNotice("已退出在线账户，离线游戏仍可继续"); }
  }
  function updateNotes(puzzleId: string, value: string): void { const next = { ...notes, [puzzleId]: value }; setNotes(next); void writeLocal("mitang-notes", next).catch(() => undefined); }
  function toggleFavorite(puzzleId: string): void { const next = favorites.includes(puzzleId) ? favorites.filter((id) => id !== puzzleId) : [...favorites, puzzleId]; setFavorites(next); void writeLocal("mitang-favorites", next).catch(() => undefined); }
  function fillQuestion(text: string): void { setQuestion(text); questionRef.current?.focus(); }
  function updateSetting<K extends keyof AudioSettings>(key: K, value: AudioSettings[K]): void { setSettings((current) => ({ ...current, [key]: value })); }

  const history = readLocal<LocalHistoryEntry[]>("mitang-history", []);
  const formalAnswers = state?.answers.filter((answer) => answer.formal) ?? [];
  const latestFormal = formalAnswers.at(-1);
  const elapsedLabel = `${Math.floor(elapsedSeconds / 60)}:${String(elapsedSeconds % 60).padStart(2, "0")}`;
  const phase = screen === "loading" ? "LOADING" : error ? "ERROR" : screen === "reveal" ? (reviewOpen ? "REVIEW" : "REVEAL") : screen === "reading" ? "READING_SURFACE" : screen === "menu" ? "READY" : showHint ? "HINT_MODAL" : showAnswer ? "FINAL_ANSWER_MODAL" : speaking ? "ANSWERING" : busy ? "ANSWERING" : latestFormal ? "ANSWER_RESULT" : "READY";
  const appStyle = { "--font-scale": settings.fontSize / 16 } as CSSProperties;
  return (
    <div className={`app ${screen === "game" || screen === "reading" ? "in-game" : ""} stage-${state?.atmosphereStage.toLowerCase() ?? "fog"}`} style={appStyle} data-phase={phase} onPointerDown={() => audioRef.current?.effect("click")}>
      <div className="ambient" aria-hidden="true"><span /><span /><span /><span /><span /></div>
      <header className="topbar" inert={clueDrawerOpen || undefined}>
        <button className="brand" onClick={() => { stopSpeech(); setScreen("menu"); }} aria-label="返回主菜单"><span className="brand-mark">汤</span><span><strong>谜汤</strong><small>LATERAL THINKING</small></span></button>
        {(screen === "game" || screen === "reading") && state && puzzle && <div className="archive-context"><span className="archive-number">ARCHIVE · {puzzle.id.replace(/[^a-z0-9-]/gi, "").slice(-12).toUpperCase()}</span><strong>{puzzle.title}</strong><span className="mode-label">{screen === "reading" ? "主持人开场" : "单人推理"}</span></div>}
        <div className="topbar-right">
          {(screen === "game" || screen === "reading" || clientSaveStatus !== "saved") && <span className={`save-badge save-${clientSaveStatus === "error" ? "error" : clientSaveStatus === "saving" ? "saving" : saveStatus}`} title={clientSaveStatus === "error" ? "设置、笔记或续玩入口写入失败，请检查磁盘权限" : undefined}><i />{clientSaveStatus === "error" ? "本机写入失败" : clientSaveStatus === "saving" ? "正在保存" : saveStatus === "saving" ? "保存中" : saveStatus === "error" ? "保存异常" : "已保存到本机"}</span>}
          <button className={`icon-button ${musicPlaying ? "active" : ""}`} onClick={toggleMusic} aria-label={musicPlaying ? "暂停背景音乐" : "播放背景音乐"} title={musicPlaying ? "暂停背景音乐" : "播放背景音乐"}><span>{musicPlaying ? "♫" : "♪"}</span></button>
          {(screen === "game" || screen === "reading") && <button className={`icon-button ${speaking ? "active" : ""}`} onClick={() => void toggleNarration()} aria-label={speaking ? narrationStatus === "paused" ? "继续旁白" : "暂停旁白" : "重播旁白"} title={speaking ? narrationStatus === "paused" ? "继续旁白" : "暂停旁白" : "从头重播旁白"}><span>{speaking && narrationStatus !== "paused" ? "Ⅱ" : "▷"}</span></button>}
          <button className="ghost compact" onClick={() => setShowSettings(true)}>设置</button>
          {screen === "game" && <button className="ghost compact room-exit" onClick={() => setShowSave(true)}>退出房间</button>}
          <button className="account-button" onClick={() => setShowAccount(true)} aria-label="账户菜单"><span className="profile">{(profile?.nickname || name).slice(0, 1) || "推"}</span><span>{profile ? profile.nickname : "离线访客"}</span><b>⌄</b></button>
        </div>
      </header>
      {(error || notice) && <div className={`toast ${error ? "toast-error" : ""}`} role="status"><span>{error || notice}</span><button onClick={() => { setError(""); setNotice(""); }} aria-label="关闭提示">×</button></div>}
      {stageBanner && <div className="stage-banner" role="status" aria-live="polite"><i />汤眼共鸣 · {stageBanner}</div>}
      {subtitle && screen !== "reading" && <div className="speech-bar" role="status"><span className="speech-label">主持人</span><p>{subtitle}</p><button onClick={dismissSpeech}>关闭</button></div>}
      {screen === "menu" && <MainMenu canContinue={Boolean(savedGame())} onContinue={() => { const id = savedGame(); if (id) void resume(id); }} onLibrary={() => setScreen("library")} onTutorial={() => { const tutorial = puzzles.find((item) => item.isTutorial); if (tutorial) void startGame(tutorial.id); else setNotice("教学关正在加载，请稍候"); }} />}
      {screen === "library" && <Library puzzles={puzzles} catalogStatus={catalogStatus} completed={completed} favorites={favorites} name={name} setName={setName} busy={busy} onBack={() => setScreen(savedGame() ? "game" : "menu")} onStart={(id) => void startGame(id)} onFavorite={toggleFavorite} />}
      {screen === "loading" && <div className="center-state"><div className="loader" /><h2>正在温汤…</h2><p>恢复场景与推理记录</p></div>}
      {screen === "reading" && puzzle && <ReadingPage puzzle={puzzle} text={puzzle.surface} progress={readingProgress} granularity={readingGranularity} speaking={speaking} paused={narrationStatus === "paused"} muted={settings.masterMuted || settings.narrationMuted} unavailable={narrationStatus === "unavailable"} canPause={Boolean(speechRef.current.pause && speechRef.current.resume)} onTogglePause={() => void toggleNarration()} onReplay={() => void narrate(puzzle.surface, "surface")} onMute={toggleNarrationMute} onEnter={finishReading} />}
      {screen === "game" && state && puzzle && <main className="game-layout">
        <section className="game-main">
          <div className="room-status" inert={clueDrawerOpen || undefined}><div><span className="room-live-dot" />{stageNames[state.atmosphereStage]}<i />单人模式 · 不限时<i />本局 {elapsedLabel}</div><div className="room-status-actions"><button className="text-button inline room-give-up" onClick={() => setShowGiveUp(true)}>放弃并揭晓</button><button ref={drawerTriggerRef} className="ghost compact clue-drawer-toggle" onClick={() => setClueDrawerOpen(true)}>线索与记录 {state.clues.length}/{state.totalClues}</button></div></div>
          {puzzle.isTutorial && <TutorialGuide step={state.answers.length === 0 ? 1 : state.revealedHints.length === 0 ? 2 : 3} />}
          <div className="room-grid">
            <article className="parchment surface-paper" aria-label="汤面" inert={clueDrawerOpen || undefined}>
              <div className="paper-heading"><div><span className="paper-kicker">汤 面</span><h1>《{puzzle.title}》</h1>{puzzle.source && <p className="surface-source">{puzzle.source.author} · {puzzle.source.label}</p>}</div><span className="surface-number">NO. {String(puzzles.findIndex((item) => item.id === puzzle.id) + 1).padStart(3, "0")}</span></div>
              <div className="surface-scroll"><p>{puzzle.surface}</p></div>
              <div className="paper-footer"><button className="paper-button" onClick={replaySurface}>↻ 重听汤面</button><span>进度自动保存在本机</span></div>
            </article>
            <section className="reasoning-core" aria-label="推理操作区" inert={clueDrawerOpen || undefined}>
              {latestFormal ? <LatestAnswer answer={latestFormal} state={state} speaking={spokenAnswerId === latestFormal.questionId && speaking} narrationStatus={narrationStatus} onReplay={() => void narrate(`${latestFormal.question}。${latestFormal.displayAnswer}`, "answer", latestFormal.questionId)} /> : <div className="answer-waiting"><span>书房静候你的第一个问题</span><p>是 / 否 / 无法判断 / 不重要</p></div>}
              <form className="question-form" onSubmit={(event) => void submitQuestion(event)} onKeyDown={(event) => { if (event.key === "Enter" && (event.nativeEvent.isComposing || composing.current)) event.preventDefault(); }}>
                <label htmlFor="question-input">向主持人提问</label>
                <div className="input-row"><input id="question-input" ref={questionRef} aria-label="输入封闭式问题" value={question} maxLength={200} disabled={busy} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} onChange={(event) => setQuestion(event.target.value)} placeholder="输入一个可以用是或否回答的问题" /><button className="primary" disabled={busy || composing.current}>{busy ? "思考中…" : "提问"}<span>↗</span></button></div>
                <p className="input-help">Enter 提交 · {question.length}/200 · 开放题会得到改写提示</p>
              </form>
              <details className="recommended-section"><summary>推荐问法 <span>点击填入，不自动提交</span></summary><div className="suggestions">{puzzle.suggestedQuestions.slice(0, 3).map((item, index) => <button key={item} disabled={busy} onClick={() => fillQuestion(item)}><span>0{index + 1}</span>{item}<b>↗</b></button>)}</div></details>
              <div className="room-actions"><button className="secondary" disabled={busy || state.nextHintCost === 0} onClick={openHint}><span>获取提示</span><small>剩余 {state.players[0]?.hintPoints ?? 0} 点 · 消耗 {state.nextHintCost || "—"}</small></button><button className="secondary submit-reasoning" disabled={busy} onClick={() => setShowAnswer(true)}><span>提交推理</span><small>还原完整汤底</small></button></div>
            </section>
            {clueDrawerOpen && <button className="drawer-backdrop" aria-label="关闭线索册" onClick={() => setClueDrawerOpen(false)} />}
            <aside ref={drawerRef} className={`side-panel ${clueDrawerOpen ? "open" : ""}`} role={compactLayout ? "dialog" : undefined} aria-modal={compactLayout || undefined} aria-label="线索与提问记录" aria-hidden={drawerHidden || undefined} inert={drawerHidden || undefined}>
              <div className="drawer-heading"><strong>书房手记</strong><button className="icon-button drawer-close" onClick={() => setClueDrawerOpen(false)} aria-label="关闭线索册">×</button></div>
              <StudyPanel state={state} notes={notes[puzzle.id] ?? ""} onNotes={(value) => updateNotes(puzzle.id, value)} onReplay={(answer) => void narrate(`${answer.question}。${answer.displayAnswer}`, "answer", answer.questionId)} />
            </aside>
          </div>
        </section>
      </main>}
      {screen === "reveal" && reveal && state && <Reveal reveal={reveal} state={state} puzzle={puzzle} seconds={elapsedSeconds} onRestart={backToLibrary} onNext={nextPuzzle} hasNext={Boolean(puzzle && puzzles.findIndex((item) => item.id === puzzle.id) < puzzles.length - 1)} onRead={() => void narrate(reveal.solution, "reveal")} onReplay={(answer) => void narrate(answer, "answer")} reviewOpen={reviewOpen} onReview={setReviewOpen} />}
      {showHint && state && <Modal title="请求一条提示" onClose={() => setShowHint(false)}><p className="modal-intro">提示会直接加入线索册，并计入本局统计。当前剩余 {state.players[0]?.hintPoints ?? 0} 点，本次消耗 {state.nextHintCost} 点。</p><div className="modal-footer"><button className="ghost" onClick={() => setShowHint(false)}>再想想</button><button className="primary" disabled={busy} onClick={() => void requestHint()}>{busy ? "整理中…" : `使用 ${state.nextHintCost} 点提示`}</button></div></Modal>}
      {showSave && state && puzzle && <Modal title="本地存档" onClose={() => setShowSave(false)}><div className="save-summary"><span className="save-symbol">▣</span><div><h3>{puzzle.title}</h3><p>单人推理 · {state.answers.filter((answer) => answer.formal).length} 次提问 · {state.clues.length} 条线索</p><small>最后保存：{new Date(state.updatedAt).toLocaleString("zh-CN")}</small></div><b>{saveStatus === "saved" ? "已保存" : saveStatus === "saving" ? "保存中" : "需检查"}</b></div><p className="modal-intro">游戏、笔记和偏好仅保存在这台电脑。离线模式下可持续游玩；云存档与跨设备同步尚未开放。</p><div className="modal-footer"><button className="ghost" onClick={() => { setShowSave(false); setScreen("library"); }}>前往汤库</button><button className="primary" onClick={() => setShowSave(false)}>继续本局</button></div></Modal>}
      {showAchievements && <Modal title="推理档案" onClose={() => setShowAchievements(false)}><AchievementSummary puzzles={puzzles} completed={completed} favorites={favorites} history={history} /></Modal>}
      {showAnswer && <Modal title="提交你的汤底" onClose={() => setShowAnswer(false)}><p className="modal-intro">请还原完整因果链，而不只是猜中一个关键词。</p><form onSubmit={(event) => void submitFinal(event)}><textarea autoFocus aria-label="完整汤底答案" value={finalAnswer} onChange={(event) => setFinalAnswer(event.target.value)} maxLength={3000} placeholder="谁？发生了什么？为什么？关键证据是什么？" /><div className="modal-footer"><span>{finalAnswer.length} / 3000</span><button type="button" className="ghost" onClick={() => setShowAnswer(false)}>再想想</button><button className="primary" disabled={busy || !finalAnswer.trim()}>{busy ? "判定中…" : "提交判定"}</button></div></form></Modal>}
      {showGiveUp && <Modal title="要放弃本局吗？" onClose={() => setShowGiveUp(false)}><p className="modal-intro">汤底将被揭晓，本局会记录为放弃。</p><div className="modal-footer"><button className="ghost" onClick={() => setShowGiveUp(false)}>继续推理</button><button className="danger" disabled={busy} onClick={() => void giveUp()}>揭晓真相</button></div></Modal>}
      {showSettings && <SettingsModal settings={settings} update={updateSetting} voices={voices} storage={storage} clientSaveStatus={clientSaveStatus} onRefreshStorage={() => void api.health().then((health) => setStorage(health.storage))} onMaintenance={async (action) => { await api.maintainStorage(action); if (action === "clear") await clearSavedGame(); setScreen("menu"); const health = await api.health(); setStorage(health.storage); setNotice(action === "clear" ? "本地存档已清空" : "已从备份恢复存档"); }} onClose={() => setShowSettings(false)} />}
      {showAccount && <AccountModal profile={profile} busy={busy} reviewerStatus={reviewerStatus} onClose={() => setShowAccount(false)} onLogin={login} onLogout={() => void logout()} onRegister={async (email, nickname, password) => { await new PlayerOnlineClient(null).register(email, nickname, password); }} onVerify={async (value) => { await new PlayerOnlineClient(null).verify(extractVerificationToken(value)); setNotice("邮箱验证成功，请登录"); }} onResetRequest={async (email) => { await new PlayerOnlineClient(null).resetRequest(email); }} onReset={async (value, password) => { await new PlayerOnlineClient(null).reset(extractVerificationToken(value), password); }} onAuthenticated={authenticated} onApplyReviewer={async (statement, availability) => { if (!token) throw new Error("请先登录在线账户"); await new PlayerOnlineClient(token).applyReviewer(statement, availability); await refreshReviewerStatus(); setNotice("审查员申请已提交，等待管理员审核"); }} />}
    </div>
  );
}

function ReadingPage({ puzzle, text, progress, granularity, speaking, paused, muted, unavailable, canPause, onTogglePause, onReplay, onMute, onEnter }: { puzzle: PublicPuzzle; text: string; progress: number; granularity: SpeechProgress["granularity"]; speaking: boolean; paused: boolean; muted: boolean; unavailable: boolean; canPause: boolean; onTogglePause: () => void; onReplay: () => void; onMute: () => void; onEnter: () => void }) {
  const [showFull, setShowFull] = useState(false);
  const segments = splitReadingSegments(text);
  const visibleProgress = showFull || muted || unavailable || (!speaking && !paused && progress >= text.length) ? text.length : progress;
  const completedSentence = segments.filter((segment) => segment.end <= visibleProgress && /[。！？!?；;]$/.test(segment.text)).at(-1)?.text ?? "";
  const active = segments.find((segment) => segment.end > visibleProgress);
  return <main className="reading-page" data-sync-granularity={granularity} data-progress={visibleProgress} data-speaking={speaking} data-paused={paused}>
    <div className="reading-grain" aria-hidden="true" />
    <header className="reading-heading"><h1>《{puzzle.title}》</h1><p>{puzzle.source ? `${puzzle.source.author} · ${puzzle.source.label}` : "谜汤题库"}</p></header>
    <section className="reading-stage" aria-label="开场朗读">
      <div className="reading-copy" aria-hidden="true">{segments.map((segment) => {
        const visible = Math.max(0, Math.min(segment.text.length, visibleProgress - segment.start));
        const state = visible <= 0 ? "future" : segment.end <= visibleProgress ? "past" : "current";
        return <span key={segment.start} className={`reading-segment ${state} ${active?.start === segment.start ? "active" : ""}`}>{segment.text.slice(0, visible)}<span className="reading-hidden">{segment.text.slice(visible)}</span></span>;
      })}</div>
      <div className="sr-only" aria-live="polite" aria-atomic="true">{completedSentence}</div>
      {visibleProgress === 0 && <p className="reading-preparing">{speaking ? "主持人正在准备声音…" : paused ? "朗读已暂停" : "书房正在安静下来…"}</p>}
      {(muted || unavailable) && <p className="reading-degraded">{muted ? "旁白已静音，完整汤面已显示。" : "系统语音不可用，完整汤面已显示。仍可继续推理。"}</p>}
    </section>
    <footer className="reading-controls">
      <div className="reading-secondary"><button className="reading-button" onClick={() => { setShowFull(false); onReplay(); }}>↻ 重听</button>{canPause && (speaking || paused) && <button className="reading-button" onClick={onTogglePause}>{paused ? "继续" : "暂停"}</button>}<button className="reading-button" onClick={onMute}>{muted ? "取消静音" : "静音"}</button><button className="reading-button" onClick={() => setShowFull((current) => !current)}>{showFull ? "收起全文" : "查看全文"}</button></div>
      <button className="reading-enter" onClick={onEnter}>{speaking || paused ? "跳过并进入" : "进入推理室"}<span>→</span></button>
    </footer>
    <p className="reading-sync-note">{granularity === "word" ? "字幕跟随系统语音字词边界" : granularity === "sentence" ? "字幕跟随系统语音句级边界" : "字幕跟随实际语音句段"}</p>
  </main>;
}

function splitReadingSegments(text: string): { text: string; start: number; end: number }[] {
  const pieces = text.match(/[^。！？!?；;\n]+[。！？!?；;]?|[。！？!?；;]+|\n/g) ?? [text];
  let offset = 0;
  return pieces.map((piece) => {
    const index = text.indexOf(piece, offset);
    const start = index >= 0 ? index : offset;
    offset = start + piece.length;
    return { text: piece, start, end: offset };
  });
}

function StudyPanel({ state, notes, onNotes, onReplay }: { state: PublicGameState; notes: string; onNotes: (value: string) => void; onReplay: (answer: PublicAnswer) => void }) {
  const [tab, setTab] = useState<"clues" | "history">("clues");
  const [category, setCategory] = useState<"全部" | ClueCategory>("全部");
  const categories: ("全部" | ClueCategory)[] = ["全部", "人物", "地点", "时间", "物件"];
  const clues = state.clues.filter((clue) => category === "全部" || clue.category === category);
  const formal = state.answers.filter((answer) => answer.formal);
  const percent = state.totalClues ? Math.round(state.clues.length / state.totalClues * 100) : 0;
  return <div className="parchment study-paper">
    <div className="study-tabs" role="tablist" aria-label="书房手记栏目"><button role="tab" aria-selected={tab === "clues"} className={tab === "clues" ? "active" : ""} onClick={() => setTab("clues")}>线索</button><button role="tab" aria-selected={tab === "history"} className={tab === "history" ? "active" : ""} onClick={() => setTab("history")}>提问记录</button></div>
    {tab === "clues" ? <section className="clue-book" role="tabpanel" aria-label="线索">
      <div className="clue-progress"><div><span className="paper-kicker">已掌握线索</span><strong>{state.clues.length}<small> / {state.totalClues}</small></strong><p>线索命中率 {percent}%</p></div><div className="clue-progress-track"><span style={{ width: `${percent}%` }} /></div></div>
      <div className="clue-filters" aria-label="线索分类筛选">{categories.map((item) => <button key={item} className={category === item ? "active" : ""} onClick={() => setCategory(item)}>{item}</button>)}</div>
      <div className="clue-list">{clues.map((clue) => {
        const discovery = state.answers.find((answer) => answer.eyeIds?.includes(clue.id));
        return <article className="clue-entry discovered" key={clue.id}><div className="clue-entry-top"><span>◇</span><b>{clue.category}</b>{state.clueProgress.find((entry) => entry.id === clue.id)?.required && <small>关键汤眼</small>}</div><p>{clue.text}</p>{discovery && <details><summary>首次发现于</summary><span>“{discovery.question}” → {discovery.displayAnswer}</span></details>}</article>;
      })}{clues.length === 0 && <div className="clue-empty"><span>◇</span><p>第一条线索，藏在下一问里。</p><small>已命中的关键线索与获得的提示都会保存在这里。</small></div>}</div>
      {state.revealedHints.map((hint) => <div className="hint-card" key={hint.level}><span>提示 {hint.level}</span><p>{hint.text}</p></div>)}
    </section> : <section className="conversation" role="tabpanel" aria-label="提问记录"><div className="section-title"><h2>推理记录</h2><span>{formal.length} 次正式提问</span></div><div className="answer-feed">{state.answers.length === 0 ? <div className="clue-empty"><span>?</span><p>还没有提问</p><small>正式回答与改写提示都会按顺序留下。</small></div> : state.answers.map((answer, index) => <AnswerRecord key={answer.questionId} answer={answer} index={index} state={state} spoken={false} onReplay={() => onReplay(answer)} />)}</div></section>}
    <div className="study-secondary">
      <details><summary>推理笔记</summary><textarea aria-label="推理笔记" value={notes} maxLength={5000} onChange={(event) => onNotes(event.target.value)} placeholder="记录人物关系、时间线和你自己的假设…" /><small>自动保存 · 仅存本机</small></details>
      <details><summary>故事进程</summary><StoryTimeline state={state} /></details>
      <details><summary>主持人守则</summary><p>正式回答只有“是 / 否 / 无法判断 / 不重要”。开放题和多重问题会单独提示，不作为正式裁决。单人不限时，进度自动保存在本机。</p><p className="host-note">本局主持配置：{state.hostConfigVersion ? `v${state.hostConfigVersion}` : "本地规则（旧局）"}。模型只提供候选意图，最终裁决与提示由规则内核确认。</p></details>
    </div>
  </div>;
}

function MainMenu({ canContinue, onContinue, onLibrary, onTutorial }: { canContinue: boolean; onContinue: () => void; onLibrary: () => void; onTutorial: () => void }) {
  return <main className="main-menu"><section className="menu-hero"><span className="eyebrow">一碗汤 · 一个未被说出的真相</span><h1>谜汤</h1><p>在雨声里提问，在规则中推理。<br />完整离线单人体验，进度自动保存在本机。</p><div className="menu-actions"><button className="primary" onClick={onLibrary}>开始推理 <span>→</span></button><button className="secondary" disabled={!canContinue} onClick={onContinue}>继续上局</button><button className="ghost" onClick={onTutorial}>新手教学</button></div></section><section className="mode-panel"><div className="section-title"><h2>游戏模式</h2><span>V{__APP_VERSION__} 离线版</span></div><button className="mode-card active" onClick={onLibrary}><span className="mode-icon">独</span><span><strong>单人推理</strong><small>本地题库 · 规则主持 · 自动存档</small></span><b>已启用</b></button>{[["多人联机", "尚需房间服务与同步协议"], ["在线 AI 主持", "尚需模型适配与安全裁决"], ["语音游玩", "尚需语音识别适配"], ["创意工坊", "尚需 UGC 审核与版本管理"]].map(([title, detail]) => <button className="mode-card" key={title} disabled><span className="mode-icon">{title?.slice(0, 1) ?? "未"}</span><span><strong>{title ?? "未来模式"}</strong><small>{detail}</small></span><b>尚未启用</b></button>)}</section></main>;
}

function SideRail({ active, inert, onGame, onLibrary, onSave, onAchievements, onSettings }: { active: string; inert?: boolean; onGame: () => void; onLibrary: () => void; onSave: () => void; onAchievements: () => void; onSettings: () => void }) {
  const items = [{ id: "game", label: "游戏", icon: "汤", action: onGame }, { id: "library", label: "汤库", icon: "库", action: onLibrary }, { id: "save", label: "存档", icon: "存", action: onSave }, { id: "achievements", label: "成就", icon: "章", action: onAchievements }, { id: "settings", label: "设置", icon: "设", action: onSettings }];
  return <nav className="side-rail" aria-label="主导航" inert={inert}>{items.map((item) => <button key={item.id} className={active === item.id ? "active" : ""} onClick={item.action} aria-label={item.label} title={item.label}><span>{item.icon}</span><small>{item.label}</small></button>)}</nav>;
}

const degradationNames: Record<string, string> = {
  PROVIDER_TIMEOUT: "模型超时", PROVIDER_UNAVAILABLE: "模型不可用", MISSING_CREDENTIAL: "未配置服务端密钥", CONFIG_DISABLED: "配置已停用",
  CONFIG_NOT_FOUND: "配置版本缺失", NO_CANDIDATE: "无候选意图", BASE_URL_MISSING: "缺少服务地址", CAPABILITY_QUESTION_MISSING: "未启用问答能力",
  PROVIDER_ERROR: "模型调用失败", LEGACY_GAME: "旧局未绑定配置", EVIDENCE_NOT_MATCHED: "证据不匹配", UNKNOWN_POLICY: "未知策略", NO_EVIDENCE: "未提供证据",
};

function executionLabel(execution: NonNullable<PublicAnswer["execution"]>): string {
  if (execution.path === "assisted") return `候选意图校验 · ${execution.model} · 配置 v${execution.configVersion}`;
  if (execution.path === "fallback") return `已回退本地规则 · ${degradationNames[execution.degradedReason ?? ""] ?? execution.degradedReason ?? "原因未知"}`;
  return `本地规则主持 · 配置 v${execution.configVersion}`;
}

function answerExplanation(answer: PublicAnswer): string {
  if (answer.outcome === "PARTIAL") return "旧版历史裁决保留原文，不计入 V0.2 正式回答。";
  if (!answer.formal) return "这条输入需要改写，尚未形成正式裁决。";
  if (answer.outcome === "YES") return "该事实得到题目规则支持，可以纳入推理。";
  if (answer.outcome === "NO") return "题目规则不支持这一假设，可以排除相应方向。";
  if (answer.outcome === "UNDETERMINED") return "现有汤面不足以判断，需要继续寻找关联事实。";
  if (answer.outcome === "IRRELEVANT") return "这个问题与当前真相无关，不会形成新的关键线索。";
  return "主持人依据题目规则给出了本次回答。";
}

function firstDiscovery(state: PublicGameState, answer: PublicAnswer): string[] {
  const index = state.answers.findIndex((item) => item.questionId === answer.questionId);
  return (answer.eyeIds ?? []).filter((id) => state.answers.slice(0, Math.max(0, index)).every((previous) => !previous.eyeIds?.includes(id)));
}

function answerTime(value: string): string {
  const date = new Date(value); return Number.isFinite(date.getTime()) ? date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }) : "--:--";
}

function LatestAnswer({ answer, state, speaking, narrationStatus, onReplay }: { answer: PublicAnswer; state: PublicGameState; speaking: boolean; narrationStatus: NarrationStatus; onReplay: () => void }) {
  const newEyes = firstDiscovery(state, answer);
  return <article className={`latest-answer answer-${answer.outcome.toLowerCase()}`}>
    <div className="latest-question"><span>你 · 提问</span><p>{answer.question}</p></div>
    <div className="verdict-block"><div className="verdict-meta"><span>主持人 · 正式裁决</span><button className="text-button inline" onClick={onReplay}>{speaking ? "Ⅱ 正在播报" : "↻ 重听回答"}</button></div><strong>{answer.displayAnswer}</strong><p>{answerExplanation(answer)}</p><div className="answer-feedback">{newEyes.length > 0 ? <span className="clue-hit">命中汤眼 · 新增 {newEyes.length} 条线索</span> : <span>{narrationStatus === "unavailable" ? "语音不可用 · 文字已显示" : narrationStatus === "muted" ? "旁白已静音 · 文字已显示" : narrationStatus === "paused" ? "播报已暂停" : "已纳入推理记录"}</span>}</div>{answer.execution && <p className={`host-path host-${answer.execution.path}`}>{executionLabel(answer.execution)}</p>}</div>
  </article>;
}

function AnswerRecord({ answer, index, state, spoken, onReplay }: { answer: PublicAnswer; index: number; state: PublicGameState; spoken: boolean; onReplay: () => void }) {
  const eyes = firstDiscovery(state, answer); const categories = [...new Set((answer.eyeIds ?? []).map((id) => state.clues.find((clue) => clue.id === id)?.category).filter((value): value is ClueCategory => Boolean(value)))];
  return <article className={`answer-record ${answer.formal ? "formal" : "informal"}`}><div className="record-head"><span className="record-index">#{String(index + 1).padStart(2, "0")}</span><time>{answerTime(answer.answeredAt)}</time><span className="record-category">{categories.length ? `${categories.join(" / ")}线索` : answer.formal ? "规则裁决" : "输入提示"}</span><strong className={`answer-${answer.outcome.toLowerCase()}`}>{answer.displayAnswer}</strong></div><p className="record-question">{answer.question}</p><div className="record-foot"><span>{eyes.length ? `首次发现 ${eyes.length} 个汤眼` : answerExplanation(answer)}</span><button className="text-button inline" onClick={onReplay}>{spoken ? "Ⅱ 正在朗读" : "↻ 回放"}</button></div></article>;
}

function ClueBook({ state }: { state: PublicGameState }) {
  const [category, setCategory] = useState<"全部" | ClueCategory>("全部");
  const categories: ("全部" | ClueCategory)[] = ["全部", "人物", "地点", "时间", "物件"];
  const visible = state.clueProgress.filter((clue) => category === "全部" || clue.category === category);
  const percent = state.totalClues ? Math.round(state.clues.length / state.totalClues * 100) : 0;
  return <section className="clue-book"><div className="clue-progress"><div className="progress-ring" style={{ "--progress": `${percent * 3.6}deg` } as CSSProperties}><span>{percent}<small>%</small></span></div><div><h2>线索册</h2><p>{state.clues.length} / {state.totalClues} 条已确认</p><small>{state.atmosphereStage === "TRUTH" ? "真相已近在眼前" : "有效回答会自动沉淀线索"}</small></div></div><div className="clue-filters" aria-label="线索分类筛选">{categories.map((item) => <button key={item} className={category === item ? "active" : ""} onClick={() => setCategory(item)}>{item}</button>)}</div><div className="clue-list">{visible.map((entry, index) => { const clue = state.clues.find((item) => item.id === entry.id); const discovery = state.answers.find((answer) => answer.eyeIds?.includes(entry.id)); return <article className={`clue-entry ${entry.discovered ? "discovered" : "locked"}`} key={entry.id}><div className="clue-entry-top"><span>{entry.discovered ? String(index + 1).padStart(2, "0") : "◇"}</span><b>{entry.category}</b>{entry.required && <small>{entry.discovered ? "关键汤眼" : "关键线索 · 待发现"}</small>}</div>{clue ? <><p>{clue.text}</p><details><summary>首次发现于</summary><span>{discovery ? `“${discovery.question}” → ${discovery.displayAnswer}` : "历史存档未记录关联问题"}</span></details></> : <p className="locked-text">尚未确认的线索</p>}</article>; })}{visible.length === 0 && <p className="clue-empty">此分类暂无线索。</p>}</div>{state.revealedHints.map((hint) => <div className="hint-card" key={hint.level}><span>提示 {hint.level}</span><p>{hint.text}</p></div>)}</section>;
}

function StoryTimeline({ state }: { state: PublicGameState }) {
  const steps = [{ title: "汤面展开", detail: "你读到了表面事实", done: true, current: state.answers.length === 0 }, { title: "开始提问", detail: `${state.answers.filter((answer) => answer.formal).length} 次正式提问`, done: state.answers.length > 0, current: state.answers.length > 0 && state.clues.length === 0 }, { title: "线索浮现", detail: `${state.clues.length} 条线索已确认`, done: state.clues.length > 0, current: state.clues.length > 0 && state.atmosphereStage !== "TRUTH" }, { title: "接近真相", detail: state.atmosphereStage === "TRUTH" ? "关键汤眼已经集齐" : "仍有关键事实未被发现", done: state.atmosphereStage === "TRUTH", current: state.atmosphereStage === "TRUTH" }];
  return <section className="story-timeline"><div className="section-title"><h2>故事进程</h2><span>{new Date().toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })}</span></div><ol>{steps.map((step) => <li key={step.title} className={`${step.done ? "done" : ""} ${step.current ? "current" : ""}`}><i>{step.done ? "✓" : "·"}</i><div><strong>{step.title}</strong><span>{step.detail}</span></div>{step.current && <small>此刻</small>}</li>)}</ol></section>;
}

function MusicPanel({ playing, muted, volume, scene, onToggle, onMute, onVolume }: { playing: boolean; muted: boolean; volume: number; scene: Screen; onToggle: () => void; onMute: () => void; onVolume: (value: number) => void }) {
  return <section className="music-panel"><div className="music-heading"><span className="music-icon">♫</span><div><strong>{scene === "reveal" ? "真相余韵" : "雨夜书房"}</strong><small>{muted ? "音乐已静音" : playing ? "正在播放 · 循环" : "音乐已暂停"}</small></div><button className="icon-button" onClick={onToggle} aria-label={playing ? "暂停音乐" : "播放音乐"}>{playing ? "Ⅱ" : "▷"}</button></div><label className="range-line"><span>音乐</span><input aria-label="背景音乐音量" type="range" min="0" max="1" step="0.05" value={volume} onChange={(event) => onVolume(Number(event.target.value))} /><b>{Math.round(volume * 100)}%</b></label><button className="text-button inline" onClick={onMute}>{muted ? "取消音乐静音" : "音乐静音"}</button></section>;
}

function AchievementSummary({ puzzles, completed, favorites, history }: { puzzles: PublicPuzzle[]; completed: string[]; favorites: string[]; history: LocalHistoryEntry[] }) {
  const wins = history.filter((entry) => entry.result === "WIN").length; const noHintWins = history.filter((entry) => entry.result === "WIN" && entry.hints === 0).length;
  return <div className="achievement-summary"><div className="stats-grid"><div><strong>{completed.length}</strong><span>完成档案</span></div><div><strong>{wins}</strong><span>成功还原</span></div><div><strong>{favorites.length}</strong><span>收藏题目</span></div><div><strong>{noHintWins}</strong><span>无提示通关</span></div></div><div className="achievement-list"><h3>已解锁</h3>{completed.length > 0 && <p><b>初尝真相</b><span>完成第一道谜题</span></p>}{noHintWins > 0 && <p><b>纯粹的推理</b><span>不使用提示成功还原汤底</span></p>}{completed.length === 0 && noHintWins === 0 && <p className="muted">完成谜题后，这里会记录你的本地推理成就。</p>}</div><div className="achievement-list"><h3>完成记录</h3>{history.slice(-5).reverse().map((entry) => <p key={`${entry.puzzleId}-${entry.at}`}><b>{puzzles.find((item) => item.id === entry.puzzleId)?.title ?? "已完成谜题"}</b><span>{entry.result === "WIN" ? "成功还原" : "已揭晓"} · {entry.questions} 问 · {Math.floor(entry.seconds / 60)}:{String(entry.seconds % 60).padStart(2, "0")}</span></p>)}{history.length === 0 && <p className="muted">尚无完成记录。</p>}</div></div>;
}

function TutorialGuide({ step }: { step: number }) {
  const content = step === 1 ? ["第一步 · 读汤面", "汤面只说出了表面事实。试着问一个能用“是 / 否”确认的细节，推荐问题可以直接填入。"] : step === 2 ? ["第二步 · 整理线索", "正式回答会自动归入人物、地点、时间或物件。需要时使用提示，但会记录提示次数。"] : ["第三步 · 还原汤底", "把人物、动机和关键行动串成完整因果链，再提交汤底。无法判断与不重要是两种不同回答。"];
  return <div className="tutorial-guide"><span>教学</span><div><strong>{content[0]}</strong><p>{content[1]}</p></div></div>;
}

function Library({ puzzles, catalogStatus, completed, favorites, name, setName, busy, onBack, onStart, onFavorite }: { puzzles: PublicPuzzle[]; catalogStatus?: CatalogStatus; completed: string[]; favorites: string[]; name: string; setName: (value: string) => void; busy: boolean; onBack: () => void; onStart: (puzzleId: string) => void; onFavorite: (puzzleId: string) => void }) {
  const [selectedId, setSelectedId] = useState(puzzles[0]?.id ?? "");
  const [genre, setGenre] = useState("all"); const [difficulty, setDifficulty] = useState("all"); const [taste, setTaste] = useState("all"); const [duration, setDuration] = useState("all"); const [completion, setCompletion] = useState("all"); const [style, setStyle] = useState("all");
  const styleOf = (item: PublicPuzzle): "honkaku" | "henkaku" => item.metadata.style ?? (item.metadata.taste === "red" || item.metadata.taste === "black" ? "henkaku" : "honkaku");
  const filtered = puzzles.filter((item) => (genre === "all" || item.metadata.genres.includes(genre as PublicPuzzle["metadata"]["genres"][number])) && (difficulty === "all" || item.metadata.difficulty === difficulty) && (taste === "all" || item.metadata.taste === taste) && (style === "all" || styleOf(item) === style) && (duration === "all" || (duration === "short" ? item.metadata.estimatedMinutes <= 10 : duration === "medium" ? item.metadata.estimatedMinutes <= 15 : item.metadata.estimatedMinutes > 15)) && (completion === "all" || (completion === "done" ? completed.includes(item.id) : !completed.includes(item.id))));
  const selected = filtered.find((item) => item.id === selectedId) ?? filtered[0];
  return <main className="puzzle-library"><div className="library-heading"><div><span className="eyebrow">选择今晚的一碗汤</span><h1>汤库 <small>{filtered.length} 道</small></h1></div><button className="ghost" onClick={onBack}>返回主菜单</button></div>{catalogStatus && catalogStatus.status !== "live" && <div className="message" role="status">题库状态：{catalogStatus.message ?? (catalogStatus.status === "builtin" ? "正在使用内置题库" : catalogStatus.status)}（{catalogStatus.puzzleCount} 道）</div>}<div className="filter-bar"><label>题材<select value={genre} onChange={(event) => setGenre(event.target.value)}><option value="all">全部</option>{Object.entries(genreNames).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label><label>难度<select value={difficulty} onChange={(event) => setDifficulty(event.target.value)}><option value="all">全部</option>{Object.entries(difficultyNames).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label><label>口味<select value={taste} onChange={(event) => setTaste(event.target.value)}><option value="all">全部</option>{Object.entries(tasteNames).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label><label>本格 / 变格<select value={style} onChange={(event) => setStyle(event.target.value)}><option value="all">全部</option><option value="honkaku">本格</option><option value="henkaku">变格</option></select></label><label>时长<select value={duration} onChange={(event) => setDuration(event.target.value)}><option value="all">全部</option><option value="short">10 分钟内</option><option value="medium">15 分钟内</option><option value="long">15 分钟以上</option></select></label><label>状态<select value={completion} onChange={(event) => setCompletion(event.target.value)}><option value="all">全部</option><option value="done">已通关</option><option value="new">未通关</option></select></label></div><div className="puzzle-grid">{filtered.map((item) => <button key={item.id} className={`puzzle-card ${selected?.id === item.id ? "selected" : ""}`} onClick={() => setSelectedId(item.id)}><span className="puzzle-card-top"><b>{item.isTutorial ? "教学" : difficultyNames[item.metadata.difficulty]}</b><small>{tasteNames[item.metadata.taste]} · {completed.includes(item.id) ? "已通关" : item.metadata.ageRating}</small></span><h2>{item.title}</h2><p>{item.surface}</p><span className="puzzle-card-footer">约 {item.metadata.estimatedMinutes} 分钟 <i>{selected?.id === item.id ? "已选择" : "选择"}</i></span></button>)}{filtered.length === 0 && <div className="empty-library">没有符合条件的题目，请调整筛选。</div>}</div><section className="start-card library-start"><div className="start-card-top"><span className="eyebrow">个人挑战</span><span className="ai-tag">本地规则主持</span></div>{selected ? <><div className="puzzle-title"><div><h2>{selected.title}</h2><p>{selected.surface}</p></div><div className="difficulty">{difficultyNames[selected.metadata.difficulty]}</div></div><div className="tags"><span>{tasteNames[selected.metadata.taste]}</span><span>{selected.metadata.ageRating}</span><span>约 {selected.metadata.estimatedMinutes} 分钟</span>{selected.metadata.genres.map((id) => <span key={id}>{genreNames[id]}</span>)}</div><div className="library-selection-actions"><span>已收藏 {favorites.filter((id) => puzzles.some((item) => item.id === id)).length} 道</span><button className="ghost compact" onClick={() => onFavorite(selected.id)}>{favorites.includes(selected.id) ? "★ 取消收藏" : "☆ 收藏本题"}</button></div><label className="name-field">你的称呼<input value={name} maxLength={40} onChange={(event) => setName(event.target.value)} placeholder="输入称呼" /></label><button className="primary start-button" disabled={busy || !selected} onClick={() => onStart(selected.id)}>{busy ? "正在准备…" : "开始推理"}<span>→</span></button><small className="privacy-note">无需联网 · 进度仅保存在本机 · 不限时</small></> : <div className="loading-puzzle"><p>请选择一道题目</p></div>}</section></main>;
}

function Reveal({ reveal, state, puzzle, seconds, onRestart, onNext, hasNext, onRead, onReplay, reviewOpen, onReview }: { reveal: RevealPayload; state: PublicGameState; puzzle: PublicPuzzle | null; seconds: number; onRestart: () => void; onNext: () => void; hasNext: boolean; onRead: () => void; onReplay: (text: string) => void; reviewOpen: boolean; onReview: (open: boolean) => void }) {
  const formal = state.answers.filter((answer) => answer.formal).length; const hints = state.revealedHints.length;
  return <main className="reveal-page"><div className="reveal-heading"><span className="eyebrow">{reveal.result === "WIN" ? "真相大白" : "本局结束"}</span><h1>{reveal.title}</h1><p>{reveal.result === "WIN" ? "你已还原完整因果链" : "真相已揭晓，下一次会走得更远"}</p><button className="ghost" onClick={onRead}>朗读汤底</button></div><div className="stats-grid"><div><strong>{formal}</strong><span>正式提问</span></div><div><strong>{hints}</strong><span>使用提示</span></div><div><strong>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</strong><span>本局用时</span></div><div><strong>{hints === 0 ? "是" : "否"}</strong><span>无提示通关</span></div></div><div className="reveal-grid"><article className="solution-card"><span className="card-label">完 整 汤 底</span><p>{reveal.solution}</p>{puzzle && <small>本局题目：{puzzle.title}</small>}</article><aside className="review-card"><div className="section-title"><h2>关键汤眼</h2><span>{reveal.keyEyes.filter((eye) => eye.hit).length} / {reveal.keyEyes.length}</span></div>{reveal.keyEyes.map((eye, index) => <div className={`eye-review ${eye.hit ? "hit" : ""}`} key={eye.clueText}><span>{eye.hit ? "✓" : index + 1}</span><p>{eye.clueText}</p></div>)}</aside></div><details className="replay" open={reviewOpen}><summary onClick={(event) => { event.preventDefault(); onReview(!reviewOpen); }}>查看完整问答回放</summary>{reveal.answers.map((answer) => <div key={answer.questionId}><span>{answer.question}</span><button onClick={() => onReplay(answer.displayAnswer)}>{answer.displayAnswer} ↻</button></div>)}</details><div className="reveal-actions"><button className="primary" onClick={hasNext ? onNext : onRestart}>{hasNext ? "下一碗汤" : "返回汤库"} <span>→</span></button><button className="ghost" onClick={onRestart}>返回汤库</button></div></main>;
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>("input, textarea, button, select")?.focus();
    const handler = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
      if (event.key === "Tab" && ref.current) {
        const focusable = [...ref.current.querySelectorAll<HTMLElement>("button:not(:disabled), input, textarea, select")];
        const first = focusable[0], last = focusable.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    window.addEventListener("keydown", handler); return () => { window.removeEventListener("keydown", handler); previous?.focus(); };
  }, [onClose]);
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section className="modal" ref={ref} role="dialog" aria-modal="true" aria-label={title}><div className="modal-title"><h2>{title}</h2><button onClick={onClose} aria-label="关闭">×</button></div>{children}</section></div>;
}

function SettingsModal({ settings, update, voices, storage, clientSaveStatus, onRefreshStorage, onMaintenance, onClose }: { settings: AudioSettings; update: <K extends keyof AudioSettings>(key: K, value: AudioSettings[K]) => void; voices: { name: string; lang: string }[]; storage?: StorageHealth; clientSaveStatus: ClientStorageStatus; onRefreshStorage: () => void; onMaintenance: (action: "recover" | "clear") => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const maintain = async (action: "recover" | "clear"): Promise<void> => { if (action === "clear" && !window.confirm("确定清空全部本地存档吗？此操作不可撤销。建议先恢复备份。")) return; setBusy(true); try { await onMaintenance(action); } finally { setBusy(false); } };
  return <Modal title="设置与诊断" onClose={onClose}><div className="settings-grid"><section><h3>声音</h3><label className="check-line"><input type="checkbox" checked={settings.masterMuted} onChange={(event) => update("masterMuted", event.target.checked)} />总静音</label><label className="check-line"><input type="checkbox" checked={settings.narrationMuted} onChange={(event) => update("narrationMuted", event.target.checked)} />旁白静音</label>{([["musicVolume", "背景音乐"], ["sfxVolume", "提示音效"], ["narrationVolume", "旁白音量"]] as const).map(([key, label]) => <label className="range-line" key={key}><span>{label}</span><input type="range" min="0" max="1" step="0.05" value={settings[key]} onChange={(event) => update(key, Number(event.target.value))} /><b>{Math.round(settings[key] * 100)}%</b></label>)}</section><section><h3>系统语音</h3><label className="range-line"><span>语速</span><input type="range" min="0.6" max="1.6" step="0.1" value={settings.voiceRate} onChange={(event) => update("voiceRate", Number(event.target.value))} /><b>{settings.voiceRate.toFixed(1)}×</b></label><label className="select-line">系统音色<select value={settings.voiceName} onChange={(event) => update("voiceName", event.target.value)}><option value="">系统默认（中文优先）</option>{voices.map((voice) => <option key={voice.name} value={voice.name}>{voice.name} · {voice.lang}</option>)}</select></label><label className="check-line"><input type="checkbox" checked={settings.autoReadReveal} onChange={(event) => update("autoReadReveal", event.target.checked)} />揭晓时自动朗读汤底</label><small>语音由 Windows 系统音色离线合成；不可用时自动降级为文字。</small></section><section><h3>显示与舒适度</h3><label className="check-line"><input type="checkbox" checked={settings.reduceMotion} onChange={(event) => update("reduceMotion", event.target.checked)} />减少动态效果与刺激音效</label><label className="check-line"><input type="checkbox" checked={settings.atmosphereEnabled} onChange={(event) => update("atmosphereEnabled", event.target.checked)} />环境音与光影随汤眼变化</label><label className="range-line"><span>字号</span><input type="range" min="14" max="22" step="1" value={settings.fontSize} onChange={(event) => update("fontSize", Number(event.target.value))} /><b>{settings.fontSize}px</b></label></section><section><h3>本地存档</h3><p className={`storage-status ${storage?.ok === false ? "bad" : ""}`}>{storage ? storage.ok ? "存档结构正常" : `存档异常：${storage.error ?? "未知错误"}` : "正在检查存档…"}</p><small>{storage?.hasBackup ? "已发现上次有效备份。" : "暂无备份。完成一次操作后会自动生成。"} 存档位于 Electron userData/save，不会上传。</small><p className={`storage-status ${clientSaveStatus === "error" ? "bad" : ""}`}>设置与笔记：{clientSaveStatus === "error" ? "写入失败，请检查磁盘权限；当前页面内容尚未丢失" : clientSaveStatus === "saving" ? "正在写入本机" : "已写入本机"}</p><small>诊断仅记录脱敏事件与错误，不记录口令、令牌或未揭晓的汤底。</small><div className="settings-actions"><button className="ghost" onClick={onRefreshStorage}>重新检查</button><button className="ghost" disabled={busy || !storage?.hasBackup} onClick={() => void maintain("recover")}>恢复备份</button><button className="danger" disabled={busy} onClick={() => void maintain("clear")}>清空存档</button></div></section></div></Modal>;
}

function ReviewerApplicationSection({ status, verified, busy, onApply }: { status: ReviewerApplicationView | null; verified: boolean; busy: boolean; onApply: (statement: string, availability: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [statement, setStatement] = useState("");
  const [availability, setAvailability] = useState("");
  const [busyLocal, setBusyLocal] = useState(false);
  const [error, setError] = useState("");
  const application = status?.application ?? null;
  const decision = status?.decision ?? null;
  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault(); setBusyLocal(true); setError("");
    try { await onApply(statement.trim(), availability.trim()); setOpen(false); setStatement(""); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "提交失败"); }
    finally { setBusyLocal(false); }
  }
  let statusText = "你还不是试点审查员。申请不会授予任何管理或发布权限。";
  if (decision?.status === "INVITED") statusText = `已受邀（${new Date(decision.at).toLocaleDateString("zh-CN")}）。请使用管理员通过外部渠道交付的邀请码，在独立审查台激活账号。申请本身不赋予审查权限。`;
  else if (decision?.status === "REJECTED") statusText = "本次申请未通过。你可以补充说明后重新申请。";
  else if (application?.status === "APPLIED") statusText = "申请已提交，等待管理员审核。审核期间仍可正常游玩。";
  const canApply = verified && (!application || decision?.status === "REJECTED");
  return <section className="reviewer-application">
    <h3>受邀审查员申请</h3>
    <p className="reviewer-status" role="status">{statusText}</p>
    {status?.invitationExpiresAt && decision?.status === "INVITED" && <small>邀请有效期至 {new Date(status.invitationExpiresAt).toLocaleString("zh-CN")}。</small>}
    {!verified && <small>申请需要先完成邮箱验证。</small>}
    {canApply && !open && <button type="button" className="secondary" disabled={busy} onClick={() => setOpen(true)}>申请加入试点</button>}
    {open && <form className="reviewer-form" onSubmit={(event) => void submit(event)}>
      <label>为什么想参与复审？<textarea required minLength={30} maxLength={1000} rows={4} value={statement} onChange={(event) => setStatement(event.target.value)} placeholder="说明你对海龟汤结构、逻辑自洽或测试问法的经验（30–1000 字）。" /></label>
      <label>可投入时间<input required maxLength={120} value={availability} onChange={(event) => setAvailability(event.target.value)} placeholder="例如：每周 3 小时，周末为主" /></label>
      {error && <p className="form-error">{error}</p>}
      <div className="modal-footer"><button type="button" className="ghost" onClick={() => setOpen(false)}>取消</button><button className="primary" disabled={busyLocal || statement.trim().length < 30 || !availability.trim()}>{busyLocal ? "提交中…" : "提交申请"}</button></div>
    </form>}
  </section>;
}

function AccountModal({ profile, busy, reviewerStatus, onClose, onLogin, onLogout, onRegister, onVerify, onResetRequest, onReset, onAuthenticated, onApplyReviewer }: { profile: PlayerProfile | null; busy: boolean; reviewerStatus: ReviewerApplicationView | null; onClose: () => void; onLogin: (email: string, password: string) => Promise<void>; onLogout: () => void; onRegister: (email: string, nickname: string, password: string) => Promise<void>; onVerify: (value: string) => Promise<void>; onResetRequest: (email: string) => Promise<void>; onReset: (value: string, password: string) => Promise<void>; onAuthenticated: (action: (client: PlayerOnlineClient) => Promise<void>) => Promise<void>; onApplyReviewer: (statement: string, availability: string) => Promise<void> }) {
  const [mode, setMode] = useState<AccountMode>("login"); const [email, setEmail] = useState(""); const [nickname, setNickname] = useState(""); const [password, setPassword] = useState(""); const [currentPassword, setCurrentPassword] = useState(""); const [code, setCode] = useState(""); const [message, setMessage] = useState(""); const [error, setError] = useState("");
  const submit = async (event: FormEvent): Promise<void> => { event.preventDefault(); setError(""); setMessage(""); try {
    if (mode === "login") await onLogin(email, password);
    else if (mode === "register") { await onRegister(email, nickname, password); setMessage("申请已受理。若邮件服务可用，请查收验证邮件；未配置时会显示明确错误。"); }
    else if (mode === "verify") { await onVerify(code); setMode("login"); }
    else if (mode === "reset-request") { await onResetRequest(email); setMessage("如果该邮箱已注册，重置邮件将被发送。"); }
    else { await onReset(code, password); setMode("login"); }
  } catch (reason) { setError(reason instanceof OnlineError || reason instanceof Error ? reason.message : "操作失败"); } };
  if (profile) return <Modal title="在线玩家账户" onClose={onClose}><div className="account-profile"><span className="profile large">{profile.nickname.slice(0, 1)}</span><h3>{profile.nickname}</h3><p>{profile.email} · {profile.verified ? "已验证" : "未验证"}</p><small>云存档与跨设备同步尚未开放；你的本地进度仍只保存在这台电脑。</small></div><form onSubmit={(event) => { event.preventDefault(); void onAuthenticated((client) => client.changePassword(currentPassword, password)); }}><h3>修改密码</h3><input type="password" aria-label="当前密码" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} required /><input type="password" aria-label="新密码" value={password} onChange={(event) => setPassword(event.target.value)} required minLength={12} /><button className="primary" disabled={busy || !currentPassword || password.length < 12}>更新密码</button></form><ReviewerApplicationSection status={reviewerStatus} verified={profile.verified} busy={busy} onApply={onApplyReviewer} /><div className="modal-footer"><button className="ghost" onClick={onClose}>关闭</button><button className="danger" onClick={onLogout}>退出登录</button></div></Modal>;
  const titles: Record<AccountMode, string> = { login: "登录玩家账户", register: "邮箱注册", verify: "验证邮箱", "reset-request": "找回密码", reset: "重置密码" };
  return <Modal title={titles[mode]} onClose={onClose}><div className="account-tabs">{([["login", "登录"], ["register", "注册"], ["reset-request", "忘记密码"]] as const).map(([id, label]) => <button key={id} className={mode === id ? "active" : ""} onClick={() => { setMode(id); setMessage(""); setError(""); }}>{label}</button>)}</div><p className="modal-intro">在线账户属于独立玩家服务，不提供管理员权限。未登录也可完整离线游玩。</p><form className="account-form" onSubmit={(event) => void submit(event)}>{mode === "register" && <label>昵称<input value={nickname} maxLength={40} required onChange={(event) => setNickname(event.target.value)} /></label>}{mode !== "verify" && mode !== "reset" && <label>邮箱<input type="email" value={email} required onChange={(event) => setEmail(event.target.value)} autoComplete="email" /></label>}{(mode === "verify" || mode === "reset") && <label>验证令牌或邮件链接<input value={code} required onChange={(event) => setCode(event.target.value)} /></label>}{mode !== "verify" && mode !== "reset-request" && <label>{mode === "reset" ? "新密码" : "密码"}<input type="password" value={password} required minLength={mode === "login" ? undefined : 12} maxLength={128} onChange={(event) => setPassword(event.target.value)} autoComplete={mode === "login" ? "current-password" : "new-password"} /></label>}<button className="primary" disabled={busy}>{busy ? "处理中…" : mode === "login" ? "登录" : mode === "register" ? "发送验证邮件" : mode === "verify" ? "完成验证" : mode === "reset-request" ? "发送重置邮件" : "重置密码"}</button></form>{message && <div className="account-message" role="status">{message}{mode === "register" && <button className="text-button" onClick={() => setMode("verify")}>已有令牌，前往验证</button>}{mode === "reset-request" && <button className="text-button" onClick={() => setMode("reset")}>已有令牌，前往重置</button>}</div>}{error && <p className="form-error">{error}</p>}<small className="privacy-note">令牌仅保存在系统安全存储中；邮件未配置时会明确提示，不影响离线模式。</small></Modal>;
}
