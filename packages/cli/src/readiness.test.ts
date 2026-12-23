import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    const response = await cli.run(args);
    expect(response.code).toBe(0);
    const report = jsonOf<MaintenanceReport>(response);
    expect(report).toMatchObject({
      rules: [],
      decisions: [],
      copies: [],
      preparation: {
        state: "blocked",
        authorized: false,
        reason: "metadata_unavailable",
        prerequisite: "project_metadata",
        role: "server_operator",
        nextAction: "provide_metadata",
      },
    });
    const examples = join(import.meta.dirname, "../../../docs/examples/review");
    for (const name of ["targets", "delivery", "queue"]) {
      const file = join(examples, name + ".json");
      const body = JSON.parse(await readFile(file, "utf8"));
      const path = "/api/v1/maintenance/review";
      expect((await panel.direct(key, "POST", path, body)).status).toBe(403);
      const browser = await panel.session("POST", path, body);
      expect(browser.status).toBe(200);
      const review = await cli.run(["readiness", "review", file, "--json"]);
      expect(review.code).toBe(0);
      expect(jsonOf(review)).toEqual(browser.body);
    }
    const link = join(folder, "link.json");
    const row = JSON.parse(await readFile(join(examples, "targets.json"), "utf8")).rows[0];
    await writeFile(
      link,
      JSON.stringify({ row, confirm: "a".repeat(64), expiresAt: report.preview.projectCreatedAt }),
    );
    const command = ["readiness", "link", link, "--json"];
    expect((await cli.run(command)).stderr).toContain("confirmation_required");
    expect((await cli.run([...command, "--yes"])).stderr).toContain("stale_review");
    const preview = report.preview;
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
    const to = new Date(panel.context.deps.now()).toISOString();
    const from = new Date(panel.context.deps.now() - 3600000).toISOString();
    const scope = {
      source: "gateway",
      target: "app",
      environment: "production",
      revision: "r1",
      ruleVersion: "v2",
      from,
      to,
      zone: "UTC",
      filter: "public-v2",
      format: "http-json-v1",
      bucketSeconds: 3600,
      event: 404,
      metric: "errorRate",
      thresholdBps: 200,
    };
    await writeFile(
      join(dir, "shop.rules.json"),
      JSON.stringify({
        projectCreatedAt: preview.projectCreatedAt,
        rules: [{ ...scope, id: "missing", kind: "logs", maxAgeSeconds: 600 }],
      }),
    );
    await writeFile(
      join(dir, "shop.missing.json"),
      JSON.stringify({
        ...scope,
        ruleId: "missing",
        observedAt: to,
        buckets: [{ from, to, complete: true, requests: 855, errors: 0, hits: 49, rejected: 0 }],
      }),
    );
    const measured = await cli.run(["readiness", "evaluate", "shop", "missing", "--json"]);
    expect(measured.code).toBe(1);
    expect(jsonOf<MaintenanceReport>(measured).decisions[0]).toMatchObject({
      verdict: "fail",
      reason: "threshold_reached",
      values: {
        zone: "UTC",
        from,
        to,
        events: 49,
        requests: 855,
        threshold: 2,
        operator: "<",
        percent: "5.73",
        covered: 1,
        gaps: 0,
        rejected: 0,
      },
    });
  } finally {
    await panel.close();
    await rm(folder, { recursive: true, force: true });
  }
}, 15000);
