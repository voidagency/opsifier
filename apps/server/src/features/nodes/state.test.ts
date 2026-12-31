import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  ActionDetail,
  ActionEntry,
  CreatedApiKey,
  IssuedDeploymentTrigger,
  ServerPurposeState,
} from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiTokens, projectMembers, projects, sessions, users } from "../../core/db/schema";
import { call, setupAdmin, signInMember, TEST_EMAIL, type TestContext } from "../../testing/harness";
import {
  as,
  joinNode,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../testing/nodes";
import { findProject } from "../projects/repo";
import { seedProtection } from "../server-purpose/repo";
import { openEnv, openRetired } from "../services/env-store";
import { requireService } from "../services/service";

let context: TestContext;
let ssh: SimulatedSsh;
let admin: string;
let engine: TestEngine;

const SHOP = "/api/v1/projects/shop";
const FRONT = `${SHOP}/services/web`;
const KEEPER = "keep@example.com";

const get = <T = unknown>(path: string, cookie = admin) => call<T>(context.app, path, as(cookie));
const send = <T = unknown>(method: string, path: string, body?: unknown, cookie = admin) =>
  call<T>(context.app, path, { ...as(cookie), method, body });
const soon = (condition: () => boolean) => until(async () => condition(), Boolean);

async function deployWeb(): Promise<ActionDetail> {
  const { body } = await send<ActionEntry>("POST", `${FRONT}/deploy`, {});
  return until(
    async () => (await get<ActionDetail>(`/api/v1/actions/${body.id}`)).body,
    ({ status }) => status !== "queued" && status !== "running",
  );
}

const there = () => engine.context.deps.db;
const emailsThere = () =>
  there()
    .select()
    .from(users)
    .all()
    .map(({ email }) => email)
    .sort();
const rolesThere = () =>
  there()
    .select({ email: users.email, project: projectMembers.projectName, role: projectMembers.role })
    .from(projectMembers)
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .all();
const idOf = (email: string) =>
  context.deps.db.select().from(users).where(eq(users.email, email)).get()?.id ?? "";
const setRole = (email: string, role: string | null) =>
  send("PUT", `${SHOP}/members/${idOf(email)}`, { role });

beforeEach(async () => {
  ({ context, ssh } = await startPanel());
  admin = await setupAdmin(context.app);
  engine = await joinNode({ context, ssh }, admin, "front");
  await send("POST", "/api/v1/projects", { name: "shop" });
  await send("POST", "/api/v1/projects", { name: "other" });
  await send("POST", `${SHOP}/services`, { name: "web", node: "front" });
  await send("PUT", `${FRONT}/source`, { type: "image", image: "nginx:1.27" });
});

afterEach(async () => {
  await context.close();
  await engine.close();
});

describe("the accounts a node knows", () => {
  it("are those with a part in what it holds, without what they sign in with", async () => {
    const keeper = await signInMember(context.app, admin, KEEPER, [{ project: "shop", role: "maintainer" }]);
    await signInMember(context.app, admin, "else@example.com", [{ project: "other", role: "viewer" }]);
    await send<CreatedApiKey>("POST", "/api/v1/me/api-keys", { name: "key" }, keeper);
    await soon(() => emailsThere().includes(KEEPER));

    expect(emailsThere()).toEqual([TEST_EMAIL, KEEPER].sort());
    expect(rolesThere()).toEqual([{ email: KEEPER, project: "shop", role: "maintainer" }]);
    expect(there().select().from(projects).all()).toHaveLength(1);
    const kept = there().select().from(users).all();
    expect(new Set(kept.map(({ passwordHash }) => passwordHash))).toEqual(new Set(["!"]));
    expect(there().select().from(apiTokens).all()).toEqual([]);
    expect(there().select().from(sessions).all()).toEqual([]);
  });

  it("follow each change of their rights, and one made while it was away", async () => {
    await signInMember(context.app, admin, KEEPER, [{ project: "shop", role: "maintainer" }]);
    await soon(() => rolesThere()[0]?.role === "maintainer");
    await setRole(KEEPER, "viewer");
    await soon(() => rolesThere()[0]?.role === "viewer");

    ssh.servers.delete("203.0.113.7");
    ssh.cut("203.0.113.7");
    await waitForNode(context, admin, "front", "unreachable");
    await setRole(KEEPER, null);
    expect(rolesThere()).toHaveLength(1);
    ssh.servers.set("203.0.113.7", engine.server);
    await soon(() => rolesThere().length === 0 && !emailsThere().includes(KEEPER));
  });

  it("lose there what they had issued when they lose it here", async () => {
    const keeper = await signInMember(context.app, admin, KEEPER, [{ project: "shop", role: "maintainer" }]);
    const rotate = async (cookie: string) =>
      (await send<IssuedDeploymentTrigger>("POST", `${FRONT}/deployments/trigger/rotate`, undefined, cookie))
        .body.token;
    const deploy = async (token: string) =>
      (
        await call(context.app, "/api/v1/deploy", {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        })
      ).status;
    const issued = () =>
      requireService(engine.context.deps, { projectName: "shop", serviceName: "web" }).spec.build
        .deployToken ?? null;

    const theirs = await rotate(keeper);
    expect(issued()).not.toBeNull();
    expect(await deploy(theirs)).toBe(202);
    await setRole(KEEPER, "viewer");
    await soon(() => issued() === null);
    await until(
      () => deploy(theirs),
      (status) => status === 401,
    );

    // What an administrator issued is nobody else's to lose.
    const own = await rotate(admin);
    await setRole(KEEPER, null);
    await soon(() => !emailsThere().includes(KEEPER));
    expect(issued()).not.toBeNull();
    expect(await deploy(own)).toBe(202);
  });
});

describe("what a node is for", () => {
  it("is never taken from its panel: its sites stay closed until somebody says", async () => {
    const purposeOf = async (path: string) => (await get<ServerPurposeState>(path)).body.purpose;
    seedProtection(there(), null, new Date());
    // Told everything again, by a panel whose own sites are public.
    await send("PUT", `${SHOP}/env`, { env: "COLOR=blue" });
    await soon(() => openEnv(engine.context.deps, findProject(there(), "shop")?.sealedEnv ?? "") !== "");
    expect(await purposeOf("/api/v1/server-purpose")).toBe("production");
    expect(await purposeOf("/api/v1/nodes/front/server-purpose")).toBeNull();
  });
});

describe("a project a node has no part in any more", () => {
  const folderThere = () => join(engine.context.dataDir, "projects", "shop");

  it.each([
    ["leaves no folder there", false],
    ["leaves the volumes its services kept there", true],
  ])("%s", async (_, keepsVolume) => {
    const volume = join(folderThere(), "web", "volumes", "data");
    if (keepsVolume) {
      mkdirSync(join(volume, "uploads"), { recursive: true });
    }
    expect(existsSync(join(folderThere(), "web"))).toBe(true);

    expect((await send("DELETE", FRONT, { confirm: "web" })).status).toBeLessThan(300);
    await soon(() => findProject(there(), "shop") === undefined);

    if (keepsVolume) {
      // Long enough for a folder to go, had its volumes gone with it.
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await soon(() => existsSync(folderThere()) === keepsVolume);
    expect(existsSync(volume)).toBe(keepsVolume);
  });
});

describe("a project's variables on a node", () => {
  const variablesThere = () => openEnv(engine.context.deps, findProject(there(), "shop")?.sealedEnv ?? "");
  const running = async () =>
    (await engine.context.docker.inspectService("shop_web"))?.spec.TaskTemplate.ContainerSpec.Env ?? [];

  it("are what its services start with, and what they were stays hidden", async () => {
    await send("PUT", `${SHOP}/env`, { env: "API_KEY=first-secret-value" });
    await soon(() => variablesThere().includes("first-secret-value"));
    expect((await deployWeb()).status).toBe("succeeded");
    expect(await running()).toContain("API_KEY=first-secret-value");

    await send("PUT", `${SHOP}/env`, { env: "API_KEY=second-secret-value" });
    expect((await deployWeb()).status).toBe("succeeded");
    expect(await running()).toContain("API_KEY=second-secret-value");
    const retired = openRetired(engine.context.deps, findProject(there(), "shop")?.sealedRetired ?? null);
    expect(retired).toEqual([{ name: "API_KEY", value: "first-secret-value" }]);
  });

  it("are sealed there with a key of its own", async () => {
    await send("PUT", `${SHOP}/env`, { env: "API_KEY=first-secret-value" });
    await soon(() => variablesThere().includes("first-secret-value"));
    const here = findProject(context.deps.db, "shop")?.sealedEnv ?? "";
    expect(() => openEnv(engine.context.deps, here)).toThrow();
    expect(findProject(there(), "shop")?.sealedEnv).not.toContain("first-secret-value");
  });
});
