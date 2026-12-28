import type { ActionEntry, ActionPage } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionRow } from "../../core/actions";
import { actions } from "../../core/db/schema";
import type { FakeDriver, SwarmServiceSpec } from "../../core/docker";
import { call, setupAdmin, type TestContext } from "../../testing/harness";
import { as, joinNode, type SimulatedSsh, startPanel, type TestEngine, until } from "../../testing/nodes";
import { type DatabaseTestContext, setupDatabaseTests } from "../databases/testing";
import { markRestore } from "../server-backup/testing";
import { enqueueStartAgain, enqueueStop } from "../services/lifecycle";
import { KeepRunning } from "./service";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const IMAGE = "ghcr.io/acme/web:1";

/** Has Swarm go by the rule that versions before 0.40.0 gave an app. */
async function giveOldRule(docker: FakeDriver, name: string): Promise<void> {
  const service = await docker.inspectService(name);
  if (service === null) {
    throw new Error(`${name} is not deployed`);
  }
  const { TaskTemplate } = service.spec;
  await docker.updateService(name, {
    ...service.spec,
    TaskTemplate: {
      ...TaskTemplate,
      RestartPolicy: { ...TaskTemplate.RestartPolicy, Condition: "on-failure" },
    },
  });
  docker.advance(8);
}

const ruleOf = (spec: SwarmServiceSpec | undefined) => spec?.TaskTemplate.RestartPolicy?.Condition;

describe("a service that ends although nobody stopped it", () => {
  let suite: DatabaseTestContext;
  let context: TestContext;
  let docker: FakeDriver;
  let keeper: KeepRunning;

  beforeEach(async () => {
    suite = await setupDatabaseTests();
    ({ context } = suite);
    ({ docker } = context);
    keeper = new KeepRunning(context.deps);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await suite.close();
  });

  /** An app as such a version left it. */
  async function deployed(name = "web"): Promise<void> {
    await suite.api("/projects/shop/services", "POST", { name });
    await suite.api(`${suite.service(name)}/source`, "PUT", { image: IMAGE });
    expect((await suite.run(`${suite.service(name)}/deploy`)).status).toBe("succeeded");
    await giveOldRule(docker, `shop_${name}`);
  }

  /** One that this panel has seen run for a day. */
  async function serving(name = "web"): Promise<void> {
    await deployed(name);
    context.advance(DAY);
    expect(await look()).toEqual([]);
  }

  /** Straight from the database: nobody stays signed in for as long as these tests last. */
  const restarts = (): ActionRow[] =>
    context.deps.db.select().from(actions).where(eq(actions.type, "service.restart")).all();
  const isOver = ({ status }: Pick<ActionRow, "status">) => status !== "queued" && status !== "running";
  const over = (id: string): Promise<ActionRow> =>
    until(() => context.deps.db.select().from(actions).where(eq(actions.id, id)).get() as ActionRow, isOver);

  /** Looks as the panel does every minute, and gives what that started, once it is over. */
  async function look(times = 1): Promise<ActionRow[]> {
    const before = restarts().length;
    for (let time = 0; time < times; time += 1) {
      context.advance(MINUTE);
      await keeper.look();
      await until(restarts, (all) => all.every(isOver));
    }
    return restarts().slice(before);
  }

  const logOf = async (row: ActionRow) => (await context.deps.actions.readLog(row)).log;

  const running = async (name = "shop_web") =>
    (await docker.listTasks({ service: name })).filter(({ state }) => state === "running").length;

  it("starts again as it was, and Swarm sees to it from then on", async () => {
    await serving();
    const before = await docker.inspectService("shop_web");
    docker.endTasks("shop_web");
    docker.advance(8);
    // What Docker does by itself, and why the panel has to.
    expect(await running()).toBe(0);

    const [action, ...others] = await look();
    expect(others).toEqual([]);
    expect(action).toMatchObject({
      type: "service.restart",
      title: "Start again shop/web",
      status: "succeeded",
      origin: "system",
      actorEmail: null,
    });
    expect(await logOf(action as ActionRow)).toContain("Docker left it off");
    expect(await running()).toBe(1);

    const after = await docker.inspectService("shop_web");
    expect(ruleOf(after?.spec)).toBe("any");
    expect(after?.spec.TaskTemplate.ContainerSpec).toEqual(before?.spec.TaskTemplate.ContainerSpec);
    expect(after?.spec.Mode).toEqual(before?.spec.Mode);

    docker.endTasks("shop_web");
    docker.advance(8);
    expect(await running()).toBe(1);
    expect(await look(3)).toEqual([]);
  });

  it("stays off when it has never been seen to run for a day: it may be there to end", async () => {
    await deployed();
    context.advance(DAY - 10 * MINUTE);
    expect(await look()).toEqual([]);
    docker.endTasks("shop_web");
    context.advance(2 * DAY);
    expect(await look(3)).toEqual([]);
    expect(ruleOf((await docker.inspectService("shop_web"))?.spec)).toBe("on-failure");
  });

  it("is known by a panel that restarted, whatever date Docker gives its end", async () => {
    await serving();
    docker.endTasks("shop_web");
    const tasks = await docker.listTasks();
    vi.spyOn(docker, "listTasks").mockImplementationOnce(async () =>
      tasks.map((task) => ({ ...task, containerId: null, updatedAt: new Date().toISOString() })),
    );
    keeper = new KeepRunning(context.deps);
    expect(await look()).toMatchObject([{ status: "succeeded" }]);
  });

  it("is left to whoever stopped it, and to the work it is in", async () => {
    await serving();
    const busy = async (serviceName: string | undefined) => {
      let end = () => {};
      const { id } = context.deps.actions.enqueue({
        type: "test.work",
        title: "Work",
        projectName: "shop",
        serviceName,
        run: () => new Promise<void>((resolve) => (end = resolve)),
      });
      docker.endTasks("shop_web");
      expect(await look(2)).toEqual([]);
      end();
      await over(id);
      expect(await look()).toMatchObject([{ status: "succeeded" }]);
      await giveOldRule(docker, "shop_web");
      context.advance(DAY);
      expect(await look()).toEqual([]);
    };
    await busy("web");
    await busy(undefined);

    const stopped = await enqueueStop(context.deps, { projectName: "shop", serviceName: "web" }, undefined);
    expect((await over(stopped.id)).status).toBe("succeeded");
    docker.advance(8);
    expect(await look(3)).toEqual([]);
    expect(await running()).toBe(0);
  });

  it("waits while the whole server is being restored", async () => {
    await serving();
    docker.endTasks("shop_web");
    markRestore(context.deps, "running");
    expect(await look(3)).toEqual([]);
    markRestore(context.deps, "succeeded");
    expect(await look()).toHaveLength(1);
  });

  it("is not touched while one of its places still runs, nor when this panel did not make it", async () => {
    await deployed();
    const service = await docker.inspectService("shop_web");
    const spec = service?.spec as SwarmServiceSpec;
    await docker.updateService("shop_web", { ...spec, Mode: { Replicated: { Replicas: 2 } } });
    docker.advance(8);
    context.advance(DAY);
    expect(await look()).toEqual([]);

    const [first, second] = await docker.listTasks({ service: "shop_web" });
    const ended = { ...first, state: "complete", desiredState: "shutdown" } as NonNullable<typeof first>;
    const tasks = vi.spyOn(docker, "listTasks");
    tasks.mockResolvedValue([ended, second as NonNullable<typeof second>]);
    expect(await look(2)).toEqual([]);
    tasks.mockRestore();

    docker.endTasks("shop_web");
    const services = vi.spyOn(docker, "listServices");
    services.mockResolvedValue([
      { ...(service as NonNullable<typeof service>), spec: { ...spec, Labels: {} } },
    ]);
    expect(await look(2)).toEqual([]);
  });

  it("is not tried every minute when it can't be started", async () => {
    await serving();
    docker.endTasks("shop_web");
    docker.failNext("updateService");
    expect(await look()).toMatchObject([{ status: "failed" }]);
    expect(await look(30)).toEqual([]);
    expect(await look(30)).toMatchObject([{ status: "succeeded" }]);
  });

  it("comes back with a few others at a time", async () => {
    const names = ["a", "b", "c", "d", "e", "f"];
    for (const name of names) {
      await deployed(name);
    }
    context.advance(DAY);
    expect(await look()).toEqual([]);
    for (const name of names) {
      docker.endTasks(`shop_${name}`);
    }
    expect(await look()).toHaveLength(4);
    expect(await look()).toHaveLength(2);
    expect(await look()).toEqual([]);
  });

  it("is left as it is when somebody has seen to it before its turn", async () => {
    await serving();
    const update = vi.spyOn(docker, "updateService");
    const target = { projectName: "shop", serviceName: "web" };
    const row = await over(enqueueStartAgain(context.deps, target, async () => false).id);
    expect(row.status).toBe("succeeded");
    expect(await logOf(row)).toContain("nothing left to do");
    expect(update).not.toHaveBeenCalled();
  });
});

describe("a service of a node", () => {
  let panel: { context: TestContext; ssh: SimulatedSsh };
  let engine: TestEngine;
  let cookie: string;

  beforeEach(async () => {
    panel = await startPanel();
    cookie = await setupAdmin(panel.context.app);
    engine = await joinNode(panel, cookie, "front");
  });

  afterEach(async () => {
    await engine.close();
    await panel.context.close();
  });

  it("is started again by its node, and the panel shows it", async () => {
    const api = <T>(path: string, method = "GET", body?: unknown) =>
      call<T>(panel.context.app, `/api/v1${path}`, { ...as(cookie), method, body });
    const ended = (id: string) =>
      until(
        async () => (await api<ActionEntry>(`/actions/${id}`)).body,
        ({ status }) => status !== "queued" && status !== "running",
      );
    await api("/projects", "POST", { name: "shop" });
    await api("/projects/shop/services", "POST", { name: "web", node: "front" });
    await api("/projects/shop/services/web/source", "PUT", { image: IMAGE });
    const { body } = await api<ActionEntry>("/projects/shop/services/web/deploy", "POST");
    expect(await ended(body.id)).toMatchObject({ status: "succeeded", node: "front" });

    const { docker, deps, advance } = engine.context;
    await giveOldRule(docker, "shop_web");
    const keeper = new KeepRunning(deps);
    advance(DAY + MINUTE);
    await keeper.look();
    docker.endTasks("shop_web");
    await keeper.look();

    const [shown] = await until(
      async () => (await api<ActionPage>("/actions?type=service.restart")).body.items,
      (items) => items.length > 0,
    );
    expect(await ended(shown?.id ?? "")).toMatchObject({
      title: "Start again shop/web",
      status: "succeeded",
      origin: "system",
      node: "front",
    });
  });
});
