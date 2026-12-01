import type { PuzzleStatus } from "../../../packages/domain/src/types.ts";
import { ApiError } from "./api.ts";

export const statusNames: Record<PuzzleStatus, string> = {
  IDEA: "题材简投", DRAFT: "草稿", AUTO_CHECKING: "自动检查", REVISION_REQUIRED: "待修订", HUMAN_REVIEW: "人工审核",
  PLAYTEST: "真实规则试玩", APPROVED: "已批准", PUBLISHED: "已发布", DEPRECATED: "已下架", ROLLED_BACK: "已回滚",
};

export function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN", { hour12: false }) : value;
}

export function describeError(error: unknown): string {
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : "操作失败，请稍后重试";
  const issues = error.details?.issues;
  const details = Array.isArray(issues) ? issues.slice(0, 4).map((issue) => {
    if (typeof issue !== "object" || issue === null) return "";
    const value = issue as { path?: unknown; message?: unknown };
    return `${String(value.path ?? "")}: ${String(value.message ?? "")}`;
  }).filter(Boolean).join("；") : "";
  return `${error.message}${details ? `（${details}）` : ""}${error.traceId ? ` · trace ${error.traceId}` : ""}`;
}
