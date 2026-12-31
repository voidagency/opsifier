import {
  type ActionEntry,
  createImageRequest,
  type ImageBuild,
  type ImageBuildPage,
  type ImageList,
  type ImageSettings,
  type ImageTagList,
} from "@opsifier/contract";
import { afterEach, describe, expect, it } from "vitest";
import { apiErrorOf } from "../../testing/harness";
import type { Access } from "../access/rules";
import { REFUSED_PASSWORD } from "./oci/simulated";
import { createImage } from "./settings";
import { simulatedCommit } from "./simulated";
import {
  holdBuilds,
  IMAGE,
  type ImagePanel,
  openPanel,
  openWithImage,
  PROJECT,
  REGISTRY,
  REGISTRY_PASSWORD,
  RULES,
  refusalOf,
} from "./testing";

const REPOSITORY = "github.com/acme/shop";
const at = (name: string) => simulatedCommit(`${REPOSITORY} ${name}`);
const BASE = `projects/${PROJECT}/images/${IMAGE}`;

const panels: ImagePanel[] = [];
const keep = async (opening: Promise<ImagePanel>) => {
  const panel = await opening;
  panels.push(panel);
  return panel;
};
const open = (...args: Parameters<typeof openWithImage>) => keep(openWithImage(...args));

afterEach(async () => {
  for (const panel of panels.splice(0)) {
    await panel.context.close();
  }
});

/** What the outside world was asked to run for builds, without what only measures the builder. */
const buildsRun = ({ context }: ImagePanel) =>
  (context.deps.tools as unknown as { calls: Array<{ command: string; args: string[] }> }).calls.filter(
    ({ command, args }) =>
      command === "docker" && args[1] === "build" && !args.includes("--output=type=cacheonly"),
  );

describe("the registries of the panel", () => {
  it("keeps one only once it could sign in there, and never shows its password", async () => {
    const panel = await keep(openPanel());

    const refused = await panel.call("image-destinations", {
      body: { name: "Ours", address: REGISTRY, username: "builder", password: REFUSED_PASSWORD },
    });
    expect([refused.status, apiErrorOf(refused).code]).toEqual([400, "registry_access"]);
    expect(apiErrorOf(refused).fields).toEqual({ password: "The registry refused this account" });
    expect((await panel.ask<{ items: unknown[] }>("image-destinations")).items).toEqual([]);

    const added = await panel.addRegistry("Ours", `https://${REGISTRY}/v2/`);
    expect(added).toMatchObject({
      name: "Ours",
      kind: "external",
      address: REGISTRY,
      images: 0,
      problem: null,
    });
    const everything = JSON.stringify([
      added,
      await panel.ask("image-destinations"),
      await panel.ask("actions"),
    ]);
    expect(everything).not.toContain(REGISTRY_PASSWORD);
    expect(everything).toContain("Add the image registry Ours");
  });

  it("asks for the password again before showing it to another address", async () => {
    const panel = await keep(openPanel());
    const { id } = await panel.addRegistry();
    const change = (body: object) =>
      panel.call(`image-destinations/${id}`, {
        method: "PUT",
        body: { name: "Ours", username: "builder", ...body },
      });

    const elsewhere = await change({ address: "other.example.com" });
    expect([elsewhere.status, apiErrorOf(elsewhere).code]).toEqual([400, "password_required"]);
    expect(panel.registry("other.example.com").calls).toEqual([]);

    // The same address, whatever way it is written, keeps the one there is.
    expect((await change({ address: `https://${REGISTRY}:443`, name: "Renamed" })).status).toBe(200);
    expect((await change({ address: "other.example.com", password: "another one" })).status).toBe(200);
  });

  it("says what became of the last time it signed in", async () => {
    const panel = await keep(openPanel());
    const { id } = await panel.addRegistry();
    const check = () =>
      panel.ask<{ problem: { code: string } | null }>(`image-destinations/${id}/check`, { method: "POST" });

    panel.registry().accounts = new Map([["builder", "changed there"]]);
    expect((await check()).problem?.code).toBe("registry_access");
    panel.registry().handler = () => {
      throw new TypeError("fetch failed");
    };
    expect((await check()).problem?.code).toBe("registry_no_answer");
    panel.registry().handler = undefined;
    panel.registry().accounts = null;
    expect((await check()).problem).toBeNull();
  });

  it("does not let go of one that an image or a server uses, nor lets an address break an image", async () => {
    const panel = await open();
    const mirror = await panel.addRegistry("Mirror", "mirror.example.com");
    const [ours] = (
      await panel.ask<{ items: Array<{ id: string; name: string }> }>("image-destinations")
    ).items.filter(({ name }) => name === "Ours");
    await panel.letBuild("main", { mirror: mirror.id });

    const remove = (id: string) => refusalOf(panel.call(`image-destinations/${id}`, { method: "DELETE" }));
    expect(await remove(ours?.id ?? "")).toEqual({ status: 409, code: "destination_in_use" });
    expect(await remove(mirror.id)).toEqual({ status: 409, code: "destination_is_mirror" });

    await panel.addImage({
      name: "deep",
      targets: [{ destination: ours?.id ?? "", repository: "acme/team/deep" }],
    });
    // Docker Hub has no names in three parts.
    const moved = await panel.call(`image-destinations/${ours?.id}`, {
      method: "PUT",
      body: { name: "Ours", address: "docker.io", username: "builder", password: "one more" },
    });
    expect([moved.status, apiErrorOf(moved).code]).toEqual([409, "destination_address_clash"]);

    // Nor can two registries become one, with an image of each in the same place.
    await panel.addImage({ name: "twin", targets: [{ destination: mirror.id, repository: "acme/shop" }] });
    const joined = await panel.call(`image-destinations/${mirror.id}`, {
      method: "PUT",
      body: { name: "Mirror", address: REGISTRY, username: "builder", password: "one more" },
    });
    expect([joined.status, apiErrorOf(joined)]).toMatchObject([
      409,
      { code: "destination_address_clash", params: { image: `${PROJECT}/twin` } },
    ]);
  });
});

describe("the servers that build", () => {
  it("starts the builder at once, and says how each processor runs there", async () => {
    const panel = await keep(openPanel());
    const action = await panel.letBuild();
    expect(action).toMatchObject({ status: "succeeded", type: "image.builder", projectName: null });

    const [builder] = await panel.builders();
    expect(builder).toMatchObject({
      server: "main",
      isDefault: true,
      cpus: 2,
      memoryMb: 4096,
      atOnce: 1,
      cacheGb: 20,
      mirror: null,
      status: "ready",
      problem: null,
      images: 0,
      running: 0,
      waiting: 0,
    });
    expect(builder?.platforms.map(({ platform }) => platform).sort()).toEqual(["linux/amd64", "linux/arm64"]);
  });

  it("refuses more than the server has, and keeps what was asked with the reason", async () => {
    const panel = await keep(openPanel());
    const action = await panel.letBuild("main", { cpus: 200 });
    expect(action).toMatchObject({ status: "failed" });
    const [builder] = await panel.builders();
    expect(builder).toMatchObject({ status: "failed", cpus: 200, problem: { code: "builder_too_large" } });
  });

  it("is only taken away from a server nothing counts on", async () => {
    const panel = await open({ server: "main" });
    const remove = () => panel.call<ActionEntry>("image-builders/main", { method: "DELETE" });
    expect(await refusalOf(remove())).toEqual({ status: 409, code: "builder_in_use" });
    expect(await refusalOf(panel.call("image-builders/nowhere", { method: "DELETE" }))).toMatchObject({
      status: 404,
    });

    await panel.ask(`${BASE}`, { method: "DELETE", body: { confirm: IMAGE } });
    const going = await remove();
    expect(going.status).toBe(202);
    expect((await panel.finished(going.body)).status).toBe("succeeded");
    expect(await panel.builders()).toEqual([]);
  });
});

describe("the settings of an image", () => {
  it("keeps what it is given, and shows arguments and secrets by name", async () => {
    const panel = await open({
      name: "site",
      dockerfile: "./docker/site/Dockerfile",
      context: "/docker",
      stage: "runtime",
      arguments: "NODE_VERSION=22\nAPI_URL=https://api.example.com/hidden",
      rules: [
        { ...RULES[0], dockerfile: "docker/old/Dockerfile", arguments: "NODE_VERSION=18" } as never,
        RULES[1] as never,
      ],
    });
    const path = `projects/${PROJECT}/images/site`;
    await panel.ask(`${path}/secrets/NPM_TOKEN`, { method: "PUT", body: { value: "secret-of-the-build" } });

    const settings = await panel.ask<Record<string, unknown>>(`${path}/settings`);
    expect(settings).toMatchObject({
      projectName: PROJECT,
      name: "site",
      dockerfile: "docker/site/Dockerfile",
      context: "/docker",
      stage: "runtime",
      arguments: ["NODE_VERSION", "API_URL"],
      secrets: [{ name: "NPM_TOKEN", tagsOnly: false }],
      platform: "linux/amd64",
      server: null,
      lostServer: null,
      targets: [{ destination: { name: "Ours", address: REGISTRY }, repository: "acme/shop" }],
      watch: true,
      signal: null,
    });
    expect((settings.rules as object[])[0]).toMatchObject({
      dockerfile: "docker/old/Dockerfile",
      context: null,
      arguments: ["NODE_VERSION"],
    });
    const shown = JSON.stringify(settings);
    expect(shown).not.toContain("hidden");
    expect(shown).not.toContain("secret-of-the-build");

    const revealed = await panel.ask<{ arguments: string; rules: Record<string, string> }>(
      `${path}/arguments/reveal`,
      { method: "POST" },
    );
    expect(revealed.arguments).toContain("https://api.example.com/hidden");
    expect(Object.values(revealed.rules)).toEqual(["NODE_VERSION=18"]);
    expect(JSON.stringify(await panel.ask("actions"))).toContain(
      `Reveal the build arguments of image ${PROJECT}/site`,
    );
  });

  it("keeps the arguments nobody sent again, and those of a rule wherever it goes", async () => {
    const panel = await open({
      arguments: "A=1",
      rules: [{ ...RULES[0], arguments: "B=2" } as never, RULES[1] as never],
    });
    const settings = await panel.ask<{
      rules: Array<{ id: string }>;
      targets: Array<{ destination: { id: string } }>;
    }>(`${BASE}/settings`);
    const [version, main] = settings.rules;
    const targets = [{ destination: settings.targets[0]?.destination.id, repository: "acme/shop" }];
    const source = { type: "github", repository: "acme/shop" };
    const save = (body: object) =>
      panel.ask<{ arguments: string[]; rules: Array<{ id: string; arguments: string[] }> }>(BASE, {
        method: "PUT",
        body: { source, targets, ...body },
      });

    // In another order, and with another pattern for one of them.
    const changed = await save({
      rules: [RULES[1], { ...RULES[0], id: version?.id, pattern: "release-{version}" }],
    });
    expect(changed.arguments).toEqual(["A"]);
    expect(changed.rules.map(({ id, arguments: names }) => [id, names])).toEqual([
      [main?.id, []],
      [version?.id, ["B"]],
    ]);
    const emptied = await save({ arguments: "", rules: [{ ...RULES[0], id: version?.id, arguments: "" }] });
    expect([emptied.arguments, emptied.rules[0]?.arguments]).toEqual([[], []]);
  });

  it("points at the field that can't be used", async () => {
    const panel = await open();
    const hub = await panel.addRegistry("Hub", "docker.io");
    const again = await panel.addRegistry("Ours again", REGISTRY, "someone-else");
    const [ours] = (await panel.ask<{ items: Array<{ id: string }> }>("image-destinations")).items.filter(
      (item) => (item as { name?: string }).name === "Ours",
    );
    const refused = async (changes: object) => {
      const result = await panel.call(`projects/${PROJECT}/images`, {
        body: {
          name: "other",
          source: { type: "github", repository: "acme/shop" },
          targets: [{ destination: ours?.id, repository: "acme/other" }],
          ...changes,
        },
      });
      const { code, fields } = apiErrorOf(result);
      return [result.status, code, Object.keys(fields ?? {})];
    };

    expect(await refused({ name: IMAGE })).toEqual([409, "image_exists", ["name"]]);
    expect(await refused({ targets: [{ destination: "nowhere", repository: "a/b" }] })).toEqual([
      400,
      "no_such_destination",
      ["targets.0.destination"],
    ]);
    expect(await refused({ targets: [{ destination: hub.id, repository: "alone" }] })).toEqual([
      400,
      "validation_failed",
      ["targets.0.repository"],
    ]);
    expect(
      await refused({
        targets: [
          { destination: ours?.id, repository: "a/b" },
          { destination: again.id, repository: "c/d" },
        ],
      }),
    ).toEqual([400, "account_twice", ["targets.1.destination"]]);
    expect(await refused({ reads: [again.id] })).toEqual([400, "account_twice", ["reads"]]);
    expect(await refused({ arguments: "DOCKER_HOST=tcp://x" })).toEqual([
      400,
      "validation_failed",
      ["arguments"],
    ]);
    expect(await refused({ rules: [{ ...RULES[0], arguments: "BUILDX_CONFIG=/x" }] })).toEqual([
      400,
      "validation_failed",
      ["rules.0.arguments"],
    ]);
    expect(await refused({ source: { type: "git", url: "git@git.example.org:acme/shop.git" } })).toEqual([
      400,
      "ssh_host_unknown",
      ["source.url"],
    ]);
    expect((await refused({ server: "elsewhere" }))[0]).toBe(404);
  });

  it("is the only one that goes where it goes", async () => {
    const panel = await open();
    const { items } = await panel.ask<{ items: Array<{ id: string }> }>("image-destinations");
    const targets = (repository: string) => [{ destination: items[0]?.id ?? "", repository }];
    await panel.addImage({ name: "blog", targets: targets("acme/blog") });
    // Two of them there would take each other's names, one build after the other.
    const taken = async (path: string, body: object, method: "POST" | "PUT" = "POST") => {
      const answer = await panel.call(path, { method, body });
      const { code, fields, params } = apiErrorOf(answer);
      return [answer.status, code, Object.keys(fields ?? {}), params];
    };
    const elsewhere = [
      400,
      "repository_taken_by",
      ["targets.0.repository"],
      { image: `${PROJECT}/${IMAGE}` },
    ];
    const source = { type: "github", repository: "acme/other" };
    await panel.ask("projects", { body: { name: "other" } });
    expect(
      await taken("projects/other/images", { name: "app", source, targets: targets("acme/shop") }),
    ).toEqual(elsewhere);
    expect(
      await taken(`projects/${PROJECT}/images/blog`, { source, targets: targets("acme/shop") }, "PUT"),
    ).toEqual(elsewhere);
    // Its own place is not somebody else's.
    await panel.ask(`projects/${PROJECT}/images/blog`, {
      method: "PUT",
      body: { source, targets: targets("acme/blog") },
    });

    // Only administrators change settings, and they see every project. Anybody else would not be told whose.
    const elsewhereOnly = { admin: false, projects: new Map([["other", "maintainer"]]) } as unknown as Access;
    const asked = createImageRequest.parse({ name: "app", source, targets: targets("acme/shop") });
    let refused: unknown;
    try {
      createImage(panel.deps, "other", asked, elsewhereOnly);
    } catch (error) {
      refused = error;
    }
    expect(refused).toMatchObject({ code: "repository_taken" });
    expect(`${refused} ${JSON.stringify(refused)}`).not.toContain(`${PROJECT}/`);
  });

  it("makes a deploy key, whose private half never leaves", async () => {
    const panel = await open();
    const made = await panel.ask<{ deployKey: { publicKey: string; boundTo: string | null } }>(
      `${BASE}/ssh-key`,
      {
        method: "POST",
      },
    );
    expect(made.deployKey).toMatchObject({ boundTo: null });
    expect(made.deployKey.publicKey).toMatch(/^ssh-ed25519 \S+ opsifier-image-shop-app$/);
    expect(JSON.stringify(made)).not.toContain("PRIVATE KEY");
    const gone = await panel.ask<{ deployKey: unknown }>(`${BASE}/ssh-key`, { method: "DELETE" });
    expect(gone.deployKey).toBeNull();
    expect((await refusalOf(panel.call(`${BASE}/ssh-key`, { method: "DELETE" }))).status).toBe(404);
  });

  it("says what rules would do before anybody saves them", async () => {
    const panel = await open();
    const preview = await panel.ask<{
      rules: Array<{ takes: number; latest: Array<{ name: string; names: unknown[] }>; recipe: object }>;
      left: { branches: number; tags: number };
      refs: { items: unknown[]; cut: boolean };
    }>(`projects/${PROJECT}/images/preview`, {
      body: {
        image: IMAGE,
        dockerfile: "Dockerfile",
        rules: [
          { on: "tag", pattern: "v{major}.0.{patch}", tags: ["{major}"], dockerfile: "old/Dockerfile" },
          { on: "tag", pattern: "v{version}", tags: ["{version}"] },
        ],
      },
    });
    expect(preview.rules).toEqual([
      expect.objectContaining({
        takes: 1,
        recipe: { dockerfile: "old/Dockerfile", context: "/", stage: "" },
      }),
      expect.objectContaining({ takes: 2, recipe: { dockerfile: "Dockerfile", context: "/", stage: "" } }),
    ]);
    expect(preview.rules[1]?.latest[0]).toMatchObject({
      name: "v1.1.1",
      names: [{ name: "1.1.1", moves: false }],
    });
    expect(preview.left).toMatchObject({ branches: 2, tags: 0 });
    expect(preview.refs).toMatchObject({ cut: false });
    expect(preview.refs.items).toHaveLength(5);
  });
});

describe("a build", () => {
  it("builds a branch, sends the image by its digest and gives it its names", async () => {
    const panel = await open();
    const asked = await panel.start({ kind: "branch", name: "main" });
    expect(asked).toMatchObject({
      number: 1,
      status: "waiting",
      trigger: "manual",
      origin: "session",
      actorEmail: "admin@example.com",
      repository: "acme/shop",
      commit: at("main"),
      server: "main",
      platform: "linux/amd64",
    });

    const build = await panel.settled(asked);
    const short = at("main").slice(0, 12);
    const key = `${REGISTRY}/acme/shop`;
    expect(build).toMatchObject({
      status: "succeeded",
      problem: null,
      reusedBuild: null,
      names: [
        { name: "main", moves: true, outcomes: { [key]: "done" } },
        { name: `main-${short}`, moves: false, outcomes: { [key]: "done" } },
      ],
      repositories: [key],
      // Its layers, and the few lines that say what to run.
      sizeBytes: 117_001_000,
    });
    expect(build.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(panel.registry().tags("acme/shop")).toEqual({
      main: build.digest,
      [`main-${short}`]: build.digest,
    });

    const action = await panel.finished({ id: build.actionId ?? "" });
    expect(action).toMatchObject({
      type: "image.build",
      title: `Build ${PROJECT}/${IMAGE} from main`,
      projectName: PROJECT,
      serviceName: null,
      status: "succeeded",
    });
    expect(action.log).toContain(`${key}:main leads to this image`);

    const [run] = buildsRun(panel);
    expect(run?.args).toContain("--platform=linux/amd64");
    expect(run?.args.join(" ")).toContain("push-by-digest=true");
    // No name is in what is sent: only the panel gives them.
    expect(run?.args.join(" ")).not.toContain("acme/shop:");
  });

  it("says what the image before it weighed", async () => {
    const panel = await open();
    const first = await panel.built({ kind: "branch", name: "main" });
    expect(first).toMatchObject({ sizeBytes: 117_001_000, sizeBefore: null });
    panel.images.layers = [...panel.images.layers, 400_000_000];
    panel.push("branch", "main");
    const second = await panel.built({ kind: "branch", name: "main" });
    expect(second).toMatchObject({ sizeBytes: 517_001_000, sizeBefore: 117_001_000 });
    // One that has no weight yet has nothing to be compared with either.
    panel.images.onBuild = () => ({ exitCode: 1, tail: ["ERROR: failed to solve: something"] });
    panel.push("branch", "main");
    const failed = await panel.settled(await panel.start({ kind: "branch", name: "main" }));
    expect(failed).toMatchObject({ status: "failed", sizeBytes: null, sizeBefore: null });
    panel.images.onBuild = undefined;
    panel.push("branch", "main");
    expect(await panel.built({ kind: "branch", name: "main" })).toMatchObject({ sizeBefore: 517_001_000 });
  });

  it("follows the recipe of the rule that takes the ref", async () => {
    const panel = await open({
      dockerfile: "docker/new/Dockerfile",
      arguments: "NODE_VERSION=22\nREGION=eu",
      rules: [
        {
          on: "tag",
          pattern: "v1.0.{patch}",
          tags: ["1.0.{patch}"],
          dockerfile: "docker/old/Dockerfile",
          context: "/docker/old",
          stage: "legacy",
          arguments: "NODE_VERSION=18",
        },
        { on: "tag", pattern: "v{version}", tags: ["{version}"] },
      ],
    });
    panel.tools.checkoutFiles = {
      "docker/old/Dockerfile": "FROM scratch AS legacy\n",
      "docker/new/Dockerfile": "FROM scratch\n",
    };
    const old = await panel.built({ kind: "tag", name: "v1.0.0" });
    const recent = await panel.built({ kind: "tag", name: "v1.1.0" });
    expect([old.problem, recent.problem]).toEqual([null, null]);
    expect(old.recipe).toEqual({
      dockerfile: "docker/old/Dockerfile",
      context: "/docker/old",
      stage: "legacy",
    });
    // Two recipes are two images: what one weighs says nothing of the other.
    expect([old.sizeBefore, recent.sizeBefore]).toEqual([null, null]);
    expect(recent.recipe).toEqual({ dockerfile: "docker/new/Dockerfile", context: "/", stage: "" });

    const runs = buildsRun(panel) as unknown as Array<{ args: string[]; env: Record<string, string> }>;
    expect(runs.map(({ env }) => [env.NODE_VERSION, env.REGION])).toEqual([
      ["18", "eu"],
      ["22", "eu"],
    ]);
    expect(runs[0]?.args).toContain("--target=legacy");
    expect(runs[1]?.args.some((arg) => arg.startsWith("--target="))).toBe(false);
  });

  it("builds the same code once for its versions, apart from what its branches gave", async () => {
    const panel = await open();
    const commit = at("main");
    panel.images.repositories.set(REPOSITORY, [
      { kind: "branch", name: "main", commit },
      { kind: "tag", name: "v2.0.0", commit },
      { kind: "tag", name: "v2.0.1", commit },
    ]);
    const branch = await panel.built({ kind: "branch", name: "main" });
    const version = await panel.built({ kind: "tag", name: "v2.0.0" });
    expect(version).toMatchObject({ status: "succeeded", reusedBuild: null });
    expect(buildsRun(panel)).toHaveLength(2);

    const second = await panel.built({ kind: "tag", name: "v2.0.1" });
    expect(second).toMatchObject({ status: "succeeded", digest: version.digest, reusedBuild: 2 });
    const chosen = await panel.start({ kind: "commit", name: commit }, { names: ["candidate"] });
    expect(await panel.settled(chosen)).toMatchObject({ digest: branch.digest, reusedBuild: 1 });
    expect(buildsRun(panel)).toHaveLength(2);
    expect(panel.registry().tags("acme/shop")).toMatchObject({
      "2.0.0": version.digest,
      "2.0.1": version.digest,
      latest: version.digest,
      main: branch.digest,
      candidate: branch.digest,
    });

    // Unless its settings say otherwise since, or a registry lost it.
    await panel.ask(`${BASE}/secrets/TOKEN`, { method: "PUT", body: { value: "changes what is built" } });
    const after = await panel.built({ kind: "branch", name: "main" });
    expect(after.reusedBuild).toBeNull();
    expect(buildsRun(panel)).toHaveLength(3);
  });

  it("keeps a secret from all but the builds of Git tags, once told to", async () => {
    const panel = await open();
    const given: string[][] = [];
    panel.images.onBuild = ({ args }) => {
      given.push(args.filter((arg) => arg.startsWith("id=")).map((arg) => arg.split("env=")[1] ?? ""));
      return undefined;
    };
    const secret = (name: string, body: object) =>
      panel.call<ImageSettings>(`${BASE}/secrets/${name}`, { method: "PUT", body });
    await secret("READ_TOKEN", { value: "for every build" });
    await secret("PUBLISH_TOKEN", { value: "for versions", tagsOnly: true });
    const refused = await secret("NOTHING_YET", { tagsOnly: true });
    expect([refused.status, apiErrorOf(refused).fields]).toEqual([400, { value: "Required" }]);

    const branch = await panel.built({ kind: "branch", name: "main" });
    // A commit is no version either, whatever it is given as a name.
    const commit = panel.push("branch", "topic");
    await panel.settled(await panel.start({ kind: "commit", name: commit }, { names: ["v9.0.0"] }));
    panel.push("tag", "v2.0.0", { commit: at("main") });
    await panel.built({ kind: "tag", name: "v2.0.0" });
    expect(given).toEqual([["READ_TOKEN"], ["READ_TOKEN"], ["READ_TOKEN", "PUBLISH_TOKEN"]]);
    const { log } = await panel.finished({ id: branch.actionId ?? "" });
    expect(log).toContain("Kept for the builds of Git tags, so not given to this one: PUBLISH_TOKEN");

    // Who is given it changes without anybody having to know its value, and the other way round.
    const { body: open_ } = await secret("PUBLISH_TOKEN", { tagsOnly: false });
    expect(open_.secrets.map(({ name, tagsOnly }) => [name, tagsOnly])).toEqual([
      ["PUBLISH_TOKEN", false],
      ["READ_TOKEN", false],
    ]);
    await secret("READ_TOKEN", { tagsOnly: true });
    const { body: kept } = await secret("READ_TOKEN", { value: "another" });
    expect(kept.secrets.map(({ name, tagsOnly }) => [name, tagsOnly])).toEqual([
      ["PUBLISH_TOKEN", false],
      ["READ_TOKEN", true],
    ]);
  });

  it("never gives a version twice, and says so before it builds", async () => {
    const panel = await open();
    const first = await panel.built({ kind: "tag", name: "v1.1.1" });
    expect(first.status).toBe("succeeded");

    const again = await panel.built({ kind: "tag", name: "v1.1.1" }, { fresh: true });
    expect(again).toMatchObject({ status: "failed", problem: { code: "version_exists" }, digest: null });
    expect(buildsRun(panel)).toHaveLength(1);
    expect(panel.registry().tags("acme/shop")["1.1.1"]).toBe(first.digest);

    // The same tag asked for again is the same image: there is nothing to do, and nothing wrong.
    expect(await panel.built({ kind: "tag", name: "v1.1.1" })).toMatchObject({
      status: "succeeded",
      reusedBuild: 1,
    });
  });

  it("leaves a version somebody else put in the registry", async () => {
    const panel = await open();
    const theirs = panel.registry().push("acme/shop", { layers: [5], content: "theirs" });
    panel.registry().name("acme/shop", "1.1.0", theirs);
    panel.registry().name("acme/shop", "latest", theirs);

    const build = await panel.built({ kind: "tag", name: "v1.1.0" });
    expect(build.problem).toMatchObject({
      code: "version_exists",
      params: { name: "1.1.0", repository: `${REGISTRY}/acme/shop` },
    });
    expect(panel.registry().tags("acme/shop")).toEqual({ "1.1.0": theirs, latest: theirs });
    // A name that moves is another matter: the rules say it follows what is built here.
    const next = await panel.built({ kind: "tag", name: "v1.1.1" });
    expect(panel.registry().tags("acme/shop").latest).toBe(next.digest);
  });

  it("sends the same image to two registries, and tells what became of each name in each", async () => {
    const panel = await open();
    const second = await panel.addRegistry("Second", "second.example.com", "pusher", "second-password-2");
    const settings = await panel.ask<{ targets: Array<{ destination: { id: string } }> }>(`${BASE}/settings`);
    await panel.ask(BASE, {
      method: "PUT",
      body: {
        source: { type: "github", repository: "acme/shop" },
        targets: [
          { destination: settings.targets[0]?.destination.id, repository: "acme/shop" },
          { destination: second.id, repository: "mirror/shop" },
        ],
        rules: RULES,
      },
    });
    // It takes images there, and refuses to call them anything.
    panel.registry("second.example.com").handler = (method) =>
      method === "PUT"
        ? new Response(JSON.stringify({ errors: [{ code: "DENIED", message: "no tags today" }] }), {
            status: 405,
          })
        : undefined;

    const build = await panel.built({ kind: "branch", name: "main" });
    expect(build).toMatchObject({ status: "failed", problem: { code: "registry_refused" } });
    expect(build.names[0]?.outcomes).toEqual({
      [`${REGISTRY}/acme/shop`]: "done",
      "second.example.com/mirror/shop": "failed",
    });
    expect(build.digest).not.toBeNull();

    // Doing it again only gives the names that are missing.
    panel.registry("second.example.com").handler = undefined;
    const retried = await panel.settled(
      await panel.ask<ImageBuild>(`${BASE}/builds/1/retry`, { method: "POST" }),
    );
    expect(retried).toMatchObject({
      status: "succeeded",
      trigger: "retry",
      reusedBuild: 1,
      digest: build.digest,
    });
    expect(buildsRun(panel)).toHaveLength(1);
    expect(panel.registry("second.example.com").tags("mirror/shop").main).toBe(build.digest);
  });

  it("says why it failed, without a word of what it was given", async () => {
    const panel = await open({ arguments: "SETTING=visible-argument-value" });
    await panel.ask(`${BASE}/secrets/NPM_TOKEN`, { method: "PUT", body: { value: "very-secret-token" } });
    panel.images.onBuild = ({ env }) => ({
      exitCode: 1,
      tail: [
        `#7 0.120 using ${env.NPM_TOKEN} and ${REGISTRY_PASSWORD}`,
        "------",
        " > [runtime 4/7] RUN npm run build:",
        "------",
        'ERROR: failed to solve: process "/bin/sh -c npm run build" did not complete successfully: exit code: 2',
      ],
    });
    const build = await panel.built({ kind: "branch", name: "main" });
    expect(build).toMatchObject({
      status: "failed",
      digest: null,
      problem: { code: "build_failed", params: { step: "RUN npm run build", exitCode: 2 } },
    });
    const { log } = await panel.ask<{ log: string }>(`actions/${build.actionId}`);
    expect(log).toContain("RUN npm run build");
    expect(log).not.toContain("very-secret-token");
    expect(log).not.toContain(REGISTRY_PASSWORD);
    const { calls } = panel.context.deps.tools as unknown as { calls: Array<{ args: string[] }> };
    const commands = JSON.stringify(calls.map(({ args }) => args));
    expect(commands).not.toContain("very-secret-token");
    expect(commands).not.toContain(REGISTRY_PASSWORD);
    expect(commands).not.toContain("visible-argument-value");
  });

  it("needs a name for what no rule takes", async () => {
    const panel = await open();
    const start = (body: object) => panel.call(`${BASE}/builds`, { body });
    expect(await refusalOf(start({ ref: { kind: "branch", name: "develop" } }))).toEqual({
      status: 400,
      code: "no_names",
    });
    expect(await refusalOf(start({ ref: { kind: "branch", name: "gone" } }))).toEqual({
      status: 409,
      code: "ref_missing",
    });
    expect((await refusalOf(start({ ref: { kind: "commit", name: "abc123" } }))).status).toBe(400);

    const named = await panel.built({ kind: "branch", name: "develop" }, { names: ["preview"] });
    expect(named).toMatchObject({ status: "succeeded", names: [{ name: "preview", moves: true }] });
    const commit = await panel.built({ kind: "commit", name: at("v1.0.0") }, { names: ["9.9.9"] });
    // Typed by hand, a version is a version all the same.
    expect(commit).toMatchObject({ status: "succeeded", names: [{ name: "9.9.9", moves: false }] });
    expect(await panel.built({ kind: "branch", name: "develop" }, { names: ["9.9.9"] })).toMatchObject({
      problem: { code: "version_exists" },
    });
  });

  it("takes over a name it never gave only when told to", async () => {
    const panel = await open();
    const theirs = panel.registry().push("acme/shop", { layers: [5], content: "theirs" });
    panel.registry().name("acme/shop", "prod", theirs);
    const refused = await panel.built({ kind: "branch", name: "main" }, { names: ["prod"] });
    expect(refused).toMatchObject({ status: "failed", problem: { code: "name_taken" } });
    expect(buildsRun(panel)).toHaveLength(0);
    const taken = await panel.built({ kind: "branch", name: "main" }, { names: ["prod"], replace: true });
    expect(taken.status).toBe("succeeded");
    expect(panel.registry().tags("acme/shop").prod).toBe(taken.digest);
  });

  it("is refused when no server builds", async () => {
    const panel = await keep(openPanel());
    await panel.addRegistry();
    await panel.addImage();
    expect(
      await refusalOf(panel.call(`${BASE}/builds`, { body: { ref: { kind: "branch", name: "main" } } })),
    ).toEqual({ status: 409, code: "no_build_server" });
    expect(await panel.ask<ImageList>("images")).toMatchObject({
      items: [{ name: IMAGE, server: null, lastBuild: null }],
      canCreate: true,
      ready: { server: false, destination: true },
    });
  });
});

describe("a build done again", () => {
  it("goes on with the settings of now, and never takes a name back from a newer build", async () => {
    const panel = await open();
    panel.images.onBuild = () => ({ exitCode: 1, tail: ["ERROR: failed to solve: something"] });
    const failed = await panel.built({ kind: "branch", name: "main" });
    expect(failed.status).toBe("failed");
    panel.images.onBuild = undefined;

    // Somebody pushed since, and that was built.
    const commit = simulatedCommit("newer");
    panel.images.repositories.set(REPOSITORY, [{ kind: "branch", name: "main", commit }]);
    const newer = await panel.built({ kind: "branch", name: "main" });
    expect(newer.commit).toBe(commit);

    const retried = await panel.settled(
      await panel.ask<ImageBuild>(`${BASE}/builds/1/retry`, { method: "POST" }),
    );
    expect(retried).toMatchObject({ number: 3, commit: at("main"), status: "succeeded" });
    expect(retried.names.map(({ outcomes }) => Object.values(outcomes))).toEqual([["kept"], ["done"]]);
    expect(panel.registry().tags("acme/shop").main).toBe(newer.digest);
  });

  it("starts from nothing when it had gone well, except for a version", async () => {
    const panel = await open();
    const branch = await panel.built({ kind: "branch", name: "main" });
    const again = await panel.settled(
      await panel.ask<ImageBuild>(`${BASE}/builds/1/retry`, { method: "POST" }),
    );
    expect(again).toMatchObject({ status: "succeeded", fresh: true, reusedBuild: null });
    expect(again.digest).not.toBe(branch.digest);
    expect(buildsRun(panel).at(-1)?.args).toContain("--no-cache");
    // The name with the commit was given once, and stays; the branch's goes to the new image.
    const short = at("main").slice(0, 12);
    expect(panel.registry().tags("acme/shop")).toEqual({
      main: again.digest,
      [`main-${short}`]: branch.digest,
    });

    await panel.built({ kind: "tag", name: "v1.0.0" });
    expect(await refusalOf(panel.call(`${BASE}/builds/3/retry`, { method: "POST" }))).toEqual({
      status: 409,
      code: "version_exists",
    });
  });

  it("waits for the first to end, and for a rule that still takes it", async () => {
    const panel = await open();
    const gate = holdBuilds(panel.images);
    await panel.start({ kind: "branch", name: "main" });
    const retry = () => refusalOf(panel.call(`${BASE}/builds/1/retry`, { method: "POST" }));
    expect(await retry()).toEqual({ status: 409, code: "build_unfinished" });
    gate.open();
    await panel.settled({ number: 1, imageName: IMAGE });

    const settings = await panel.ask<{ targets: Array<{ destination: { id: string } }> }>(`${BASE}/settings`);
    const targets = [{ destination: settings.targets[0]?.destination.id, repository: "acme/shop" }];
    const save = (source: object, rules: object[]) =>
      panel.ask(BASE, { method: "PUT", body: { source, targets, rules } });
    await save({ type: "github", repository: "acme/shop" }, [RULES[0] as object]);
    expect(await retry()).toEqual({ status: 409, code: "rules_changed" });
    await save({ type: "github", repository: "acme/other" }, RULES);
    expect(await retry()).toEqual({ status: 409, code: "source_changed" });
  });
});

describe("the names of an image", () => {
  const give = (panel: ImagePanel, body: object) => panel.call<ActionEntry>(`${BASE}/tags`, { body });
  const names = async (panel: ImagePanel, query = "") =>
    (await panel.ask<ImageTagList>(`${BASE}/tags${query}`)).items.map(({ name, build }) => [name, build]);

  it("gives one to an image already built, in every registry, without building", async () => {
    const panel = await open();
    const first = await panel.built({ kind: "tag", name: "v1.0.0" });
    await panel.built({ kind: "tag", name: "v1.1.0" });
    const accepted = await give(panel, { name: "prod", build: 1 });
    expect(accepted.status).toBe(202);
    expect(await panel.finished(accepted.body)).toMatchObject({
      type: "image.tag",
      status: "succeeded",
      projectName: PROJECT,
    });
    expect(panel.registry().tags("acme/shop").prod).toBe(first.digest);
    expect(buildsRun(panel)).toHaveLength(2);

    const { items, total } = await panel.ask<ImageTagList>(`${BASE}/tags`);
    expect(total).toBe(4);
    expect(items[0]).toMatchObject({
      name: "prod",
      build: 1,
      digest: first.digest,
      moves: true,
      actorEmail: "admin@example.com",
    });
    expect(await names(panel, "?q=1.")).toEqual([
      ["1.1.0", 2],
      ["1.0.0", 1],
    ]);
  });

  it("refuses a version that exists, and takes a stranger's name only when told to", async () => {
    const panel = await open();
    await panel.built({ kind: "tag", name: "v1.0.0" });
    await panel.built({ kind: "tag", name: "v1.1.0" });
    expect(await refusalOf(give(panel, { name: "1.0.0", build: 2 }))).toEqual({
      status: 409,
      code: "version_exists",
    });
    expect((await refusalOf(give(panel, { name: "prod", build: 12 }))).status).toBe(404);

    const theirs = panel.registry().push("acme/shop", { layers: [5], content: "theirs" });
    panel.registry().name("acme/shop", "prod", theirs);
    const refused = await panel.finished((await give(panel, { name: "prod", build: 2 })).body);
    expect(refused.status).toBe("failed");
    expect(panel.registry().tags("acme/shop").prod).toBe(theirs);
    const taken = await panel.finished((await give(panel, { name: "prod", build: 2, replace: true })).body);
    expect(taken.status).toBe("succeeded");
  });

  it("stays where a person put it until something newer is asked for", async () => {
    const panel = await open();
    const first = await panel.built({ kind: "tag", name: "v1.0.0" });
    const gate = holdBuilds(panel.images);
    const running = await panel.start({ kind: "tag", name: "v1.1.0" });
    // Back to the version before, while the next one is on its way.
    await panel.finished((await give(panel, { name: "latest", build: 1 })).body);
    gate.open();
    const second = await panel.settled(running);
    expect(second.names.find(({ name }) => name === "latest")?.outcomes).toEqual({
      [`${REGISTRY}/acme/shop`]: "kept",
    });
    expect(panel.registry().tags("acme/shop").latest).toBe(first.digest);

    const third = await panel.built({ kind: "tag", name: "v1.1.1" });
    expect(panel.registry().tags("acme/shop").latest).toBe(third.digest);
  });
});

describe("the list and the history", () => {
  it("shows each image with its last build, and the builds page by page", async () => {
    const panel = await open();
    for (const name of ["v1.0.0", "v1.1.0", "v1.1.1"]) {
      await panel.built({ kind: "tag", name });
    }
    const { items, queue } = await panel.ask<ImageList>("images");
    expect(queue).toEqual([]);
    expect(items).toEqual([
      expect.objectContaining({
        projectName: PROJECT,
        name: IMAGE,
        repository: "acme/shop",
        server: "main",
        repositories: [`${REGISTRY}/acme/shop`],
        waiting: 0,
        lastBuild: expect.objectContaining({ number: 3, status: "succeeded" }),
      }),
    ]);
    expect(items[0]?.tags.map(({ name }) => name).sort()).toEqual(["1.1.0", "1.1.1", "latest"]);

    const page = await panel.ask<ImageBuildPage>(`${BASE}/builds?limit=2`);
    expect([page.items.map(({ number }) => number), page.next]).toEqual([[3, 2], 2]);
    const rest = await panel.ask<ImageBuildPage>(`${BASE}/builds?limit=2&before=2`);
    expect([rest.items.map(({ number }) => number), rest.next]).toEqual([[1], null]);
  });

  it("forgets an image by its name, and never while it is being built", async () => {
    const panel = await open();
    const gate = holdBuilds(panel.images);
    await panel.start({ kind: "branch", name: "main" });
    const remove = (confirm: string) => refusalOf(panel.call(BASE, { method: "DELETE", body: { confirm } }));
    expect(await remove("another")).toEqual({ status: 409, code: "confirmation_mismatch" });
    expect(await remove(IMAGE)).toEqual({ status: 409, code: "image_busy" });
    gate.open();
    await panel.settled({ number: 1, imageName: IMAGE });
    expect((await panel.call(BASE, { method: "DELETE", body: { confirm: IMAGE } })).status).toBe(204);
    expect((await panel.call(`${BASE}/builds`)).status).toBe(404);
    // What was sent stays there.
    expect(Object.keys(panel.registry().tags("acme/shop"))).toContain("main");
  });

  it("holds back the deletion of its project", async () => {
    const panel = await open();
    const destroy = () =>
      panel.call<ActionEntry>(`projects/${PROJECT}`, { method: "DELETE", body: { confirm: PROJECT } });
    expect(await refusalOf(destroy())).toEqual({ status: 409, code: "project_builds_images" });
    await panel.ask(BASE, { method: "DELETE", body: { confirm: IMAGE } });
    const accepted = await destroy();
    expect((await panel.finished(accepted.body)).status).toBe("succeeded");
  });
});
