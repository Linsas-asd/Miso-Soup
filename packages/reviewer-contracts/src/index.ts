/**
 * Contracts for the independent reviewer boundary.
 *
 * Reviewers are neither players nor administrators: they authenticate against a
 * dedicated audience, see only the versions assigned to them, and can never
 * configure models, authorize themselves, publish, deprecate or roll back.
 */

export const REVIEWER_API_PREFIX = "/api/review";
export const REVIEWER_AUDIENCE = "reviewer-api" as const;
export const REVIEWER_SESSION_TTL_SECONDS = 4 * 60 * 60;
export const DEFAULT_REVIEWER_WEB_ORIGIN = "http://127.0.0.1:4400";
/** Player-facing application endpoints live on the player service. */
export const PLAYER_REVIEWER_PREFIX = "/api/reviewer";
export const REVIEWER_INVITATION_TTL_HOURS = 72;

export interface ReviewerIdentity {
  id: string;
  email: string;
  displayName: string;
}

export interface ReviewerSession {
  tokenHash: string;
  reviewer: ReviewerIdentity;
  audience: typeof REVIEWER_AUDIENCE;
  epoch: number;
  expiresAt: string;
  createdAt: string;
}

/** APPLIED lives on the player-application side; the account starts at INVITED. */
export type ReviewerStatus = "INVITED" | "AUTHORIZED" | "PAUSED" | "REVOKED";

export interface ReviewerSummary {
  id: string;
  email: string;
  displayName: string;
  status: ReviewerStatus;
  playerId?: string;
  applicationId?: string;
  activated: boolean;
  invitedAt: string;
  invitedBy: string;
  authorizedAt?: string;
  pausedAt?: string;
  revokedAt?: string;
  invitationExpiresAt?: string;
  sessionEpoch: number;
  note: string;
  version: 1;
}

export type ReviewerApplicationStatus = "APPLIED" | "INVITED" | "REJECTED";

/** Stored by the player service (player authors it); administrators read it. */
export interface ReviewerApplication {
  id: string;
  playerId: string;
  email: string;
  displayName: string;
  statement: string;
  availability: string;
  status: ReviewerApplicationStatus;
  createdAt: string;
  updatedAt: string;
  reviewerId?: string;
}

/** Written by the admin service, read by the player service for status display. */
export interface ReviewerApplicationDecision {
  applicationId: string;
  reviewerId: string;
  status: "INVITED" | "REJECTED";
  at: string;
  note: string;
}

export interface ReviewerDecisionReceiptsDocument {
  schemaVersion: 1;
  decisions: ReviewerApplicationDecision[];
}

export type AssignmentStatus = "ASSIGNED" | "PASS" | "REVISE" | "REJECT" | "WITHDRAWN";

export interface ReviewTransfer {
  fromReviewerId: string;
  toReviewerId: string;
  at: string;
  by: string;
}

/**
 * An assignment pins one immutable puzzle version *and* its content hash, so an
 * edited draft can never be reviewed under an older assignment.
 */
export interface ReviewAssignment {
  id: string;
  reviewerId: string;
  puzzleId: string;
  puzzleVersion: number;
  contentHash: string;
  status: AssignmentStatus;
  assignedBy: string;
  assignedAt: string;
  dueAt?: string;
  startedAt?: string;
  decidedAt?: string;
  opinion?: string;
  scores?: Record<string, number>;
  compliancePassed?: boolean;
  authorReviewerId?: string;
  authorLabel?: string;
  transfers: ReviewTransfer[];
  note: string;
  version: 1;
}

export interface ReviewerAssignmentView {
  assignment: ReviewAssignment;
  /** True when the puzzle has moved past the assigned version; conclusions are historical only. */
  stale: boolean;
  staleReason?: "VERSION_CHANGED" | "CONTENT_CHANGED" | "PUZZLE_MISSING";
  puzzle?: {
    id: string;
    version: number;
    title: string;
    surface: string;
    solution: string;
    metadata: Record<string, unknown>;
    rights?: Record<string, unknown>;
    eyes: unknown[];
    hints: unknown[];
    questionPolicies: unknown[];
    testCases: unknown[];
    factGraph: unknown;
    narrative?: unknown;
    status: string;
  };
  puzzleStatus?: string;
}

export type ReviewerDecision = "PASS" | "REVISE" | "REJECT";

export interface ReviewSubmission {
  decision: ReviewerDecision;
  scores: Record<string, number>;
  compliancePassed: boolean;
  opinion: string;
  reason: string;
}

export type AssistCheckId = "topic" | "similarity" | "consistency" | "eyeCoverage" | "testCoverage";
export const ASSIST_CHECKS: readonly AssistCheckId[] = ["topic", "similarity", "consistency", "eyeCoverage", "testCoverage"];

export interface AssistSuggestion {
  id: string;
  kind: AssistCheckId;
  severity: "info" | "warn" | "blocker";
  field: string;
  message: string;
  /** Why the reviewer should trust this: rule id plus the concrete evidence used. */
  basis: { rule: string; evidence: string };
}

export interface AssistRun {
  id: string;
  puzzleId: string;
  version: number;
  contentHash: string;
  configVersion: number;
  provider: string;
  model: string;
  mode: "local" | "remote";
  at: string;
  createdBy: string;
  /** Fields actually included in the outbound payload. */
  fields: string[];
  redactedFields: string[];
  payloadHash: string;
  suggestions: AssistSuggestion[];
  degraded?: { code: string; message: string };
}

export interface ReviewerErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
  traceId: string;
}
