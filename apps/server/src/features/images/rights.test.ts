import type { CreatedApiKey, ImageBuild, ImageList, ImageSettings } from "@opsifier/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiErrorOf, call, signInMember, TEST_ORIGIN } from "../../testing/harness";
import { requireNode } from "../nodes/service";
import { askNode } from "../nodes/work";
import { saveExpiry } from "../project-expiry/repo";
import { sweepExpiries } from "../project-expiry/service";
import { findProject } from "../projects/repo";
import { actionRedactor } from "../services/masking";
import { IMAGE_LINK_PREFIX } from "./link";
import { listImages } from "./repo";
import {
  type Closing,
  IMAGE,
  type ImagePanel,
  openWithImage,
  openWithNode,
  PROJECT,
  REGISTRY_PASSWORD,
  RULES,
  refusalOf,
} from "./testing";

// Each test starts a panel or two, which a busy machine takes its time over.
vi.setConfig({ testTimeout: 20_000 });

/** Who may do what with images, and what is kept from everybody. */

const BASE = `projects/${PROJECT}/images/${IMAGE}`;
const closing: Closing = [];
const open = async (...args: Parameters<typeof openWithImage>) => {
  const panel = await openWithImage(...args);
  closing.push(() => panel.context.close());
  return panel;
};

afterEach(async () => {
  for (const close of closing.splice(0).reverse()) {
    await close();
  }
});

type Asked = readonly [method: string, path: string, body?: unknown];

/** The status and the code of each answer, in the order they were asked. */
async function answersTo(
  panel: ImagePanel,
  who: { cookie?: string; token?: string },
  asked: readonly Asked[],
) {
  const answers: string[] = [];
  for (const [method, path, body] of asked) {
    const result = await call(panel.app, `/api/v1/${path}`, {
      method,
      body,
      ...(who.cookie === undefined ? { cookie: undefined } : { cookie: who.cookie, origin: TEST_ORIGIN }),
      ...(who.token === undefined ? {} : { headers: { authorization: `Bearer ${who.token}` } }),
    });
    answers.push(result.status < 400 ? `${result.status}` : `${result.status} ${apiErrorOf(result).code}`);
  }
  return answers;
}

const SEEN: Asked[] = [
  ["GET", BASE],
  ["GET", `${BASE}/builds`],
  ["GET", `${BASE}/builds/1`],
  ["GET", `${BASE}/tags`],
];
const WORKED_ON: Asked[] = [
  ["GET", `${BASE}/settings`],
  ["GET", `${BASE}/refs`],
  ["POST", `${BASE}/look`],
  ["POST", `${BASE}/builds`, { ref: { kind: "tag", name: "v1.1.0" } }],
];
const NAMED: Asked[] = [
  ["POST", `${BASE}/builds`, { ref: { kind: "tag", name: "v1.1.1" }, names: ["next"] }],
  ["POST", `${BASE}/tags`, { build: 1, name: "prod" }],
];
const SET_UP: Asked[] = [
  ["POST", `${BASE}/arguments/reveal`],
  ["PUT", `${BASE}/secrets/NPM_TOKEN`, { value: "a-secret-nobody-reads" }],
  ["DELETE", `${BASE}/secrets/NPM_TOKEN`],
  ["POST", `${BASE}/ssh-key`],
  ["DELETE", `${BASE}/ssh-key`],
  ["POST", `${BASE}/signal`],
  ["DELETE", `${BASE}/signal`],
];
const everyTime = (asked: readonly Asked[], answer: string) => asked.map(() => answer);

describe("who may do what", () => {
  it("is decided by the role in the project, and what an image is made of by administrators alone", async () => {
    const panel = await open();
    await panel.built({ kind: "tag", name: "v1.0.0" });
    const as = (role: "viewer" | "operator" | "maintainer") =>
      signInMember(panel.app, panel.admin, `${role}@example.com`, [{ project: PROJECT, role }]);

    const viewer = { cookie: await as("viewer") };
    expect(await answersTo(panel, viewer, SEEN)).toEqual(everyTime(SEEN, "200"));
    expect(await answersTo(panel, viewer, WORKED_ON)).toEqual(everyTime(WORKED_ON, "403 forbidden"));
    expect(await answersTo(panel, viewer, NAMED)).toEqual(["403 forbidden", "403 maintainer_required"]);
    expect(await answersTo(panel, viewer, SET_UP)).toEqual(everyTime(SET_UP, "403 admin_required"));

    const operator = { cookie: await as("operator") };
    expect(await answersTo(panel, operator, [...SEEN, ...WORKED_ON])).toEqual([
      ...everyTime(SEEN, "200"),
      "200",
      "200",
      "200",
      "202",
    ]);
    expect(await answersTo(panel, operator, NAMED)).toEqual(everyTime(NAMED, "403 maintainer_required"));
    expect(await answersTo(panel, operator, SET_UP)).toEqual(everyTime(SET_UP, "403 admin_required"));

    const maintainer = { cookie: await as("maintainer") };
    expect(await answersTo(panel, maintainer, NAMED)).toEqual(["202", "202"]);
    expect(await answersTo(panel, maintainer, SET_UP)).toEqual(everyTime(SET_UP, "403 admin_required"));

    for (const who of [viewer, operator, maintainer]) {
      const { body } = await call<ImageList>(panel.app, "/api/v1/images", who);
      expect([body.items.length, body.canCreate]).toEqual([1, false]);
      const elsewhere: Asked[] = [
        ["GET", "image-destinations"],
        ["GET", "image-builders"],
      ];
      expect(await answersTo(panel, who, elsewhere)).toEqual(everyTime(elsewhere, "403 admin_required"));
    }
  });

  it("asks as much of whoever does a build again as of whoever chose its names", async () => {
    const panel = await open();
    const as = async (role: "operator" | "maintainer") => ({
      cookie: await signInMember(panel.app, panel.admin, `${role}@example.com`, [{ project: PROJECT, role }]),
    });
    const [operator, maintainer] = [await as("operator"), await as("maintainer")];
    const start = (who: { cookie: string }, body: object) =>
      call<ImageBuild>(panel.app, `/api/v1/${BASE}/builds`, { ...who, origin: TEST_ORIGIN, body });
    const again = async (who: { cookie: string }, number: number) => {
      const answer = await call<ImageBuild>(panel.app, `/api/v1/${BASE}/builds/${number}/retry`, {
        ...who,
        origin: TEST_ORIGIN,
        method: "POST",
      });
      return answer.status === 202 ? answer.body.names.map(({ name }) => name) : apiErrorOf(answer).code;
    };
    panel.images.onBuild = () => ({ exitCode: 1, tail: ["ERROR: failed to solve: no"] });
    const ref = { kind: "branch", name: "main" };

    // By the rules, whoever may build may build again.
    const byRule = await start(operator, { ref });
    expect((await panel.settled(byRule.body)).chosen).toBe(false);
    expect(await again(operator, 1)).toEqual(["main", expect.stringMatching(/^main-/)]);
    await panel.settled({ ...byRule.body, number: 2 });

    const named = await start(maintainer, { ref, names: ["prod"] });
    expect(await panel.settled(named.body)).toMatchObject({ status: "failed", chosen: true });
    // What servers run under that name would change without a maintainer's word.
    expect(await again(operator, 3)).toBe("maintainer_required");
    expect(await again(maintainer, 3)).toEqual(["prod"]);
    // Two people sign in, which takes its time on purpose.
  });

  it("tells a viewer how a build went, and not what it is made of nor what it printed", async () => {
    const panel = await open();
    panel.images.onBuild = () => ({
      exitCode: 1,
      tail: [" > [build 3/5] RUN ./private-step:", "ERROR: failed to solve: private-words, exit code: 1"],
    });
    await panel.built({ kind: "tag", name: "v1.0.0" });
    panel.images.unreachable.add("github.com");
    await panel.call(`${BASE}/refs`);
    const as = async (role: "viewer" | "operator") => {
      const cookie = await signInMember(panel.app, panel.admin, `${role}@example.com`, [
        { project: PROJECT, role },
      ]);
      const read = async (path: string) => (await call(panel.app, `/api/v1/${path}`, { cookie })).body;
      return JSON.stringify(
        await Promise.all(["images", BASE, `${BASE}/builds`, `${BASE}/builds/1`].map(read)),
      );
    };
    const inside = /private-step|private-words|acme\/shop"?,"platform|Dockerfile/;
    const worked = await as("operator");
    expect(worked).toMatch(inside);
    expect(worked).toContain('"rules":[{"on":"');
    const seen = await as("viewer");
    expect(seen).not.toMatch(inside);
    expect(seen).toContain('"rules":[]');
    expect(seen).not.toContain('"rules":[{');
    expect(seen).not.toContain("github.com/acme/shop");
    expect(seen).toContain('"code":"build_failed"');
    expect(seen).toContain('"code":"repository_host_unreachable"');
  });

  it("shows nothing of an image to whoever has no part in its project", async () => {
    const panel = await open();
    await panel.ask("projects", { body: { name: "other" } });
    const stranger = {
      cookie: await signInMember(panel.app, panel.admin, "stranger@example.com", [
        { project: "other", role: "maintainer" },
      ]),
    };
    panel.images.unreachable.add("github.com");
    await panel.call(`${BASE}/refs`);
    for (const asked of [SEEN, WORKED_ON, NAMED]) {
      expect(await answersTo(panel, stranger, asked)).toEqual(everyTime(asked, "404 not_found"));
    }
    const { body } = await call<ImageList>(panel.app, "/api/v1/images", stranger);
    expect(body).toMatchObject({ items: [], queue: [], troubles: [], canCreate: false });
  });

  it("lets an administrator's key set images up, and keeps registries and servers for a person", async () => {
    const panel = await open();
    const keyFor = async (body: Record<string, unknown>) =>
      (await panel.ask<CreatedApiKey>("me/api-keys", { body })).token;
    const [registry] = (await panel.ask<{ items: Array<{ id: string }> }>("image-destinations")).items;
    const image = (name: string) => ({
      name,
      source: { type: "github", repository: `acme/${name}` },
      targets: [{ destination: registry?.id, repository: `acme/${name}` }],
      rules: RULES,
    });

    const write = { token: await keyFor({ name: "setup", level: "write" }) };
    const { name: _, ...settings } = image("blog");
    expect(
      await answersTo(panel, write, [
        ["GET", "image-destinations"],
        ["GET", "image-builders"],
        ["POST", `projects/${PROJECT}/images/preview`, { source: settings.source, rules: RULES }],
        ["POST", `projects/${PROJECT}/images`, image("blog")],
        ["PUT", `projects/${PROJECT}/images/blog`, { ...settings, watch: false }],
        ["PUT", `projects/${PROJECT}/images/blog/secrets/NPM_TOKEN`, { value: "a-secret-nobody-reads" }],
        ["POST", `projects/${PROJECT}/images/blog/builds`, { ref: { kind: "tag", name: "v1.0.0" } }],
      ]),
    ).toEqual(["200", "200", "200", "201", "200", "200", "202"]);
    const forPeople: Asked[] = [
      [
        "POST",
        "image-destinations",
        { name: "More", address: "more.example.com", username: "a", password: "b" },
      ],
      ["DELETE", `image-destinations/${registry?.id}`],
      ["POST", `image-destinations/${registry?.id}/check`],
      ["PUT", "image-builders/main", { cpus: 1, memoryMb: 2048, atOnce: 1, cacheGb: 10 }],
      ["DELETE", "image-builders/main"],
    ];
    expect(await answersTo(panel, write, forPeople)).toEqual(everyTime(forPeople, "403 session_required"));

    const read = { token: await keyFor({ name: "watching", level: "read" }) };
    expect(
      await answersTo(panel, read, [
        ["GET", "images"],
        ["POST", `projects/${PROJECT}/images`, image("docs")],
        ["POST", `${BASE}/builds`, { ref: { kind: "tag", name: "v1.0.0" } }],
      ]),
    ).toEqual(["200", "403 read_only_key", "403 read_only_key"]);

    await panel.ask("projects", { body: { name: "other" } });
    const narrow = { token: await keyFor({ name: "other only", level: "write", projects: ["other"] }) };
    expect(
      await answersTo(panel, narrow, [
        ["GET", BASE],
        ["POST", `projects/${PROJECT}/images`, image("docs")],
      ]),
    ).toEqual(["404 not_found", "403 admin_required"]);
  });
});

describe("what is kept from everybody", () => {
  it("is out of whatever an Action of the project says", async () => {
    const panel = await open({
      arguments: "API_TOKEN=image-argument-1f9c",
      rules: [{ ...RULES[0], arguments: "OTHER_TOKEN=rule-argument-77ab" } as (typeof RULES)[number]],
    });
    panel.connectGithub("octo");
    await panel.ask(`${BASE}/secrets/NPM_TOKEN`, { method: "PUT", body: { value: "build-secret-c3d2" } });
    const settings = await panel.ask<ImageSettings>(`${BASE}/ssh-key`, { method: "POST" });
    expect(JSON.stringify(settings)).not.toMatch(/image-argument|rule-argument|build-secret/);

    const redact = actionRedactor(panel.deps, { projectName: PROJECT, serviceName: null });
    const said = [
      "image-argument-1f9c",
      "rule-argument-77ab",
      "build-secret-c3d2",
      REGISTRY_PASSWORD,
      "ghp_octo",
    ];
    for (const secret of said) {
      expect(redact.apply(`before ${secret} after`)).toBe("before [redacted] after");
    }
  });

  it("is a node's to refuse from anybody but its panel, and an order it can't read from anybody", async () => {
    const { panel, far } = await openWithNode(closing);
    for (const operation of ["check", "build", "prepare", "remove"]) {
      const path = `${IMAGE_LINK_PREFIX}/${operation}`;
      expect((await call(far.context.app, path, { method: "POST", body: {} })).status, path).toBe(404);
    }
    const node = requireNode(panel.deps, "far");
    const ask = (operation: string, input: unknown) =>
      askNode(
        panel.deps,
        node,
        { path: `${IMAGE_LINK_PREFIX}/${operation}`, input, read: (value) => value },
        { signal: new AbortController().signal, log: () => {} },
      );
    await expect(ask("build", { commit: "0".repeat(40) })).rejects.toMatchObject({
      code: "validation_failed",
    });
    await expect(ask("check", "nonsense")).rejects.toMatchObject({ code: "validation_failed" });
  });
});

describe("a project that goes away", () => {
  it("by itself takes its images along, once none of them is being built", async () => {
    const panel = await open();
    await panel.built({ kind: "tag", name: "v1.0.0" });
    const now = panel.deps.now();
    const expiry = { expiresAt: new Date(now + 60_000), deleteVolumes: false };
    saveExpiry(panel.deps.db, PROJECT, expiry, new Date(now));
    panel.context.advance(2 * 60_000);
    for (let pass = 0; pass < 6 && findProject(panel.deps.db, PROJECT) !== undefined; pass += 1) {
      await sweepExpiries(panel.deps);
      const { items } = await panel.ask<{ items: Array<{ id: string }> }>("actions");
      await Promise.all(items.map((action) => panel.finished(action)));
    }
    expect(findProject(panel.deps.db, PROJECT)).toBeUndefined();
    expect(listImages(panel.deps.db)).toEqual([]);
    // What was sent is not the panel's to take back.
    expect(Object.keys(panel.registry().tags("acme/shop")).sort()).toEqual(["1.0.0", "latest"]);
  });

  it("is not made to, by a person, while it still builds images", async () => {
    const panel = await open();
    const destroy = panel.call(`projects/${PROJECT}`, { method: "DELETE", body: { confirm: PROJECT } });
    expect(await refusalOf(destroy)).toEqual({ status: 409, code: "project_builds_images" });
    const build = await panel.ask<ImageBuild>(`${BASE}/builds`, {
      body: { ref: { kind: "tag", name: "v1.0.0" } },
    });
    expect((await panel.settled(build)).status).toBe("succeeded");
  });
});
