import type { DeploymentPage, ProjectSummary } from "@opsifier/contract";
import { deployActionType } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { actions } from "../../core/db/schema";
import { call, createTestContext, setupAdmin, type TestContext } from "../../testing/harness";
import { as } from "../../testing/nodes";
import { activeProjectActions } from "../project-expiry/repo";
import { finishInterruptedReboots } from "../server/host";
import { SCRIPT_ACTION_TYPE, settleAfterRestart } from "../service-tabs/scripts/run";
import { listActiveServiceActions } from "../services/repo";
import { lastDeployFailed } from "../studio/repo";

let context: TestContext;
let admin: string;

const SHOP = "/api/v1/projects/shop";

type Copy = Parameters<TestContext["deps"]["actions"]["mirror"]>[1];

/** What a node said it does, or did, in this panel's own list of Actions. */
function onFront(id: string, action: Partial<Copy>): void {
  const now = new Date(context.deps.now());
  context.deps.actions.mirror("front", {
    id,
    type: deployActionType,
    title: "Deploy shop/web",
    status: "running",
    projectName: "shop",
    serviceName: "web",
    actorEmail: null,
    origin: "system",
    originDetail: null,
    hasLog: true,
    logTruncated: false,
    phase: null,
    error: null,
    createdAt: now,
    startedAt: now,
    finishedAt: null,
    ...action,
  });
}
const statusOf = (id: string) =>
  context.deps.db.select({ status: actions.status }).from(actions).where(eq(actions.id, id)).get()?.status;

beforeEach(async () => {
  context = await createTestContext();
  admin = await setupAdmin(context.app);
  await call(context.app, "/api/v1/projects", { ...as(admin), body: { name: "shop" } });
  await call(context.app, `${SHOP}/services`, { ...as(admin), body: { name: "web" } });
});

afterEach(() => context.close());

describe("what a node does under a name this server uses", () => {
  it("is not taken for work on the service that is here", async () => {
    onFront("deploying", {});
    onFront("removing", { type: "service.destroy" });
    const { deps } = context;
    expect(listActiveServiceActions(deps.db)).toEqual([]);
    expect(listActiveServiceActions(deps.db, "front").map(({ id }) => id)).toEqual(["deploying", "removing"]);
    expect(activeProjectActions(deps.db, "shop", ["service.destroy"])).toEqual([]);

    const { body } = await call<ProjectSummary>(context.app, SHOP, as(admin));
    expect(body.services).toMatchObject([
      { name: "web", activeAction: null, wake: [], lastDeployedAt: null },
    ]);
  });

  it("is not in its history either", async () => {
    onFront("broken", { status: "failed", finishedAt: new Date(context.deps.now()) });
    expect(lastDeployFailed(context.deps.db, "shop", "web")).toBe(false);
    const { body } = await call<DeploymentPage>(context.app, `${SHOP}/services/web/deployments`, as(admin));
    expect(body.items).toEqual([]);
    const shop = await call<ProjectSummary>(context.app, SHOP, as(admin));
    expect(shop.body.services).toMatchObject([{ name: "web", wake: [], lastDeployedAt: null }]);
  });
});

describe("work under way on a node when this panel starts again", () => {
  it("goes on there, and is left for that node to conclude", async () => {
    onFront("rebooting", { type: "server.reboot", projectName: null, serviceName: null });
    onFront("script", { type: SCRIPT_ACTION_TYPE });
    context.deps.actions.recover();
    await finishInterruptedReboots(context.deps);
    await settleAfterRestart(context.deps);
    expect([statusOf("rebooting"), statusOf("script")]).toEqual(["running", "running"]);
  });
});
