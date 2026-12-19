import { expect, it } from "vitest";
import { startScenario } from "./scenarios";

const recipe = { name: "preview", steps: ["approval", "survey"] };
const input = { key: "run-1", kind: "custom", service: "web", branchId: "source", recipe };
it("keeps the approval and write rules of built-in scenarios separate from custom recipes", () => {
  expect(startScenario.safeParse(input).success).toBe(true);
  for (const override of [
    { kind: "post-deploy-checks" },
    { kind: "security-fix-node" },
    { recipe: undefined },
    { publish: true },
    { script: "deploy" },
    { copyService: "other" },
    { waitSeconds: 1 },
    { recipe: { ...recipe, target: "production" } },
    { recipe: { ...recipe, command: "deploy" } },
    ...[
      [],
      ["approval"],
      ["checks"],
      ["wait", "survey"],
      ["survey", "survey"],
      ["survey", "approval"],
      ...["script", "copy", "publish", "notify", "cleanup", "update", "dependencies", "start"].map((k) => [
        k,
        "survey",
      ]),
    ].map((steps) => ({ recipe: { ...recipe, steps } })),
  ])
    expect(startScenario.safeParse({ ...input, ...override }).success).toBe(false);
});
