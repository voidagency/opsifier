import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MaintenanceReport } from "@opsifier/contract";
import { expect, it } from "vitest";
import { TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { cliFor, jsonOf } from "./testing";

it("requires a session and preserves a non-passing readiness result in JSON", async () => {
  const panel = await startLivePanel();
  const folder = await mkdtemp(join(tmpdir(), "opsifier-readiness-"));
  try {
    const { token: key } = await panel.createKey({ name: "test", level: "write" });
    const cli = cliFor({ url: panel.url, key }, folder, (code) =>
      panel.session("POST", `/api/v1/auth/cli/requests/${code}/approve`, { currentPassword: TEST_PASSWORD }),
    );
    const args = ["readiness", "preview", "shop", "--json"];
    expect((await cli.run(args)).code).toBe(3);
    expect((await cli.signIn()).code).toBe(0);
    const preview = jsonOf<MaintenanceReport>(await cli.run(args)).preview;
    expect(preview.blockers).toEqual(["metadata_unavailable"]);
    const dir = join(panel.context.dataDir, "maintenance");
    await mkdir(dir, { recursive: true });
    const binding = {
      source: "primary",
      target: "app",
      revision: "r1",
      environment: "production",
      family: "mysql",
    };
    await writeFile(
      join(dir, "shop.rules.json"),
      JSON.stringify({
        projectCreatedAt: preview.projectCreatedAt,
        rules: [
          { ...binding, kind: "engine", id: "db", ruleVersion: "v1", minimum: "8.0.0", maxAgeSeconds: 600 },
        ],
      }),
    );
    const evaluate = () => cli.run(["readiness", "evaluate", "shop", "db", "--json"]);
    const missing = await evaluate();
    expect(missing.code).toBe(1);
    expect(jsonOf<MaintenanceReport>(missing).decisions[0]?.verdict).toBe("unknown");
    await writeFile(
      join(dir, "shop.db.json"),
      JSON.stringify({
        ...binding,
        version: "8.0.35",
        observedAt: new Date(panel.context.deps.now()).toISOString(),
      }),
    );
    const ok = await evaluate();
    expect(ok.code).toBe(0);
    const id = jsonOf<MaintenanceReport>(ok).decisions[0]?.id ?? "";
    expect((await cli.run(["readiness", "invalidate", "shop", id])).code).toBe(0);
    expect((await evaluate()).code).toBe(1);
    expect((await cli.run(["readiness", "start", "shop", "no-order", preview.id])).code).not.toBe(0);
  } finally {
    await panel.close();
    await rm(folder, { recursive: true, force: true });
  }
}, 15000);
