import { actionPage } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { actions, nodeServices } from "../../core/db/schema";
import type { LinkAction, LinkEvent, LinkService } from "../../core/link/protocol";
import { call, setupAdmin, type TestContext } from "../../testing/harness";
import {
  as,
  type Impostor,
  impersonate,
  joinNode,
  nodeOf,
  type SimulatedSsh,
  speakFor,
  startPanel,
  type TestEngine,
  until,
} from "../../testing/nodes";
import { listLinkServices } from "./engine";

let context: TestContext;
let ssh: SimulatedSsh;
let admin: string;
let engine: TestEngine;

const DAY_MS = 24 * 60 * 60 * 1000;

const send = <T = unknown>(method: string, path: string, body?: unknown) =>
  call<T>(context.app, path, { ...as(admin), method, body });
const rowOf = (id: string) => context.deps.db.select().from(actions).where(eq(actions.id, id)).get();
const heardOf = (id: string) =>
  until(
    () => rowOf(id),
    (row) => row !== undefined,
  );

let seq = 1000;
const did = (id: string, action: Partial<Record<keyof LinkAction, unknown>> = {}) => {
  seq += 1;
  const now = context.deps.now();
  return {
    t: "action",
    action: {
      seq,
      id,
      type: "docker.cleanup",
      title: "Clean up",
      status: "succeeded",
      projectName: null,
      serviceName: null,
      actorEmail: null,
      origin: "system",
      originDetail: null,
      hasLog: false,
      logTruncated: false,
      phase: null,
      error: null,
      createdAt: now,
      startedAt: now,
      finishedAt: now,
      ...action,
    } as LinkAction,
  } satisfies LinkEvent;
};
const running = { status: "running", finishedAt: null };
/** One that says it ended and goes on all the same. */
const both = { status: "running" };

const speak = (answer?: Impostor) => speakFor({ context, ssh }, admin, "front", engine, answer);

beforeEach(async () => {
  ({ context, ssh } = await startPanel());
  admin = await setupAdmin(context.app);
  engine = await joinNode({ context, ssh }, admin, "front");
  await send("POST", "/api/v1/projects", { name: "shop" });
  await send("POST", "/api/v1/projects/shop/services", { name: "web", node: "front" });
});

afterEach(async () => {
  await context.close();
  await engine.close();
});

describe("what a node says it did", () => {
  it("happened between the first of days and now, whatever its clock says", async () => {
    const say = await speak();
    const now = context.deps.now();
    say(did("far", { createdAt: 8e15, startedAt: 8e15, finishedAt: 8e15 }));
    say(did("early", { createdAt: -8e15, startedAt: now - DAY_MS, finishedAt: now + DAY_MS }));
    await heardOf("early");
    const { body } = await send("GET", "/api/v1/actions");
    const times = actionPage
      .parse(body)
      .items.filter(({ id }) => id === "far" || id === "early")
      .flatMap(({ createdAt, finishedAt }) => [createdAt, finishedAt ?? ""].map(Date.parse));
    expect(times).toHaveLength(4);
    expect(Math.min(...times)).toBe(0);
    expect(Math.max(...times)).toBeLessThanOrEqual(context.deps.now());
  });

  it("is cut to the size of what an engine writes", async () => {
    const say = await speak();
    const long = "a".repeat(20_000);
    say(did("long", { status: "failed", title: long, error: long, phase: long, originDetail: long }));
    const row = await heardOf("long");
    expect([row?.title, row?.error, row?.phase, row?.originDetail].map((text) => text?.length)).toEqual([
      500, 2000, 64, 500,
    ]);
  });

  it("is left out under a name nothing can have, and what follows is not", async () => {
    const say = await speak();
    say(did("strange", { projectName: "../../me", serviceName: "web" }), did("odd/id"), "", "{", did("next"));
    await heardOf("next");
    expect([rowOf("strange"), rowOf("odd/id")]).toEqual([undefined, undefined]);
  });

  it("is read on after a line longer than any there is", async () => {
    const say = await speak();
    say(did("endless", { title: "a".repeat(5 * 1024 * 1024) }), did("next"));
    await heardOf("next");
    expect(rowOf("endless")).toBeUndefined();
  });

  it("is followed for so many at once, and heard of at its end for the others", async () => {
    const say = await speak();
    const ids = Array.from({ length: 230 }, (_, index) => `job-${index}`);
    say(...ids.map((id, index) => did(id, index % 2 === 0 ? running : both)), did("last"));
    await heardOf("last");
    const followed = ids.map(rowOf).filter((row) => row !== undefined);
    expect(followed).toHaveLength(200);
    expect(followed.filter(({ finishedAt }) => finishedAt !== null)).toEqual([]);
    expect(rowOf("job-229")).toBeUndefined();
    say(did("job-229"), did("job-0"));
    expect((await heardOf("job-229"))?.status).toBe("succeeded");
    await until(
      () => rowOf("job-0")?.status,
      (status) => status === "succeeded",
    );
  });

  it("has its services read again, but not once for each thing that ends", async () => {
    let readings = 0;
    const say = await speak((path) => {
      readings += path.endsWith("/link/services") ? 1 : 0;
      return undefined;
    });
    const before = readings;
    for (let index = 0; index < 40; index += 1) {
      say(did(`deploy-${index}`, { projectName: "shop", serviceName: "web" }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await heardOf("deploy-39");
    await until(
      () => readings - before,
      (count) => count > 0,
    );
    expect(readings - before).toBeLessThanOrEqual(2);
  });
});

describe("the services a node says it has", () => {
  const known = () => context.deps.db.select({ name: nodeServices.name }).from(nodeServices).all();

  it("stay as last known when it says more of them than one can have", async () => {
    const [service] = await listLinkServices(engine.context.deps);
    if (service === undefined) {
      throw new Error("The server has no service.");
    }
    const services: LinkService[] = Array.from({ length: 1001 }, (_, index) => ({
      ...service,
      id: `service-${index}`,
      summary: { ...service.summary, name: `web-${index}` },
    }));
    let asked = 0;
    impersonate(engine, (path) => {
      if (!path.endsWith("/link/services")) {
        return undefined;
      }
      asked += 1;
      return Response.json({ services });
    });
    await until(
      async () => {
        await send("GET", "/api/v1/projects/shop");
        return asked;
      },
      (count) => count > 0,
      6000,
    );
    await until(
      () => nodeOf(context, admin, "front"),
      (node) => node.status === "connected",
    );
    expect(known()).toEqual([{ name: "web" }]);
    expect((await nodeOf(context, admin, "front")).details?.strays).toEqual([]);
  });
});
