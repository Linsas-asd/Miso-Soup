import { samplePuzzle } from "../packages/domain/src/sample-puzzle.ts";
for (const eye of samplePuzzle.eyes) console.log(eye.id, "required=" + eye.required, "w=" + eye.weight, "facts=" + eye.factIds.join("+"), "anchors=" + JSON.stringify(eye.answerAnchors));
console.log("solution", samplePuzzle.solution.slice(0, 200));
