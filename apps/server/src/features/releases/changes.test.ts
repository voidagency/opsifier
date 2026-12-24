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

  it("still names a setting nothing else speaks for", () => {
    const changes = diffEffective(database({}), database({ Init: true }));
    expect(changes).toEqual([{ area: "advanced", name: "Init", kind: "added", before: null, after: "true" }]);
  });
});
