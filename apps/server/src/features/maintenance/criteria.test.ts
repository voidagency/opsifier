import { readFileSync } from "node:fs";
import { maintenanceReport } from "@opsifier/contract";
import { expect, it } from "vitest";
import { requireDecision } from "./decisions";
import { fixture } from "./fixtures";
import { collectorRule, collectWindow } from "./log-source";
import { evaluateWindow } from "./logs";

const hour = 3600000;
const when = (h: number) => new Date(Date.UTC(2026, 0, 1) + h * hour).toISOString();
const producer = {
  source: "gateway",
  populations: new Map([["public-v2", (x: unknown) => (x as { internal?: boolean }).internal !== true]]),
  signatures: new Map([["timeout-v2", (x: unknown) => (x as { code?: string }).code === "timeout"]]),
};
const base = {
  id: "errors",
  kind: "logs",
  ruleVersion: "v2",
  source: producer.source,
  target: "web",
  environment: "production",
  revision: "r1",
  maxAgeSeconds: 600,
  format: "http-json-v1",
  filter: "public-v2",
  zone: "UTC",
  metric: "errorRate",
  event: 404,
  thresholdBps: 200,
  from: when(0),
  to: when(168),
  bucketSeconds: 3600,
};
type Row = number | { code: string } | { status: number; internal: boolean };
function interval(h: number, rows: Row[] = [], from = when(h), to = when(h + 1)) {
  const rotation = "rotation-" + h;
  return {
    from,
    to,
    inventory: [{ rotation, first: 0, end: rows.length }],
    lines: rows.map((row, position) => ({
      rotation,
      position,
      text: JSON.stringify({
        at: from,
        note: "private-marker",
        ...(typeof row === "number" ? { status: row } : row),
      }),
    })),
  };
}
const series = (hours: number, rows: Row[] = []) =>
  Array.from({ length: hours }, (_, h) => interval(h, h === 0 ? rows : []));
const repeat = (n: number, code: number) => Array<number>(n).fill(code);
type Intervals = Parameters<typeof collectWindow>[2];
function measure(changes: Record<string, unknown>, spans: Intervals, active?: boolean) {
  const r = { ...base, ...changes };
  const sample = collectWindow(r, producer, spans, r.to, active);
  expect(JSON.stringify(sample)).not.toContain("private-marker");
  return evaluateWindow(collectorRule.parse(r), sample);
}

it("keeps the population fixed for 404, exact 500, 5xx and redirects", () => {
  const input = series(168, [...repeat(806, 200), ...repeat(49, 404), { internal: true, status: 404 }]);
  expect(measure({}, input)).toMatchObject({
    verdict: "fail",
    values: {
      events: 49,
      requests: 855,
      percent: "5.73",
      operator: "<",
      threshold: 2,
      event: 404,
      zone: "UTC",
      covered: 168,
    },
  });
  expect(measure({ event: "5xx" }, input)).toMatchObject({
    verdict: "pass",
    values: { events: 0, requests: 855 },
  });
  expect(measure({}, series(168, [502, 503]))).toMatchObject({ values: { events: 0, errors: 2 } });
  expect(measure({}, series(168, [404, 500, 502]))).toMatchObject({
    values: { events: 1, errors: 2, requests: 3 },
  });
  const mixed = series(168, [...repeat(881, 200), ...repeat(19, 404), ...repeat(100, 301)]);
  expect(measure({}, mixed).verdict).toBe("pass");
  expect(measure({ event: 301, thresholdBps: 1000 }, mixed)).toMatchObject({
    verdict: "fail",
    values: { events: 100, requests: 1000 },
  });
  expect(measure({}, series(168, [...repeat(980, 200), ...repeat(20, 404)])).verdict).toBe("fail");
  expect(measure({}, series(168)).verdict).toBe("unknown");
  const absence = { metric: "absence", thresholdBps: undefined, event: 500 };
  expect(measure(absence, series(168, [503])).verdict).toBe("pass");
  expect(measure(absence, series(168, [500])).verdict).toBe("fail");
});

it("certifies idle hours, rejects incomplete or contradictory retries and supports application records without status", () => {
  const absence = {
    metric: "absence",
    thresholdBps: undefined,
    format: "application-json-v1",
    event: { signature: "timeout-v2" },
  };
  const idle = series(168);
  expect(measure(absence, idle).verdict).toBe("pass");
  expect(measure(absence, idle.slice(1))).toMatchObject({
    verdict: "unknown",
    values: { gaps: 1, firstGap: when(0) },
  });
  expect(measure(absence, [{ ...interval(0), inventory: [] }, ...idle.slice(1)]).verdict).toBe("unknown");
  const one = interval(0, [{ code: "timeout" }]);
  expect(() => measure(absence, [one, { ...one, from: when(1), to: when(2) }])).toThrow(/Overlapping/);
  const retry = { ...one, lines: [...one.lines, ...one.lines] };
  expect(measure(absence, [retry, ...idle.slice(1)])).toMatchObject({
    verdict: "fail",
    values: { events: 1, requests: 1 },
  });
  expect(
    measure(absence, [
      { ...one, lines: [...one.lines, ...interval(0, [{ code: "other" }]).lines] },
      ...idle.slice(1),
    ]).verdict,
  ).toBe("unknown");
  expect(measure({}, series(168, [{ code: "timeout" }]))).toMatchObject({
    verdict: "unknown",
    values: { rejected: 1 },
  });
  expect(() => measure({ ...absence, event: 500 }, idle)).toThrow();
  expect(() => measure({ ...absence, event: { signature: "absent" } }, idle)).toThrow();
  const daily = { ...absence, metric: "dailyCount", limit: 5 };
  const days = series(168, Array(4).fill({ code: "timeout" }));
  days[23] = interval(23, [{ code: "timeout" }]);
  expect(measure(daily, days)).toMatchObject({ verdict: "fail", values: { maxDaily: 5, days: 7 } });
  days[23] = interval(23);
  days[24] = interval(24, [{ code: "timeout" }]);
  expect(measure(daily, days)).toMatchObject({ verdict: "pass", values: { maxDaily: 4, events: 5 } });
  expect(measure({ ...daily, zone: "Europe/Paris" }, days).verdict).toBe("unknown");
});

it("separates hourly crossings, receipts and an active incident from the weighted 48-hour rate", () => {
  const rate = { to: when(48) };
  const hours = series(48, [404]);
  hours[1] = interval(1, repeat(999, 200));
  expect(measure(rate, hours)).toMatchObject({
    verdict: "pass",
    values: { requests: 1000, events: 1, percent: "0.10" },
  });
  expect(measure(rate, hours, true)).toMatchObject({ verdict: "fail", reason: "incident_active" });
  const alert = { ...rate, metric: "alert", thresholdBps: 500 };
  expect(measure(alert, hours)).toMatchObject({ verdict: "fail", values: { crossings: 1, receipts: 0 } });
  const receipt = { ...interval(0, [404]), receivedAt: when(2) };
  expect(measure(alert, [receipt, receipt, ...hours.slice(1)])).toMatchObject({
    verdict: "pass",
    values: { crossings: 1, receipts: 1 },
  });
  expect(measure(alert, [{ ...receipt, receivedAt: when(50) }, ...hours.slice(1)]).verdict).toBe("unknown");
  expect(measure(alert, hours.slice(1)).verdict).toBe("unknown");
  expect(measure(alert, series(48, [200])).verdict).toBe("unknown");
});

it("requires independently attested queryability over all 720 hours", () => {
  const retention = { metric: "retention", event: undefined, thresholdBps: undefined, to: when(720) };
  const spans = series(720);
  expect(measure({ ...retention, metric: "depth" }, spans).verdict).toBe("pass");
  expect(measure(retention, spans)).toMatchObject({ verdict: "unknown", reason: "retention_unverified" });
  expect(
    measure(
      retention,
      spans.map((span, i) => ({ ...span, queryable: i >= 600 })),
    ),
  ).toMatchObject({ verdict: "fail", values: { queryable: 120, covered: 720, firstUnavailable: when(0) } });
  expect(
    measure(
      retention,
      spans.map((span) => ({ ...span, queryable: true })),
    ).verdict,
  ).toBe("pass");
});

it("revalidates the population, event, source, revision, rule and time on the panel", async () => {
  const { c, meta, iso, write, request } = await fixture();
  try {
    const rule = { ...base, from: iso(-hour), to: iso() };
    const one = interval(0, [200], rule.from, rule.to);
    const sample = collectWindow(rule, producer, [one], iso());
    const configure = (change: Record<string, unknown>) =>
      write("rules", { projectCreatedAt: meta.projectCreatedAt, rules: [{ ...rule, ...change }] });
    const verdict = async () =>
      maintenanceReport.parse((await request({ op: "evaluate", rule: rule.id })).body).decisions[0];
    configure({});
    write(rule.id, sample);
    const first = await verdict();
    expect(first).toMatchObject({
      verdict: "pass",
      values: { events: 0, requests: 1, filter: "public-v2", thresholdBps: 200 },
    });
    const verify = () => requireDecision(c.deps, "shop", first?.id ?? "");
    write(rule.id, { ...sample, buckets: [...sample.buckets, ...sample.buckets] });
    expect(verify().id).toBe(first?.id);
    for (const change of [
      { source: "other" },
      { event: 301 },
      { filter: "internal-v1" },
      { ruleVersion: "v3" },
      { revision: "r2" },
      { thresholdBps: 150 },
    ]) {
      configure(change);
      expect(verify).toThrow();
      expect((await verdict())?.verdict).toBe("unknown");
    }
    configure({});
    await request({ op: "invalidate", id: first?.id });
    expect(verify).toThrow();
    await request({ op: "restore", id: first?.id });
    c.advance(600000);
    expect(verify).toThrow();
    expect((await verdict())?.reason).toBe("outside_window");
  } finally {
    await c.close();
  }
});

it("replays the documented example rules locally without a live producer", () => {
  const config = JSON.parse(
    readFileSync(
      new URL("../../../../../docs/examples/readiness-v2/shop.rules.json", import.meta.url),
      "utf8",
    ),
  ) as { rules: unknown[] };
  const verdicts: Record<string, string> = {};
  for (const item of config.rules) {
    const rule = collectorRule.parse(item);
    const app = rule.format === "application-json-v1";
    const rows = app ? [{ code: "timeout" }] : [...repeat(881, 200), ...repeat(19, 404), ...repeat(100, 301)];
    const n = (Date.parse(rule.to) - Date.parse(rule.from)) / hour;
    const spans = series(n, rows).map((b, i) => ({ ...b, queryable: i >= 600 }));
    const input = {
      ...producer,
      source: app ? "app" : "gateway",
      populations: new Map([...producer.populations, ["events-v2", () => true]]),
    };
    const sample = collectWindow(rule, input, spans, rule.to);
    expect(JSON.stringify(sample).length).toBeLessThan(256 * 1024);
    verdicts[rule.id] = evaluateWindow(rule, sample).verdict;
  }
  expect(verdicts).toEqual({
    missing: "pass",
    redirects: "fail",
    "server-errors": "pass",
    timeouts: "pass",
    accessible: "fail",
    recovery: "pass",
    receipts: "unknown",
  });
});
