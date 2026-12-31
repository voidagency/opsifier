import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AllowlistEntry, AllowlistState, Approval, ApprovalList } from "@opsifier/contract";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { type CliResult, cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

const ALLOWLIST = "/api/v1/server-purpose/allowlist";
const ADD = ["exemptions", "add", "shop/web", "--path", "/files/*"];
const FILES = { project: "shop", service: "web", kind: "path", value: "/files/*" };
const WHY = ["--reason", "The pictures don't show"];

let panel: LivePanel;
let folder: string;
let cli: TestedCli;

beforeAll(async () => {
  panel = await startLivePanel();
  await panel.session("PUT", "/api/v1/server-purpose", { purpose: "staging" });
  for (const project of ["shop", "secret"]) {
    await panel.session("POST", `/api/v1/projects/${project}/services/web/domains`, {
      host: `${project}.example.test`,
      port: 80,
    });
  }
  const key = (await panel.createKey({ name: "robot", level: "write" })).token;
  folder = await mkdtemp(join(tmpdir(), "opsifier-approvals-"));
  cli = cliFor({ url: panel.url, key }, folder, (code) =>
    panel.session("POST", `/api/v1/auth/cli/requests/${code}/approve`, { currentPassword: TEST_PASSWORD }),
  );
});

afterAll(async () => {
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

const entries = async () => (await panel.session<AllowlistState>("GET", ALLOWLIST)).body.entries;
const opened = async () => (await entries()).map(({ project, value }) => `${project} ${value}`).sort();

beforeEach(async () => {
  for (const { id } of await entries()) {
    await panel.session("DELETE", `${ALLOWLIST}/${id}`);
  }
});

/** As the page does: what is approved is what was just read. */
async function approve(id: string) {
  const { revision } = (await panel.session<Approval>("GET", `/api/v1/approvals/${id}`)).body;
  return panel.session("POST", `/api/v1/approvals/${id}/approve`, { revision });
}

/** Runs a command that waits for a person, who answers as soon as the link is shown. */
async function answered(
  argv: string[],
  verb: "approve" | "refuse" | "withdraw",
  { comment, first }: { comment?: string; first?: () => Promise<unknown> } = {},
): Promise<CliResult> {
  let shown = "";
  let answer: Promise<unknown> | undefined;
  const result = await cli.run(argv, {
    stderr: (text) => {
      shown += text;
      const id = /\/approvals\/([\w-]+)/.exec(shown)?.[1];
      if (id !== undefined && answer === undefined) {
        const path = `/api/v1/approvals/${id}`;
        answer = (async () => {
          await first?.();
          if (verb === "approve") {
            return approve(id);
          }
          return verb === "withdraw"
            ? panel.session("DELETE", path)
            : panel.session("POST", `${path}/refuse`, { comment });
        })();
      }
    },
  });
  await answer;
  return result;
}

/** The error of a command that had something to say before it. */
const lastError = ({ stderr }: CliResult) =>
  (JSON.parse(stderr.trim().split("\n").at(-1) ?? "") as { error: { code: string; message: string } }).error;

describe("opsifier exemptions", () => {
  it("asks a person, waits for them, and says what is open", async () => {
    const result = await answered([...ADD, ...WHY], "approve");

    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toContain(`${panel.url}/approvals/`);
    expect(result.stderr).toContain("Open /files/* on shop/web without the server's password");
    expect(jsonOf(result)).toMatchObject({
      changed: [{ project: "shop", service: "web", kind: "path", value: "/files/*" }],
      already: [],
      approval: { status: "done", answeredBy: "admin@example.com" },
    });
    expect(await opened()).toEqual(["shop /files/*"]);
  });

  it("asks once for several, and leaves out what is open already", async () => {
    await panel.session("POST", ALLOWLIST, FILES);

    const result = await answered(
      [
        "exemptions",
        "add",
        "shop/web",
        "secret/web",
        "--path",
        "/files/*",
        "--path",
        "/icons/*",
        ...WHY,
        "--text",
      ],
      "approve",
    );

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("shop/web: /files/* is open already.");
    expect(result.stdout).toMatch(/secret\/web: \/icons\/\* is open without the password \([\w-]+\)\./);
    expect(await opened()).toEqual(["secret /files/*", "secret /icons/*", "shop /files/*", "shop /icons/*"]);

    const again = await cli.run([...ADD, "--text"]);
    expect([again.code, again.stdout.trim()]).toEqual([0, "shop/web: /files/* is open already."]);
  });

  it("says so when somebody opened it while the request waited", async () => {
    const first = () => panel.session("POST", ALLOWLIST, FILES);
    const result = await answered([...ADD, ...WHY, "--text"], "approve", { first });

    expect([result.code, result.stdout.trim()]).toEqual([0, "shop/web: /files/* is open already."]);
  });

  it("closes what it opened", async () => {
    await panel.session("POST", ALLOWLIST, FILES);
    const list = jsonOf<{ exemptions: Array<AllowlistEntry & { server: string }> }>(
      await cli.run(["exemptions"]),
    );
    expect(list.exemptions).toMatchObject([{ server: "main", project: "shop", value: "/files/*" }]);
    expect(jsonOf(await cli.run(["exemptions", "secret/web"]))).toEqual({ exemptions: [], unread: [] });
    const id = list.exemptions[0]?.id ?? "";
    expect((await cli.run(["exemptions", "--text"])).stdout).toMatch(/main\s+shop\/web\s+\/files\/\*\s+/);

    const result = await answered(["exemptions", "remove", id, ...WHY, "--text"], "approve");

    expect(result.stdout.trim()).toBe("shop/web: /files/* asks for the password again.");
    expect(await opened()).toEqual([]);
    expect((await cli.run(["exemptions", "remove", id, ...WHY])).code).toBe(5);
  });

  it("does it at once for a person signed in, and asks nobody", async () => {
    await cli.signIn();
    const result = await cli.run([...ADD, "--person", "--text"]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("/approvals/");
    expect(await opened()).toEqual(["shop /files/*"]);
  });

  it("asks for a person signed in too, once the service is in production", async () => {
    const DECLARED = "/api/v1/projects/shop/pipeline/services/web";
    await cli.signIn();
    await panel.session("PUT", DECLARED, { environment: "production" });
    try {
      const { code, stderr } = await answered([...ADD, "--person", ...WHY], "approve");
      expect([code, await opened()], stderr).toEqual([0, ["shop /files/*"]]);
    } finally {
      await panel.session("PUT", DECLARED, { environment: null });
    }
  });

  it("says what is missing before it asks anybody", async () => {
    const before = jsonOf<ApprovalList>(await cli.run(["approvals"])).approvals.length;
    for (const [argv, said] of [
      [ADD, "Say why with --reason"],
      [["exemptions", "add", "shop/web", ...WHY], "--path"],
      [["exemptions", "add", "shop/web", "--ip", "203.0.113.4", "--method", "GET", ...WHY], "--path"],
      [["exemptions", "add", "--path", "/files/*", ...WHY], "<project>/<service>"],
      [["exemptions", "remove", ...WHY], "<id>"],
      [["exemptions", "--path", "/files/*"], "--path"],
    ] as const) {
      const result = await cli.run(argv);
      expect([result.code, errorOf(result).code], argv.join(" ")).toEqual([2, "usage"]);
      expect(errorOf(result).message).toContain(said);
    }
    const wrong = await cli.run(["exemptions", "add", "shop/web", "--path", "/*", ...WHY]);
    expect([wrong.code, errorOf(wrong).code]).toEqual([2, "validation_failed"]);
    const nowhere = await cli.run(["exemptions", "add", "shop/nothing", "--path", "/files/*", ...WHY]);
    expect([nowhere.code, errorOf(nowhere).message]).toEqual([
      5,
      "No visitor of shop/nothing goes through a server's password.",
    ]);
    const elsewhere = await cli.run([...ADD, "--server", "front", ...WHY]);
    expect([elsewhere.code, errorOf(elsewhere).message]).toEqual([
      5,
      "No visitor of shop/web goes through the password of front.",
    ]);
    expect(jsonOf<ApprovalList>(await cli.run(["approvals"])).approvals).toHaveLength(before);
  });
});

describe("a request that is not approved", () => {
  it("ends with what the person said", async () => {
    const result = await answered([...ADD, ...WHY], "refuse", { comment: "Only /files/public/*" });

    expect(result.code).toBe(4);
    expect(lastError(result)).toMatchObject({
      code: "approval_refused",
      message: "admin@example.com refused it. Nothing was done. They said: Only /files/public/*",
    });
    expect(await opened()).toEqual([]);

    // Whoever asks for the same again is told, and so is whoever looks at it.
    const again = await cli.run([...ADD, ...WHY, "--detach"]);
    const said = /admin@example\.com refused the same \(.+\)\. They said: Only \/files\/public\/\*/;
    expect(again.stderr).toMatch(said);
    const { id } = jsonOf<{ approval: Approval }>(again).approval;
    expect((await cli.run(["approvals", id, "--text"])).stdout).toMatch(said);
    expect((await cli.run(["approvals", "withdraw", id])).code).toBe(0);
  });

  it("ends when it is taken back", async () => {
    const result = await answered([...ADD, ...WHY], "withdraw");
    expect([result.code, lastError(result).code]).toEqual([4, "approval_withdrawn"]);
  });
});

describe("opsifier api --ask", () => {
  const RESTART = ["api", "POST", "/server/proxy/restart"];

  it("is what a refused call says to do", async () => {
    const refused = await cli.run([...RESTART, "--yes"]);
    expect(refused.code).toBe(4);
    expect(errorOf(refused)).toMatchObject({
      code: "session_required",
      hint: expect.stringContaining("--ask --reason"),
    });
  });

  it("gives the answer of the call itself", async () => {
    const result = await answered([...RESTART, "--ask", ...WHY], "approve");
    expect(result.code, result.stderr).toBe(0);
    expect(jsonOf(result)).toMatchObject({ type: "proxy.restart" });
  });

  it("ends as the call itself would have", async () => {
    await panel.session("POST", "/api/v1/projects/shop/services", { name: "api" });
    const body = JSON.stringify({ ...FILES, service: "api" });
    const asked = await cli.run(["api", "POST", ALLOWLIST, "-d", body, "--ask", ...WHY, "--detach"]);
    const { id, status } = jsonOf<Approval>(asked);
    expect(status).toBe("waiting");
    const api = "/api/v1/projects/shop/services/api";
    await panel.session("DELETE", api, { confirm: "api" });
    await vi.waitFor(async () => expect((await panel.session("GET", api)).status).toBe(404));

    const [result] = await Promise.all([cli.run(["approvals", "wait", id]), approve(id)]);

    expect([result.code, errorOf(result).code]).toEqual([5, "not_found"]);
    const shown = await cli.run(["approvals", id, "--text"]);
    expect(shown.stdout).toContain("approved, but failed (admin@example.com)");
    expect(shown.stdout).toContain(errorOf(result).message);
    expect((await cli.run(["approvals", "--text"])).stdout).toContain("approved, but failed");
  });

  it("refuses what can't be asked for, and flags that would do nothing", async () => {
    const never = await cli.run(["api", "POST", "/users", "-d", "{}", "--ask", ...WHY]);
    expect([never.code, errorOf(never).code]).toEqual([2, "not_askable"]);
    for (const argv of [
      ["api", "GET", "/projects", "--ask", ...WHY],
      ["api", "GET", "/projects", "--detach"],
      ["api", "GET", "/projects", ...WHY],
      [...RESTART, "--ask", "-q", "a=b", ...WHY],
      [...RESTART, "--ask"],
    ]) {
      const result = await cli.run(argv);
      expect([result.code, errorOf(result).code], argv.join(" ")).toEqual([2, "usage"]);
    }
  });

  it("can be taken back", async () => {
    const { id } = jsonOf<Approval>(await cli.run([...RESTART, "--ask", ...WHY, "--detach"]));
    expect(jsonOf(await cli.run(["approvals", "withdraw", id]))).toMatchObject({ status: "withdrawn" });
    expect((await cli.run(["approvals", "withdraw", id])).code).toBe(6);
  });
});
