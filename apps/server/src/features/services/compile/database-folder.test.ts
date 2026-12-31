import type { MountSpec } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { appServiceSpec } from "../spec";
import { compileService } from ".";
import { databaseFolder, neverTwoAtOnce } from "./database-folder";

const volume = (mountPath: string): MountSpec => ({ type: "volume", name: "data", mountPath });
const folder = (mountPath: string): MountSpec => ({
  type: "bind",
  hostPath: "/srv/data",
  mountPath,
  acknowledgeRisk: false,
});
const file = (mountPath: string): MountSpec => ({ type: "file", mountPath, content: "" });

const found = (image: string | null, ...mounts: MountSpec[]) =>
  databaseFolder(
    appServiceSpec.parse({
      source:
        image === null
          ? { type: "git", url: "https://git.example/team/db.git", ref: "main", path: "", webhookId: null }
          : { type: "image", image, username: null, sealedPassword: null },
      mounts,
    }),
  );

describe("where an app keeps the files of a database server", () => {
  it.each([
    ["mysql:8.4", "/var/lib/mysql"],
    ["mariadb:11.8", "/var/lib/mysql"],
    ["postgres:17.6", "/var/lib/postgresql/data"],
    ["postgres:18.6", "/var/lib/postgresql"],
    ["mongo:8", "/data/db"],
    ["gvenzl/oracle-free:23", "/opt/oracle/oradata"],
    ["mcr.microsoft.com/mssql/server:2022-latest", "/var/opt/mssql"],
    ["timescale/timescaledb-ha:pg17", "/home/postgres/pgdata/data"],
    ["getmeili/meilisearch:v1.20", "/meili_data"],
    ["registry.example:5000/team/our-own-base:3", "/var/lib/mysql"],
  ])("is known for %s from where its volume is", (image, path) => {
    expect(found(image, volume(path))).toBe(path);
    expect(found(image, folder(path))).toBe(path);
    expect(found(image, volume("/logs"), volume(path))).toBe(path);
  });

  it("is known for one that is built here too", () => {
    expect(found(null, volume("/var/lib/postgresql/data"))).toBe("/var/lib/postgresql/data");
    expect(found(null, volume("/data"))).toBeNull();
  });

  it.each([
    "redis:7.4-alpine",
    "redis",
    "valkey/valkey:8",
    "docker.io/library/redis:7.4@sha256:aaaa",
    "registry.example:5000/redis",
  ])("takes the name of the image, such as %s, where the folder says nothing", (image) => {
    expect(found(image, volume("/data"))).toBe("/data");
    expect(found(image, volume("/data/dump"))).toBe("/data/dump");
    expect(found(image, volume("/logs"))).toBeNull();
  });

  it("is nowhere for an app with files of its own, nor for a database that keeps nothing", () => {
    expect(found("nginx:1.30", volume("/data"))).toBeNull();
    expect(found("team/redis-exporter:1", volume("/data"))).toBeNull();
    expect(found("team/site:1", volume("/var/www/html/sites/default/files"))).toBeNull();
    expect(found("team/site:1", volume("/var/lib/mysql-files"))).toBeNull();
    expect(found("mysql:8.4")).toBeNull();
    expect(found("mysql:8.4", file("/var/lib/mysql/my.cnf"))).toBeNull();
  });
});

describe("what Docker is given again of such an app", () => {
  /** As a panel that didn't know the rule compiled it. */
  const deployed = (image: string, ...mounts: MountSpec[]) => {
    const spec = appServiceSpec.parse({
      source: { type: "image", image, username: null, sealedPassword: null },
      mounts,
    });
    const { swarmSpec } = compileService({
      project: { name: "shop" },
      service: { name: "db", spec, id: "s1" },
      domains: [],
      dataDir: "/etc/opsifier",
      forceUpdate: 0,
    });
    if (swarmSpec === null) {
      throw new Error("Nothing to run.");
    }
    return { ...swarmSpec, UpdateConfig: { ...swarmSpec.UpdateConfig, Order: "start-first" as const } };
  };
  const orderOf = (...args: Parameters<typeof neverTwoAtOnce>) => neverTwoAtOnce(...args).UpdateConfig?.Order;

  it("stops first, whatever it was deployed to do, and is the same for the rest", () => {
    const before = deployed("mysql:8.4", volume("/var/lib/mysql"));
    const after = neverTwoAtOnce(before);
    expect(after).toEqual({ ...before, UpdateConfig: { ...before.UpdateConfig, Order: "stop-first" } });
    expect(before.UpdateConfig.Order).toBe("start-first");
    expect(orderOf(deployed("mysql:8.4", folder("/var/lib/mysql")))).toBe("stop-first");
  });

  it("goes by the names of its image too, which may only be there by its id", () => {
    const redis = deployed("redis:7.4", volume("/data"));
    expect(orderOf(redis)).toBe("stop-first");
    const { TaskTemplate } = redis;
    const ContainerSpec = { ...TaskTemplate.ContainerSpec, Image: `sha256:${"a".repeat(64)}` };
    const byId = { ...redis, TaskTemplate: { ...TaskTemplate, ContainerSpec } };
    expect(orderOf(byId)).toBe("start-first");
    expect(orderOf(byId, ["redis:7.4"])).toBe("stop-first");
  });

  it("is left as it was for any other app, and for a file that the panel writes there", () => {
    const site = deployed("team/site:1", volume("/var/www/html/files"));
    expect(neverTwoAtOnce(site)).toBe(site);
    expect(orderOf(deployed("team/site:1", file("/var/lib/mysql/my.cnf")))).toBe("start-first");
    expect(orderOf(deployed("team/site:1"))).toBe("start-first");
  });
});
