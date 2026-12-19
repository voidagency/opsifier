import type { ScenarioInput, StepKind } from "@opsifier/contract";

/** Stored with each execution. A later release cannot reorder a running plan. */
const fix: StepKind[] = [
  "survey",
  "dependencies",
  "approval",
  "update",
  "script",
  "copy",
  "start",
  "wait",
  "checks",
  "publish",
  "notify",
  "cleanup",
];
const recipes: Record<ScenarioInput["kind"], StepKind[]> = {
  "security-fix-composer": fix,
  "security-fix-node": fix,
  "post-deploy-checks": ["wait", "checks", "notify", "cleanup"],
};
export function plan(input: ScenarioInput) {
  return recipes[input.kind].filter((type) => {
    switch (type) {
      case "script":
        return !!input.script;
      case "publish":
        return input.publish;
      case "copy":
      case "start":
        return !!input.copyService;
      case "wait":
        return input.waitSeconds > 0;
      default:
        return true;
    }
  });
}
