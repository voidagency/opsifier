import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { call, createTestContext, setupAdmin, TEST_ORIGIN, type TestContext } from "../../testing/harness";
import { findService } from "../services/repo";
import { portsAskedFor, toldIn } from "./ports";

/** What the services of a project are told of one of them, and so where they ask for it. */

let context: TestContext;
let cookie: string;

const api = <T = unknown>(path: string, method = "GET", body?: unknown) =>
  call<T>(context.app, `/api/v1/projects${path}`, { method, body, cookie, origin: TEST_ORIGIN });

beforeEach(async () => {
  context = await createTestContext();
  cookie = await setupAdmin(context.app);
  await api("", "POST", { name: "shop" });
  for (const name of ["front", "edge"]) {
    expect((await api("/shop/services", "POST", { name })).status).toBe(201);
  }
  const { body } = await api<{ domains: Array<{ id: string }> }>("/shop/services/front/domains");
  for (const { id } of body.domains) {
    await api(`/shop/services/front/domains/${id}`, "DELETE");
  }
});
afterEach(() => context.close());

async function asked(): Promise<number[]> {
  const front = findService(context.deps.db, "shop", "front");
  if (front === undefined) {
    throw new Error("The project lost its front.");
  }
  return portsAskedFor(context.deps, front, await toldIn(context.deps, "shop"));
}

describe("the ports a project asks for one of its services at", () => {
  it.each([
    ["FRONT_URL=http://front:3000/fr", [3000]],
    ["FRONT_URL=http://user:word@shop_front:3000", [3000]],
    ["FRONT_URL=http://front", [80]],
    ["FRONT_URL=ws://front/reload", [80]],
    ["FRONT=front:3000", [3000]],
    // Whole addresses first: they say that it is for pages.
    ["METRICS=front:9000\nFRONT_URL=http://front", [80, 9000]],
    ["STATUS=tcp://front:9000/status\nFRONT_URL=http://front", [80]],
    ["FRONT_URL=https://front:8443", []],
    ["FRONT_HOST=front\nFRONT_PORT=3000", [3000]],
    ["FRONTSERVER=shop_front\nFRONTPORT=3000", [3000]],
    ["FRONT_HOST=front\nOTHER_PORT=3000", []],
    // Where the service that has them listens.
    ["HOST=front\nPORT=3000", []],
    ["A=http://front.example.com B=http://my-front:81 C=front-2:82 D=http://front:99999 E=front", []],
  ])("are read in the variables %j", async (env, ports) => {
    expect((await api("/shop/services/edge/environment", "PUT", { env })).status).toBe(200);
    // What it says of itself tells nothing of what the others ask for.
    await api("/shop/services/front/environment", "PUT", { env: "SELF=http://front:5000" });
    expect(await asked()).toEqual(ports);
  });

  it("are read in a Compose file of the project as well", async () => {
    await api("/shop/compose", "POST", { name: "web" });
    const content =
      "services:\n  nginx:\n    image: nginx:1.29\n    command: serve http://front:3100\n    environment:\n      FRONT_HOST: front\n      FRONT_PORT: 3200\n";
    const source = { type: "inline", content };
    expect((await api("/shop/services/web/compose/source", "PUT", source)).status).toBe(200);
    expect(await asked()).toEqual([3100, 3200]);

    const config = "configs:\n  site:\n    content: |\n      location / { proxy_pass http://front:3300; }\n";
    const more = { type: "inline", content: `${content}    configs: [site]\n${config}` };
    expect((await api("/shop/services/web/compose/source", "PUT", more)).status).toBe(200);
    expect(await asked()).toEqual([3100, 3300, 3200]);
  });
});
