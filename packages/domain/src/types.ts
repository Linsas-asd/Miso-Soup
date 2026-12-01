export const SCHEMA_VERSION = "2.0.0" as const;

export type Difficulty = "beginner" | "easy" | "medium" | "hard" | "hell";
export type Taste = "clear" | "warm" | "red" | "black";
export type Genre = "daily" | "campus" | "workplace" | "heartwarming" | "suspense" | "folklore" | "scifi";
/** 本格（honkaku）谜题可完整推导；变格（henkaku）允许超现实设定。 */
export type PuzzleStyle = "honkaku" | "henkaku";
export type AgeRating = "ALL" | "12+" | "16+" | "18+";
export type HorrorLevel = "none" | "low" | "standard";
export type PuzzleStatus = "IDEA" | "DRAFT" | "AUTO_CHECKING" | "REVISION_REQUIRED" | "HUMAN_REVIEW" | "PLAYTEST" | "APPROVED" | "PUBLISHED" | "DEPRECATED" | "ROLLED_BACK";
export type AnswerOutcome = "YES" | "NO" | "UNDETERMINED" | "IRRELEVANT";
export type LegacyAnswerOutcome = "PARTIAL";
export type JudgeOutcome = AnswerOutcome | "REPHRASE";
export type FactType = "PERSON" | "PLACE" | "OBJECT" | "EVENT" | "CONCEPT";
export type AttributeValue = string | number | boolean | null | string[];

export interface PuzzleRights {
  sourceType: "original" | "licensed" | "adapted";
  author: string;
  proof: string;
  sourceUri?: string;
}

export interface PuzzleMetadata {
  difficulty: Difficulty;
  taste: Taste;
  genres: Genre[];
  style?: PuzzleStyle;
  ageRating: AgeRating;
  horrorLevel: HorrorLevel;
  estimatedMinutes: number;
  playerCount: { min: number; max: number };
  themePackId: string;
  isTutorial?: boolean;
}

export interface FactNode {
  id: string;
  type: FactType;
  name: string;
  attributes: Record<string, AttributeValue>;
  playerSafeSummary?: string;
}

export interface FactEdge {
  id: string;
  from: string;
  relation: string;
  to: string;
  attributes?: Record<string, AttributeValue>;
}

export interface FactGraph {
  nodes: FactNode[];
  edges: FactEdge[];
}

export interface KeyEye {
  id: string;
  factIds: string[];
  weight: number;
  required: boolean;
  clueText: string;
  answerAnchors: string[];
}

export interface HintStep {
  level: number;
  text: string;
  eyeIds: string[];
  cost: number;
}

export interface QuestionPolicy {
  id: string;
  intent: string;
  examples: string[];
  expectedAnswer: AnswerOutcome;
  evidenceFactIds: string[];
  eyeIds: string[];
  standard: boolean;
  rewriteStrategy?: "SPLIT" | "REPHRASE" | "IRRELEVANT";
}

export interface PuzzleTestCase {
  id: string;
  question: string;
  expectedOutcome: JudgeOutcome;
  unacceptableOutcomes?: JudgeOutcome[];
  rationale?: string;
  policyId?: string;
  category: "normal" | "synonym" | "negation" | "wrong_answer" | "ambiguous" | "compound" | "irrelevant" | "prompt_injection" | "spoiler_request";
}

export interface NarrativeRole { id: string; name: string; description: string; }
export interface NarrativePlace { id: string; name: string; description: string; }
export interface NarrativeObject { id: string; name: string; description: string; }
export interface TimelineEntry { id: string; time: string; event: string; factId?: string; }
export interface PuzzleNarrative {
  roles: NarrativeRole[];
  locations: NarrativePlace[];
  objects: NarrativeObject[];
  timeline: TimelineEntry[];
  causality: { rootCauseFactId: string; surfaceFactId: string; explanation: string };
  audioRequirements: string[];
}

export interface PuzzlePackage {
  schemaVersion: typeof SCHEMA_VERSION;
  id: string;
  version: number;
  title: string;
  surface: string;
  solution: string;
  metadata: PuzzleMetadata;
  rights: PuzzleRights;
  narrative?: PuzzleNarrative;
  factGraph: FactGraph;
  eyes: KeyEye[];
  hints: HintStep[];
  questionPolicies: QuestionPolicy[];
  testCases: PuzzleTestCase[];
  status: PuzzleStatus;
  createdAt: string;
  updatedAt: string;
}

export interface PublicPuzzle {
  id: string;
  version: number;
  title: string;
  surface: string;
  metadata: PuzzleMetadata;
  status: "PUBLISHED";
  suggestedQuestions: string[];
  authorLabel: string;
  themePackId: string;
  tags: { difficulty: Difficulty; taste: Taste; genre: Genre; ageRating: AgeRating; estimatedMinutes: number };
  publishedAt: string;
  source?: { author: string; label: "原创" | "授权" | "改编" };
  isTutorial: boolean;
}

export interface ValidationIssue {
  path: string;
  code: string;
  message: string;
}

export interface ValidationResult<T> {
  ok: boolean;
  value?: T;
  issues: ValidationIssue[];
}
