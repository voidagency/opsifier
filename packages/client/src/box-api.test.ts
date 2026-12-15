import type { ServiceDetail } from "@opsifier/contract";
import { describe, expect, it, vi } from "vitest";
import { boxApi } from "./box-api";
import { ClientError } from "./errors";

const SITE = { project: "shop", service: "site" };
const missing = (message: string) => new ClientError("not_found", message, 404);

/** A box whose every call is refused like this, beside what looking the service up answers. */
function refusing(error: unknown, lookUp: () => Promise<Partial<ServiceDetail>>) {
  const look = vi.fn(lookUp);
  const api = boxApi(
    () => Promise.reject(error),
    () => look() as Promise<ServiceDetail>,
  );
  return { api, look };
}

const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error as ClientError,
  );

describe("a call about a box that the panel answers with 404", () => {
  it("says that the service is there and is no box", async () => {
    const { api } = refusing(missing("This service is not a box."), async () => ({ type: "app" }));

    expect(await failureOf(api.detail(SITE))).toMatchObject({
      code: "not_a_box",
      message: "shop/site is not a box.",
      status: 404,
    });
  });

  it("keeps the panel's words for something missing in a box, under a code of its own", async () => {
    const { api } = refusing(missing("This file has no changes to show."), async () => ({ type: "box" }));

    expect(await failureOf(api.repositoryDiff(SITE, "README.md"))).toMatchObject({
      code: "not_in_box",
      message: "This file has no changes to show.",
      status: 404,
    });
  });

  it("is passed on as it is when the service can't be seen either", async () => {
    const error = missing("This service does not exist.");
    const { api } = refusing(error, () => Promise.reject(error));

    expect(await failureOf(api.detail(SITE))).toBe(error);
  });

  it("is passed on as it is when the panel has no such operation, with nothing else asked", async () => {
    const error = missing("Not found.");
    const { api, look } = refusing(error, async () => ({ type: "box" }));

    expect(await failureOf(api.dependencies(SITE))).toBe(error);
    expect(look).not.toHaveBeenCalled();
  });

  it("is the only answer looked into", async () => {
    const error = new ClientError("not_deployed", "Deploy this box first.", 409);
    const { api, look } = refusing(error, async () => ({ type: "box" }));

    expect(await failureOf(api.checkDependencies(SITE))).toBe(error);
    expect(look).not.toHaveBeenCalled();
  });
});
