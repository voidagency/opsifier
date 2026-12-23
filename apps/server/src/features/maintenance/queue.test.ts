import { randomUUID } from "node:crypto";
import { type QueueRequest, reviewReport, reviewRequest } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { services } from "../../core/db/schema";
import { call, signInMember, TEST_ORIGIN } from "../../testing/harness";
import { example, reviewFixture } from "./review-fixture";

async function batch() {
  const { c, input, row, post, admin, iso, meta, sourceId, write, request } = await reviewFixture();
  const first = reviewReport.parse((await post(input)).body).rows[0];
  expect(
    (await post({ row, confirm: first?.proposal?.confirm, expiresAt: first?.expiresAt }, admin, "link"))
      .status,
  ).toBe(200);
  const query = reviewRequest.parse(example("queue"));
  if (query.op !== "queue" || !query.rows[0]) throw Error();
  const item = { ...query.rows[0], since: iso(-1000) };
  const data = example("signals");
  const event = { ...data.events[0], sourceId, at: iso() };
  const grant = { ...data.mandates[0], sourceId, expiresAt: iso(300000) };
  const signals = {
    projectCreatedAt: meta.projectCreatedAt,
    observedAt: iso(),
    expiresAt: iso(600000),
    mandates: [grant],
    events: [event],
  };
  const send = (value: unknown) => write("signals", value);
  const read = async (rows: QueueRequest["rows"], idlePasses = 0) => {
    const response = await post({ ...query, rows, idlePasses, lastFamily: "release" });
    expect(response.status).toBe(200);
    return reviewReport.parse(response.body);
  };
  send(signals);
  return { c, read, send, query, item, event, signals, post, request, admin, iso, write };
}
it("reviews 200 unchanged cases without launching anything, then selects exactly three on delivery", async () => {
  const { c, read, send, item, event, signals, request, admin } = await batch();
  try {
    const start = vi.spyOn(c.deps.actions, "enqueue");
    const rows = Array.from({ length: 200 }, (_, i) => ({
      ...item,
      ref: "case-" + i,
      cursor: i < 3 ? 0 : 1,
      priority: i === 2 ? 1 : 2,
      family: i === 0 ? "site" : "release",
    }));
    send({ ...signals, events: [] });
    const before = performance.now();
    for (const _row of rows) {
      expect((await call(c.app, "/api/v1/projects/shop/profile", { cookie: admin })).status).toBe(200);
      expect((await request({ op: "preview" })).status).toBe(200);
    }
    const middle = performance.now();
    const unchanged = await read(rows);
    const end = performance.now();
    console.log(
      "Synthetic 200 cases, profile + preview vs batch (ms)",
      Math.round(middle - before),
      Math.round(end - middle),
    );
    expect(unchanged.queue?.waiting).toHaveLength(200);
    expect(unchanged.queue?.verify).toEqual([]);
    send({ ...signals, events: [event, event] });
    const report = await read(rows, 1);
    expect(report.queue?.verify).toEqual(["case-2", "case-0", "case-1"]);
    expect(report.queue?.suggestedFamily).toBe("site");
    expect(report.queue?.waiting).toHaveLength(197);
    expect((await read([...rows].reverse(), 1)).queue).toEqual(report.queue);
    expect(start).not.toHaveBeenCalled();
  } finally {
    await c.close();
  }
}, 30000);
it("reduces out-of-order signals by sequence, never infers approval and rechecks access on replay", async () => {
  const { c, read, item, signals, event, send, post, admin, query } = await batch();
  try {
    const newer = { ...event, id: "event-2", sequence: 2 };
    send({ ...signals, events: [newer, event, newer] });
    const report = await read([item, { ...item, ref: "case-2", mandate: null }], 2);
    expect(report.rows[0]?.selection).toMatchObject({
      event: "event-2",
      approved: true,
      evidenceVerified: false,
    });
    expect(report.queue).toMatchObject({
      verify: [item.ref],
      arbitrate: ["case-2"],
      questions: [{ refs: ["case-2"], role: "administrator" }],
    });
    expect((await read([{ ...item, cursor: 2 }])).queue?.verify).toEqual([]);
    send({ ...signals, mandates: [] });
    expect((await read([item])).rows[0]?.reason).toBe("approval_required");
    const member = await signInMember(c.app, admin, "viewer@example.org", [
      { project: "shop", role: "viewer" },
    ]);
    expect((await post(query, member)).status).toBe(403);
    expect((await post({ ...query, rows: [item, item] })).status).toBe(400);
    send({ ...signals, events: [event, { ...newer, id: event.id }] });
    expect((await read([item])).rows[0]?.reason).toBe("source_unavailable");
  } finally {
    await c.close();
  }
});
it("bounds retries, honors windows, regroups blockers and validates the latest decision", async () => {
  const { c, read, item, signals, send, iso, request, write } = await batch();
  try {
    send({});
    expect((await read([item])).rows[0]?.selection?.nextAt).toBe(iso(60000));
    expect((await read([{ ...item, attempts: 3 }])).rows[0]?.reason).toBe("retry_limit");
    send(signals);
    expect((await read([{ ...item, blocker: "window", due: iso(10000) }])).rows[0]?.reason).toBe(
      "window_pending",
    );
    write("stage", {
      target: "staging-web",
      environment: "staging",
      source: "primary",
      revision: "r1",
      family: "mysql",
      version: "8.0.1",
      observedAt: iso(),
    });
    const evaluation = await request({ op: "evaluate", rule: "stage" });
    const lastEvidence = (evaluation.body as { decisions: { id: string }[] }).decisions[0]?.id;
    if (!lastEvidence) throw Error();
    const proven = { ...item, blocker: "none" as const, lastEvidence };
    expect((await read([proven])).rows[0]?.selection).toMatchObject({
      evidenceVerified: true,
      event: null,
      group: "waiting",
    });
    await request({ op: "invalidate", id: lastEvidence });
    expect((await read([proven])).rows[0]?.selection).toMatchObject({
      evidenceVerified: false,
      group: "verify",
    });
    c.advance(300001);
    expect((await read([item])).queue?.verify).toEqual([]);
  } finally {
    await c.close();
  }
});
it("rebuilds the selection from current permissions and stable identities after an interruption", async () => {
  const { c, item, query, read, admin } = await batch();
  try {
    const before = await read([item]);
    const next = await c.restart();
    const again = (cookie: string) =>
      call(next.app, "/api/v1/maintenance/review", {
        method: "POST",
        body: { ...query, rows: [item] },
        cookie,
        origin: TEST_ORIGIN,
      });
    expect(reviewReport.parse((await again(admin)).body).rows[0]?.id).toBe(before.rows[0]?.id);
    const member = await signInMember(next.app, admin, "reader@example.org", [
      { project: "shop", role: "maintainer" },
    ]);
    expect((await again(member)).status).toBe(403);
    next.deps.db.update(services).set({ id: randomUUID() }).where(eq(services.projectName, "shop")).run();
    expect(reviewReport.parse((await again(admin)).body).queue).toMatchObject({
      verify: [],
      arbitrate: [item.ref],
    });
  } finally {
    await c.close();
  }
});
