import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionEntry, BoxDetail, ServiceDetail, ServiceEnvironment } from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

let panel: LivePanel;
let folder: string;
let cli: TestedCli;

const BOX = "/api/v1/projects/lab/services/site/box";
const approve = (code: string) =>
  panel.session("POST", `/api/v1/auth/cli/requests/${code}/approve`, { currentPassword: TEST_PASSWORD });

beforeAll(async () => {
  panel = await startLivePanel();
  const { token: key } = await panel.createKey({ name: "box", level: "write" });
  folder = await mkdtemp(join(tmpdir(), "opsifier-box-"));
  cli = cliFor({ url: panel.url, key }, folder, approve);
});

afterAll(async () => {
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

const boxOf = async () => (await panel.session<BoxDetail>("GET", BOX)).body;

describe("creating a box", () => {
  it("sets it up from a preset, its database beside it and in its variables", async () => {
    const result = await cli.run(["create", "lab/site", "--box", "drupal", "--with-database", "mariadb"]);

    expect(result.code).toBe(0);
    expect(jsonOf<ServiceDetail>(result)).toMatchObject({
      projectName: "lab",
      name: "site",
      type: "box",
      status: "undeployed",
    });
    expect(await boxOf()).toMatchObject({ preset: "drupal", modules: { php: { version: "8.3" } } });
    const database = await panel.session<ServiceDetail>("GET", "/api/v1/projects/lab/services/site-db");
    expect(database.body.type).toBe("mariadb");
    const variables = await panel.session<ServiceEnvironment>(
      "GET",
      "/api/v1/projects/lab/services/site/environment",
    );
    expect(JSON.stringify(variables.body)).toContain("DB_HOST");
  });

  it("takes an empty one, and names the presets when it is given another word", async () => {
    expect((await cli.run(["create", "lab/blank", "--box", "empty"])).code).toBe(0);

    const result = await cli.run(["create", "lab/other", "--box", "wordpress"]);
    expect(result.code).toBe(2);
    expect(errorOf(result).message).toContain("php-site, drupal");
  });

  it("refuses what does not go together before anything is made", async () => {
    for (const flags of [
      ["--box", "drupal", "--image", "nginx:1.27"],
      ["--with-database", "mariadb"],
      ["--box", "drupal", "--with-database", "redis"],
      ["--box", "drupal", "--database-name", "db"],
    ]) {
      expect((await cli.run(["create", "lab/mixed", ...flags])).code, flags.join(" ")).toBe(2);
    }
    expect((await panel.session("GET", "/api/v1/projects/lab/services/mixed")).status).toBe(404);
  });
});

describe("a box's settings", () => {
  it("are shown as the API gives them", async () => {
    const result = await cli.run(["box", "lab/site"]);

    expect(result.code).toBe(0);
    expect(jsonOf(result)).toEqual(await boxOf());
  });

  it("change one thing at a time, the rest left as it was", async () => {
    const before = await boxOf();

    const result = await cli.run([
      "box",
      "set",
      "lab/site",
      "node=on",
      "--add",
      "redis,imagick",
      "--remove",
      "apcu",
      "--memory",
      "512",
      "--root",
      "/workspace/public/",
    ]);

    expect(result.code).toBe(0);
    const after = await boxOf();
    expect(after.modules.node).toEqual({ version: "24", extensions: [] });
    expect(after.modules.php?.version).toBe("8.3");
    expect(after.modules.php?.extensions).toEqual([
      ...(before.modules.php?.extensions ?? []).filter((name) => name !== "apcu"),
      "redis",
      "imagick",
    ]);
    expect(after.modules.php?.settings).toEqual({ ...before.modules.php?.settings, memoryMb: 512 });
    expect(after.modules.nginx).toEqual({ documentRoot: "public" });
    expect(after.hooks).toEqual(before.hooks);
  });

  it("leave out what a new version has built in, and say so", async () => {
    const result = await cli.run(["box", "set", "lab/site", "php=8.5"]);

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("opcache");
    const { php } = (await boxOf()).modules;
    expect(php?.version).toBe("8.5");
    expect(php?.extensions).not.toContain("opcache");
    expect(php?.extensions).toContain("redis");
    expect(php?.settings?.memoryMb).toBe(512);
  });

  it("drop a module, and refuse one that is not there", async () => {
    await cli.run(["box", "set", "lab/site", "node=off", "php=8.4"]);

    expect((await boxOf()).modules.node).toBeNull();
    expect((await cli.run(["box", "set", "lab/site", "perl=5"])).code).toBe(2);
    expect((await cli.run(["box", "set", "lab/site", "--add", "nothing"])).code).toBe(2);
    expect((await cli.run(["box", "set", "lab/site"])).code).toBe(2);
  });

  it("leave a value out of bounds to the panel, which names the field", async () => {
    const result = await cli.run(["box", "set", "lab/site", "--root", "/var/www", "--text"]);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("nginx.documentRoot");
  });

  it("are replaced by a preset's only once confirmed", async () => {
    const refused = await cli.run(["box", "preset", "lab/site", "node-service"]);
    expect(refused.code).toBe(2);
    expect(errorOf(refused).message).toContain("--yes");
    expect((await boxOf()).preset).toBe("drupal");

    expect((await cli.run(["box", "preset", "lab/blank", "node-service", "--yes"])).code).toBe(0);
    const blank = await panel.session<BoxDetail>("GET", "/api/v1/projects/lab/services/blank/box");
    expect(blank.body.preset).toBe("node-service");
  });

  it("can be followed by the deployment that applies them", async () => {
    const result = await cli.run(["box", "set", "lab/site", "--time", "90", "--deploy", "--wait"]);

    expect(result.code).toBe(0);
    expect(jsonOf<ActionEntry>(result)).toMatchObject({ type: "service.deploy", status: "succeeded" });
    expect((await boxOf()).modules.php?.settings?.requestSeconds).toBe(90);
    expect((await cli.run(["box", "set", "lab/site", "--time", "90", "--wait"])).code).toBe(2);
  });
});

describe("a box's processes", () => {
  it("are added, changed, turned off and removed", async () => {
    const processes = async () => (await boxOf()).processes;

    expect((await cli.run(["box", "process", "set", "lab/site", "worker"])).code).toBe(2);
    await cli.run(["box", "process", "set", "lab/site", "worker", "--command", "php worker.php"]);
    expect(await processes()).toMatchObject([{ name: "worker", command: "php worker.php", directory: "." }]);

    await cli.run(["box", "process", "set", "lab/site", "worker", "--directory", "/workspace/jobs"]);
    await cli.run(["box", "process", "off", "lab/site", "worker"]);
    expect(await processes()).toMatchObject([
      { name: "worker", command: "php worker.php", directory: "jobs", enabled: false },
    ]);

    expect((await cli.run(["box", "process", "remove", "lab/site", "worker"])).code).toBe(2);
    expect(await processes()).toHaveLength(1);
    expect((await cli.run(["box", "process", "remove", "lab/site", "worker", "--yes"])).code).toBe(0);
    expect(await processes()).toEqual([]);
  });

  it("are restarted alone, and the ones there are named when one is not", async () => {
    const restarted = await cli.run(["box", "process", "restart", "lab/site", "nginx", "--wait"]);
    expect(jsonOf<ActionEntry>(restarted).status).toBe("succeeded");

    const missing = await cli.run(["box", "process", "off", "lab/site", "queue"]);
    expect(missing.code).toBe(5);
    expect(errorOf(missing).code).toBe("unknown_process");
  });
});

describe("a box's hooks", () => {
  it("come from the command line or from a file, and the script alone is printed", async () => {
    await writeFile(join(folder, "build.sh"), "apk add --no-cache jq\n");

    expect((await cli.run(["box", "hook", "set", "lab/site", "build", "--file", "build.sh"])).code).toBe(0);
    expect((await boxOf()).hooks.build.trim()).toBe("apk add --no-cache jq");
    const shown = await cli.run(["box", "hook", "lab/site", "build", "--text"]);
    expect(shown.stdout.trim()).toBe("apk add --no-cache jq");
    expect((await boxOf()).hooks.start).not.toBe("");
  });

  it("are removed only once confirmed, the other one left alone", async () => {
    const { start } = (await boxOf()).hooks;
    expect((await cli.run(["box", "hook", "remove", "lab/site", "build"])).code).toBe(2);

    expect((await cli.run(["box", "hook", "remove", "lab/site", "build", "--yes"])).code).toBe(0);
    expect((await boxOf()).hooks).toEqual({ build: "", start });
  });
});

describe("a service that is not a box", () => {
  it("is told apart from one that does not exist", async () => {
    const app = await cli.run(["box", "shop/web"]);
    expect(app.code).toBe(5);
    expect(errorOf(app)).toMatchObject({ code: "not_a_box", message: "shop/web is not a box." });
    expect(errorOf(app).hint).toContain("--box");

    const missing = await cli.run(["box", "shop/nothing"]);
    expect(missing.code).toBe(5);
    expect(errorOf(missing).code).toBe("not_found");
  });
});

describe("the editor of a box", () => {
  it("is never opened with an API key", async () => {
    const result = await cli.run(["box", "editor", "token", "lab/site", "--yes"]);

    expect(result.code).toBe(3);
    expect(errorOf(result).code).toBe("session_required");
  });

  it("opens with a token a person asks for, for the time given", async () => {
    await cli.signIn();
    expect((await cli.run(["box", "editor", "token", "lab/site"])).code).toBe(2);
    expect((await cli.run(["box", "editor", "token", "lab/site", "--expires", "30m", "--yes"])).code).toBe(2);

    const issued = jsonOf<{ token: string; expiresAt: string; enabled: boolean }>(
      await cli.run(["box", "editor", "token", "lab/site", "--expires", "12h", "--yes"]),
    );
    expect(issued.enabled).toBe(true);
    expect(issued.token.length).toBeGreaterThan(20);
    expect((Date.parse(issued.expiresAt) - Date.now()) / 3_600_000).toBeCloseTo(12, 0);

    const shown = await cli.run(["box", "editor", "lab/site"]);
    expect(shown.stdout).not.toContain(issued.token);
  });

  it("closes again: the token first, then the editor", async () => {
    const revoked = jsonOf<{ access: boolean | string; expiresAt: string | null }>(
      await cli.run(["box", "editor", "revoke", "lab/site"]),
    );
    expect(revoked.expiresAt).toBeNull();

    const off = jsonOf<{ enabled: boolean }>(await cli.run(["box", "editor", "off", "lab/site"]));
    expect(off.enabled).toBe(false);
  });
});
