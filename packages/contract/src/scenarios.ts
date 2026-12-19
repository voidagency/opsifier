import { z } from "zod";
import { projectName, resourceName } from "./common";
import { isPackageName, updateBoxDependenciesRequest } from "./service-tabs/box-dependencies";

const key = z.string().regex(/^[\w.-]{1,96}$/);
export const scenarioKind = z.enum([
  "security-fix-composer",
  "security-fix-node",
  "post-deploy-checks",
  "custom",
]);
const recipe = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/),
  steps: z
    .array(z.enum(["survey", "approval", "wait", "checks"]))
    .min(1)
    .max(4),
  target: z.enum(["production", "staging"]).optional(),
});
export const stepKind = z.enum([
  "survey",
  "dependencies",
  "approval",
  "update",
  "script",
  "copy",
  "start",
  "checks",
  "publish",
  "wait",
  "notify",
  "cleanup",
]);
export type StepKind = z.infer<typeof stepKind>;
export const startScenario = z
  .strictObject({
    key,
    kind: scenarioKind,
    recipe: recipe.optional(),
    service: resourceName,
    branchId: key,
    evidenceIds: z
      .array(z.string().regex(/^[a-f0-9]{64}$/))
      .min(1)
      .max(5)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
    advisory: key.optional(),
    update: updateBoxDependenciesRequest.optional(),
    script: resourceName.optional(),
    copyService: resourceName.optional(),
    publish: z.boolean().default(false),
    waitSeconds: z.number().int().min(0).max(3600).default(0),
    approvalHours: z.number().int().min(1).max(168).default(24),
  })
  .superRefine((v, ctx) => {
    const issue = () => ctx.addIssue({ code: "custom", message: "Invalid or unsafe scenario parameters." });
    if (v.kind === "custom") {
      const steps = v.recipe?.steps;
      if (
        !steps ||
        v.update ||
        v.script ||
        v.copyService ||
        v.publish ||
        v.advisory ||
        new Set(steps).size !== steps.length ||
        !["survey", "checks"].includes(steps.at(-1) ?? "") ||
        steps.includes("checks") !== !!v.recipe?.target ||
        steps.includes("wait") !== v.waitSeconds > 0
      )
        issue();
      return;
    }
    if (v.recipe) issue();
    if (v.kind === "post-deploy-checks") {
      if (v.update || v.script || v.copyService || v.publish || v.advisory) issue();
      return;
    }
    const u = v.update;
    if (
      !u ||
      !v.advisory ||
      u.allowBrokenPatches ||
      u.packages.some((p) => p.to !== "exact" || !isPackageName(u.manager, p.name)) ||
      (v.kind === "security-fix-composer") !== (u.manager === "composer")
    )
      issue();
  });
export type ScenarioInput = z.output<typeof startScenario>;
export const scenarioDecision = z.strictObject({
  approve: z.boolean(),
  comment: z
    .string()
    .trim()
    .min(1)
    .max(400)
    .regex(/^[^\r\n]+$/)
    .refine((v) => !/(secret|token|password|authorization|bearer|api.key|:\/\/|[A-Za-z0-9_+-]{32})/i.test(v)),
});
export const scenarioStep = z.object({
  type: stepKind,
  key: z.string(),
  status: z.enum(["pending", "running", "waiting", "succeeded", "failed", "skipped"]),
  attempts: z.number().int(),
  startedAt: z.string().nullable(),
  deadline: z.string().nullable(),
  finishedAt: z.string().nullable(),
  actionId: z.string().nullable(),
  evidence: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
});
export type ScenarioStep = z.infer<typeof scenarioStep>;
export const scenarioRun = z.object({
  id: z.string(),
  project: projectName,
  input: startScenario,
  state: z.enum(["queued", "running", "waiting", "cleaning", "succeeded", "failed", "abandoned", "review"]),
  reason: z.string().nullable(),
  startedAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().nullable(),
  policyHash: z.string(),
  commit: z.string(),
  copy: z.string(),
  steps: z.array(scenarioStep),
});
export type ScenarioRun = z.infer<typeof scenarioRun>;
export const scenarioList = z.object({ items: z.array(scenarioRun) });
export const scenarioArchive = z.object({
  name: z.string(),
  sha256: z.string(),
  gzipBase64: z.string(),
  jsonl: z.string(),
});
export type ScenarioArchive = z.infer<typeof scenarioArchive>;
