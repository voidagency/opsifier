import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActionEntry, HeldMessages, MailboxState, ServiceDetail } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { apiErrorOf } from "../../testing/harness";
import { impersonate } from "../../testing/nodes";
import { findNodeService } from "../nodes/directory";
import { operationPath } from "../project-duplicate/link";
import { useShop } from "../project-move/shop-testing";
import { findProject } from "../projects/repo";
import { findService, listServiceRecords } from "../services/repo";

const shop = useShop();
const MESSAGE = "1767000000000-00000001";

/** `shop-testing` has every server run its helpers in this one. */
const PANEL_IMAGE = "opsifier/helper:test";
const takeImages = () => {
  for (const server of ["main", "south", "west"]) {
    shop.servers.on(server).docker.addLocalImage(PANEL_IMAGE);
  }
};

async function makeMailbox(node?: string, name = "mail"): Promise<void> {
  const { activeAction } = await shop.servers.ask<ServiceDetail>("POST", "/projects/shop/mailboxes", {
    name,
    ...(node === undefined ? {} : { node }),
  });
  const { status, log } = await shop.servers.finished(activeAction?.id ?? "");
  expect(status, log).toBe("succeeded");
}

function receive(server: string): void {
  const folder = join(shop.servers.on(server).dataDir, "projects", "shop", "mail", "volumes", "messages");
  mkdirSync(folder, { recursive: true });
  const about = { from: "site@example.com", to: ["a@example.com"], port: 587, hello: "web" };
  writeFileSync(join(folder, `${MESSAGE}.json`), JSON.stringify(about));
  writeFileSync(join(folder, `${MESSAGE}.eml`), "Subject: Order\r\nTo: a@example.com\r\n\r\nThanks");
}

const aliasesOn = async (server: string, name: string) =>
  (await shop.servers.on(server).docker.inspectService(name))?.spec.TaskTemplate.Networks?.[0]?.Aliases ?? [];
const read = (path = "") =>
  shop.servers.ask<MailboxState>("GET", `/projects/shop/services/mail/mailbox${path}`);

describe("a mailbox on a node", () => {
  it("is made there, and read through the panel", async () => {
    takeImages();
    await shop.makeApp("web", "SMTP_HOST=smtp.example.com", "south");
    await makeMailbox("south");
    receive("south");

    expect(await aliasesOn("south", "shop_mail")).toContain("smtp.example.com");
    expect(await read()).toMatchObject({ hosts: ["smtp.example.com"], total: 1 });
    const held = await shop.servers.ask<HeldMessages>("GET", "/projects/shop/services/mail/mailbox/messages");
    expect(held.messages).toMatchObject([{ id: MESSAGE, subject: "Order" }]);
  });

  it("is made on the server that runs what can send mail, when nobody says where", async () => {
    takeImages();
    // A database sends none, so the one on the panel's own server is no reason to make it there.
    await shop.makeDatabase("db");
    await shop.makeApp("web", "SMTP_HOST=smtp.example.com", "south");
    await makeMailbox();

    expect(findNodeService(shop.panelDb(), "shop", "mail")).toBeDefined();
    expect(findService(shop.panelDb(), "shop", "mail")).toBeUndefined();
    expect(await aliasesOn("south", "shop_mail")).toContain("smtp.example.com");
    expect((await read()).hosts).toEqual(["smtp.example.com"]);

    // Said in so many words, the panel's own server is one like the others.
    await makeMailbox("main", "mail-2");
    expect(findService(shop.panelDb(), "shop", "mail-2")).toBeDefined();
  });

  it("stays on the panel's own server when something there can send mail too", async () => {
    takeImages();
    await shop.makeApp("web", "SMTP_HOST=smtp.example.com", "south");
    await shop.makeApp("docs", "SMTP_HOST=relay.example.com");
    await makeMailbox();
    expect(findService(shop.panelDb(), "shop", "mail")).toBeDefined();
    expect((await read()).hosts).toEqual(["relay.example.com"]);
  });

  it("is not made until somebody says where, for a project on several other servers", async () => {
    await shop.makeApp("web", "SMTP_HOST=smtp.example.com", "south");
    await shop.makeApp("docs", "SMTP_HOST=smtp.example.com", "west");
    const refused = await shop.servers.send("POST", "/projects/shop/mailboxes", { name: "mail" });
    expect(refused.status).toBe(400);
    expect(apiErrorOf(refused)).toMatchObject({
      code: "mailbox_server_needed",
      params: { project: "shop", nodes: "west, south" },
    });
    expect(findService(shop.panelDb(), "shop", "mail")).toBeUndefined();
  });

  it("goes with its project to another server, messages included, with nothing built", async () => {
    takeImages();
    await shop.makeApp("web", "SMTP_HOST=smtp.example.com");
    await makeMailbox();
    receive("main");

    const action = await shop.servers.move("south");
    expect(action.error, action.log).toBeNull();
    expect(action.log).not.toMatch(/mail.*(?:built again|rebuilt)/i);
    expect(await shop.isUp("south", "mail")).toBe(true);
    expect(await aliasesOn("south", "shop_mail")).toContain("smtp.example.com");
    expect((await read()).total).toBe(1);
  });
});

describe("holding the mail of a copy that is on several servers", () => {
  const duplicated = async () => {
    const { id } = await shop.servers.ask<ActionEntry>("POST", "/projects/shop/duplicate", {
      name: "stage",
      data: "none",
      holdMail: true,
    });
    return shop.servers.finished(id);
  };

  it("has a mailbox on each, since a name is only answered to on the network of its server", async () => {
    takeImages();
    await shop.makeApp("web", "SMTP_HOST=smtp.example.com");
    await shop.makeApp("docs", "MAILER_DSN=smtp://u:p@relay.example.com:25", "south");

    const action = await duplicated();
    expect(action.error, action.log).toBeNull();
    const order = [...action.log.matchAll(/Deploying (\S+)/g)].map(([, name]) => name);
    expect(order.slice(0, 2).sort()).toEqual(["mail", "mail-2"]);
    const held = Object.fromEntries(
      ["main", "south"].map((server) => [
        server,
        listServiceRecords(shop.servers.on(server).deps.db, "stage").flatMap(
          ({ spec }) => spec.mailbox?.hosts ?? [],
        ),
      ]),
    );
    expect(held).toEqual({ main: ["smtp.example.com"], south: ["relay.example.com"] });
    expect(findService(shop.panelDb(), "shop", "mail")).toBeUndefined();
  });

  it("copies nothing when a server would leave the copy without one", async () => {
    await shop.makeApp("docs", "SMTP_HOST=smtp.example.com", "south");
    const south = shop.servers.engines.get("south");
    if (south === undefined) {
      throw new Error("No south");
    }
    const services = [
      {
        name: "docs",
        volumes: [],
        isDatabase: false,
        database: false,
        startable: false,
        upload: false,
        deploy: true,
        reachesServer: false,
        outside: false,
        published: false,
        formerNames: [],
        mailbox: null,
        notes: [],
      },
    ];
    impersonate(south, (path) =>
      path === operationPath("plan")
        ? new Response(`${JSON.stringify({ t: "done", value: { services } })}\n`)
        : undefined,
    );
    const body = { name: "stage", data: "none", holdMail: true };
    const refused = await shop.servers.send("POST", "/projects/shop/duplicate", body);
    expect(refused.status).toBe(409);
    expect(findProject(shop.panelDb(), "stage")).toBeUndefined();
  });
});
