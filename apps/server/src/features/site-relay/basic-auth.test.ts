import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { call, createTestContext, setupAdmin, TEST_ORIGIN, type TestContext } from "../../testing/harness";
import { listLinkServices } from "../nodes/engine";
import { findService, saveServiceSpec } from "../services/repo";
import { soundUsers } from "./basic-auth";

const HASH = `$2b$10$${"a".repeat(53)}`;

describe("what a node says of whom its sites let in", () => {
  let context: TestContext;

  beforeEach(async () => {
    context = await createTestContext();
    const cookie = await setupAdmin(context.app);
    const send = (path: string, body: unknown) =>
      call(context.app, `/api/v1${path}`, { method: "POST", body, cookie, origin: TEST_ORIGIN });
    await send("/projects", { name: "shop" });
    for (const name of ["web", "crowded", "plain"]) {
      await send("/projects/shop/services", { name });
    }
  });

  afterEach(() => context.close());

  const giveUsers = (name: string, count: number) => {
    const { db } = context.deps;
    const record = findService(db, "shop", name);
    if (record === undefined) {
      throw new Error("No such service.");
    }
    const basicAuth = Array.from({ length: count }, (_, index) => ({
      id: `u${index}`,
      username: `visitor-${index}`,
      passwordHash: HASH,
      sealedPassword: null,
    }));
    saveServiceSpec(db, "shop", name, { ...record.spec, basicAuth }, new Date());
  };
  const usersSaid = async () =>
    Object.fromEntries(
      (await listLinkServices(context.deps)).map(({ summary, routes }) => [
        summary.name,
        routes.map(({ basicAuth }) => basicAuth?.users.length ?? null),
      ]),
    );

  it("leaves out one that would take the room of the others", async () => {
    giveUsers("web", 300);
    giveUsers("crowded", 1000);

    expect(await usersSaid()).toEqual({ web: [300], crowded: [null], plain: [null] });
  });

  it("still tells of every service when one can't be read", async () => {
    giveUsers("web", 1);
    giveUsers("plain", 1);
    const { db } = context.deps;
    const record = findService(db, "shop", "crowded");
    const database = {
      engine: "postgres",
      databaseName: "crowded",
      user: "postgres",
      sealedPassword: "",
      sealedRootPassword: null,
      volume: "data",
      companions: { pgweb: { sealedToken: "broken", username: "opsifier", host: "tool.example.test" } },
    };
    saveServiceSpec(db, "shop", "crowded", { ...record?.spec, database } as never, new Date());

    // Its own address, and its tool's.
    expect(await usersSaid()).toEqual({ web: [1], plain: [1], crowded: [null, null] });
  });
});

describe("a user as a proxy reads one", () => {
  it.each([
    `client:${HASH}`,
    `élodie@example.test:$2y$05$${"/".repeat(53)}`,
    `opsifier:{SHA}${"A".repeat(27)}=`,
  ])("takes %s", (user) => {
    expect(soundUsers({ users: [user, user] })).toEqual([user]);
  });

  it.each([
    "client",
    "client:",
    `:${HASH}`,
    "client:open-sesame",
    `client:${HASH}x`,
    `client:$2b$13$${"a".repeat(53)}`,
    `client:$2b$03$${"a".repeat(53)}`,
    `two words:${HASH}`,
    `${"n".repeat(129)}:${HASH}`,
    `line\nbreak:${HASH}`,
    `client:$1$salt$${"a".repeat(22)}`,
    `client:{SHA}${"A".repeat(20)}=`,
  ])("leaves out %j", (user) => {
    expect(soundUsers({ users: [user] })).toEqual([]);
  });

  it("has none where nothing was said", () => {
    expect([soundUsers(null), soundUsers(undefined)]).toEqual([[], []]);
  });
});
