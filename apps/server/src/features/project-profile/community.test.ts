import { readFileSync } from "node:fs";
import { join } from "node:path";
import { panelProfile, startScenario, trackBranchRequest } from "@opsifier/contract";
import { parseProfileFile } from "@opsifier/contract/profile-files";
import { expect, it } from "vitest";
import { call, createTestContext, setupAdmin, TEST_ORIGIN } from "../../testing/harness";
import { advisoryCatalog } from "../dependency-watch/catalogs";
import { track } from "../dependency-watch/service";
import { createRun } from "../scenarios/engine";
import { feature as scenarios } from "../scenarios/routes";
import { documentOf, refreshManifest, saveProfile } from "./routes";

it("configures an independent organization from the community guide", async () => {
  const guide = readFileSync(join(import.meta.dirname, "../../../../../docs/COMMUNITY.md"), "utf8");
  const blocks = [...guide.matchAll(/^```(json|yaml)\n([\s\S]*?)^```/gm)].map((m) => m[2] ?? "");
  expect(blocks).toHaveLength(5);
  const [yaml = "", repo = "", profile = "", request = "", feed = ""] = blocks;
  const c = await createTestContext();
  try {
    await scenarios.shutdown?.(c.deps);
    const cookie = await setupAdmin(c.app);
    expect(
      (
        await call(c.app, "/api/v1/projects", {
          cookie,
          origin: TEST_ORIGIN,
          method: "POST",
          body: { name: "shop" },
        })
      ).status,
    ).toBe(201);
    const spec = trackBranchRequest.parse(JSON.parse(repo));
    const branch = track(c.deps, "shop", {
      ...spec,
      expiresAt: new Date(c.deps.now() + 86400000).toISOString(),
    });
    const sha = "a".repeat(40);
    await refreshManifest(c.deps, "shop", branch.id, undefined, async (url) => {
      const base = "https://gitlab.com/api/v4/projects/examplelabs%2Fshop/repository/";
      if (String(url) === base + "branches/main") return Response.json({ commit: { id: sha } });
      expect(String(url)).toBe(base + "files/.opsifier.yml/raw?ref=" + sha);
      return new Response(yaml);
    });
    const linked = (text: string) => parseProfileFile(text.replaceAll("BRANCH_ID", branch.id));
    const policy = panelProfile.parse(linked(profile));
    saveProfile(c.deps, "shop", { ...policy, decidedOn: new Date(c.deps.now()).toISOString().slice(0, 10) });
    expect(documentOf(c.deps, "shop").missing).toEqual([]);
    const input = startScenario.parse(linked(request));
    const run = createRun(c.deps, "shop", input, "operator@example.org");
    expect(run.commit).toBe(sha);
    expect(run.steps.map((s) => s.type)).toEqual(["survey", "approval", "checks", "notify", "cleanup"]);
    expect(advisoryCatalog.parse(JSON.parse(feed)).advisories[0]?.ecosystem).toBe("npm");
  } finally {
    await c.close();
  }
});
