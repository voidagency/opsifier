import { maintenanceReport } from "@opsifier/contract";
import { expect, it } from "vitest";
import { authPost, TEST_EMAIL, TEST_PASSWORD } from "../../testing/harness";
import { requireDecision } from "./decisions";
import { fixture } from "./fixtures";
import { aggregateBucket } from "./log-source";
import type { Bucket } from "./logs";

it("reconciles rotation offsets, interruption and conflicting retries without comparing request text", () => {
  const from = "2026-12-01T00:00:00.000Z",
    to = "2026-12-02T00:00:00.000Z";
  const manifest = ["old", "middle", "current"].map((rotation) => ({ rotation, first: 0, end: 2 }));
  const text = JSON.stringify({ at: from, status: 502, note: "private-marker" });
  const lines = manifest.flatMap(({ rotation }) => [0, 1].map((position) => ({ rotation, position, text })));
  const run = (input: typeof lines) =>
    aggregateBucket(from, to, manifest, input, () => ({ include: true, hit: true }));
  const partial = lines.slice(0, 3);
  expect(run(partial).complete).toBe(false);
  const result = run([...partial, ...lines]);
  expect(result).toEqual(run(lines));
  expect(result).toMatchObject({ requests: 6, hits: 6, errors: 6, rejected: 0, complete: true });
  expect(JSON.stringify(result)).not.toContain("private-marker");
  const changed = { rotation: "old", position: 0, text: JSON.stringify({ at: to, status: 200 }) };
  expect(run([...lines, changed]).complete).toBe(false);
  expect(run([changed, ...lines.slice(1)]).rejected).toBe(1);
  expect(run([{ ...changed, text: "invalid" }, ...lines.slice(1)]).rejected).toBe(1);
});

it("binds coverage and exact strict thresholds to the current observation", async () => {
  const { c, meta, iso, write, request } = await fixture();
  try {
    const day = 86400000;
    c.advance(day * 30);
    const login = await authPost(c.app, "login", { email: TEST_EMAIL, password: TEST_PASSWORD });
    expect(login.status).toBe(200);
    const defaults = {
      source: "proxy",
      target: "shop-web",
      revision: "r1",
      environment: "production",
      ruleVersion: "v1",
      from: iso(-day),
      to: iso(),
      bucketSeconds: 86400,
      metric: "errorRate",
      zone: "UTC",
      filter: "public-v1",
      format: "http-json-v1",
    };
    const bucket: Bucket = {
      from: defaults.from,
      to: defaults.to,
      requests: 1000,
      errors: 19,
      hits: 0,
      rejected: 0,
      complete: true,
    };
    async function evaluate(
      buckets: Bucket[],
      changes: Record<string, unknown> = {},
      observation: Record<string, unknown> = {},
    ) {
      const scope = { ...defaults, ...changes };
      write("rules", {
        projectCreatedAt: meta.projectCreatedAt,
        rules: [
          {
            ...scope,
            kind: "logs",
            id: "http",
            maxAgeSeconds: 3600,
            ...(scope.metric === "errorRate" ? { thresholdBps: 200 } : {}),
          },
        ],
      });
      write("http", { ...scope, observedAt: iso(), buckets, ...observation });
      const res = await request({ op: "evaluate", rule: "http" }, login.cookie);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain("private-marker");
      return maintenanceReport.parse(res.body).decisions[0];
    }
    expect(await evaluate([bucket, bucket])).toMatchObject({
      verdict: "pass",
      values: { requests: 1000, errors: 19 },
    });
    expect(await evaluate([{ ...bucket, errors: 20 }])).toMatchObject({ verdict: "fail" });
    expect(await evaluate([{ ...bucket, errors: 49, requests: 855 }])).toMatchObject({
      verdict: "fail",
      values: { percent: "5.73" },
    });
    expect(await evaluate([{ ...bucket, errors: 1999, requests: 100000 }])).toMatchObject({
      verdict: "pass",
      values: { percent: "2.00" },
    });
    for (const changes of [
      { requests: 0, errors: 0 },
      { errors: 1001 },
      { complete: false },
      { rejected: 1 },
      { from: iso(-day + 1) },
      { to: iso(-1) },
    ])
      expect((await evaluate([{ ...bucket, ...changes }]))?.verdict).toBe("unknown");
    expect((await evaluate([bucket, { ...bucket, requests: 2000 }]))?.reason).toBe("conflicting_bucket");
    for (const scope of [{ zone: "Nowhere/Missing" }, { format: "unsupported" }])
      expect((await evaluate([bucket], scope))?.verdict).toBe("unknown");
    for (const observation of [
      { filter: "other" },
      { ruleVersion: "v2" },
      { observedAt: iso(-1) },
      { lines: ["private-marker"] },
    ])
      expect((await evaluate([bucket], {}, observation))?.verdict).toBe("unknown");
    const week = { from: iso(-7 * day), metric: "absence" };
    const month = { from: iso(-30 * day), metric: "depth" };
    const days = Array.from({ length: 30 }, (_, i) => ({
      ...bucket,
      from: iso((i - 30) * day),
      to: iso((i - 29) * day),
    }));
    expect(await evaluate([bucket], week)).toMatchObject({
      verdict: "unknown",
      values: { gaps: 6, firstGap: week.from },
    });
    expect(await evaluate(days.slice(-7), week)).toMatchObject({ verdict: "pass" });
    expect(await evaluate([...days.slice(-7, -1), { ...bucket, hits: 1 }], week)).toMatchObject({
      verdict: "fail",
    });
    expect(await evaluate(days.slice(0, 1), month)).toMatchObject({
      verdict: "unknown",
      values: { gaps: 29 },
    });
    const full = await evaluate(days, month);
    expect(full).toMatchObject({ verdict: "pass", values: { covered: 30 } });
    expect((await evaluate([...days.reverse(), bucket], month))?.id).toBe(full?.id);
    const requireFull = () => requireDecision(c.deps, "shop", full?.id ?? "");
    expect(requireFull().verdict).toBe("pass");
    c.advance(3600000);
    expect(requireFull).toThrow();
    expect((await evaluate(days, month))?.reason).toBe("outside_window");
  } finally {
    await c.close();
  }
});
