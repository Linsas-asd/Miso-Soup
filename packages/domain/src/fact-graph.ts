import { DomainError } from "./errors.ts";
import type { FactGraph, FactNode, QuestionPolicy } from "./types.ts";

export class FactGraphIndex {
  private readonly nodes: ReadonlyMap<string, FactNode>;
  private readonly adjacency: ReadonlyMap<string, readonly string[]>;
  private readonly graph: FactGraph;

  constructor(graph: FactGraph) {
    this.graph = graph;
    this.nodes = new Map(graph.nodes.map((node) => [node.id, node]));
    const adjacency = new Map<string, string[]>();
    for (const edge of graph.edges) {
      const targets = adjacency.get(edge.from) ?? [];
      targets.push(edge.to);
      adjacency.set(edge.from, targets);
    }
    this.adjacency = adjacency;
  }

  get(id: string): FactNode {
    const node = this.nodes.get(id);
    if (!node) throw new DomainError("UNKNOWN_FACT", `Unknown fact: ${id}`, { factId: id });
    return node;
  }

  has(id: string): boolean {
    return this.nodes.has(id);
  }

  relatedIds(id: string, maxDepth = 2): string[] {
    const visited = new Set<string>([id]);
    const result: string[] = [];
    let frontier = [id];
    for (let depth = 0; depth < maxDepth; depth += 1) {
      const next: string[] = [];
      for (const current of frontier) {
        for (const target of this.adjacency.get(current) ?? []) {
          if (!visited.has(target)) {
            visited.add(target);
            result.push(target);
            next.push(target);
          }
        }
      }
      frontier = next;
    }
    return result;
  }

  path(from: string, to: string): string[] | undefined {
    if (!this.has(from) || !this.has(to)) return undefined;
    if (from === to) return [from];
    const queue: string[][] = [[from]];
    const visited = new Set([from]);
    while (queue.length > 0) {
      const path = queue.shift();
      if (!path) break;
      const current = path[path.length - 1];
      if (!current) break;
      for (const target of this.adjacency.get(current) ?? []) {
        if (visited.has(target)) continue;
        const next = [...path, target];
        if (target === to) return next;
        visited.add(target);
        queue.push(next);
      }
    }
    return undefined;
  }

  verifyPolicy(policy: QuestionPolicy): { ok: true; evidence: FactNode[] } | { ok: false; missing: string[] } {
    const missing = policy.evidenceFactIds.filter((id) => !this.has(id));
    return missing.length > 0 ? { ok: false, missing } : { ok: true, evidence: policy.evidenceFactIds.map((id) => this.get(id)) };
  }
}
