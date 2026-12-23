import { type CheckReport, reviewReport } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { serviceReleases, siteChecks } from "../../core/db/schema";
import { example, reviewFixture } from "./review-fixture";

async function deployment() {
  const { c, post, admin, input, row, iso, sourceId, write, meta } = await reviewFixture();
  const preview = reviewReport.parse((await post(input)).body).rows[0];
  expect(
    (await post({ row, expiresAt: preview?.expiresAt, confirm: preview?.proposal?.confirm }, admin, "link"))
      .status,
  ).toBe(200);
  const serviceId = row.serviceId ?? "";
  const projectCreatedAt = meta.projectCreatedAt;
  c.advance(3000);
  const request = example("delivery");
  const sample = {
    ...example("observation"),
    sourceId,
    projectCreatedAt,
    serviceUpdatedAt: projectCreatedAt,
    observedAt: iso(),
    deliveredAt: iso(-2000),
    expiresAt: iso(60000),
  };
  const send = (value: unknown) => write("delivery-" + serviceId + "-staging", value);
  send(sample);
  function check(id: string, baseline: boolean, passed: boolean) {
    const at = iso(baseline ? -3000 : -1000);
    const report: CheckReport = {
      id,
      project: "shop",
      origin: "https://staging.example.org",
      request: {
        mode: baseline ? "baseline" : "diff",
        service: "web",
        target: "https://staging.example.org",
        branchId: sourceId,
        suite: false,
        critical: false,
      },
      commit: "a".repeat(40),
      at,
      baseline: baseline ? null : "before",
      complete: true,
      passed,
      added: passed ? [] : ["home"],
      known: [],
      resolved: [],
      observations: [],
      criticalDigest: null,
      suiteId: null,
    };
    c.deps.db
      .insert(siteChecks)
      .values({ id, projectName: "shop", identity: "home", baseline, createdAt: new Date(at), report })
      .run();
    return report;
  }
  check("before", true, true);
  const after = check("after", false, true);
  const read = async () => reviewReport.parse((await post(request)).body).rows[0];
  return { c, request, sample, send, read, after, serviceId };
}
it("matches the deployed build, checks every instance, and detects configuration and replay drift", async () => {
  const { c, read, sample, send, request } = await deployment();
  try {
    const original = await read();
    expect(original?.delivery).toMatchObject({ verdict: "pass", acceptance: "pass", observedInstances: 2 });
    const [one, two] = sample.instances;
    send({ ...sample, instances: [one, { ...two, build: "older" }] });
    expect((await read())?.delivery).toMatchObject({
      verdict: "fail",
      provenance: "fail",
      coverage: "pass",
      divergent: ["two"],
    });
    send({ ...sample, instances: [one, one] });
    expect((await read())?.delivery?.coverage).toBe("unknown");
    send({ ...sample, instances: [one, { ...two, configuration: "d".repeat(64) }] });
    expect((await read())?.delivery?.configuration).toBe("fail");
    send({ ...sample, panelArtifact: "sha256:" + "f".repeat(64) });
    expect((await read())?.delivery).toMatchObject({ panelReplay: "fail", verdict: "fail" });
    send({ ...sample, changes: [] });
    expect((await read())?.delivery).toMatchObject({ verdict: "unknown", provenance: "unknown" });
    const artifact = "release:" + "e".repeat(64);
    request.rows[0].expected.artifact = artifact;
    send({
      ...sample,
      panelArtifact: artifact,
      instances: [
        { ...one, artifact },
        { ...two, artifact },
      ],
    });
    expect((await read())?.delivery?.verdict).toBe("pass");
  } finally {
    await c.close();
  }
});
it("keeps failed functional checks separate and rejects a proof after a rollback", async () => {
  const { c, read, after, serviceId } = await deployment();
  try {
    c.deps.db
      .update(siteChecks)
      .set({ report: { ...after, passed: false } })
      .where(eq(siteChecks.id, "after"))
      .run();
    expect((await read())?.delivery).toMatchObject({
      provenance: "pass",
      acceptance: "fail",
      verdict: "fail",
    });
    c.deps.db
      .insert(serviceReleases)
      .values({
        serviceId,
        number: 2,
        image: "example",
        imageId: "old",
        snapshot: "fixture",
        rollbackOf: 1,
        createdAt: new Date(c.deps.now()),
      })
      .run();
    expect(await read()).toMatchObject({ reason: "stale_delivery", delivery: { verdict: "unknown" } });
  } finally {
    await c.close();
  }
});
it("refuses missing, out of scope, expired or partial observations", async () => {
  const { c, read, send, sample } = await deployment();
  try {
    for (const value of [
      {},
      { ...sample, sourceId: "other" },
      { ...sample, complete: false },
      { ...sample, check: "missing" },
      { ...sample, environment: "production" },
      { ...sample, raw: "refused" },
    ]) {
      send(value);
      expect((await read())?.delivery?.verdict).toBe("unknown");
    }
    send(sample);
    c.advance(60000);
    expect((await read())?.reason).toBe("stale_delivery");
  } finally {
    await c.close();
  }
});
