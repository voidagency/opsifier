import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as tracking from "../../../apps/server/src/features/dependency-watch/service";
import { TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { cliFor, errorOf, jsonOf } from "./testing";

it("uses the administrator's login for profile writes and remote manifest validation only", async () => {
  const panel = await startLivePanel();
  const folder = await mkdtemp(join(tmpdir(), "opsifier-profile-"));
  try {
    const key = (await panel.createKey({ level: "write" })).token;
    const cli = cliFor({ url: panel.url, key }, folder, (code) =>
      panel.session("POST", "/api/v1/auth/cli/requests/" + code + "/approve", {
        currentPassword: TEST_PASSWORD,
      }),
    );
    const roots = [{ directory: ".", manager: "npm" as const }];
    const { id } = tracking.track(panel.context.deps, "shop", {
      provider: "github",
      repository: "example/shop",
      branch: "main",
      role: "staging",
      roots,
      expiresAt: new Date(panel.context.deps.now() + 86400000).toISOString(),
    });
    const file = join(folder, "profile.json");
    await writeFile(
      file,
      JSON.stringify({
        autonomy: "paused",
        decidedOn: "2025-01-01",
        decisionSource: "Change 123",
        approvers: { role: "admin", userIds: [] },
        windows: [],
        blackouts: [],
        targets: [{ role: "staging", origin: "https://example.org", hosting: "other", accessRef: "staging" }],
        branches: [id],
        trackerProjects: ["shop"],
        supervisor: "Operations",
        host: "Host",
        cdn: null,
        hazards: [],
      }),
    );
    const manifest = join(folder, ".opsifier.yml");
    const raw = JSON.stringify({
      version: 1,
      roots,
      tests: ["npm test"],
      checks: { pages: [{ path: "/" }] },
      build: { kind: "docker", dockerfile: "Dockerfile", tag: "release-{sha}" },
      minimum: [],
    });
    await writeFile(manifest, raw);
    const get = () => cli.run(["project", "profile", "get", "shop", "--json"]);
    const set = () => cli.run(["project", "profile", "set", "shop", file, "--json"]);
    const validate = () => cli.run(["manifest", "validate", "shop", id, "--json"]);
    const commit = "a".repeat(40);
    const read = vi.spyOn(tracking, "branchManifest").mockResolvedValue({ raw, commit });
    expect((await cli.run(["manifest", "validate", manifest, "--json"], { env: {} })).code).toBe(0);
    expect(jsonOf(await get())).toMatchObject({ profile: null });
    expect(errorOf(await set()).code).toBe("session_required");
    expect(errorOf(await validate()).code).toBe("session_required");
    expect(read).not.toHaveBeenCalled();
    expect((await cli.signIn()).code).toBe(0);
    expect((await set()).code).toBe(0);
    expect((await validate()).code).toBe(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(jsonOf(await get())).toMatchObject({ profile: { branches: [id] }, manifests: [{ id, commit }] });
  } finally {
    vi.restoreAllMocks();
    await panel.close();
    await rm(folder, { recursive: true, force: true });
  }
});
