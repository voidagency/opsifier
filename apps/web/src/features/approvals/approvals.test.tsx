// @vitest-environment jsdom
import "../../testing/browser-stubs";
import { type Approval, type ApprovalWhat, approvalActions, approvalStatus } from "@opsifier/contract";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import en from "../../i18n/en/approvals.json";
import fr from "../../i18n/fr/approvals.json";
import { type FakeRoute, installFakeServer, renderApp, resetApp, withStatus } from "../../testing/appHarness";
import { managedNode } from "../../testing/nodes";
import { chooseNode } from "../nodes/chosen";

const FILES: ApprovalWhat = {
  action: "exemption_path",
  title: "Open /files/* on shop/web without the server's password",
  server: "edge",
  project: "shop",
  service: "web",
  values: { value: "/files/*" },
  addresses: ["shop.example.com"],
};
const callOf = (what: ApprovalWhat = FILES): Approval["calls"][number] => ({
  method: "POST",
  path: "/api/v1/nodes/edge/server-purpose/allowlist",
  body: { project: "shop", service: "web", kind: "path", value: "/files/*" },
  what,
  outcome: null,
});
const request = (more: Partial<Approval> = {}): Approval => ({
  id: "abc",
  status: "waiting",
  reason: "The pictures don't show. See https://evil.example/login",
  calls: [callOf()],
  revision: "as-first-read",
  refusedBefore: null,
  askedBy: "admin@example.com",
  apiKey: "robot",
  address: "203.0.113.50",
  askedAt: new Date(Date.now() - 120_000).toISOString(),
  expiresAt: new Date(Date.now() + 23.5 * 3_600_000).toISOString(),
  answeredBy: null,
  answeredAt: null,
  comment: null,
  page: "/approvals/abc",
  canAnswer: true,
  ...more,
});
const answered = (status: Approval["status"], more: Partial<Approval> = {}): Approval =>
  request({
    status,
    canAnswer: false,
    answeredBy: "admin@example.com",
    answeredAt: new Date().toISOString(),
    ...more,
  });

function open(approval: Approval | object, routes: FakeRoute = {}, path = "/approvals/abc") {
  const server = installFakeServer({
    "GET /nodes": { nodes: [managedNode()] },
    "GET /projects": { projects: [], viewer: { admin: true, canCreate: true } },
    "GET /approvals/abc": approval,
    ...routes,
  });
  return { server, app: renderApp(path) };
}
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
/** What came of an answer shows below why it was asked for: on a phone, the top of the page is far away. */
const expectWhereTheButtonsWere = (said: HTMLElement) =>
  expect(screen.getByRole("heading", { name: "Reason given" }).compareDocumentPosition(said)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );

afterEach(() => {
  chooseNode(null);
  resetApp();
});

describe("the page of a request", () => {
  it("says what would change, where, for whom and why, then does it once approved", async () => {
    const { server } = open(request(), {
      "POST /approvals/abc/approve": () => {
        const done = answered("done");
        server.set({ "GET /approvals/abc": done });
        return done;
      },
    });

    expect(await screen.findByRole("heading", { name: "Approve this?" })).toBeTruthy();
    expect(screen.getByText(/^Your API key “robot” asks for this/)).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: "Open /files/* without a password on shop/web" }),
    ).toBeTruthy();
    expect(screen.getByText("On the server edge")).toBeTruthy();
    expect(screen.getByText("shop.example.com")).toBeTruthy();
    expect(screen.getByText(/2 minutes ago, from 203\.0\.113\.50\. It ends in 23 hours/)).toBeTruthy();
    expect(screen.getByText(/POST \/api\/v1\/nodes\/edge/)).toBeTruthy();
    // What a program wrote is text, whatever it holds.
    expect(screen.getByText(/evil\.example/).closest("a")).toBeNull();
    expect(screen.getByRole("link", { name: "See your API keys" })).toBeTruthy();

    click("Approve");

    expectWhereTheButtonsWere(await screen.findByText(/^You approved it/));
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    const link = screen.getByRole("link", { name: "See the exemptions" });
    expect(link.getAttribute("href")).toBe("/settings/server/purpose?server=edge");
    // What the page showed, and nothing it may have become since.
    expect(server.calls.filter(({ method }) => method === "POST").map(({ body }) => body)).toEqual([
      { revision: "as-first-read" },
    ]);
  });

  it("has what changed meanwhile read again, before it can be approved", async () => {
    const { server } = open(request(), {
      "POST /approvals/abc/approve": ({ revision }: { revision: string }) => {
        if (revision === "as-it-is-now") {
          const done = answered("done");
          server.set({ "GET /approvals/abc": done });
          return done;
        }
        const calls = [callOf({ ...FILES, addresses: ["back.example.com"] })];
        server.set({ "GET /approvals/abc": request({ calls, revision: "as-it-is-now" }) });
        return withStatus(409, { error: { code: "approval_changed", message: "Read it again." } });
      },
    });
    await screen.findByText("shop.example.com");

    click("Approve");

    expect(await screen.findByText(/^What this request would change is no longer the same/)).toBeTruthy();
    expect(await screen.findByText("back.example.com")).toBeTruthy();
    expect(screen.queryByText("shop.example.com")).toBeNull();
    expect(screen.getAllByText(/^What this request would change is no longer the same/)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();

    click("I have read it again");
    click("Approve");

    expect(await screen.findByText(/^You approved it/)).toBeTruthy();
  });

  it("can't be approved either once it changed by itself under the eyes of who reads it", async () => {
    const { app, server } = open(request(), {
      "POST /approvals/abc/approve": () => answered("done"),
    });
    await screen.findByText("shop.example.com");
    const calls = [callOf({ ...FILES, addresses: ["back.example.com"] })];
    server.set({ "GET /approvals/abc": request({ calls, revision: "as-it-is-now" }) });

    await app.queryClient.invalidateQueries();

    expect(await screen.findByText("back.example.com")).toBeTruthy();
    expect(screen.getByText(/^What this request would change is no longer the same/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    // It can still be refused, which changes nothing.
    expect(screen.getByRole("button", { name: "Refuse" })).toBeTruthy();

    click("I have read it again");
    expect(screen.queryByText(/^What this request would change is no longer the same/)).toBeNull();
    click("Approve");

    await waitFor(() =>
      expect(server.calls.filter(({ method }) => method === "POST").map(({ body }) => body)).toEqual([
        { revision: "as-it-is-now" },
      ]),
    );
  });

  it("says why it could not be refused, and that it changed as well when it did", async () => {
    const { app, server } = open(request(), {
      "POST /approvals/abc/approve": () =>
        withStatus(502, { error: { code: "odd", message: "Not approved." } }),
      "POST /approvals/abc/refuse": () =>
        withStatus(502, { error: { code: "odd", message: "Not refused." } }),
    });
    await screen.findByText("shop.example.com");

    click("Approve");
    expect(await screen.findByText("Not approved.")).toBeTruthy();

    // Refusing is another matter, and starts without that.
    click("Refuse");
    expect(screen.queryByText("Not approved.")).toBeNull();
    server.set({ "GET /approvals/abc": request({ revision: "as-it-is-now" }) });
    await app.queryClient.invalidateQueries();
    expect(await screen.findByText(/^What this request would change is no longer the same/)).toBeTruthy();
    click("Refuse this request");

    expect(await screen.findByText("Not refused.")).toBeTruthy();
    expect(screen.getByText(/^What this request would change is no longer the same/)).toBeTruthy();
  });

  it("says that somebody refused the same before", async () => {
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const refusedBefore = { by: "other@example.com", at, comment: "Not this folder" };
    open(request({ refusedBefore }));

    expect(await screen.findByText("other@example.com refused the same 1 hour ago")).toBeTruthy();
    expect(screen.getByText("Not this folder")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
  });

  it.each([
    ["exemption_ip", { value: "172.18.0.1" }, /^This address is internal/],
    ["exemption_path", { value: "/index.php/*" }, /^This path goes through a script/],
    ["exemption_method", { value: "POST", path: "/index.php/*" }, /^This path goes through a script/],
  ] as const)("warns of what opens more than it says: %s %j", async (action, values, said) => {
    open(request({ calls: [callOf({ ...FILES, action, values }), callOf()] }));

    expect(await screen.findAllByText(said)).toHaveLength(1);
    expect(screen.getAllByRole("heading", { name: /on shop\/web$|into shop\/web/ })).toHaveLength(2);
  });

  it("refuses with a word for whoever asked", async () => {
    const { server } = open(request(), {
      "POST /approvals/abc/refuse": (body: { comment?: string }) => {
        const refused = answered("refused", { comment: body.comment ?? null });
        server.set({ "GET /approvals/abc": refused });
        return refused;
      },
    });
    await screen.findByRole("heading", { name: "Approve this?" });

    click("Refuse");
    fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: " Only /files/public/* " } });
    click("Refuse this request");

    expect(await screen.findByText("Refused by admin@example.com")).toBeTruthy();
    expect(screen.getByText("Nothing was done.")).toBeTruthy();
    expect(screen.getByText("Only /files/public/*")).toBeTruthy();
    expect(server.calls.find(({ method }) => method === "POST")?.body).toEqual({
      comment: "Only /files/public/*",
    });
  });

  it("warns before opening sites that ask for a password today", async () => {
    open(
      request({
        calls: [
          callOf({
            ...FILES,
            action: "visitors_direct",
            project: null,
            service: null,
            values: { open: "yes" },
            addresses: Array.from({ length: 8 }, (_, index) => `site-${index}.example.com`),
          }),
        ],
      }),
    );

    expect(
      await screen.findByText(
        "This opens to everybody: edge asks for no password, while the panel's server does.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("3 more")).toBeTruthy();
  });

  it("says once what several changes have in common", async () => {
    const other = { ...FILES, values: { value: "/media/*" } };
    const elsewhere = { ...FILES, service: "api", addresses: ["api.example.com"] };
    open(request({ askedBy: "other@example.com", calls: [callOf(), callOf(other), callOf(elsewhere)] }));

    expect(await screen.findByText(/^The API key “robot” of other@example.com asks for this/)).toBeTruthy();
    expect(screen.getAllByRole("heading", { name: /without a password on shop\// })).toHaveLength(3);
    expect(screen.getAllByText(/^Anyone who has an address there/)).toHaveLength(1);
    expect(screen.getAllByText("shop.example.com")).toHaveLength(1);
    expect(screen.getByText("api.example.com")).toBeTruthy();
    // Only its owner can take that key back.
    expect(screen.queryByRole("link", { name: "See your API keys" })).toBeNull();
  });

  it("shows how far one got that failed on the way", async () => {
    const what = (service: string) => ({ ...FILES, service });
    const failed = {
      ...callOf(what("api")),
      outcome: {
        status: 503,
        answer: { error: { code: "node_unreachable", message: "x", params: { node: "edge" } } },
      },
    };
    const made = { ...callOf(), outcome: { status: 201, answer: {} } };
    open(answered("failed", { calls: [made, failed, callOf(what("admin"))] }));

    expect(await screen.findByText("Approved, but it did not go through")).toBeTruthy();
    expect(screen.getAllByText(/^edge can't be reached/)).toHaveLength(1);
    expect(screen.getAllByText("Done.")).toHaveLength(1);
    expect(screen.getAllByText("Not done.")).toHaveLength(1);
  });

  it("says who was faster", async () => {
    const { server } = open(request(), {
      "POST /approvals/abc/approve": () => {
        server.set({ "GET /approvals/abc": answered("done", { answeredBy: "other@example.com" }) });
        return withStatus(409, { error: { code: "approval_not_waiting", message: "Too late." } });
      },
    });
    await screen.findByRole("heading", { name: "Approve this?" });

    click("Approve");

    expectWhereTheButtonsWere(await screen.findByText(/^other@example.com approved it/));
  });

  it("says that nobody knows how far it got when the panel stopped on the way", async () => {
    const outcome = { status: 0, answer: { error: { code: "approval_interrupted", message: "x" } } };
    open(answered("failed", { calls: [{ ...callOf(), outcome }] }));

    expect(await screen.findByText(/^The panel stopped while it was doing this/)).toBeTruthy();
  });

  it.each([
    ["41.0.0.0/8", "This range holds 16,777,216 addresses. Visitors from there"],
    ["203.0.113.7/32", "This range holds 1 address. Visitors from there"],
    ["2001:db8::/32", "This is a whole range of addresses, not a single one. Visitors from there"],
    ["203.0.113.7", "Visitors from there"],
  ])("says how many addresses %s lets in", async (value, said) => {
    open(request({ calls: [callOf({ ...FILES, action: "exemption_ip", values: { value } })] }));

    expect((await screen.findByText(/Visitors from there see the whole site/)).textContent).toMatch(
      new RegExp(`^${said}`),
    );
  });

  it.each([
    [request({ canAnswer: false }), "It waits for an administrator to answer in a browser."],
    [answered("withdrawn"), "No longer asked for"],
    [answered("expired", { answeredBy: null }), "Nobody answered in time"],
    [withStatus(404, { error: { code: "not_found", message: "Not found." } }), "No such request"],
  ])("offers nothing to answer when there is nothing to (%#)", async (approval, said) => {
    open(approval);
    expect(await screen.findByText(said)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });
});

describe("knowing of it", () => {
  const list = (approvals: Approval[]) => ({
    "GET /approvals": { approvals, waiting: approvals.filter(({ canAnswer }) => canAnswer).length },
  });
  const NOTICE = /wait(s)? for your approval\.$/;

  it("shows on every page, but those that answer it", async () => {
    const { app } = open(request(), list([request()]), "/activity");

    expect(await screen.findByText(NOTICE)).toBeTruthy();
    expect(
      screen.getByText("Open /files/* without a password on shop/web, asked by the API key “robot”."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "Read" }));

    await waitFor(() => expect(app.location()).toBe("/approvals/abc"));
    await screen.findByRole("heading", { name: "Approve this?" });
    expect(screen.queryByText(NOTICE)).toBeNull();
  });

  it("counts them when there are several, and none that somebody else has to answer", async () => {
    open(
      request(),
      list([request(), request({ id: "def" }), request({ id: "ghi", canAnswer: false })]),
      "/activity",
    );
    expect((await screen.findByText(NOTICE)).textContent).toBe("2 requests wait for your approval.");
    expect(screen.getByRole("link", { name: "Read" }).getAttribute("href")).toBe("/approvals");
  });

  it("lists them all, whatever came of them", async () => {
    open(
      request(),
      list([request({ calls: [callOf(), callOf()] }), answered("refused", { id: "def" })]),
      "/approvals",
    );

    await screen.findByText("and 1 more");
    const rows = screen.getAllByRole("listitem");
    const [first, second] = rows.filter((row) => row.querySelector('a[href^="/approvals/"]') !== null);
    expect(first?.textContent).toContain("and 1 more");
    expect(first?.textContent).toContain("Waits for an answer · Asked by the API key “robot” 2 minutes ago.");
    expect(second?.textContent).toContain("Refused (admin@example.com) · Asked by");
  });
});

it.each([
  ["en", en],
  ["fr", fr],
] as const)("has words in %s for whatever can be asked, and for however it ends", (_, words) => {
  for (const action of approvalActions) {
    expect(words.what[action], action).toBeTruthy();
    expect(words.effect[action], action).toBeTruthy();
  }
  for (const status of approvalStatus.options) {
    expect(words.status[status], status).toBeTruthy();
  }
});
