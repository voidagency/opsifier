import type { StudioPlace } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { AppError } from "../../core/errors";
import { useShop } from "../project-move/shop-testing";
import { findService } from "../services/repo";
import { listPlaces, requireOwnData, requirePlace } from "./places";

/** The Studio works on the panel's own server: what a copy made on another one is worth, there and once moved. */

const shop = useShop();

const deps = () => shop.servers.context.deps;
const places = async () => (await listPlaces(deps())).map(({ project, service }) => `${project}/${service}`);

/** The name of the service when it can be worked in, otherwise why it can't. */
function asked(place: StudioPlace, field: "inPlaceOf" | "site" = "inPlaceOf"): string {
  try {
    return requirePlace(deps(), place, field).name;
  } catch (error) {
    if (error instanceof AppError) {
      return error.code;
    }
    throw error;
  }
}

async function brought(project: string): Promise<void> {
  const moved = await shop.servers.run("POST", `/projects/${project}/move`, { to: "main", confirm: project });
  expect(moved.error).toBeNull();
  expect(moved.status).toBe("succeeded");
}

describe("a copy made on another server", () => {
  it("can be worked in once it has come to the panel's own, and its original can't", async () => {
    await shop.makeShop("south");
    const copied = await shop.servers.run("POST", "/projects/shop/duplicate", { name: "stage" });
    expect(copied.status).toBe("succeeded");

    expect(await places()).toEqual([]);
    expect(asked({ project: "stage", service: "web" })).toBe("studio_place_elsewhere");
    expect(asked({ project: "stage", service: "web" }, "site")).toBe("studio_place_elsewhere");

    await brought("stage");

    expect(await places()).toEqual(["stage/docs", "stage/web"]);
    expect(asked({ project: "stage", service: "web" })).toBe("web");
    expect(asked({ project: "stage", service: "web" }, "site")).toBe("web");
    expect(asked({ project: "stage", service: "db" })).toBe("studio_place_not_an_app");
    // It calls its database by the name of the original's, which leads to its own.
    const web = findService(deps().db, "stage", "web");
    if (web === undefined) {
      throw new Error("The copy lost its site.");
    }
    await expect(requireOwnData(deps(), web, "site")).resolves.toBeUndefined();

    await brought("shop");

    expect(await places()).toEqual(["stage/docs", "stage/web"]);
    expect(asked({ project: "shop", service: "web" })).toBe("studio_place_not_a_copy");

    // One with a closed network reaches no model, nor the packages of a preview.
    const closed = { name: "closed", closedNetwork: true };
    expect((await shop.servers.run("POST", "/projects/shop/duplicate", closed)).status).toBe("succeeded");
    expect(await places()).toEqual(["stage/docs", "stage/web"]);
    expect(asked({ project: "closed", service: "web" })).toBe("studio_place_closed");
    expect(asked({ project: "closed", service: "web" }, "site")).toBe("studio_place_closed");
  });
});
