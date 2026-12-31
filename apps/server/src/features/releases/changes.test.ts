import { describe, expect, it } from "vitest";
import { diffEffective } from "./changes";

const database = (container: Record<string, unknown>) => ({
  swarm: { Name: "shop_db", TaskTemplate: { ContainerSpec: { Image: "mysql:8.4.5", ...container } } },
});

describe("what a deployment would change", () => {
  it("leaves out how a database is checked, which a new version of the panel may do another way", () => {
    const before = database({ Healthcheck: { Test: ["CMD", "ping"], Interval: 1, Retries: 3 } });
    const after = database({ Healthcheck: { Test: ["CMD-SHELL", "sign in; ping"], Interval: 2 } });
    expect(diffEffective(before, after)).toEqual([]);
  });

  it("leaves out how many files a database may open, which it gets at its next deployment", () => {
    const after = database({ Ulimits: [{ Name: "nofile", Soft: 64_000, Hard: 64_000 }] });
    expect(diffEffective(database({}), after)).toEqual([]);
    expect(diffEffective(after, database({}))).toEqual([]);
  });

  it("leaves out that a database now stops first, as it does from its next restart on", () => {
    const held = (Order: string, Target = "/var/lib/mysql") => ({
      swarm: {
        ...database({ Mounts: [{ Type: "volume", Source: "shop_db_data", Target }] }).swarm,
        UpdateConfig: { Order },
      },
    });
    expect(diffEffective(held("start-first"), held("stop-first"))).toEqual([]);
    expect(diffEffective(held("start-first", "/srv"), held("stop-first", "/srv"))).toEqual([
      expect.objectContaining({ name: "UpdateConfig.Order", before: "start-first", after: "stop-first" }),
    ]);
  });

  it("still names a setting nothing else speaks for", () => {
    const changes = diffEffective(database({}), database({ Init: true }));
    expect(changes).toEqual([{ area: "advanced", name: "Init", kind: "added", before: null, after: "true" }]);
  });
});
