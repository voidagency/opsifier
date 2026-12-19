import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { track } from "../../../apps/server/src/features/dependency-watch/service";
import { TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { cliFor, jsonOf } from "./testing";

it("takes the publication token separately after checking the administrator session", async () => {
  const panel = await startLivePanel();
  const folder = await mkdtemp(join(tmpdir(), "opsifier-grant-"));
  try {
    const { token: key } = await panel.createKey({ name: "test", level: "write" });
    const cli = cliFor({ url: panel.url, key }, folder, (code) =>
      panel.session("POST", `/api/v1/auth/cli/requests/${code}/approve`, { currentPassword: TEST_PASSWORD }),
    );
    const expiresAt = new Date(panel.context.deps.now() + 3600000).toISOString();
    const branch = track(panel.context.deps, "shop", {
      provider: "github",
      repository: "example/shop",
      branch: "main",
      role: "staging",
      roots: [{ directory: ".", manager: "composer" }],
      expiresAt,
    });
    const file = join(folder, "permission.json");
    const metadata = { sourceId: branch.id, account: "maintenance", kind: "github-installation", expiresAt };
    await writeFile(file, JSON.stringify(metadata));
    const readSecret = vi.fn(async () => "synthetic-input");
    const args = ["publication", "grant", "shop", file, "--json"];
    expect((await cli.run(args, { readSecret })).code).toBe(3);
    expect(readSecret).not.toHaveBeenCalled();
    expect((await cli.signIn()).code).toBe(0);
    const result = await cli.run(args, { readSecret });
    expect(result.code).toBe(0);
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(result.stdout + result.stderr).not.toContain("synthetic-input");
    expect(jsonOf(result)).toMatchObject({ grants: [metadata] });
    const current = await cli.run(["publication", "get", "shop"]);
    expect(current.stdout + current.stderr).not.toContain("synthetic-input");
    expect(jsonOf(current)).toEqual(jsonOf(result));
    await writeFile(file, JSON.stringify({ ...metadata, credential: "fixture-only" }));
    const refused = await cli.run(args, { readSecret });
    expect(refused.code).toBe(2);
    expect(refused.stdout + refused.stderr).not.toContain("fixture-only");
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(jsonOf(await cli.run(["publication", "revoke", "shop", branch.id]))).toMatchObject({ grants: [] });
  } finally {
    await panel.close();
    await rm(folder, { recursive: true, force: true });
  }
}, 15000);
