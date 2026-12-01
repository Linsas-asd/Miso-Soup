import { LocalPolicyHost } from "../../../packages/domain/src/host-strategy.ts";
import type { FinalAnswerInput, FinalAnswerScore, HostAnswer, HostQuestionInput, HostStrategy } from "../../../packages/domain/src/game.ts";
import type { PuzzlePackage } from "../../../packages/domain/src/types.ts";

export class CatalogHostStrategy implements HostStrategy {
  readonly id = "catalog-local-policy-v1";
  private readonly hosts: ReadonlyMap<string, LocalPolicyHost>;

  constructor(puzzles: readonly PuzzlePackage[]) {
    this.hosts = new Map(puzzles.map((puzzle) => [`${puzzle.id}:${puzzle.version}`, new LocalPolicyHost(puzzle)]));
  }

  async answerQuestion(input: HostQuestionInput): Promise<HostAnswer> {
    const host = this.hosts.get(`${input.puzzle.id}:${input.puzzle.version}`);
    if (!host) throw new Error(`No host strategy for puzzle ${input.puzzle.id}`);
    return host.answerQuestion(input);
  }

  async scoreFinalAnswer(input: FinalAnswerInput): Promise<FinalAnswerScore> {
    const host = this.hosts.get(`${input.puzzle.id}:${input.puzzle.version}`);
    if (!host) throw new Error(`No host strategy for puzzle ${input.puzzle.id}`);
    return host.scoreFinalAnswer(input);
  }
}
