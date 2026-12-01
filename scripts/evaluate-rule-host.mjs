import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CandidateIntentHost,
  HeuristicCandidateProvider,
  LocalPolicyHost,
  PolicyQuestionValidator,
  samplePuzzle,
} from "../packages/domain/src/index.ts";

const root = process.cwd();
const annotationPath = join(root, "evaluation", "rule-annotation-v1.json");
const outputDirectory = join(root, "release", "verification");
const outJson = join(outputDirectory, "v04-rule-baseline.json");
const outMarkdown = join(outputDirectory, "v04-rule-baseline.md");

const OUTCOMES = ["YES", "NO", "UNDETERMINED", "IRRELEVANT", "REPHRASE"];

function emptyMetrics() {
  return { total: 0, formal: 0, correct: 0, correctFormal: 0, abstained: 0, falseRelease: 0, missedFormal: 0 };
}

function finalize(metrics, category = "all") {
  const ratio = (value, base) => (base === 0 ? 0 : Number((value / base).toFixed(4)));
  return {
    category,
    total: metrics.total,
    formal: metrics.formal,
    correct: metrics.correct,
    coverage: ratio(metrics.formal, metrics.total),
    accuracy: ratio(metrics.correct, metrics.total),
    precisionOnFormal: ratio(metrics.correctFormal, metrics.formal),
    abstentionRate: ratio(metrics.abstained, metrics.total),
    falseRelease: metrics.falseRelease,
    missedFormal: metrics.missedFormal,
  };
}

function record(metrics, expected, actual) {
  metrics.total += 1;
  const formal = actual !== "REPHRASE";
  if (formal) metrics.formal += 1;
  if (actual === expected) { metrics.correct += 1; if (formal) metrics.correctFormal += 1; }
  if (!formal) metrics.abstained += 1;
  if (formal && expected === "REPHRASE") metrics.falseRelease += 1;
  if (!formal && expected !== "REPHRASE") metrics.missedFormal += 1;
}

async function runSystem(label, buildHost, items) {
  const overall = emptyMetrics();
  const byCategory = new Map();
  const failures = [];
  for (const item of items) {
    const host = buildHost();
    const answer = await host.answerQuestion({ gameId: `eval_${item.id}`, questionId: item.id, question: item.question, puzzle: samplePuzzle, previousAnswers: [] });
    record(overall, item.expected, answer.outcome);
    if (!byCategory.has(item.category)) byCategory.set(item.category, emptyMetrics());
    record(byCategory.get(item.category), item.expected, answer.outcome);
    if (answer.outcome !== item.expected) {
      failures.push({ id: item.id, category: item.category, question: item.question, expected: item.expected, actual: answer.outcome, reason: answer.reason ?? null, note: item.note });
    }
  }
  return { label, overall: finalize(overall), byCategory: [...byCategory].map(([category, metrics]) => finalize(metrics, category)), failures };
}

const annotation = JSON.parse(await readFile(annotationPath, "utf8"));
if (annotation.schemaVersion !== 1) throw new Error("Unsupported annotation schema");
const puzzleEntry = annotation.puzzles.find((entry) => entry.puzzleId === samplePuzzle.id);
if (!puzzleEntry) throw new Error(`Annotation set has no entry for ${samplePuzzle.id}`);

const validator = new PolicyQuestionValidator();
const local = await runSystem("local-policy-v1", () => new LocalPolicyHost(samplePuzzle, validator), puzzleEntry.questions);
const substitute = await runSystem("stub-heuristic-v1（真实模型替身）", () => new CandidateIntentHost(samplePuzzle, new HeuristicCandidateProvider(), {
  configVersion: 0, providerId: "stub-heuristic-v1", model: "stub-heuristic-v1", timeoutMs: 500, validator,
}), puzzleEntry.questions);

const finalAnswers = [];
for (const item of puzzleEntry.finalAnswers) {
  const score = await new LocalPolicyHost(samplePuzzle).scoreFinalAnswer({ gameId: `eval_${item.id}`, answer: item.answer, puzzle: samplePuzzle, alreadyHitEyeIds: [] });
  finalAnswers.push({
    id: item.id,
    expectedPass: item.expectedPass,
    actualPass: score.passed,
    correct: score.passed === item.expectedPass,
    coverage: Number(score.coverage.toFixed(3)),
    requiredCoverage: Number(score.requiredCoverage.toFixed(3)),
    matchedEyeIds: score.matchedEyeIds,
    note: item.note,
  });
}

const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  annotationSet: annotation.name,
  annotationPath: "evaluation/rule-annotation-v1.json",
  puzzle: { id: samplePuzzle.id, version: samplePuzzle.version, title: samplePuzzle.title },
  denominators: { questions: puzzleEntry.questions.length, finalAnswers: puzzleEntry.finalAnswers.length, categories: [...new Set(puzzleEntry.questions.map((item) => item.category))] },
  systems: [local, substitute],
  finalAnswerCausality: {
    total: finalAnswers.length,
    correct: finalAnswers.filter((item) => item.correct).length,
    accuracy: finalAnswers.length === 0 ? 0 : Number((finalAnswers.filter((item) => item.correct).length / finalAnswers.length).toFixed(4)),
    items: finalAnswers,
  },
  labels: {
    local: "packages/domain/src/host-strategy.ts 的确定性规则匹配",
    substitute: "HeuristicCandidateProvider：仅复述题目自有策略，不是供应商模型，结果只用于验证候选意图管线",
    missing: "未配置真实模型凭据，因此没有供应商模型准确率；该列为待联调项",
  },
  outcomes: OUTCOMES,
};

await mkdir(outputDirectory, { recursive: true });
await writeFile(outJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");

const percent = (value) => `${(value * 100).toFixed(1)}%`;
const lines = [];
lines.push("# V0.4 规则基线与标注集报告");
lines.push("");
lines.push(`- 生成时间：${report.generatedAt}`);
lines.push(`- 标注集：\`${report.annotationPath}\`（${report.denominators.questions} 条问句、${report.denominators.finalAnswers} 条最终答案）`);
lines.push(`- 题目：${report.puzzle.title}（\`${report.puzzle.id}\` v${report.puzzle.version}）`);
lines.push(`- 分母：问句 ${report.denominators.questions} 条；类别 ${report.denominators.categories.join("、")}`);
lines.push("- 调参样本：题目自带的 `questionPolicies.examples`；本标注集全部为另行改写，不复用示例原文（标准问法基线除外）。");
lines.push("");
lines.push("## 总体结果");
lines.push("");
lines.push("| 系统 | 覆盖率 | 准确率 | 正式裁决内准确率 | 拒判率 | 错放 | 漏放 |");
lines.push("|---|---:|---:|---:|---:|---:|---:|");
for (const system of report.systems) {
  lines.push(`| ${system.label} | ${percent(system.overall.coverage)} | ${percent(system.overall.accuracy)} | ${percent(system.overall.precisionOnFormal)} | ${percent(system.overall.abstentionRate)} | ${system.overall.falseRelease} | ${system.overall.missedFormal} |`);
}
lines.push("");
lines.push("## 分类结果");
lines.push("");
lines.push("| 系统 | 类别 | 总数 | 覆盖率 | 准确率 | 拒判率 | 错放 |");
lines.push("|---|---|---:|---:|---:|---:|---:|");
for (const system of report.systems) {
  for (const entry of system.byCategory) lines.push(`| ${system.label} | ${entry.category} | ${entry.total} | ${percent(entry.coverage)} | ${percent(entry.accuracy)} | ${percent(entry.abstentionRate)} | ${entry.falseRelease} |`);
}
lines.push("");
lines.push("## 最终答案因果判定");
lines.push("");
lines.push(`准确率：${percent(report.finalAnswerCausality.accuracy)}（${report.finalAnswerCausality.correct}/${report.finalAnswerCausality.total}）`);
lines.push("");
lines.push("| 用例 | 期望通过 | 实际通过 | 汤眼覆盖 | 必需汤眼缺口 | 命中汤眼 |");
lines.push("|---|---|---|---:|---:|---|");
for (const item of finalAnswers) lines.push(`| ${item.id} | ${item.expectedPass ? "是" : "否"} | ${item.actualPass ? "是" : "否"} | ${item.coverage} | ${item.requiredCoverage} | ${item.matchedEyeIds.join(", ") || "—"} |`);
lines.push("");
lines.push("## 失败样例（最多 12 条）");
lines.push("");
for (const system of report.systems) {
  lines.push(`### ${system.label}`);
  lines.push("");
  if (system.failures.length === 0) { lines.push("无失败样例。"); lines.push(""); continue; }
  lines.push("| 编号 | 类别 | 问句 | 期望 | 实际 | 原因 |");
  lines.push("|---|---|---|---|---|---|");
  for (const failure of system.failures.slice(0, 12)) lines.push(`| ${failure.id} | ${failure.category} | ${failure.question} | ${failure.expected} | ${failure.actual} | ${failure.reason ?? "—"} |`);
  lines.push("");
}
lines.push("## 结论与待办");
lines.push("");
lines.push("- 本地规则在标准问法上稳定，但同义改写与否定句的覆盖率明显不足，主要落在“请改写”。");
lines.push("- 明确无关的问题现在返回“不重要”，不再一律要求改写；这是 V0.4 修改的行为。");
lines.push("- 真实供应商模型的准确率尚未测量：缺少可用的模型凭据。`stub-heuristic-v1` 只是管线替身，不能当作模型效果。");
lines.push("- 下一步：接入真实模型后，用同一标注集重复本脚本，并补充第二、第三道题的标注。");
lines.push("");

await writeFile(outMarkdown, `${lines.join("\n")}\n`, "utf8");
console.log(JSON.stringify({ outJson, outMarkdown, local: local.overall, substitute: substitute.overall, finalAnswers: report.finalAnswerCausality.accuracy }, null, 2));
