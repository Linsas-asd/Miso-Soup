import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { validatePuzzle } from "../packages/domain/src/puzzle-schema.ts";
import type { AnswerOutcome, PuzzlePackage } from "../packages/domain/src/types.ts";

const input = process.argv[2];
const output = process.argv[3];
const mappings = process.argv[4] ? JSON.parse(await readFile(resolve(process.argv[4]), "utf8")) as Record<string, AnswerOutcome> : {};
if (!input || !output) {
  console.error("用法: npm run migrate:puzzles -- <输入.json> <输出.json> [逐题映射.json]");
  process.exit(2);
}
const value = JSON.parse(await readFile(resolve(input), "utf8")) as Record<string, unknown>;
const policies = Array.isArray(value.questionPolicies) ? value.questionPolicies as Record<string, unknown>[] : [];
for (const policy of policies) {
  if (policy.expectedAnswer === "PARTIAL") {
    const mapped = mappings[String(policy.id)];
    if (!mapped) throw new Error(`策略 ${String(policy.id)} 含旧 PARTIAL，必须人工审题并在映射 JSON 中指定 YES / NO / UNDETERMINED / IRRELEVANT`);
    policy.expectedAnswer = mapped;
    policy.intent = `${String(policy.intent)} [已逐题迁移]`;
  }
}
value.schemaVersion = "2.0.0";
const result = validatePuzzle(value, { profile: "publish" });
if (!result.ok) {
  console.error(JSON.stringify(result.issues, null, 2));
  process.exit(1);
}
await writeFile(resolve(output), `${JSON.stringify(result.value, null, 2)}\n`, "utf8");
console.log(`已迁移并校验：${output}`);
