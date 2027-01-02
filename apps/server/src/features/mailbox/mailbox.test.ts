import { chmod, mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ActionEntry,
  CallerIdentity,
  CreatedApiKey,
  HeldMessageDetail,
  HeldMessages,
  MailArrivals,
  MailboxState,
  ServiceDetail,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiErrorOf, call } from "../../testing/harness";
import { type DatabaseTestContext, PROJECT, setupDatabaseTests } from "../databases/testing";
import { findService } from "../services/repo";
import { serviceDir } from "../services/service";

const PANEL_IMAGE = "opsifier:test";
const MAILBOX = `/projects/${PROJECT}/services/mail/mailbox`;
let test: DatabaseTestContext;

const specOf = (project: string, name: string) => findService(test.context.deps.db, project, name)?.spec;
const swarmOf = async (name: string) => (await test.context.docker.inspectService(name))?.spec;
const aliasesOf = async (name: string) => (await swarmOf(name))?.TaskTemplate.Networks?.[0]?.Aliases ?? [];
const folderOf = (name = "mail") => join(serviceDir(test.context.deps, PROJECT, name), "volumes", "messages");

async function makeApp(name: string, variables: string): Promise<void> {
  const created = await test.api(`/projects/${PROJECT}/services`, "POST", { type: "app", name });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const source = { image: "nginx:alpine" };
  expect((await test.api(`/projects/${PROJECT}/services/${name}/source`, "PUT", source)).status).toBe(200);
  const saved = await test.api(`/projects/${PROJECT}/services/${name}/environment`, "PUT", {
    env: variables,
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
}

async function deployMailbox(body: object = {}): Promise<ActionEntry & { log: string }> {
  const created = await test.api<ServiceDetail>(`/projects/${PROJECT}/mailboxes`, "POST", body);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const done = await test.waitFor(created.body.activeAction?.id ?? "");
  expect(done.status, done.log).toBe("succeeded");
  return done;
}

async function put(id: string, lines: string[], envelope: object = {}): Promise<void> {
  await mkdir(folderOf(), { recursive: true });
  const about = { from: "site@example.com", to: ["a@example.com"], port: 587, hello: "web", ...envelope };
  await writeFile(join(folderOf(), `${id}.json`), JSON.stringify(about));
  await writeFile(join(folderOf(), `${id}.eml`), lines.join("\r\n"));
}

const FIRST = "1767000000000-00000001";
const SECOND = "1767000060000-00000002";

beforeEach(async () => {
  test = await setupDatabaseTests({ env: { OPSIFIER_HELPER_IMAGE: PANEL_IMAGE } });
  test.context.docker.addLocalImage(PANEL_IMAGE);
  await test.api("/projects", "POST", { name: PROJECT });
});

afterEach(() => test.close());

describe("a mailbox", () => {
  it("runs the panel's own image, on no address, and answers for the mail servers of the project", async () => {
    await makeApp("web", "SMTP_HOST=smtp.example.com\nSMTP_PASSWORD=hunter2\nSITE=https://www.example.com");
    await deployMailbox();

    const swarm = await swarmOf("shop_mail");
    const container = swarm?.TaskTemplate.ContainerSpec;
    expect(swarm?.Labels).toMatchObject({ "opsifier.type": "mailbox" });
    expect(container?.Command).toEqual(["node", "/opsifier/catcher.mjs"]);
    expect(container?.Image).toBe((await test.context.docker.inspectImage(PANEL_IMAGE))?.id);
    // For as long as none takes mail, the names lead to the real servers: the next one is there before it goes.
    expect(container?.Healthcheck).toMatchObject({ Test: ["CMD", "node", "-e", expect.any(String)] });
    expect(swarm?.UpdateConfig).toMatchObject({ Order: "start-first" });
    expect(swarm?.TaskTemplate.Resources?.Limits?.MemoryBytes).toBe(192 * 1024 * 1024);
    expect(container?.Mounts).toEqual([
      expect.objectContaining({ Target: "/mail" }),
      expect.objectContaining({ Target: "/opsifier/catcher.mjs", ReadOnly: true }),
    ]);
    expect(await aliasesOf("shop_mail")).toEqual(
      expect.arrayContaining(["mail", "shop-mail", "smtp.example.com"]),
    );
    // The proxy's network is where visitors come from, and a name there would be taken from everybody.
    expect(swarm?.TaskTemplate.Networks?.[1]?.Aliases).toBeUndefined();
    expect(swarm?.EndpointSpec?.Ports ?? []).toEqual([]);
    const { body: domains } = await test.api(`/projects/${PROJECT}/services/mail/domains`);
    expect(JSON.stringify(domains)).not.toContain("host");

    const { body } = await test.api<MailboxState>(MAILBOX);
    expect(body).toEqual({
      address: "mail",
      ports: [25, 587, 2525, 1025],
      hosts: ["smtp.example.com"],
      inForce: ["smtp.example.com"],
      found: [{ host: "smtp.example.com", service: "web", variable: "SMTP_HOST", held: true, reason: null }],
      toRestart: [],
      total: 0,
    });
    expect(JSON.stringify(body)).not.toContain("hunter2");
  });

  it("says which mail servers it does not answer for, and answers for them once it is told and deployed", async () => {
    await makeApp("web", "SMTP_HOST=smtp.example.com\nMAILER_DSN=smtp://u:p@relay.example.com:587");
    await deployMailbox({ name: "mail", hosts: [] });
    const held = async () =>
      (await test.api<MailboxState>(MAILBOX)).body.found.map(({ host, reason }) => [host, reason]);
    expect(await held()).toEqual([
      ["smtp.example.com", "not_answered"],
      ["relay.example.com", "not_answered"],
    ]);

    const saved = await test.api<MailboxState>(MAILBOX, "PUT", {
      hosts: ["SMTP.example.com ", "relay.example.com"],
    });
    expect(saved.status).toBe(200);
    expect(saved.body.hosts).toEqual(["smtp.example.com", "relay.example.com"]);
    expect(await aliasesOf("shop_mail")).not.toContain("smtp.example.com");
    const { body: detail } = await test.api<ServiceDetail>(`/projects/${PROJECT}/services/mail`);
    expect(detail.pendingChanges).toBe(true);
    await test.run(`/projects/${PROJECT}/services/mail/deploy`);
    expect(await aliasesOf("shop_mail")).toEqual(
      expect.arrayContaining(["smtp.example.com", "relay.example.com"]),
    );
    expect(await held()).toEqual([
      ["smtp.example.com", null],
      ["relay.example.com", null],
    ]);
  });

  it("says which mail servers it can't answer for, since they are given by their address", async () => {
    await makeApp("web", "SMTP_HOST=smtp.example.com\nBACKUP_SMTP_HOST=203.0.113.7\nDB_HOST=10.0.0.5");
    await makeApp("blog", "MAILER_DSN=smtp://u:hunter2@[2001:db8::25]:587");
    await deployMailbox();
    const { body } = await test.api<MailboxState>(MAILBOX);
    expect(body.hosts).toEqual(["smtp.example.com"]);
    expect(body.found).toEqual([
      { host: "2001:db8::25", service: "blog", variable: "MAILER_DSN", held: false, reason: "address" },
      { host: "smtp.example.com", service: "web", variable: "SMTP_HOST", held: true, reason: null },
      { host: "203.0.113.7", service: "web", variable: "BACKUP_SMTP_HOST", held: false, reason: "address" },
    ]);
    expect(JSON.stringify(body)).not.toContain("hunter2");
  });

  it("takes no name that another service answers to, and keeps others from taking its own", async () => {
    await makeApp("web", "A=1");
    const clash = await test.api(`/projects/${PROJECT}/mailboxes`, "POST", { hosts: ["web"] });
    expect(clash.status).toBe(409);
    expect(apiErrorOf(clash)).toMatchObject({ code: "address_taken", fields: { hosts: /web/ } });
    expect(specOf(PROJECT, "mail")).toBeUndefined();

    await deployMailbox({ hosts: ["relay"] });
    const taken = await test.api(`/projects/${PROJECT}/services`, "POST", { type: "app", name: "relay" });
    expect(apiErrorOf(taken).code).toBe("address_taken");
    const second = await test.api(`/projects/${PROJECT}/mailboxes`, "POST", {
      name: "mail-2",
      hosts: ["relay"],
    });
    expect(apiErrorOf(second).code).toBe("address_taken");
  });

  it.each(["10.0.0.5", "localhost", "smtp example", "-smtp.example.com", "https://smtp.example.com"])(
    "refuses %s as the name of a mail server",
    async (host) => {
      const refused = await test.api(`/projects/${PROJECT}/mailboxes`, "POST", { hosts: [host] });
      expect(refused.status).toBe(400);
    },
  );

  it("refuses what would keep it from taking the mail, and what it has no use for", async () => {
    await deployMailbox();
    const at = `/projects/${PROJECT}/services/mail`;
    const image = { image: "nginx:alpine" };
    const tries = [
      await test.api(`${at}/source`, "PUT", image),
      await test.api(`${at}/advanced/ports`, "POST", { published: 2500, target: 25, protocol: "tcp" }),
      await test.api(`${at}/storage/mounts`, "POST", { type: "volume", name: "other", mountPath: "/other" }),
    ];
    for (const answer of tries) {
      const { status, body } = answer;
      expect([status, apiErrorOf(answer)?.code], JSON.stringify(body)).toEqual([409, "mailbox_managed"]);
    }
    const notOne = await test.api(`/projects/${PROJECT}/services/web/mailbox`);
    expect(notOne.status).toBe(404);
  });

  it("leaves what it ran before in place when the panel can't tell its own image", async () => {
    await deployMailbox();
    Object.assign(test.context.deps.config, { helperImage: undefined });
    const failed = await test.run(`/projects/${PROJECT}/services/mail/deploy`);
    expect(failed.status).toBe("failed");
    expect(failed.log).toContain("runs in the image of the panel");
    expect(test.context.docker.isServiceRunning("shop_mail")).toBe(true);
  });
});

/** What is there keeps its connections, and the addresses it was given: a name that changed hands is asked for again by what starts. */
describe("what ran before the mailbox answered", () => {
  const at = (name: string) => `/projects/${PROJECT}/services/${name}`;
  const state = async () => (await test.api<MailboxState>(MAILBOX)).body;
  const standing = async () => {
    const { found, toRestart } = await state();
    return { held: found.map(({ service, host, reason }) => [service, host, reason]), toRestart };
  };
  const taskOf = async (name: string) =>
    (await test.context.docker.listTasks({ service: `${PROJECT}_${name}` })).find(
      (task) => task.state === "running",
    )?.id;
  const done = async (path: string) => {
    const { status, log } = await test.run(path);
    expect(status, log).toBe("succeeded");
  };
  const WEB = { service: "web", hosts: ["smtp.example.com"] };

  beforeEach(async () => {
    await makeApp("web", "SMTP_HOST=smtp.example.com");
    await done(`${at("web")}/deploy`);
  });

  it("is not held until it starts again, and nothing starts it but a person", async () => {
    const before = await taskOf("web");
    await deployMailbox();
    expect(await state()).toMatchObject({
      hosts: ["smtp.example.com"],
      found: [{ service: "web", held: false, reason: "started_before" }],
    });
    expect((await standing()).toRestart).toEqual([WEB]);
    expect(await taskOf("web")).toBe(before);

    await done(`${at("web")}/restart`);
    expect(await standing()).toEqual({ held: [["web", "smtp.example.com", null]], toRestart: [] });
  });

  it("is held when it does not run, since it will ask for the name when it starts", async () => {
    await done(`${at("web")}/stop`);
    await deployMailbox();
    expect(await standing()).toEqual({ held: [["web", "smtp.example.com", null]], toRestart: [] });
  });

  it("is told for a name that is added later, and not for those it was held for already", async () => {
    await deployMailbox();
    await done(`${at("web")}/restart`);
    const hosts = ["smtp.example.com", "written-in-the-site.example.com"];
    await test.api(MAILBOX, "PUT", { hosts });
    expect((await standing()).held).toEqual([["web", "smtp.example.com", null]]);
    expect(await state()).toMatchObject({ hosts, inForce: ["smtp.example.com"] });

    await done(`${at("mail")}/deploy`);
    expect(await standing()).toEqual({
      held: [["web", "smtp.example.com", null]],
      // No variable says who sends there, so it can be anything that runs.
      toRestart: [{ service: "web", hosts: ["written-in-the-site.example.com"] }],
    });
    await done(`${at("web")}/restart`);
    expect((await standing()).toRestart).toEqual([]);

    await makeApp("blog", "MAIL_HOST=relay.example.com");
    await done(`${at("blog")}/deploy`);
    await test.api(MAILBOX, "PUT", { hosts: [...hosts, "relay.example.com"] });
    expect((await standing()).held).toContainEqual(["blog", "relay.example.com", "not_in_force"]);
    await done(`${at("mail")}/deploy`);
    expect(await standing()).toEqual({
      held: [
        ["blog", "relay.example.com", "started_before"],
        ["web", "smtp.example.com", null],
      ],
      toRestart: [{ service: "blog", hosts: ["relay.example.com"] }],
    });
  });

  it("stays held while the mailbox is replaced, and not when it stopped meanwhile", async () => {
    await deployMailbox();
    await done(`${at("web")}/restart`);
    for (const path of ["deploy", "restart", "deploy"]) {
      await done(`${at("mail")}/${path}`);
      expect((await standing()).toRestart, path).toEqual([]);
    }

    await done(`${at("mail")}/stop`);
    expect((await state()).inForce).toEqual([]);
    expect(await standing()).toEqual({
      held: [["web", "smtp.example.com", "not_in_force"]],
      toRestart: [],
    });
    await done(`${at("mail")}/start`);
    expect((await standing()).toRestart).toEqual([WEB]);
    // Deploying it again makes nothing of that better.
    await done(`${at("mail")}/deploy`);
    expect((await standing()).toRestart).toEqual([WEB]);
  });

  it("is not a database, which sends no mail whatever the project's variables say", async () => {
    await test.deployed({ engine: "postgres" });
    await test.api(`/projects/${PROJECT}/env`, "PUT", { env: "MAIL_HOST=relay.example.com" });
    await deployMailbox();
    const { held, toRestart } = await standing();
    expect(held).toContainEqual(["db", "relay.example.com", null]);
    expect(toRestart.map(({ service }) => service)).toEqual(["web"]);
  });

  it("is a Compose stack as well, whose containers are restarted where they are", async () => {
    const name = "stack";
    await test.api(`/projects/${PROJECT}/compose`, "POST", { name });
    const content =
      "services:\n  app:\n    image: nginx:alpine\n    environment:\n      SMTP_HOST: relay.example.com\n";
    const saved = await test.api(`${at(name)}/compose/source`, "PUT", { type: "inline", content });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    await done(`${at(name)}/deploy`);
    await done(`${at("web")}/stop`);
    await deployMailbox();
    expect((await standing()).toRestart).toEqual([{ service: name, hosts: ["relay.example.com"] }]);
    await done(`${at(name)}/restart`);
    expect((await standing()).toRestart).toEqual([]);
  });

  it("is not said to be held when Docker can't tell", async () => {
    await deployMailbox();
    await done(`${at("web")}/restart`);
    test.context.docker.failNext("containerStartedAt");
    expect((await standing()).toRestart).toEqual([WEB]);
    test.context.docker.failNext("listTasks");
    expect((await standing()).held).toEqual([["web", "smtp.example.com", "not_in_force"]]);
    expect((await standing()).held).toEqual([["web", "smtp.example.com", null]]);
  });
});

describe("the messages of a mailbox", () => {
  const list = async (query = "") => (await test.api<HeldMessages>(`${MAILBOX}/messages${query}`)).body;

  beforeEach(async () => {
    await deployMailbox();
    await put(
      FIRST,
      [
        "From: The shop <shop@example.com>",
        "To: Zoé <zoe@example.com>",
        "Subject: =?utf-8?Q?Bient=C3=B4t?=",
        "",
        "Hi",
      ],
      { to: ["zoe@example.com", "hidden@example.com"] },
    );
    await put(SECOND, [
      "From: shop@example.com",
      "To: orders@example.com",
      "Subject: New order",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/html",
      "",
      '<a href="https://example.com/1">See</a>',
      "--b",
      'Content-Disposition: attachment; filename="../évil\r\n.csv"',
      "Content-Type: text/html",
      "",
      "a,b",
      "--b--",
    ]);
  });

  it("come the latest first, and are found by who they are for and what they are about", async () => {
    const all = await list();
    expect(all).toMatchObject({ matching: 2, total: 2 });
    expect(all.messages.map(({ id }) => id)).toEqual([SECOND, FIRST]);
    expect(all.messages[1]).toEqual({
      id: FIRST,
      receivedAt: new Date(1767000000000).toISOString(),
      from: { name: "The shop", address: "shop@example.com" },
      to: [{ name: "Zoé", address: "zoe@example.com" }],
      subject: "Bientôt",
      sizeBytes: expect.any(Number),
    });
    const ids = async (query: string) => (await list(query)).messages.map(({ id }) => id);
    expect(await ids("?to=ORDERS")).toEqual([SECOND]);
    expect(await ids("?to=hidden@")).toEqual([FIRST]);
    expect(await ids("?subject=bient%C3%B4t")).toEqual([FIRST]);
    expect(await ids("?from=nobody")).toEqual([]);
    expect(await ids("?search=order")).toEqual([SECOND]);
    expect(await ids("?search=hidden@")).toEqual([FIRST]);
    expect(await ids("?search=shop@")).toEqual([SECOND, FIRST]);
    expect(await ids("?search=order&to=zoe")).toEqual([]);
    expect(await ids(`?since=${encodeURIComponent(new Date(1767000000000).toISOString())}`)).toEqual([
      SECOND,
    ]);
    expect(await list("?limit=1")).toMatchObject({ matching: 2, messages: [{ id: SECOND }] });
  });

  it("say nothing of themselves to a key that only reads, but when they came and how large they are", async () => {
    const withKey = async (body: object) => {
      const made = await test.api<CreatedApiKey>("/me/api-keys", "POST", { name: "key", ...body });
      return <T>(path: string) =>
        call<T>(test.context.app, `/api/v1${path}`, {
          headers: { authorization: `Bearer ${made.body.token}` },
        });
    };
    const reading = await withKey({ level: "read" });
    for (const path of [
      "messages",
      "messages?limit=1",
      // Which messages match would tell what they say.
      "messages?to=zoe",
      "%6Dessages",
      `messages/${FIRST}`,
      `messages/${FIRST}/raw`,
      `messages/${SECOND}/attachments/0`,
      "messages/1767000000000-00000000",
    ]) {
      const refused = await reading(`${MAILBOX}/${path}`);
      expect([path, refused.status, apiErrorOf(refused).code]).toEqual([path, 403, "read_only_key"]);
      expect(apiErrorOf(refused).message).toContain("/mailbox/arrivals");
    }
    const { body: identity } = await reading<CallerIdentity>("/auth/identity");
    expect(JSON.stringify(identity)).not.toContain("mailbox/messages");

    expect((await reading<MailboxState>(MAILBOX)).body.total).toBe(2);
    const arrivals = await reading<MailArrivals>(`${MAILBOX}/arrivals`);
    const sizeOf = async (id: string) =>
      (await test.api<HeldMessageDetail>(`${MAILBOX}/messages/${id}`)).body.sizeBytes;
    expect(arrivals.body).toEqual({
      arrivals: [
        {
          id: SECOND,
          receivedAt: new Date(Number(SECOND.slice(0, 13))).toISOString(),
          sizeBytes: await sizeOf(SECOND),
        },
        { id: FIRST, receivedAt: new Date(1767000000000).toISOString(), sizeBytes: await sizeOf(FIRST) },
      ],
      matching: 2,
      total: 2,
    });
    const since = encodeURIComponent(new Date(1767000000000).toISOString());
    const later = await reading<MailArrivals>(`${MAILBOX}/arrivals?since=${since}`);
    expect(later.body).toMatchObject({ arrivals: [{ id: SECOND }], matching: 1, total: 2 });
    const latest = await reading<MailArrivals>(`${MAILBOX}/arrivals?limit=1`);
    expect(latest.body).toMatchObject({ arrivals: [{ id: SECOND }], matching: 2, total: 2 });

    const writing = await withKey({ level: "write" });
    expect((await writing<HeldMessages>(`${MAILBOX}/messages`)).body.messages).toHaveLength(2);
    expect((await writing<HeldMessageDetail>(`${MAILBOX}/messages/${FIRST}`)).body.text).toBe("Hi");
  });

  it("are read one by one, with those in blind copy, and where their links lead", async () => {
    const { body: first } = await test.api<HeldMessageDetail>(`${MAILBOX}/messages/${FIRST}`);
    expect(first).toMatchObject({
      text: "Hi",
      html: null,
      recipients: ["zoe@example.com", "hidden@example.com"],
      sender: "site@example.com",
      port: 587,
    });
    const { body: second } = await test.api<HeldMessageDetail>(`${MAILBOX}/messages/${SECOND}`);
    expect(second.links).toEqual(["https://example.com/1"]);
    expect(second.attachments).toHaveLength(1);
    expect(second.attachments[0]?.name).not.toMatch(/[/\\\r\n]/);
  });

  it("are saved as they came, and never shown as a page", async () => {
    const ask = (path: string) => test.api<string>(`${MAILBOX}/messages/${SECOND}/${path}`);
    const raw = await ask("raw");
    expect(raw.headers.get("content-type")).toBe("message/rfc822");
    expect(raw.headers.get("content-disposition")).toContain(`${SECOND}.eml`);
    expect(raw.body).toContain("Subject: New order");
    const file = await ask("attachments/0");
    expect(file.headers.get("content-type")).toBe("application/octet-stream");
    expect(file.headers.get("content-disposition")).toMatch(
      /^attachment; filename="[\w. -]+"; filename\*=UTF-8''/,
    );
    expect(file.body).toBe("a,b");
    expect((await ask("attachments/1")).status).toBe(404);
  });

  it("are only looked for among the plain files of its folder", async () => {
    const outside = join(test.context.deps.config.dataDir, "outside.txt");
    await writeFile(outside, "Subject: secret\r\n\r\nsecret");
    await symlink(outside, join(folderOf(), "1767000120000-00000003.eml"));
    await mkdir(join(folderOf(), "1767000120001-00000004.eml"));
    await writeFile(join(folderOf(), "notes.txt"), "mine");
    const { messages } = await list();
    expect(messages.map(({ id }) => id)).toEqual([SECOND, FIRST]);
    for (const id of ["1767000120000-00000003", "1767000120001-00000004", "1767000999999-00000009"]) {
      expect((await test.api(`${MAILBOX}/messages/${id}`)).status).toBe(404);
    }
    expect((await test.api(`${MAILBOX}/messages/..%2Foutside`)).status).toBe(400);
  });

  it("go when it is emptied, and nothing else does", async () => {
    await writeFile(join(folderOf(), "1767000120000-00000003.part"), "half");
    await writeFile(join(folderOf(), "notes.txt"), "mine");
    const { body } = await test.api(`${MAILBOX}/messages`, "DELETE");
    expect(body).toEqual({ removed: 2 });
    expect((await readdir(folderOf())).sort()).toEqual(["1767000120000-00000003.part", "notes.txt"]);
    expect(await list()).toEqual({ messages: [], matching: 0, total: 0 });
  });

  it("are not counted when their folder can't be read", async () => {
    if (process.getuid?.() === 0) {
      return;
    }
    await chmod(folderOf(), 0o000);
    try {
      expect((await test.api<MailboxState>(MAILBOX)).body.total).toBeNull();
    } finally {
      await chmod(folderOf(), 0o700);
    }
  });
});

describe("a copy whose mail is held", () => {
  const duplicate = (body: object) =>
    test.run(`/projects/${PROJECT}/duplicate`, "POST", { name: "try", data: "none", ...body });
  const orderOf = (log: string) => [...log.matchAll(/Deploying (\S+)/g)].map(([, name]) => name);

  it("has a mailbox that runs before anything else, for the mail servers of the source", async () => {
    await makeApp("web", "SMTP_HOST=smtp.example.com");
    await test.run(`/projects/${PROJECT}/services/web/deploy`);
    await test.deployed({ engine: "postgres" });

    const done = await duplicate({ holdMail: true });
    expect(done.status, done.log).toBe("succeeded");
    expect(orderOf(done.log)).toEqual(["mail", "db", "web"]);
    expect(done.log).toContain("mail: keeps what the services of the copy send to smtp.example.com.");
    expect(await aliasesOf("try_mail")).toContain("smtp.example.com");
    expect(specOf("try", "mail")).toMatchObject({ mailbox: { hosts: ["smtp.example.com"] }, copyOf: [] });
    // Nothing of it for the source, which goes on writing to people.
    expect(specOf(PROJECT, "mail")).toBeUndefined();
  });

  it("is held from the first second of each service, with none to start again", async () => {
    await makeApp("web", "SMTP_HOST=smtp.example.com");
    await makeApp("blog", "MAILER_DSN=smtp://u:p@relay.example.com:587");
    await test.run(`/projects/${PROJECT}/services/web/deploy`);
    await test.run(`/projects/${PROJECT}/services/blog/deploy`);
    const assertHeldIn = async (name: string) => {
      const done = await duplicate({ name, holdMail: true });
      expect(done.status, done.log).toBe("succeeded");
      expect(test.context.docker.isServiceRunning(`${name}_web`)).toBe(true);
      const { body } = await test.api<MailboxState>(`/projects/${name}/services/mail/mailbox`);
      expect(body.found.map(({ service, held, reason }) => [service, held, reason])).toEqual([
        ["blog", true, null],
        ["web", true, null],
      ]);
      expect(body.toRestart).toEqual([]);
    };
    await assertHeldIn("try");
    // With a mailbox in the source, where its apps ran first, the copy has that one.
    await deployMailbox();
    expect((await test.api<MailboxState>(MAILBOX)).body.toRestart).toHaveLength(2);
    await assertHeldIn("again");
  });

  it("says in its log which mail servers are given by their address, and still get its mail", async () => {
    await makeApp("web", "SMTP_HOST=smtp.example.com\nBACKUP_SMTP_HOST=203.0.113.7\nDB_HOST=10.0.0.5");
    const line = "web: sends its mail to 203.0.113.7 (BACKUP_SMTP_HOST), by its address and not by a name.";
    const held = await duplicate({ holdMail: true });
    expect(held.status, held.log).toBe("succeeded");
    expect(held.log).toContain(line);
    expect(held.log).not.toContain("10.0.0.5");
    expect(
      (await test.run(`/projects/${PROJECT}/duplicate`, "POST", { name: "b", data: "none" })).log,
    ).not.toContain(line);
    // And when the source has a mailbox already, which the copy then has as well.
    await deployMailbox();
    const again = await duplicate({ name: "again", holdMail: true });
    expect(again.log).toContain(line);
  });

  it("has it running even when nothing else is deployed", async () => {
    await makeApp("web", "SMTP_HOST=smtp.example.com");
    await test.run(`/projects/${PROJECT}/services/web/deploy`);
    const done = await duplicate({ holdMail: true, deploy: false });
    expect(orderOf(done.log)).toEqual(["mail"]);
    expect(test.context.docker.isServiceRunning("try_mail")).toBe(true);
    expect(await swarmOf("try_web")).toBeUndefined();
  });

  it("has none when nobody asks, and a free name for it when the usual one is taken", async () => {
    await makeApp("mail", "A=1");
    await duplicate({});
    expect(specOf("try", "mail-2")).toBeUndefined();
    const done = await test.run(`/projects/${PROJECT}/duplicate`, "POST", {
      name: "try2",
      data: "none",
      holdMail: true,
    });
    expect(done.status, done.log).toBe("succeeded");
    expect(specOf("try2", "mail-2")?.mailbox).toEqual({ hosts: [] });
    expect(specOf("try2", "mail")?.mailbox).toBeNull();
    expect(done.log).toContain("No variable names a mail server");
  });

  it("says who hands its mail to another service, whose copy may send it on", async () => {
    await makeApp("relay", "RELAY_SMTP_HOST=smtp.example.com");
    await makeApp("web", "MAIL_HOST=relay");
    const done = await duplicate({ holdMail: true });
    expect(done.status, done.log).toBe("succeeded");
    expect(done.log).toContain("web: hands its mail to relay, which is copied as well");
    expect(specOf("try", "mail")?.mailbox?.hosts).toEqual(["smtp.example.com"]);
  });

  it("has the source's own, without its messages, when there is one", async () => {
    await makeApp("web", "SMTP_HOST=smtp.example.com");
    await deployMailbox({ name: "inbox" });
    await test.run(`/projects/${PROJECT}/services/inbox/stop`);
    await mkdir(folderOf("inbox"), { recursive: true });
    await writeFile(join(folderOf("inbox"), `${FIRST}.eml`), "Subject: to a client\r\n\r\n");
    // Named since the mailbox was made, which doesn't answer for it in the source.
    await makeApp("blog", "MAILER_DSN=smtp://u:p@relay.example.com:587");

    const done = await test.run(`/projects/${PROJECT}/duplicate`, "POST", { name: "try", holdMail: true });
    expect(done.status, done.log).toBe("succeeded");
    expect(specOf("try", "mail")).toBeUndefined();
    expect(await aliasesOf("try_inbox")).toEqual(
      expect.arrayContaining(["smtp.example.com", "relay.example.com"]),
    );
    expect(specOf(PROJECT, "inbox")?.mailbox?.hosts).toEqual(["smtp.example.com"]);
    const { body } = await test.api<HeldMessages>("/projects/try/services/inbox/mailbox/messages");
    expect(body.total).toBe(0);
  });
});
