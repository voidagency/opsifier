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
