import type {
  ActionPage,
  BackupConfigEntry,
  BackupsDocument,
  ManagedNode,
  NodeCredentials,
  RemovedNode,
  SourceSettings,
  StorageProviderOptions,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { users } from "../../core/db/schema";
import { linkState } from "../../core/link/protocol";
import { apiErrorOf, call, setupAdmin, signInMember, type TestContext } from "../../testing/harness";
import {
  as,
  joinNode,
  nodeOf,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../testing/nodes";
import { getGithubToken, receiveGithubToken } from "../github/service";
import { findService } from "../services/repo";
import { listProviderRows } from "../storage-providers/repo";
import { receiveProviders, type SharedProvider, shareProviders } from "../storage-providers/service";
import { nodesOf } from "./manager";
import { buildState, forgetPanel } from "./state";

let context: TestContext;
let ssh: SimulatedSsh;
let admin: string;
let engine: TestEngine;

const FRONT = "/api/v1/nodes/front";
const DB = "/api/v1/projects/shop/services/db";
const TOKEN = "ghp_a-token-of-the-panel";
const PASSWORD = "a-password-of-the-panel";

const send = <T = unknown>(method: string, path: string, body?: unknown, cookie = admin) =>
  call<T>(context.app, path, { ...as(cookie), method, body });
const give = (github: boolean, destinations: string[], cookie = admin) =>
  send<ManagedNode>("PUT", `${FRONT}/credentials`, { github, destinations }, cookie);

const destination = (id: string, name: string): SharedProvider => ({
  id,
  name,
  kind: "sftp",
  config: { host: "backup.example.com", port: 22, username: "backup", rootPath: "", hostKey: null },
  secrets: JSON.stringify({ password: PASSWORD }),
  connected: true,
  createdAt: 0,
  updatedAt: 0,
});
const connectGithub = (login: string) =>
  receiveGithubToken(context.deps, { token: TOKEN, login, method: "token" });

/** What is on the node's server: the names of its destinations with their passwords, and the token. */
function held(): { destinations: string[]; github: string | null } {
  const { deps } = engine.context;
  const ids = new Set(listProviderRows(deps.db).map(({ id }) => id));
  return {
    destinations: shareProviders(deps, ids).map(
      ({ name, secrets }) => `${name}: ${JSON.parse(secrets ?? "{}").password}`,
    ),
    github: getGithubToken(deps),
  };
}
const holds = (wanted: ReturnType<typeof held>) =>
  until(held, (now) => JSON.stringify(now) === JSON.stringify(wanted));
const NOTHING = { destinations: [], github: null };
const given = async (): Promise<NodeCredentials | undefined> =>
  (await nodeOf(context, admin, "front")).details?.credentials;

async function backUpTo(storageProviderId: string) {
  return send<BackupConfigEntry>("POST", `${DB}/backups/configs`, {
    kind: "database",
    scope: "database",
    databaseName: "db",
    schedule: "0 3 * * *",
    storageProviderId,
    path: "shop/db",
  });
}

beforeEach(async () => {
  ({ context, ssh } = await startPanel());
  admin = await setupAdmin(context.app);
  receiveProviders(context.deps, context.deps.db, [
    destination("offsite", "Offsite"),
    destination("archive", "Archive"),
  ]);
  connectGithub("octo");
  engine = await joinNode({ context, ssh }, admin, "front");
  await send("POST", "/api/v1/projects", { name: "shop" });
  await send("POST", "/api/v1/projects/shop/databases", { name: "db", engine: "postgres", node: "front" });
});

afterEach(async () => {
  await context.close();
  await engine.close();
});

describe("the panel's own credentials", () => {
  it("are on no node before somebody gives them", async () => {
    expect(await given()).toEqual({
      github: { login: "octo", given: false },
      destinations: [
        { id: "archive", name: "Archive", given: false },
        { id: "offsite", name: "Offsite", given: false },
      ],
    });
    expect(held()).toEqual(NOTHING);
    const offered = await send<StorageProviderOptions>("GET", `${DB}/backups/destinations`);
    expect(offered.body.options.map(({ name }) => name)).toEqual(["Local Disk"]);
  });

  it("are there once given, and only those", async () => {
    const { status, body } = await give(false, ["offsite"]);
    expect(status).toBe(200);
    expect(body.details?.credentials.destinations.filter((one) => one.given).map(({ id }) => id)).toEqual([
      "offsite",
    ]);
    const offered = await send<StorageProviderOptions>("GET", `${DB}/backups/destinations`);
    expect(offered.body.options.map(({ name }) => name)).toEqual(["Local Disk", "Offsite"]);
    expect(held()).toEqual({ destinations: [`Offsite: ${PASSWORD}`], github: null });
    expect((await backUpTo("offsite")).status).toBe(201);

    await give(true, ["offsite"]);
    await holds({ destinations: [`Offsite: ${PASSWORD}`], github: TOKEN });
    const { body: log } = await send<ActionPage>("GET", "/api/v1/actions?type=node.credentials");
    expect(log.items.map(({ title }) => title)).toEqual([
      "Give the node front access to the GitHub account octo",
      "Give the node front access to Offsite",
    ]);
  });

  it("go when they are taken back, and the backups that went there stop", async () => {
    await give(true, ["offsite", "archive"]);
    await backUpTo("offsite");
    await holds({ destinations: [`Archive: ${PASSWORD}`, `Offsite: ${PASSWORD}`], github: TOKEN });
    await give(false, ["archive"]);
    await holds({ destinations: [`Archive: ${PASSWORD}`], github: null });
    const { body } = await send<BackupsDocument>("GET", `${DB}/backups`);
    expect(body.configs.map(({ enabled, storageProviderId }) => [enabled, storageProviderId])).toEqual([
      [false, null],
    ]);
    const { body: log } = await send<ActionPage>("GET", "/api/v1/actions?type=node.credentials");
    expect(log.items[0]?.title).toBe(
      "Take back from the node front its access to the GitHub account octo, Offsite",
    );
  });

  it("follow a change of the token, and not a change of account", async () => {
    await give(true, []);
    receiveGithubToken(context.deps, { token: "ghp_renewed", login: "octo", method: "token" });
    nodesOf(context.deps).changed();
    await holds({ destinations: [], github: "ghp_renewed" });
    connectGithub("somebody-else");
    nodesOf(context.deps).changed();
    await holds(NOTHING);
    expect((await given())?.github).toEqual({ login: "somebody-else", given: false });
  });

  it("are given by an administrator only, and are ones this panel has", async () => {
    const keeper = await signInMember(context.app, admin, "keep@example.com", [
      { project: "shop", role: "maintainer" },
    ]);
    expect((await give(true, [], keeper)).status).toBe(403);
    expect(apiErrorOf(await give(false, ["nothing"])).code).toBe("validation_failed");
    expect(apiErrorOf(await give(false, ["local-disk"])).code).toBe("validation_failed");
    receiveGithubToken(context.deps, null);
    expect(apiErrorOf(await give(true, [])).code).toBe("github_not_connected");
    expect(held()).toEqual(NOTHING);
    // What a node holds is nobody else's business either.
    const { body } = await send<ManagedNode>("GET", FRONT, undefined, keeper);
    expect(body.details).toBeNull();
  });
});

describe("a node that was not given something", () => {
  it("says who can, rather than that it doesn't exist", async () => {
    expect(apiErrorOf(await backUpTo("offsite")).code).toBe("destination_not_given");
    const server = await send("PUT", `${FRONT}/server/backup`, {
      enabled: true,
      providerId: "offsite",
      time: "03:00",
      keepDaily: 7,
      keepWeekly: 4,
      keepMonthly: 6,
    });
    expect(apiErrorOf(server).code).toBe("destination_not_given");

    const web = "/api/v1/projects/shop/services/web";
    await send("POST", "/api/v1/projects/shop/services", { name: "web", node: "front" });
    await send("PUT", `${web}/source`, { type: "github", repository: "octo/web", ref: "main", path: "/" });
    expect((await send<SourceSettings>("GET", `${web}/source`)).body.githubConfigured).toBe(false);
    const hook = await send("PUT", `${web}/source/auto-deploy`, { enabled: true });
    expect(apiErrorOf(hook).code).toBe("github_not_given");
  });
});

describe("a server that leaves", () => {
  const remove = () => send<RemovedNode>("DELETE", FRONT, { confirm: "front" });

  it("hands back what it was given", async () => {
    await give(true, ["offsite"]);
    await backUpTo("offsite");
    await holds({ destinations: [`Offsite: ${PASSWORD}`], github: TOKEN });
    expect((await remove()).body.keyRemoved).toBe(true);
    expect(held()).toEqual(NOTHING);
  });

  it("does not take it again from what the panel had sent before", async () => {
    await give(true, ["offsite"]);
    const node = await nodeOf(context, admin, "front");
    const late = linkState.parse(buildState(context.deps, node.id));
    expect(late.storageProviders).toHaveLength(1);
    const { client } = nodesOf(context.deps).find(node.id) ?? {};
    const tell = (method: string, path: string, body?: unknown) =>
      client?.send({
        method,
        path: `/api/v1/link/${path}`,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        actor: { kind: "panel" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    expect((await tell("PUT", "state", late))?.statusCode).toBe(204);
    expect(held().github).toBe(TOKEN);
    expect((await tell("POST", "leave"))?.statusCode).toBe(204);
    expect((await tell("PUT", "state", late))?.statusCode).toBe(409);
    expect(held()).toEqual(NOTHING);
  });

  it("keeps it for as long as it can't be told, and drops it when it becomes a panel again", async () => {
    await give(true, ["offsite"]);
    await holds({ destinations: [`Offsite: ${PASSWORD}`], github: TOKEN });
    ssh.servers.clear();
    ssh.cut("203.0.113.7");
    await waitForNode(context, admin, "front", "unreachable");
    expect((await remove()).body.keyRemoved).toBe(false);
    expect(held().github).toBe(TOKEN);

    const { deps } = engine.context;
    forgetPanel(deps);
    expect(held().github).toBe(TOKEN);
    // Started again by `install.sh --leave`, with no panel to answer to.
    forgetPanel({ ...deps, config: { ...deps.config, link: null } });
    expect(held()).toEqual(NOTHING);
    expect(deps.db.select().from(users).all()).toEqual([]);
    expect(findService(deps.db, "shop", "db")).toBeDefined();
  });
});
