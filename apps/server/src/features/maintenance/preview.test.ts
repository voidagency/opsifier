import { maintenanceReport } from "@opsifier/contract";
import { expect, it, vi } from "vitest";
import { signInMember } from "../../testing/harness";
import { fixture } from "./fixtures";

it("previews only operator metadata and never schedules work even on replay", async () => {
  const { c, request, meta, write, admin } = await fixture();
  try {
    const enqueue = vi.spyOn(c.deps.actions, "enqueue");
    const preview = async () => maintenanceReport.parse((await request({ op: "preview" })).body).preview;
    const first = await preview();
    expect(first).toMatchObject({ source: "primary", target: "new-staging", blockers: [] });
    expect(await preview()).toEqual(first);
    expect(maintenanceReport.parse((await request({ op: "preview" })).body).preparation).toMatchObject({
      state: "blocked",
      authorized: false,
      reason: "engine_rule_unavailable",
    });
    expect((await request({ op: "preview", deploy: true })).status).toBe(400);
    const member = await signInMember(c.app, admin, "operator@example.org", [
      { project: "shop", role: "maintainer" },
    ]);
    expect((await request({ op: "preview" }, member)).status).toBe(403);
    const denied = await request({ op: "evaluate", rule: "missing" }, member);
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).not.toContain("primary");
    write("preview", { ...meta, sources: meta.sources.map((s) => ({ ...s, active: true })) });
    expect(await preview()).toMatchObject({
      source: null,
      blockers: expect.arrayContaining(["ambiguous_source"]),
    });
    for (const target of [
      { fresh: false },
      { environment: "production" },
      { isolated: false },
      { id: "primary" },
    ]) {
      write("preview", { ...meta, target: { ...meta.target, ...target } });
      expect((await preview()).blockers).toContain("unsafe_target");
    }
    write("preview", { ...meta, unexpected: "private-marker" });
    expect(await preview()).toMatchObject({ blockers: ["metadata_unavailable"] });
    write("preview", meta);
    c.advance(3600000);
    expect((await preview()).blockers).toContain("invalid_window");
    expect(enqueue).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    await c.close();
  }
});
