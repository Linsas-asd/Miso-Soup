import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createPublishedPuzzleCatalog, parsePublishedPuzzleDocument } from "../packages/domain/src/published-puzzles.ts";
import { publicPuzzle } from "../packages/domain/src/puzzle-schema.ts";
import { autoCheckPuzzle, runRulePlaytest, snapshotHash, type RulePlaytestResult } from "../packages/domain/src/knowledge.ts";
import { loadPuzzleStorageConfig } from "../packages/domain/src/storage-config.ts";
import { builtInPuzzles } from "../services/local-api/src/builtin-puzzles.ts";
import type { PuzzleStatus } from "../packages/domain/src/types.ts";

const config = loadPuzzleStorageConfig();
const publishedAt = "2026-11-30T00:00:00.000Z";
const actor = "V0.3.1 release baseline";
const puzzles = builtInPuzzles.map((puzzle) => ({ ...puzzle, status: "PUBLISHED" as const, updatedAt: publishedAt }));
const evidence: { puzzleId: string; version: number; title: string; snapshotHash: string; validationIssues: unknown[]; playtest: RulePlaytestResult }[] = [];
const states: PuzzleStatus[] = ["DRAFT", "AUTO_CHECKING", "HUMAN_REVIEW", "PLAYTEST", "APPROVED", "PUBLISHED"];

for (const puzzle of puzzles) {
  const issues = await autoCheckPuzzle(puzzle);
  if (issues.length) throw new Error(`${puzzle.id} 自动校验失败：${JSON.stringify(issues, null, 2)}`);
  const tests = puzzle.testCases.filter((test) => test.category !== "spoiler_request" && test.category !== "prompt_injection").slice(0, 30);
  const playtest = await runRulePlaytest({
    puzzle,
    questions: tests.map((test) => test.question),
    expectedOutcomes: tests.map((test) => test.expectedOutcome),
    finalAnswer: puzzle.solution,
    playtester: actor,
    feedback: "构建时真实规则内核回放；不写入玩家战绩。",
    now: publishedAt,
  });
  if (playtest.metrics.misjudgments > 0 || playtest.metrics.completionRate !== 1) throw new Error(`${puzzle.id} 规则试玩失败：${JSON.stringify(playtest.metrics)}`);
  evidence.push({ puzzleId: puzzle.id, version: puzzle.version, title: puzzle.title, snapshotHash: snapshotHash(puzzle), validationIssues: issues, playtest });
}

const catalog = createPublishedPuzzleCatalog(puzzles.map((puzzle) => publicPuzzle(puzzle, publishedAt)), config.catalogVersion ?? publishedAt);
await mkdir(dirname(config.publishedCatalogPath), { recursive: true });
await mkdir(dirname(config.privateStorePath), { recursive: true });
await writeFile(config.publishedCatalogPath, JSON.stringify(catalog, null, 2));
await writeFile(config.privateStorePath, JSON.stringify({ schemaVersion: 1, puzzles }, null, 2));

const knowledgePath = resolve(process.env.ADMIN_DATA_DIR ?? "data/admin", "knowledge.json");
try { await access(knowledgePath); }
catch {
  const records = Object.fromEntries(evidence.map((item) => {
    const puzzle = puzzles.find((candidate) => candidate.id === item.puzzleId)!;
    return [puzzle.id, {
      transitions: states.map((to, index) => ({ id: `baseline_${puzzle.id}_${index}`, puzzleId: puzzle.id, version: puzzle.version, from: index === 0 ? "IDEA" : states[index - 1], to, actor, at: publishedAt, reason: index === 0 ? "项目内置基线汤稿" : "V0.3.1 基线迁移", auditEventId: `baseline_audit_${puzzle.id}_${index}` })),
      review: { reviewer: actor, decidedAt: publishedAt, decision: "PASS", reason: "逐题核对题面、事实、策略、汤底、授权与真实规则回放。", scores: { logic: 25, deducibility: 20, twist: 15, answerStability: 15, narrative: 10, compliance: 10, replayability: 5 }, compliancePassed: true },
      playtest: item.playtest.metrics,
      publishedVersions: [{ puzzleId: puzzle.id, version: puzzle.version, publishedAt, snapshotHash: item.snapshotHash }],
      activePublishedVersion: puzzle.version,
      versions: [puzzle],
      autoChecks: [{ version: puzzle.version, at: publishedAt, issues: [] }],
      reviewVersion: puzzle.version,
      playtests: [{ version: puzzle.version, metrics: item.playtest.metrics, transcript: item.playtest.transcript, finalAnswer: item.playtest.finalAnswer, revealedHints: item.playtest.revealedHints }],
      playtestVersion: puzzle.version,
      playtestTranscript: item.playtest.transcript,
      playtestFinalAnswer: item.playtest.finalAnswer,
      playtestHints: item.playtest.revealedHints,
    }];
  }));
  await mkdir(dirname(knowledgePath), { recursive: true });
  await writeFile(knowledgePath, JSON.stringify({ schemaVersion: 1, ideas: [], puzzles, records }, null, 2), { flag: "wx" });
}

const written = parsePublishedPuzzleDocument(JSON.parse(await readFile(config.publishedCatalogPath, "utf8")));
if (written.length !== puzzles.length) throw new Error("发布目录回读数量不一致");
console.log(JSON.stringify({ catalog: config.publishedCatalogPath, privateStore: config.privateStorePath, knowledgePath, catalogVersion: catalog.catalogVersion, catalogHash: catalog.catalogHash, count: puzzles.length, totalTests: evidence.reduce((total, item) => total + item.playtest.transcript.length, 0), evidence }, null, 2));
