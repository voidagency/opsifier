import { readFileSync } from "node:fs";
import { maintenanceReport } from "@opsifier/contract";
import { expect, it } from "vitest";
import { requireDecision } from "./decisions";
import { fixture } from "./fixtures";

it("separates failed requirements from untrusted, stale and missing measurements", async () => {
  const { c, meta, iso, write, request } = await fixture();
  try {
    const binding = { source: "primary", target: "web", revision: "r1", environment: "production" };
    const rule = {
      ...binding,
      id: "db",
      ruleVersion: "v1",
      maxAgeSeconds: 60,
      kind: "engine",
      minimum: "8.0.0",
      family: "mysql",
    };
    const sample = { ...binding, family: "mysql", version: "8.0.0", observedAt: iso() };
    const save = (minimum: string) =>
      write("rules", { projectCreatedAt: meta.projectCreatedAt, rules: [{ ...rule, minimum }] });
    const evaluate = async () =>
      maintenanceReport.parse((await request({ op: "evaluate", rule: "db" })).body).decisions;
    save("8.0");
    expect((await request({ op: "evaluate", rule: "db" })).status).toBe(409);
    save("8.0.0");
    expect((await evaluate())[0]).toMatchObject({ verdict: "unknown", reason: "missing_observation" });
    for (const change of [{ version: "5.7.39" }, { family: "mariadb" }, { version: "7.99.100" }]) {
      write("db", { ...sample, ...change });
      expect((await evaluate())[0]?.verdict).toBe("fail");
    }
    for (const change of [
      { target: "other" },
      { environment: "staging" },
      { revision: "r2" },
      { source: "archive" },
      { observedAt: iso(1) },
      { version: "8.x" },
    ]) {
      write("db", { ...sample, ...change });
      expect((await evaluate())[0]?.verdict).toBe("unknown");
    }
    for (const version of ["8.0.0", "8.0.35", "10.0.0"]) {
      write("db", { ...sample, version });
      expect((await evaluate())[0]?.verdict).toBe("pass");
    }
    const rows = await evaluate();
    expect(await evaluate()).toEqual(rows);
    const id = rows[0]?.id ?? "";
    const verify = () => requireDecision(c.deps, "shop", id);
    expect(verify().verdict).toBe("pass");
    await request({ op: "invalidate", id });
    expect(verify).toThrow();
    await request({ op: "restore", id });
    expect(verify().changes).toHaveLength(2);
    c.advance(60000);
    expect(verify).toThrow();
    expect((await evaluate())[0]?.verdict).toBe("unknown");
  } finally {
    await c.close();
  }
});

it("checks the active database in the two-environment example and rejects ambiguity, drift and stale proof", async () => {
  const { c, iso, request, write, meta } = await fixture();
  try {
    const example = (name: string) =>
      JSON.parse(
        readFileSync(
          new URL("../../../../../docs/examples/readiness-v2/engine/shop." + name + ".json", import.meta.url),
          "utf8",
        ),
      );
    const projectCreatedAt = meta.projectCreatedAt;
    const preview = { ...example("preview"), projectCreatedAt, observedAt: iso(), expiresAt: iso(3600000) };
    write("preview", preview);
    const rules = example("rules").rules;
    write("rules", { projectCreatedAt, rules });
    const sample = { ...example("live-db"), observedAt: iso() };
    write("live-db", sample);
    write("stage-db", { ...example("stage-db"), observedAt: iso() });
    const report = async (body: unknown) => maintenanceReport.parse((await request(body)).body);
    const measure = async (rule: string) => (await report({ op: "evaluate", rule })).decisions[0];
    expect((await report({ op: "preview" })).preview).toMatchObject({
      source: "primary",
      connection: "live-web",
      version: "5.7.39",
    });
    const stage = await measure("stage-db");
    expect(stage?.verdict).toBe("pass");
    expect(await measure("live-db")).toMatchObject({ verdict: "fail", reason: "below_minimum" });
    for (const activeConnections of [0, 2]) {
      write("live-db", { ...sample, version: "8.0.35", activeConnections });
      expect(await measure("live-db")).toMatchObject({ verdict: "unknown", reason: "ambiguous_source" });
    }
    write("preview", { ...preview, sources: meta.sources.map((s) => ({ ...s, active: true })) });
    expect((await report({ op: "preview" })).preparation).toMatchObject({
      state: "blocked",
      reason: "ambiguous_source",
      authorized: false,
      nextAction: "confirm_connection",
    });
    const verify = () => requireDecision(c.deps, "shop", stage?.id ?? "");
    expect(verify().verdict).toBe("pass");
    write("rules", {
      projectCreatedAt,
      rules: rules.map((r: { id: string }) => (r.id === "stage-db" ? { ...r, target: "other" } : r)),
    });
    expect(verify).toThrow();
    expect((await measure("stage-db"))?.verdict).toBe("unknown");
    write("rules", { projectCreatedAt, rules });
    c.advance(600001);
    expect(await measure("stage-db")).toMatchObject({ verdict: "unknown", reason: "outside_window" });
  } finally {
    await c.close();
  }
});
