import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionPage, FileSource, FileSourceList } from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

let panel: LivePanel;
let folder: string;
let cli: TestedCli;

const SOURCES = "/api/v1/projects/shop/services/web/file-sources";
/** Nobody's key: the right shape, then 32 times the same byte. */
const HOST_KEY = `ssh-ed25519 ${Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from("ssh-ed25519"),
  Buffer.from([0, 0, 0, 32]),
  Buffer.alloc(32, 7),
]).toString("base64")}`;

beforeAll(async () => {
  panel = await startLivePanel();
  Object.assign(panel.context.deps.config, { helperImage: "opsifier/helper:test" });
  const { token: key } = await panel.createKey({ name: "files", level: "write" });
  folder = await mkdtemp(join(tmpdir(), "opsifier-files-"));
  cli = cliFor({ url: panel.url, key }, folder, async () => undefined);
  for (const name of ["media", "cache"]) {
    await panel.session("POST", "/api/v1/projects/shop/services/web/storage/mounts", {
      type: "volume",
      name,
      mountPath: `/srv/${name}`,
    });
  }
  await panel.deploy("shop", "web");
});

afterAll(async () => {
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

const files = (...argv: string[]) => cli.run(["files", ...argv]);
const known = async () => (await panel.session<FileSourceList>("GET", SOURCES)).body.items;
const copies = async () =>
  (await panel.session<ActionPage>("GET", "/api/v1/actions?type=service.files-copy&limit=100")).body.items;

describe("a folder of another server", () => {
  it("is named the way scp does, with the volume it goes to", async () => {
    const none = await files("shop/web", "--text");
    expect(none.stdout).toContain("opsifier files add shop/web");

    const path = await files("add", "shop/web", "deploy@old.example.com", "--volume", "media", "--text");
    expect(path.code).toBe(2);
    expect(path.stderr).toContain("<account>@<server>:<folder>");
    const volume = await files("add", "shop/web", "deploy@old.example.com:/srv/files", "--text");
    expect(volume.code).toBe(2);
    expect(volume.stderr).toContain("media, cache");
    expect(await known()).toEqual([]);
  });

  it("comes with the line to add there, and what is left to do", async () => {
    const added = await files(
      "add",
      "shop/web",
      "deploy@old.example.com:/var/www/site/sites/default/files/",
      "--volume",
      "media",
      "--folder",
      "library",
      "--text",
    );

    expect(added.code, added.stderr).toBe(0);
    const [source] = await known();
    expect(source).toMatchObject({
      host: "old.example.com",
      port: 22,
      user: "deploy",
      sourceFolder: "/var/www/site/sites/default/files",
      volumeName: "media",
      folder: "library",
      exclude: ["private", "css", "js", "styles", "php"],
    });
    expect(added.stdout).toContain("Left alone on both sides: private, css, js, styles, php");
    expect(added.stdout.split("\n")).toContain(source?.authorizedKey);
    expect(added.stdout).toContain("Known hosts");
    expect(added.stdout).toContain("opsifier files compare shop/web old.example.com");

    // Alone, so that it can be sent there as it is.
    const line = await files("line", "shop/web", "--text");
    expect(line.stdout).toBe(`${source?.authorizedKey}\n`);
    expect((await files("shop/web", "--text")).stdout).toContain("identity to confirm");
  });

  it("changes in part, and says when there is another line to put there", async () => {
    const kept = await files("set", "shop/web", "--exclude", "private,tmp/cache", "--text");
    expect(kept.code, kept.stderr).toBe(0);
    expect(kept.stdout).not.toContain("authorized_keys");
    const [before] = await known();
    expect(before).toMatchObject({ exclude: ["private", "tmp/cache"], folder: "library", user: "deploy" });

    const moved = await files(
      "set",
      "shop/web",
      "--from",
      "deploy@old.example.com:/srv/site/files",
      "--text",
    );
    expect(moved.stdout).toContain("authorized_keys");
    const [after] = await known();
    expect(after).toMatchObject({ id: before?.id, sourceFolder: "/srv/site/files", folder: "library" });
    // The line that is there would go on opening the first folder.
    expect(after?.keyFingerprint).not.toBe(before?.keyFingerprint);
    expect(moved.stdout).toContain(after?.authorizedKey);
  });
});

describe("comparing", () => {
  it("waits for the identity of that server to be confirmed", async () => {
    const refused = await files("compare", "shop/web");
    expect(refused.code).not.toBe(0);
    expect(errorOf(refused).code).toBe("ssh_host_unknown");

    await panel.session("POST", "/api/v1/settings/known-hosts", {
      host: "old.example.com",
      port: 22,
      publicKey: HOST_KEY,
    });
    expect((await files("shop/web", "--text")).stdout).toContain("never compared");
  });

  it("says what a copy would bring, and how to ask for it", async () => {
    const compared = await files("compare", "shop/web", "old.example.com", "--text");

    expect(compared.code, compared.stderr).toBe(0);
    expect(compared.stdout).toMatch(/New files +2\nChanged files +1\nOnly here +1\nTo copy +321\.5 KB/);
    expect(compared.stdout).toMatch(/new +2026-12\/brochure\.pdf/);
    expect(compared.stdout).toContain("opsifier files copy shop/web old.example.com --confirm media");
    expect((await files("shop/web", "--text")).stdout).toContain("2 new, 1 changed, 321.5 KB to copy");

    const read = jsonOf<FileSource>(await files("compare", "shop/web"));
    expect(read.lastComparison).toMatchObject({ newFiles: 2, extraFiles: 1 });
  });
});

describe("copying", () => {
  it("says what it does, and goes nowhere until the name of the volume is given", async () => {
    const asked = await files("copy", "shop/web", "--text");
    expect(asked.code).toBe(2);
    expect(asked.stderr).toContain("A safety copy of the volume is taken first");
    expect(asked.stderr).toContain("The files that are only here stay.");
    expect(asked.stderr).toContain("--confirm media");

    const deleting = await files("copy", "shop/web", "--delete", "--delete-limit", "25", "--text");
    expect(deleting.stderr).toContain("more than 25 % of them");
    expect((await files("copy", "shop/web", "--delete-limit", "25", "--confirm", "media")).code).toBe(2);
    expect((await files("copy", "shop/web", "--confirm", "cache")).code).not.toBe(0);
    expect(await copies()).toEqual([]);
  });

  it("deletes nothing unless it is asked to", async () => {
    const copied = await files(
      "copy",
      "shop/web",
      "--no-safety-backup",
      "--confirm",
      "media",
      "--wait",
      "--text",
    );
    expect(copied.code, copied.stderr).toBe(0);
    expect((await known())[0]?.lastCopy).toMatchObject({ copiedFiles: 3, deletedFiles: 0 });
    expect((await files("shop/web", "--text")).stdout).toMatch(/ copied, 20/);

    const cleaned = await files(
      "copy",
      "shop/web",
      "--delete",
      "--no-safety-backup",
      "--confirm",
      "media",
      "--wait",
    );
    expect(cleaned.code, cleaned.stderr).toBe(0);
    expect((await known())[0]?.lastCopy).toMatchObject({ outcome: "succeeded", deletedFiles: 1 });
  });
});

describe("several folders", () => {
  it("are told apart by their server, or by their id when it is the same one", async () => {
    const add = (place: string) => files("add", "shop/web", place, "--volume", "cache", "--exclude", "");
    const second = jsonOf<FileSource>(await add("deploy@old.example.com:/srv/cache"));
    const third = jsonOf<FileSource>(await add("web@198.51.100.7:/srv/cache"));
    expect([second.exclude, third.host]).toEqual([[], "198.51.100.7"]);

    expect((await files("line", "shop/web")).code).toBe(2);
    const several = await files("line", "shop/web", "old.example.com", "--text");
    expect(several.code).toBe(2);
    expect(several.stderr).toContain(second.id);
    expect(jsonOf(await files("line", "shop/web", second.id))).toEqual({
      authorizedKey: second.authorizedKey,
    });
    expect(errorOf(await files("line", "shop/web", "new.example.com")).message).toContain("198.51.100.7");
  });

  it("are taken away once confirmed", async () => {
    expect((await files("remove", "shop/web", "198.51.100.7")).code).toBe(2);
    expect(await known()).toHaveLength(3);

    const removed = await files("remove", "shop/web", "198.51.100.7", "--yes", "--text");
    expect(removed.code, removed.stderr).toBe(0);
    expect(removed.stdout).toContain("the account web of 198.51.100.7");
    expect(await known()).toHaveLength(2);
  });
});
