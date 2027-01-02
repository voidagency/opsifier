import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HeldMessageDetail, HeldMessages, MailboxState, ServiceDetail } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findService } from "../../../apps/server/src/features/services/repo";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import type { MailHeldResult } from "./mail";
import { type CliResult, cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

/** The mail of a project, from a command line: what came, what to wait for, and what still leaves. */

/** All but the ends of lines. */
const CONTROLS = /[^\P{Cc}\n]/u;

let panel: LivePanel;
let folder: string;
let cli: TestedCli;
let sent = 0;

const run = (...argv: string[]): Promise<CliResult> => cli.run(argv);
const textOf = async (...argv: string[]): Promise<string> => {
  const { code, stdout, stderr } = await run(...argv, "--text");
  expect(code, stderr).toBe(0);
  return stdout;
};

async function makeApp(name: string, variables: string): Promise<void> {
  await panel.session("POST", "/api/v1/projects/shop/services", { type: "app", name });
  const saved = await panel.session("PUT", `/api/v1/projects/shop/services/${name}/environment`, {
    env: variables,
  });
  expect(saved.status).toBe(200);
}

/** What the program of a mailbox writes when a message comes. */
async function receive(to: string, subject: string, body: string, minutesAgo = 0): Promise<string> {
  const { dataDir } = panel.context.deps.config;
  const at = join(dataDir, "projects", "shop", "mail", "volumes", "messages");
  sent += 1;
  const id = `${Date.now() - minutesAgo * 60_000}-${String(sent).padStart(8, "0")}`;
  await mkdir(at, { recursive: true });
  const about = { from: "site@example.com", to: [to, "hidden@example.com"], port: 587, hello: "web" };
  await writeFile(join(at, `${id}.json`), JSON.stringify(about));
  await writeFile(
    join(at, `${id}.eml`),
    [`From: Shop <shop@example.com>`, `To: ${to}`, `Subject: ${subject}`, "", body].join("\r\n"),
  );
  return id;
}

beforeEach(async () => {
  panel = await startLivePanel();
  panel.context.docker.addLocalImage("opsifier:test");
  Object.assign(panel.context.deps.config, { helperImage: "opsifier:test" });
  folder = await mkdtemp(join(tmpdir(), "opsifier-mail-"));
  const key = (await panel.createKey({ level: "write", name: "checks" })).token;
  cli = cliFor({ url: panel.url, key }, folder, async () => undefined);
  await panel.session("POST", "/api/v1/projects", { name: "shop" });
});

afterEach(async () => {
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

describe("a key that only reads", () => {
  it("sees when each message came and how large it is, and is told that it sees no more", async () => {
    await run("mail", "hold", "shop", "--wait");
    await receive("zoe@example.com", "Your order", "Thank you");
    const { token } = await panel.createKey({ level: "read", name: "watching" });
    const reader = cliFor({ url: panel.url, key: token }, folder, async () => undefined);

    const list = await reader.run(["mail", "shop", "--text"]);
    expect(list.code, list.stderr).toBe(0);
    expect(list.stdout).toContain(
      "This key can only read: it doesn't see who a message is for, nor what it says.",
    );
    expect(list.stdout).toMatch(/\d{13}-\d{8}/);
    expect(list.stdout).not.toMatch(/zoe|order|hidden/i);

    for (const words of [
      // A script that reads what the API answered is not handed something else.
      ["mail", "shop", "--json"],
      // Nor is a search answered as if it had found everything, or nothing.
      ["mail", "shop", "--to", "zoe", "--text"],
      ["mail", "show", "shop"],
      ["mail", "wait", "shop", "--timeout", "1"],
    ]) {
      const refused = await reader.run(words);
      expect([words, refused.code]).toEqual([words, 4]);
      expect(refused.stderr).toContain("/mailbox/arrivals");
      expect(refused.stdout).toBe("");
    }
  });
});

describe("opsifier mail hold", () => {
  it("gives the project a mailbox for the mail servers it names, and says so", async () => {
    const before = await run("mail", "shop");
    expect(before.code).toBe(5);
    expect(errorOf(before).message).toContain("opsifier mail hold shop");

    await makeApp("web", "SMTP_HOST=smtp.example.com");
    const text = await textOf("mail", "hold", "shop", "--wait");
    expect(text).toContain("It keeps what the project sends to smtp.example.com, and sends none of it.");
    expect(findService(panel.context.deps.db, "shop", "mail")?.type).toBe("mailbox");
    expect(await textOf("mail", "hold", "shop")).toContain(
      "answers for all that the variables of the project name",
    );
  });

  it("has the one that is there answer for what was named since, once it starts again", async () => {
    await makeApp("web", "A=1");
    expect(await textOf("mail", "hold", "shop", "--wait")).toContain(
      "give it to your services yourself: mail, port 587",
    );
    await makeApp("blog", "MAILER_DSN=smtp://u:p@relay.example.com:25");
    const list = await textOf("mail", "shop");
    expect(list).toContain("Not held: blog sends its mail to relay.example.com (MAILER_DSN), for real.");
    expect(list).toContain("opsifier mail hold shop/mail");

    expect(jsonOf(await run("mail", "hold", "shop", "--wait"))).toMatchObject({ status: "succeeded" });
    const state = await panel.session<MailboxState>("GET", "/api/v1/projects/shop/services/mail/mailbox");
    expect(state.body).toMatchObject({ hosts: ["relay.example.com"], found: [{ held: true }] });
    await run("mail", "hold", "shop", "--host", "one.example.com,two.example.com", "--wait");
    const after = await panel.session<MailboxState>("GET", "/api/v1/projects/shop/services/mail/mailbox");
    expect(after.body.hosts).toEqual(["relay.example.com", "one.example.com", "two.example.com"]);
  });

  it("names what runs since before, and starts it again only when it is told to", async () => {
    for (const [name, host] of [
      ["web", "smtp.example.com"],
      ["blog", "relay.example.com"],
    ] as const) {
      await makeApp(name, `SMTP_HOST=${host}`);
      await panel.session("PUT", `/api/v1/projects/shop/services/${name}/source`, { image: "nginx:alpine" });
      expect((await run("deploy", `shop/${name}`, "--wait")).code).toBe(0);
    }
    const lateIn = async () => {
      const at = "/api/v1/projects/shop/services/mail/mailbox";
      const { body } = await panel.session<MailboxState>("GET", at);
      return body.toRestart.map(({ service }) => service);
    };
    const line =
      "Not held yet: web runs since before shop/mail answered for smtp.example.com, and may still send there for real.";
    const made = await textOf("mail", "hold", "shop", "--wait");
    expect(made).toContain(line);
    expect(made).toContain("opsifier mail hold shop/mail --restart");
    expect(await textOf("mail", "shop")).toContain(line);
    expect(await textOf("mail", "hold", "shop")).toContain(line);
    expect(await lateIn()).toEqual(["blog", "web"]);

    const again = await textOf("mail", "hold", "shop", "--restart", "--wait");
    expect(again).toContain("Restarted to have their mail held: blog, web");
    expect(again).not.toContain("Not held");
    expect(await lateIn()).toEqual([]);
    const nothing = jsonOf<MailHeldResult>(await run("mail", "hold", "shop", "--restart"));
    expect(nothing).toMatchObject({ restarted: [], mailbox: { toRestart: [] } });
  });

  it("does all of it at once: the name, the mailbox, and then what runs since before", async () => {
    await makeApp("web", "SMTP_HOST=smtp.example.com");
    await panel.session("PUT", "/api/v1/projects/shop/services/web/source", { image: "nginx:alpine" });
    await run("deploy", "shop/web", "--wait");
    const all = jsonOf<MailHeldResult>(await run("mail", "hold", "shop", "--restart", "--wait"));
    expect(all.restarted).toMatchObject([{ serviceName: "web", status: "succeeded" }]);
    expect(all.mailbox).toMatchObject({ found: [{ held: true }], toRestart: [] });

    const more = ["mail", "hold", "shop", "--host", "by-hand.example.com", "--restart", "--wait"];
    const byHand = jsonOf<MailHeldResult>(await run(...more));
    expect(byHand.restarted).toMatchObject([{ serviceName: "web" }]);
    expect(byHand.mailbox.hosts).toEqual(["smtp.example.com", "by-hand.example.com"]);

    // Without waiting, what was asked is said, and nothing more is claimed.
    expect((await run("stop", "shop/mail", "--yes", "--wait")).code).toBe(0);
    const stopped = await textOf("mail", "shop");
    expect(stopped).toContain("Not held: web sends its mail to smtp.example.com (SMTP_HOST), for real.");
    expect(stopped).toContain("Not held: shop/mail doesn't answer for by-hand.example.com yet");
    expect(await textOf("mail", "hold", "shop")).toContain("starts again to answer for smtp.example.com");
  });

  it("says which server is given by its address, and never asks the mailbox to answer for it", async () => {
    await makeApp("web", "SMTP_HOST=smtp.example.com\nBACKUP_SMTP_HOST=203.0.113.7");
    const line = "Not held: web sends its mail to 203.0.113.7 (BACKUP_SMTP_HOST), for real.";
    const made = await textOf("mail", "hold", "shop", "--wait");
    expect(made).toContain(line);
    expect(made).toContain("have it send to mail, port 587");
    expect(made).not.toContain("To hold that too");

    const again = await textOf("mail", "hold", "shop");
    expect(again).toContain(line);
    const { body } = await panel.session<MailboxState>("GET", "/api/v1/projects/shop/services/mail/mailbox");
    expect(body.hosts).toEqual(["smtp.example.com"]);
  });

  it("asks which one is meant when there are several", async () => {
    await run("mail", "hold", "shop/mail", "--wait");
    await run("mail", "hold", "shop/other", "--wait");
    const several = await run("mail", "shop");
    expect(several.code).toBe(2);
    expect(errorOf(several).message).toContain("shop/mail, shop/other");
    expect((await run("mail", "shop/other")).code).toBe(0);
  });
});

describe("the messages of a mailbox", () => {
  beforeEach(async () => {
    await run("mail", "hold", "shop", "--wait");
  });

  it("are listed, looked for, read and saved", async () => {
    expect(await textOf("mail", "shop")).toContain("shop/mail holds no message.");
    const old = await receive("zoe@example.com", "Welcome", "Hello", 90);
    const id = await receive("orders@example.com", "New order", "See https://example.com/orders/1");

    const all = jsonOf<HeldMessages>(await run("mail", "shop"));
    expect(all.messages.map((message) => message.id)).toEqual([id, old]);
    const text = await textOf("mail", "shop/mail", "--to", "orders");
    expect(text).toContain("New order");
    expect(text).not.toContain("Welcome");
    expect(jsonOf<HeldMessages>(await run("mail", "shop", "--since", "1h")).matching).toBe(1);
    expect(await textOf("mail", "shop", "--subject", "refund")).toContain("None of the 2 messages");

    const shown = await textOf("mail", "show", "shop");
    expect(shown).toMatch(/^Blind copy +hidden@example\.com$/m);
    expect(shown).toContain("  https://example.com/orders/1");
    expect(jsonOf<HeldMessageDetail>(await run("mail", "show", "shop", old)).text).toBe("Hello");
    expect(await textOf("mail", "show", "shop", id, "--output", "order.eml")).toContain("order.eml");
    expect(await readFile(join(folder, "order.eml"), "utf8")).toContain("Subject: New order");
    expect((await run("mail", "show", "shop", id, "--output", "order.eml")).code).toBe(2);
  });

  it("give a terminal nothing to obey", async () => {
    await receive("a@example.com", "Hi \u001b]0;owned\u0007", "red \u001b[31mtext\u0007");
    expect(await textOf("mail", "show", "shop")).not.toMatch(CONTROLS);
    expect(await textOf("mail", "shop")).not.toMatch(CONTROLS);
  });

  it("are waited for, and the command fails when none comes", async () => {
    await receive("a@example.com", "Before", "Old", 5);
    const waiting = run("mail", "wait", "shop", "--to", "a@example.com", "--timeout", "20");
    await receive("b@example.com", "Another", "Not it");
    const id = await receive("a@example.com", "Confirm", "https://example.com/confirm");
    const came = await waiting;
    expect(came.code, came.stderr).toBe(0);
    expect(jsonOf<HeldMessageDetail>(came)).toMatchObject({ id, links: ["https://example.com/confirm"] });

    await makeApp("web", "SMTP_HOST=smtp.example.com");
    const none = await run("mail", "wait", "shop", "--subject", "refund", "--timeout", "1");
    expect(none.code).toBe(1);
    expect(errorOf(none)).toMatchObject({ code: "mail_not_come" });
    expect(errorOf(none).message).toContain("web sends its mail to smtp.example.com");
  });

  it("go only when it is confirmed", async () => {
    await receive("a@example.com", "One", "1");
    const asked = await run("mail", "clear", "shop");
    expect(asked.code).toBe(2);
    expect(errorOf(asked).message).toContain("1 messages");
    expect(await textOf("mail", "clear", "shop", "--yes")).toContain("1 messages deleted");
    expect(jsonOf<HeldMessages>(await run("mail", "shop")).total).toBe(0);
  });
});

it("holds the mail of a copy from its first start", async () => {
  await makeApp("web", "SMTP_HOST=smtp.example.com");
  const { code, stderr } = await run("duplicate", "shop", "shop-try", "--hold-mail", "--no-data", "--wait");
  expect(code, stderr).toBe(0);
  const { body } = await panel.session<ServiceDetail>("GET", "/api/v1/projects/shop-try/services/mail");
  expect(body.type).toBe("mailbox");
});
