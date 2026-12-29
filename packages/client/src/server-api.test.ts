import { expect, it } from "vitest";
import { panelApi } from "./api";
import { PanelClient } from "./http";

/** The API of a panel that answers everything with `{}`, and what it was asked. */
function asked() {
  const calls: string[] = [];
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname, search } = new URL(String(url instanceof Request ? url.url : url));
    calls.push(`${init?.method ?? "GET"} ${pathname}${search}`);
    return new Response("{}", { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const client = new PanelClient({ url: new URL("https://panel.example.com"), apiKey: "for-tests" }, send);
  return { api: panelApi(client), calls };
}

it("asks the panel for its own server's figures", async () => {
  const { api, calls } = asked();
  await api.server.system();
  await api.server.attacks.read(7);
  expect(calls).toEqual(["GET /api/v1/monitor/system", "GET /api/v1/attack-watch?days=7"]);
});

it("asks the panel for the same thing on another server, by its name in the address", async () => {
  const { api, calls } = asked();
  const front = api.server.on("front");
  await front.system();
  await front.attacks.read(7);
  await front.backup.run();
  expect(calls).toEqual([
    "GET /api/v1/nodes/front/monitor/system",
    "GET /api/v1/nodes/front/attack-watch?days=7",
    "POST /api/v1/nodes/front/server/backup/run",
  ]);
});

it("keeps a server's name inside its place in the address", async () => {
  const { api, calls } = asked();
  await api.server.on("../projects").system();
  expect(calls).toEqual(["GET /api/v1/nodes/..%2Fprojects/monitor/system"]);
});
