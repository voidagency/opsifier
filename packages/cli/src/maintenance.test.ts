import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { emit } from "../../../apps/server/src/features/events/outbox";
import { TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { cliFor, jsonOf } from "./testing";

it("uses the administrator session for event and publication grants without printing secrets", async () => {
  const panel = await startLivePanel(),
    dir = await mkdtemp(join(tmpdir(), "opsifier-maintenance-"));
  try {
    const key = (await panel.createKey({ name: "maintenance", level: "write" })).token;
    const cli = cliFor({ url: panel.url, key }, dir, (code) =>
      panel.session("POST", "/api/v1/auth/cli/requests/" + code + "/approve", {
        currentPassword: TEST_PASSWORD,
      }),
    );
    const secret = randomBytes(32).toString("hex");
    const readSecret = vi.fn(async () => secret);
    const execute = async (...args: string[]) => {
      const outcome = await cli.run([...args, "--json"], {
        readSecret,
      });
      expect((outcome.stdout + outcome.stderr).includes(secret)).toBe(false);
      return outcome;
    };
    const file = join(dir, "private.json");
    const write = async (value: unknown) => writeFile(file, JSON.stringify(value), { mode: 0o600 });
    expect((await cli.run(["events", "list", "shop"])).code).not.toBe(0);
    expect((await cli.run(["publication", "get", "shop"])).code).not.toBe(0);
    const subscription = { endpoint: "https://receiver.example.org/private", types: ["scenario.failed"] };
    await write(subscription);
    expect((await execute("events", "subscribe", "shop", file)).code).toBe(3);
    expect(readSecret).not.toHaveBeenCalled();
    expect((await cli.signIn()).code).toBe(0);
    expect((await execute("events", "list", "shop")).code).toBe(0);
    await write({ ...subscription, secret });
    expect((await execute("events", "subscribe", "shop", file)).code).toBe(2);
    expect(readSecret).not.toHaveBeenCalled();
    await write(subscription);
    const result = await execute("events", "subscribe", "shop", file);
    expect(result.code).toBe(0);
    expect(readSecret).toHaveBeenCalledTimes(1);
    const sub = jsonOf<{ subscriptions: { id: string }[] }>(result).subscriptions[0];
    if (!sub) throw Error("Subscription missing");
    expect(jsonOf(await execute("events", "export", "shop", "checks"))).toEqual([]);
    const exportArgs = ["events", "export", "shop", "deliveries"];
    const references = Array.from({ length: 21 }, (_, i) => `run${i}`);
    for (const reference of references)
      emit(panel.context.deps, "scenario.failed", "shop", "web", {
        reference,
        run: reference,
        status: "failed",
      });
    const exported = jsonOf<{ event: { data: { reference: string } } }[]>(await execute(...exportArgs));
    expect(exported.map((r) => r.event.data.reference)).toEqual(references);
    const text = await cli.run([...exportArgs, "--text"]);
    expect(text.code).toBe(0);
    expect(
      text.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual(exported);
    // A proxy can replay a cached page even though the cursor advanced.
    for (const mode of ["--json", "--text"]) {
      let requests = 0;
      const partial = await cli.run([...exportArgs, mode], {
        fetch: async () => {
          requests++;
          return Response.json({ jsonl: '{"id":"same"}\n', next: requests < 3 ? 25 : null });
        },
      });
      expect(partial.code).not.toBe(0);
      expect(requests).toBe(2);
      if (mode === "--text") expect(partial.stdout.trim().split("\n")).toEqual(['{"id":"same"}']);
    }
    expect(jsonOf(await execute("events", "unsubscribe", "shop", sub.id))).toMatchObject({
      subscriptions: [],
    });
    expect(jsonOf(await execute("events", "export", "shop", "inventory"))).toEqual([]);
    expect(jsonOf(await execute("inventory", "at", "b".repeat(40), "drupal/core", "<10.6.24"))).toEqual({
      items: [],
    });
    expect((await execute("inventory", "at", "bad", "drupal/core")).code).not.toBe(0);
    const expiresAt = new Date(Date.now() + 86400000).toISOString();
    const branch = await panel.session<{ id: string }>("POST", "/api/v1/projects/shop/tracked-branches", {
      provider: "github",
      repository: "org/demo",
      branch: "main",
      role: "staging",
      roots: [{ manager: "npm", directory: "." }],
      expiresAt,
    });
    expect(branch.status).toBe(201);
    await write({
      sourceId: branch.body.id,
      account: "demo",
      kind: "github-installation",
      expiresAt,
    });
    const grant = await execute("publication", "grant", "shop", file);
    expect(grant.code).toBe(0);
    expect(jsonOf(grant)).toMatchObject({ grants: [{ sourceId: branch.body.id }] });
    expect(jsonOf(await execute("publication", "revoke", "shop", branch.body.id))).toMatchObject({
      grants: [],
    });
    expect((await execute("checks", "diff", "shop", "web", branch.body.id)).code).not.toBe(0);
  } finally {
    await panel.close();
    await rm(dir, { recursive: true, force: true });
  }
});
