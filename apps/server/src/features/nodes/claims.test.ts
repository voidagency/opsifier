import { randomUUID } from "node:crypto";
import {
  type ActionDetail,
  type ActionPage,
  MAX_SERVICES_PER_PROJECT,
  type ProjectSummary,
} from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { actions, projects } from "../../core/db/schema";
import type { LinkAction, LinkService } from "../../core/link/protocol";
import { call, setupAdmin, signInMember, type TestContext } from "../../testing/harness";
import {
  allTold,
  as,
  impersonate,
  joinNode,
  nodeOf,
  type SimulatedSsh,
  speakFor,
  startPanel,
  type TestEngine,
  until,
} from "../../testing/nodes";
import { saveExpiry } from "../project-expiry/repo";
import { sweepExpiries } from "../project-expiry/service";
import { findProject } from "../projects/repo";
import { findService } from "../services/repo";
import { listLinkServices } from "./engine";

let context: TestContext;
let ssh: SimulatedSsh;
let admin: string;
let engine: TestEngine;

const SHOP = "/api/v1/projects/shop";
const BANK = "/api/v1/projects/bank";

const send = <T = unknown>(method: string, path: string, body?: unknown, cookie = admin) =>
  call<T>(context.app, path, { ...as(cookie), method, body });
const straysOf = async () => (await nodeOf(context, admin, "front")).details?.strays;
const namesOf = async (path: string) =>
  (await send<ProjectSummary>("GET", path)).body.services.map(
    ({ name, node }) => `${name}@${node ?? "main"}`,
  );
const knowsBank = () => findProject(engine.context.deps.db, "bank") !== undefined;

/** Has the server say it runs these from now on, whatever it runs. */
async function claim(change: (own: LinkService) => LinkService[]): Promise<void> {
  const [own] = await listLinkServices(engine.context.deps);
  if (own === undefined) {
    throw new Error("The server has no service.");
  }
  const services = change(own);
  impersonate(engine, (path) => (path.endsWith("/link/services") ? Response.json({ services }) : undefined));
}
const named = (own: LinkService, projectName: string, name: string, id = own.id): LinkService => ({
  ...own,
  id,
  summary: { ...own.summary, projectName, name },
});

let seq = 1000;
const did = (id: string, action: Partial<LinkAction>) => {
  seq += 1;
  const now = context.deps.now();
  return {
    t: "action",
    action: {
      seq,
      id,
      type: "service.deploy",
      title: `Did ${id}`,
      status: "succeeded",
      projectName: "shop",
      serviceName: "web",
      actorEmail: null,
      origin: "session",
      originDetail: null,
      hasLog: false,
      logTruncated: false,
      phase: null,
      error: null,
      createdAt: now,
      startedAt: now,
      finishedAt: now,
      ...action,
    },
  };
};
const filed = (id: string) =>
  context.deps.db
    .select({ project: actions.projectName, service: actions.serviceName, status: actions.status })
    .from(actions)
    .where(eq(actions.id, id))
    .get();
const heard = (id: string, status = "succeeded") =>
  until(
    () => filed(id),
    (row) => row?.status === status,
  );

beforeEach(async () => {
  ({ context, ssh } = await startPanel());
  admin = await setupAdmin(context.app);
  engine = await joinNode({ context, ssh }, admin, "front");
  await send("POST", "/api/v1/projects", { name: "shop" });
  await send("POST", "/api/v1/projects", { name: "bank" });
  await send("PUT", `${BANK}/env`, { env: "TOKEN=of-the-bank" });
  await send("POST", `${BANK}/services`, { name: "vault" });
  await send("POST", `${SHOP}/services`, { name: "web", node: "front" });
});

afterEach(async () => {
  await context.close();
  await engine.close();
});

describe("a node that says it has a service in a project nobody brought there", () => {
  it("is told nothing of that project", async () => {
    await claim((own) => [own, named(own, "bank", "web", randomUUID())]);
    await until(
      async () => {
        await send("GET", SHOP);
        return straysOf();
      },
      (found) => found?.length === 1,
      6000,
    );
    expect(await straysOf()).toEqual([{ projectName: "bank", name: "web", reason: "not_brought" }]);
    expect([await namesOf(SHOP), await namesOf(BANK)]).toEqual([["web@front"], ["vault@main"]]);
    await allTold();
    expect(knowsBank()).toBe(false);
  });

  it("does not get there by moving one of its own, nor does the history of that one", async () => {
    await claim((own) => [named(own, "bank", "web")]);
    await until(
      () => namesOf(SHOP),
      (names) => names.length === 0,
      6000,
    );
    expect(await straysOf()).toEqual([{ projectName: "bank", name: "web", reason: "not_brought" }]);
    await allTold();
    expect(knowsBank()).toBe(false);
    const history = await send<ActionPage>("GET", "/api/v1/actions?projectName=bank&node=front");
    expect(history.body.items).toEqual([]);
  });

  it("does not get one back once nothing of it was left there", async () => {
    const [own] = await listLinkServices(engine.context.deps);
    await send("DELETE", `${SHOP}/services/web`, { confirm: "web" });
    await until(
      () => namesOf(SHOP),
      (names) => names.length === 0,
      6000,
    );
    impersonate(engine, (path) =>
      path.endsWith("/link/services") ? Response.json({ services: [own] }) : undefined,
    );
    await until(
      async () => {
        await send("GET", "/api/v1/projects");
        return straysOf();
      },
      (found) => found?.length === 1,
      6000,
    );
    expect(await straysOf()).toEqual([{ projectName: "shop", name: "web", reason: "not_brought" }]);
    expect(await namesOf(SHOP)).toEqual([]);
  });
});

describe("a node that says it has what is not its own", () => {
  const leftOut = async (count = 1) =>
    until(
      async () => {
        await send("GET", SHOP);
        return straysOf();
      },
      (found) => found?.length === count,
      6000,
    );

  it("gets no service of another server by its id, and none twice", async () => {
    const vault = findService(context.deps.db, "bank", "vault");
    await claim((own) => [
      own,
      named(own, "shop", "db", vault?.id ?? ""),
      named(own, "shop", "twin"),
      named(own, "shop", "api", randomUUID()),
    ]);
    expect(await leftOut(2)).toEqual([
      { projectName: "shop", name: "db", reason: "same_service" },
      { projectName: "shop", name: "twin", reason: "same_service" },
    ]);
    expect([await namesOf(SHOP), await namesOf(BANK)]).toEqual([["api@front", "web@front"], ["vault@main"]]);
  });

  it("can't put more in a project than one can hold", async () => {
    await send("POST", `${SHOP}/services`, { name: "here" });
    await claim((own) => [
      own,
      ...Array.from({ length: MAX_SERVICES_PER_PROJECT }, (_, at) =>
        named(own, "shop", `more-${String(at).padStart(3, "0")}`, randomUUID()),
      ),
    ]);
    const strays = await leftOut(2);
    expect(strays?.map(({ name, reason }) => [name, reason])).toEqual([
      ["more-098", "project_full"],
      ["more-099", "project_full"],
    ]);
    expect(await namesOf(SHOP)).toHaveLength(MAX_SERVICES_PER_PROJECT);
  });
});

describe("what a node says it did", () => {
  const speak = () => speakFor({ context, ssh }, admin, "front", engine);
  const seenBy = async (cookie: string) =>
    (await send<ActionPage>("GET", "/api/v1/actions?limit=100", undefined, cookie)).body.items.map(
      ({ id }) => id,
    );

  it("is filed under the projects brought there, and for administrators beside them", async () => {
    const roles = [
      { project: "shop", role: "operator" as const },
      { project: "bank", role: "operator" as const },
    ];
    const member = await signInMember(context.app, admin, "both@example.com", roles);
    const say = await speak();
    say(
      did("in-shop", {}),
      did("in-bank", { projectName: "bank", serviceName: "vault", actorEmail: "both@example.com" }),
      did("nowhere", { projectName: null, serviceName: "vault", actorEmail: "both@example.com" }),
    );
    await heard("nowhere");
    expect(filed("in-shop")).toMatchObject({ project: "shop", service: "web" });
    expect(filed("in-bank")).toMatchObject({ project: null, service: null });
    expect(filed("nowhere")).toMatchObject({ project: null, service: null });
    expect(await seenBy(admin)).toEqual(expect.arrayContaining(["in-shop", "in-bank", "nowhere"]));
    const theirs = await seenBy(member);
    expect(theirs).toContain("in-shop");
    expect(theirs).not.toContain("in-bank");
    expect(theirs).not.toContain("nowhere");
  });

  it("is not filed under a service of another server", async () => {
    await send("POST", `${SHOP}/services`, { name: "api" });
    const say = await speak();
    say(did("not-mine", { serviceName: "api" }));
    expect(await heard("not-mine")).toMatchObject({ project: "shop", service: null });
  });

  it("ends under the name it was followed by when its project has gone from here since", async () => {
    const say = await speak();
    say(did("long", { status: "running", finishedAt: null }));
    await heard("long", "running");
    context.deps.db.delete(projects).where(eq(projects.name, "shop")).run();
    say(did("long", {}));
    expect(await heard("long")).toMatchObject({ project: "shop", service: "web" });
  });

  it("is shown in detail under the names it is filed by", async () => {
    engine.context.deps.actions.record({
      type: "service.update",
      title: "Change something",
      projectName: "elsewhere",
      serviceName: "thing",
    });
    const { items } = await until(
      async () => (await send<ActionPage>("GET", "/api/v1/actions?node=front")).body,
      (page) => page.items.some(({ title }) => title === "Change something"),
    );
    const id = items.find(({ title }) => title === "Change something")?.id;
    const detail = await send<ActionDetail>("GET", `/api/v1/actions/${id}`);
    expect(detail.body).toMatchObject({ node: "front", projectName: null, serviceName: null });
  });
});

describe("a project whose date has come", () => {
  it("does not wait for a node it was never brought to", async () => {
    let asked = 0;
    impersonate(engine, (path) => {
      if (!path.endsWith("/link/expire")) {
        return undefined;
      }
      asked += 1;
      return Response.json({ problems: ["Not yet."], empty: false });
    });
    const now = context.deps.now();
    const expiry = { expiresAt: new Date(now - 1000), deleteVolumes: true };
    saveExpiry(context.deps.db, "bank", expiry, new Date(now));
    await until(
      async () => {
        await sweepExpiries(context.deps);
        return findProject(context.deps.db, "bank");
      },
      (project) => project === undefined,
    );
    expect(asked).toBe(0);
  });
});
