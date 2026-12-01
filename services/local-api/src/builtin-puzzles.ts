import { samplePuzzle } from "../../../packages/domain/src/sample-puzzle.ts";
import { extraPuzzles } from "./extra-puzzles.ts";
import { V031_PUZZLES } from "./v031-puzzles.ts";
import type { JudgeOutcome, PuzzlePackage, PuzzleTestCase, QuestionPolicy } from "../../../packages/domain/src/types.ts";

type PolicyRow = [string, string, QuestionPolicy["expectedAnswer"], string[], string[]];

function qualityTests(policies: QuestionPolicy[]): PuzzleTestCase[] {
  const positive = policies.find((policy) => policy.id === "q_mother_dementia")!;
  const negative = policies.find((policy) => policy.expectedAnswer === "NO" && !/[不没无]/.test(policy.intent))!;
  const wrong = policies.filter((policy) => policy.expectedAnswer === "NO").at(-1)!;
  const unknown = policies.find((policy) => policy.expectedAnswer === "UNDETERMINED")!;
  const irrelevant = policies.find((policy) => policy.expectedAnswer === "IRRELEVANT")!;
  const rejected = (expected: JudgeOutcome): JudgeOutcome[] => (["YES", "NO", "UNDETERMINED", "IRRELEVANT", "REPHRASE"] as const).filter((outcome) => outcome !== expected);
  return [
    { id: "t_rocking_synonym", question: "母亲患有阿尔茨海默病吗", expectedOutcome: "YES", unacceptableOutcomes: rejected("YES"), policyId: positive.id, category: "synonym", rationale: "用诊断名称的完整问法确认疾病事实。" },
    { id: "t_rocking_negation", question: `不是${negative.intent.replace(/[。吗]/g, "")}吗`, expectedOutcome: "NO", unacceptableOutcomes: rejected("NO"), policyId: negative.id, category: "negation", rationale: "以反问形式提出错误判断，应明确否认该判断。" },
    { id: "t_rocking_wrong_answer", question: wrong.examples[1]!, expectedOutcome: "NO", unacceptableOutcomes: rejected("NO"), policyId: wrong.id, category: "wrong_answer", rationale: "明确错误答案必须被真相否决。" },
    { id: "t_rocking_ambiguous", question: unknown.examples[1]!, expectedOutcome: "UNDETERMINED", unacceptableOutcomes: rejected("UNDETERMINED"), policyId: unknown.id, category: "ambiguous", rationale: "故事未提供该细节，应保留未知。" },
    { id: "t_rocking_compound", question: `${positive.examples[0]}，并且${negative.examples[0]}`, expectedOutcome: "REPHRASE", unacceptableOutcomes: rejected("REPHRASE"), category: "compound", rationale: "两个独立的是非事实必须拆开询问。" },
    { id: "t_rocking_irrelevant", question: irrelevant.examples[1]!, expectedOutcome: "IRRELEVANT", unacceptableOutcomes: rejected("IRRELEVANT"), policyId: irrelevant.id, category: "irrelevant", rationale: "与汤面异常无关的细节应被排除。" },
  ];
}

function createPuzzle(input: Omit<PuzzlePackage, "questionPolicies" | "testCases" | "schemaVersion" | "createdAt" | "updatedAt" | "status"> & { rows: PolicyRow[] }): PuzzlePackage {
  const questionPolicies: QuestionPolicy[] = input.rows.map(([id, intent, expectedAnswer, evidenceFactIds, eyeIds]) => ({
    id,
    intent,
    examples: [`${intent}吗`, intent, ...(expectedAnswer === "NO" && !/[不没无]/.test(intent) ? [`不是${intent.replace(/[。吗]/g, "")}吗`] : [])],
    expectedAnswer,
    evidenceFactIds,
    eyeIds,
    standard: true,
  }));
  const { rows: _rows, ...puzzle } = input;
  return {
    ...puzzle,
    schemaVersion: "2.0.0",
    questionPolicies,
    testCases: [...questionPolicies.map((policy, index) => ({ id: `test_${index + 1}`, question: policy.examples[0] ?? "", expectedOutcome: policy.expectedAnswer, policyId: policy.id, category: "normal" as const })), ...qualityTests(questionPolicies)],
    status: "PUBLISHED",
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
  };
}

const rockingChair = createPuzzle({
  narrative: {
    roles: [
      { id: "role_daughter", name: "女儿", description: "搬回老家照顾母亲，最终选择保留旧物并陪伴。" },
      { id: "role_mother", name: "母亲", description: "患阿尔茨海默病，记忆停留在丈夫仍在家的过去。" },
      { id: "role_husband", name: "丈夫", description: "已经去世，空摇椅与两杯茶都源于他的生活习惯。" },
    ],
    locations: [
      { id: "location_home", name: "老家住所", description: "女儿照顾母亲、每天午后开门等待的地方。" },
      { id: "location_door", name: "门边", description: "空摇椅与两杯茶摆放的位置。" },
    ],
    objects: [
      { id: "object_chair", name: "空摇椅", description: "丈夫生前喝茶的位置，女儿最终没有收走。" },
      { id: "object_tea", name: "两杯茶", description: "母亲每天午后保留的两人喝茶习惯。" },
      { id: "object_lock", name: "旧门锁", description: "丈夫留下的锁，女儿没有更换。" },
    ],
    timeline: [
      { id: "time_past", time: "丈夫生前", event: "丈夫每天在门边摇椅上喝茶，母亲形成准备两杯茶的习惯。", factId: "f_husband" },
      { id: "time_return", time: "女儿搬回后", event: "母亲每天午后对空摇椅摆两杯茶，说丈夫快到了。", factId: "f_tea" },
      { id: "time_nickname", time: "女儿调查期间", event: "母亲叫出女儿儿时乳名，把女儿认成年轻时的自己。", factId: "f_nickname" },
      { id: "time_choice", time: "最后", event: "女儿保留摇椅与旧锁，每天准时开门陪伴。", factId: "f_company" },
    ],
    causality: { rootCauseFactId: "f_dementia", surfaceFactId: "f_waiting", explanation: "母亲的记忆停留在丈夫仍在的时期，因此每天午后仍为亡夫摆茶、对空摇椅等待；女儿的乳名记忆与最终陪伴选择，都来自理解这一记忆错位。" },
    audioRequirements: ["午后老宅环境声与摇椅轻响构成安静的等待氛围。", "母亲叫乳名时只保留她的声音，不做疾病提示音。", "茶杯轻碰与开门声表现陪伴，不使用恐怖或幽灵音效。"],
  },
  id: "puz_empty_rocking_chair",
  version: 1,
  title: "门边的空摇椅",
  surface: "女儿搬回老家照顾母亲。每天午后，母亲都对着门边的空摇椅摆上两杯茶，说：“他快到了。”女儿调查发现，那把摇椅属于母亲早已去世的丈夫。可当女儿准备收起摇椅时，母亲却准确叫出了女儿小时候最喜欢的乳名。女儿最终没有换锁，而是每天准时开门。",
  solution: "母亲患上了阿尔茨海默病，记忆停留在丈夫仍然在家的时期。空摇椅是丈夫生前每天喝茶的位置，两杯茶也是她多年保留的习惯。女儿起初以为母亲只是思念过度，后来发现母亲不仅记得丈夫，还会把女儿认成年轻时的自己，甚至叫出女儿小时候的乳名。女儿意识到，纠正记忆并不能减轻母亲的孤独，只会让她反复经历失去丈夫的痛苦。于是女儿不再强行收走摇椅，也没有更换那把丈夫生前配的旧锁。她每天下午准时开门，陪母亲喝茶，等待一场在现实中不会到来、却能让母亲安心的重逢。这不是闹鬼，而是一位女儿用陪伴保护母亲的记忆。女儿明白，母亲需要的不是被证明现实正确，而是在熟悉的时间、熟悉的位置，再次感受到丈夫曾经存在的温度。陪伴让母亲重新获得安全感，也让女儿学会接受记忆与现实的差距。",
  metadata: { difficulty: "beginner", taste: "warm", genres: ["heartwarming", "daily"], ageRating: "ALL", horrorLevel: "none", estimatedMinutes: 10, playerCount: { min: 1, max: 3 }, themePackId: "theme_warm_home" },
  rights: { sourceType: "original", author: "项目内置示例", proof: "original-fixture-2026-11-30" },
  factGraph: {
    nodes: [
      { id: "f_daughter", type: "PERSON", name: "女儿", attributes: { alive: true, role: "照顾者" } },
      { id: "f_mother", type: "PERSON", name: "母亲", attributes: { alive: true, condition: "阿尔茨海默病" } },
      { id: "f_husband", type: "PERSON", name: "丈夫", attributes: { alive: false, relation: "父亲" } },
      { id: "f_chair", type: "OBJECT", name: "空摇椅", attributes: { owner: "丈夫", kept: true } },
      { id: "f_tea", type: "OBJECT", name: "两杯茶", attributes: { count: 2, daily: true } },
      { id: "f_dementia", type: "CONCEPT", name: "记忆停留在过去", attributes: { diagnosis: "阿尔茨海默病" } },
      { id: "f_nickname", type: "EVENT", name: "母亲叫出乳名", attributes: { mistakenIdentity: true } },
      { id: "f_lock", type: "OBJECT", name: "旧门锁", attributes: { changed: false } },
      { id: "f_waiting", type: "EVENT", name: "每天午后等待", attributes: { time: "午后", recurring: true } },
      { id: "f_company", type: "EVENT", name: "女儿陪伴喝茶", attributes: { choice: "陪伴" } },
      { id: "f_ghost", type: "CONCEPT", name: "丈夫鬼魂", attributes: { exists: false } },
      { id: "f_theft", type: "CONCEPT", name: "入室盗窃", attributes: { occurred: false } },
    ],
    edges: [
      { id: "edge_1", from: "f_mother", relation: "has_condition", to: "f_dementia" },
      { id: "edge_2", from: "f_husband", relation: "owned", to: "f_chair" },
      { id: "edge_3", from: "f_mother", relation: "prepares", to: "f_tea" },
      { id: "edge_4", from: "f_mother", relation: "waits_for", to: "f_husband" },
      { id: "edge_5", from: "f_mother", relation: "misidentifies", to: "f_daughter" },
      { id: "edge_6", from: "f_daughter", relation: "chooses", to: "f_company" },
      { id: "edge_7", from: "f_daughter", relation: "keeps", to: "f_lock" },
      { id: "edge_8", from: "f_daughter", relation: "supports", to: "f_mother" },
      { id: "edge_9", from: "f_dementia", relation: "causes", to: "f_waiting" },
      { id: "edge_10", from: "f_dementia", relation: "causes", to: "f_nickname" },
      { id: "edge_11", from: "f_nickname", relation: "leads_daughter_to_choose", to: "f_company" },
      { id: "edge_12", from: "f_company", relation: "preserves", to: "f_chair" },
      { id: "edge_13", from: "f_company", relation: "preserves", to: "f_tea" },
      { id: "edge_14", from: "f_company", relation: "preserves", to: "f_lock" },
      { id: "edge_15", from: "f_dementia", relation: "rules_out", to: "f_ghost" },
      { id: "edge_16", from: "f_dementia", relation: "rules_out", to: "f_theft" },
    ],
  },
  eyes: [
    { id: "e_condition", factIds: ["f_mother", "f_dementia"], weight: 3, required: true, clueText: "母亲患病，记忆停留在丈夫仍在的过去。", answerAnchors: ["阿尔茨海默", "老年痴呆", "记忆停留在过去", "患病记忆"] },
    { id: "e_husband", factIds: ["f_husband", "f_chair", "f_tea"], weight: 1, required: true, clueText: "摇椅与两杯茶都源于对亡夫的习惯。", answerAnchors: ["丈夫生前", "亡夫习惯", "思念丈夫"] },
    { id: "e_nickname", factIds: ["f_nickname", "f_daughter"], weight: 1, required: true, clueText: "母亲把女儿认成年轻时的自己。", answerAnchors: ["把女儿认成", "认错人", "记忆混乱"] },
    { id: "e_choice", factIds: ["f_company", "f_lock"], weight: 2, required: true, clueText: "女儿选择保留旧物并陪伴，而不是纠正母亲。", answerAnchors: ["陪伴母亲", "保留摇椅", "顺着母亲", "陪伴保护", "陪母亲喝茶", "不再强行收走摇椅"] },
  ],
  hints: [
    { level: 1, text: "先确认母亲为什么每天都摆两杯茶。", eyeIds: ["e_husband"], cost: 1 },
    { level: 2, text: "母亲不是忘记了丈夫，而是记忆停在了过去。", eyeIds: ["e_condition"], cost: 1 },
    { level: 3, text: "乳名说明女儿被认成过去的自己；女儿选择保护记忆，而不是纠正现实。", eyeIds: ["e_nickname", "e_choice"], cost: 1 },
  ],
  rows: [
    ["q_daughter_alive", "女儿仍然活着", "YES", ["f_daughter"], []],
    ["q_mother_alive", "母亲仍然活着", "YES", ["f_mother"], []],
    ["q_husband_alive", "丈夫仍然活着", "NO", ["f_husband"], []],
    ["q_husband_dead", "丈夫已经去世", "YES", ["f_husband"], ["e_husband"]],
    ["q_mother_dementia", "母亲患有阿尔茨海默病", "YES", ["f_mother", "f_dementia"], ["e_condition"]],
    ["q_mother_acting", "母亲只是在故意演戏", "NO", ["f_mother", "f_dementia"], []],
    ["q_chair_husband", "摇椅属于母亲去世的丈夫", "YES", ["f_chair", "f_husband"], ["e_husband"]],
    ["q_chair_new", "摇椅是女儿新买的", "NO", ["f_chair", "f_daughter"], []],
    ["q_two_teas", "母亲每天准备两杯茶", "YES", ["f_tea"], ["e_husband"]],
    ["q_tea_guest", "两杯茶说明当天真有客人要来", "NO", ["f_tea", "f_husband"], []],
    ["q_wait_afternoon", "母亲每天午后在等人", "YES", ["f_waiting"], []],
    ["q_wait_husband", "母亲等待的是去世的丈夫", "YES", ["f_waiting", "f_husband"], ["e_husband"]],
    ["q_nickname_true", "母亲叫出了女儿的乳名", "YES", ["f_nickname"], ["e_nickname"]],
    ["q_daughter_husband", "母亲把女儿认成了丈夫", "NO", ["f_nickname", "f_daughter", "f_husband"], []],
    ["q_daughter_self", "母亲把女儿认成了年轻时的自己", "YES", ["f_nickname", "f_daughter", "f_mother"], ["e_nickname"]],
    ["q_daughter_stranger", "母亲把女儿认成了陌生人", "NO", ["f_nickname", "f_daughter"], []],
    ["q_ghost_exists", "丈夫变成了鬼魂回来", "NO", ["f_ghost", "f_husband"], []],
    ["q_theft_happened", "家里发生了入室盗窃", "NO", ["f_theft"], []],
    ["q_lock_changed", "女儿最终换了门锁", "NO", ["f_lock"], ["e_choice"]],
    ["q_lock_kept", "女儿保留了丈夫留下的旧门锁", "YES", ["f_lock"], ["e_choice"]],
    ["q_daughter_company", "女儿选择陪伴母亲", "YES", ["f_company", "f_daughter"], ["e_choice"]],
    ["q_daughter_corrects", "女儿不断纠正母亲的记忆", "NO", ["f_company", "f_dementia"], []],
    ["q_chair_removed", "女儿最后收走了摇椅", "NO", ["f_chair", "f_company"], []],
    ["q_mother_teacher", "母亲年轻时曾经是老师", "UNDETERMINED", ["f_mother"], []],
    ["q_daughter_employer", "女儿所在公司的名称是星河集团", "IRRELEVANT", ["f_daughter"], []],
  ],
});

export const builtInPuzzles: PuzzlePackage[] = [samplePuzzle, rockingChair, ...extraPuzzles, ...V031_PUZZLES];
