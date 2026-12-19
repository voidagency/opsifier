import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { panelProfile } from "@opsifier/contract";
import { expect, it } from "vitest";
import { track } from "../../../apps/server/src/features/dependency-watch/service";
import { refreshManifest, saveProfile } from "../../../apps/server/src/features/project-profile/routes";
import { tick } from "../../../apps/server/src/features/scenarios/engine";
import { feature } from "../../../apps/server/src/features/scenarios/routes";
import { TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { cliFor, errorOf, jsonOf } from "./testing";

it("starts, approves and controls executions with a login while retaining key access to reports", async () => {
  const panel = await startLivePanel();
  const folder = await mkdtemp(join(tmpdir(), "opsifier-execution-"));
  try {
    const d = panel.context.deps;
    await feature.shutdown?.(d);
    const key = (await panel.createKey({ level: "write" })).token;
    const cli = cliFor({ url: panel.url, key }, folder, (code) =>
      panel.session("POST", "/api/v1/auth/cli/requests/" + code + "/approve", {
        currentPassword: TEST_PASSWORD,
      }),
    );
    const roots = [{ directory: ".", manager: "composer" as const }];
    const branch = track(d, "shop", {
      provider: "github",
      repository: "example/shop",
      branch: "main",
      role: "staging",
      roots,
      expiresAt: new Date(d.now() + 86400000).toISOString(),
    });
    saveProfile(
      d,
      "shop",
      panelProfile.parse({
        autonomy: "approval",
        decidedOn: "2025-01-01",
        decisionSource: "Change 123",
        approvers: { role: "admin", userIds: [] },
        windows: [],
        blackouts: [],
        targets: [{ role: "staging", origin: "https://example.org", hosting: "other", accessRef: "staging" }],
        branches: [branch.id],
        trackerProjects: ["shop"],
        supervisor: "Operations",
        host: "Provider",
        cdn: null,
        hazards: [],
      }),
    );
    await refreshManifest(d, "shop", branch.id, undefined, async (url) =>
      Response.json(
        String(url).includes("branches/")
          ? { commit: { sha: "a".repeat(40) } }
          : {
              version: 1,
              roots,
              tests: ["composer test"],
              checks: { pages: [{ path: "/" }] },
              build: { kind: "docker", dockerfile: "Dockerfile", tag: "release" },
              minimum: [],
            },
      ),
    );
    const file = join(folder, "request.json");
    await writeFile(
      file,
      JSON.stringify({
        key: "shop-test",
        service: "box",
        kind: "security-fix-composer",
        branchId: branch.id,
        advisory: "DEMO-2026-0101",
        update: {
          folder: ".",
          manager: "composer",
          packages: [{ name: "example/image-tools", to: "exact", version: "1.4.3" }],
        },
      }),
    );
    const run = (...args: string[]) => cli.run([...args, "--json"]);
    const start = () => run("executions", "start", "shop", file);
    const approve = (ref: string) => run("approve", ref, "--comment", "Reviewed the package changes");
    expect(jsonOf(await run("executions", "list", "shop"))).toEqual({ items: [] });
    expect(errorOf(await start()).code).toBe("session_required");
    expect(errorOf(await approve("shop/missing")).code).toBe("session_required");
    expect(errorOf(await run("executions", "abandon", "shop/missing")).code).toBe("session_required");
    expect((await cli.signIn()).code).toBe(0);
    const created = await start();
    expect(created.code).toBe(0);
    const { id } = jsonOf<{ id: string }>(created);
    const ref = "shop/" + id;
    expect(jsonOf(await start())).toMatchObject({ id });
    for (let i = 0; i < 3; i++) await tick(d, async () => ({ state: "done" }));
    expect(jsonOf(await run("executions", "show", ref))).toMatchObject({ state: "waiting" });
    expect(jsonOf(await approve(ref))).toMatchObject({ id, state: "queued" });
    expect(errorOf(await run("executions", "resume", ref)).code).toBe("not_paused");
    expect(jsonOf(await run("executions", "abandon", ref))).toMatchObject({ id, state: "cleaning" });
    expect((await run("executions", "export", ref)).code).toBe(0);
  } finally {
    await panel.close();
    await rm(folder, { recursive: true, force: true });
  }
});
