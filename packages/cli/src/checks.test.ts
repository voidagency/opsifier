import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { cliFor, jsonOf } from "./testing";

it("uses a personal session for the entire site check and returns the failed comparison as JSON", async () => {
  const panel = await startLivePanel();
  const folder = await mkdtemp(join(tmpdir(), "opsifier-checks-"));
  try {
    const { token: key } = await panel.createKey({ name: "test", level: "write" });
    const cli = cliFor({ url: panel.url, key }, folder, (code) =>
      panel.session("POST", `/api/v1/auth/cli/requests/${code}/approve`, { currentPassword: TEST_PASSWORD }),
    );
    const args = ["checks", "diff", "shop", "web", "branch1", "service", "all", "--json"];
    expect((await cli.run(args)).code).toBe(3);
    expect((await cli.signIn()).code).toBe(0);
    // A session reaches the route. The local panel has no declared branch.
    expect((await cli.run(args)).code).toBe(2);
    const usedSessions: boolean[] = [];
    const bodies: unknown[] = [];
    const report = { id: "case1", baseline: "before", added: ["/#0 title"], complete: true, passed: false };
    const request: typeof fetch = async (url, init) => {
      usedSessions.push(new Headers(init?.headers).get("authorization")?.startsWith("Session ") === true);
      if (init?.method === "POST") {
        bodies.push(JSON.parse(String(init.body)));
        return Response.json({ id: "case1", status: "queued" });
      }
      if (String(url).endsWith("/actions/case1")) return Response.json({ id: "case1", status: "failed" });
      expect(String(url)).toMatch(/\/checks\?reference=case1$/);
      return Response.json({ items: [report] });
    };
    const result = await cli.run(args, { fetch: request });
    expect(result.code).toBe(1);
    expect(jsonOf(result)).toEqual(report);
    expect(usedSessions).toEqual([true, true, true]);
    expect(bodies).toEqual([
      { mode: "diff", service: "web", branchId: "branch1", target: "service", critical: true, suite: true },
    ]);
  } finally {
    await panel.close();
    await rm(folder, { recursive: true, force: true });
  }
}, 15000);
