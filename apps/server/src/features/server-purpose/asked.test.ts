import { beforeEach, describe, expect, it } from "vitest";
import { createTestContext, type TestContext } from "../../testing/harness";
import type { AppServiceSpec } from "../services/spec";
import { RELAY_SETTING } from "../site-relay/node-routes";
import { putSetting } from "../system/repo";
import { type AskedAddress, passwordAskedBy } from "./asked";
import { seedProtection } from "./repo";

let context: TestContext;
beforeEach(async () => {
  context = await createTestContext();
});

const address: AskedAddress = { id: "d1", host: "shop.example.com", wildcard: false, redirectTo: null };
const spec = (change: Partial<AppServiceSpec> = {}) =>
  ({ registry: null, basicAuth: [], basicAuthExceptions: [], ...change }) as unknown as AppServiceSpec;
const own = { basicAuth: [{ id: "e1", username: "team", passwordHash: "x", sealedPassword: null }] };
const asked = (change?: Partial<AppServiceSpec>, at = address) =>
  passwordAskedBy(context.deps.db, spec(change), at);

describe("who asks for a password at an address", () => {
  it("is nobody in production, unless the service does", () => {
    expect(asked()).toBeNull();
    expect(asked(own)).toBe("service");
    const spared = { id: "x1", kind: "domain", value: "d1" } as const;
    expect(asked({ ...own, basicAuthExceptions: [spared] })).toBeNull();
    expect(asked({ ...own, basicAuthExceptions: [{ ...spared, value: "d2" }] })).toBe("service");
  });

  it("is the server anywhere else, but for a registry and for what sends people on", () => {
    seedProtection(context.deps.db, "staging", new Date());
    expect(asked()).toBe("server");
    expect(asked({ registry: {} as never })).toBe("service");
    expect(asked({}, { ...address, redirectTo: "example.com" })).toBeNull();
  });

  it("is the panel's server for a name of a node that only comes through it", () => {
    const hold = (direct: boolean, gated = true) =>
      putSetting(
        context.deps.db,
        RELAY_SETTING,
        { certificate: "", gated, hosts: [{ host: "shop.example.com", wildcard: false, direct }] },
        new Date(),
      );
    hold(false);
    expect(asked()).toBe("server");
    hold(false, false);
    expect(asked()).toBeNull();
    hold(true);
    expect(asked()).toBeNull();
  });
});
