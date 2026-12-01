import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ReviewAssignment } from "../../../packages/reviewer-contracts/src/index.ts";

export const ASSIGNMENT_SCHEMA_VERSION = 1 as const;

export interface AssignmentsDocument {
  schemaVersion: typeof ASSIGNMENT_SCHEMA_VERSION;
  assignments: ReviewAssignment[];
}

export interface AssignmentStore {
  list(): Promise<ReviewAssignment[]>;
  findById(id: string): Promise<ReviewAssignment | undefined>;
  listForReviewer(reviewerId: string): Promise<ReviewAssignment[]>;
  listForPuzzle(puzzleId: string): Promise<ReviewAssignment[]>;
  save(assignment: ReviewAssignment): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDocument(value: unknown): AssignmentsDocument {
  if (!isRecord(value) || value.schemaVersion !== ASSIGNMENT_SCHEMA_VERSION || !Array.isArray(value.assignments)) {
    throw new Error("review-assignments.json must contain {schemaVersion:1,assignments:[...]}");
  }
  const assignments = value.assignments.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`Assignment ${index} must be an object`);
    for (const field of ["id", "reviewerId", "puzzleId", "contentHash", "assignedBy", "assignedAt", "note"] as const) {
      if (typeof entry[field] !== "string" || !(entry[field] as string)) throw new Error(`Assignment ${index}.${field} is required`);
    }
    if (!Number.isInteger(entry.puzzleVersion) || (entry.puzzleVersion as number) < 1) throw new Error(`Assignment ${index}.puzzleVersion is invalid`);
    if (!Array.isArray(entry.transfers)) throw new Error(`Assignment ${index}.transfers is required`);
    return entry as unknown as ReviewAssignment;
  });
  const keys = new Set<string>();
  for (const assignment of assignments) {
    const key = `${assignment.id}@${assignment.puzzleVersion}`;
    if (keys.has(key)) throw new Error(`Duplicate assignment: ${key}`);
    keys.add(key);
  }
  return { schemaVersion: ASSIGNMENT_SCHEMA_VERSION, assignments };
}

export class MemoryAssignmentStore implements AssignmentStore {
  private assignments: ReviewAssignment[] = [];
  constructor(seed: ReviewAssignment[] = []) { this.assignments = structuredClone(seed); }
  async list() { return structuredClone(this.assignments); }
  async findById(id: string) { return structuredClone(this.assignments.find((entry) => entry.id === id)); }
  async listForReviewer(reviewerId: string) { return structuredClone(this.assignments.filter((entry) => entry.reviewerId === reviewerId)); }
  async listForPuzzle(puzzleId: string) { return structuredClone(this.assignments.filter((entry) => entry.puzzleId === puzzleId)); }
  async save(assignment: ReviewAssignment) {
    this.assignments = [...this.assignments.filter((entry) => entry.id !== assignment.id), structuredClone(assignment)];
  }
}

export class FileAssignmentStore implements AssignmentStore {
  private readonly filePath: string;
  private assignments?: ReviewAssignment[];
  private queue: Promise<void> = Promise.resolve();

  constructor(filePath: string) { this.filePath = filePath; }

  private async load(): Promise<ReviewAssignment[]> {
    if (this.assignments) return this.assignments;
    try {
      this.assignments = parseDocument(JSON.parse(await readFile(this.filePath, "utf8"))).assignments;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") this.assignments = [];
      else throw error;
    }
    return this.assignments;
  }

  private async persist(): Promise<void> {
    const assignments = await this.load();
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ schemaVersion: ASSIGNMENT_SCHEMA_VERSION, assignments }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, this.filePath);
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async list() { return structuredClone(await this.load()); }
  async findById(id: string) { return structuredClone((await this.load()).find((entry) => entry.id === id)); }
  async listForReviewer(reviewerId: string) { return structuredClone((await this.load()).filter((entry) => entry.reviewerId === reviewerId)); }
  async listForPuzzle(puzzleId: string) { return structuredClone((await this.load()).filter((entry) => entry.puzzleId === puzzleId)); }
  save(assignment: ReviewAssignment): Promise<void> {
    return this.exclusive(async () => {
      const assignments = await this.load();
      const index = assignments.findIndex((entry) => entry.id === assignment.id);
      if (index >= 0) assignments[index] = structuredClone(assignment);
      else assignments.push(structuredClone(assignment));
      await this.persist();
    });
  }
}
