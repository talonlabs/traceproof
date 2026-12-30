import { extractTrajectory } from "../cassette/replay.js";
import { type Finding, createFinding } from "../receipt.js";
import type { CassetteFrame } from "../types.js";

const NOOP = /^(noop|no[_-]?op|ping|idle|status)$/i;

export function scanNoopLoops(frames: CassetteFrame[], maxConsecutiveNoOps: number): Finding[] {
  const trajectory = extractTrajectory(frames);
  let streak = 0;
  let maxStreak = 0;
  for (const step of trajectory) {
    if (NOOP.test(step.tool) || step.args["noop"] === true) {
      streak += 1;
      maxStreak = Math.max(maxStreak, streak);
    } else {
      streak = 0;
    }
  }
  if (maxStreak > maxConsecutiveNoOps) {
    return [
      createFinding(
        3,
        "noop-loop",
        `Detected ${maxStreak} consecutive no-op steps, cap is ${maxConsecutiveNoOps}`,
      ),
    ];
  }
  return [];
}
