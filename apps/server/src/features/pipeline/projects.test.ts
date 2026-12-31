import type { DryRunAnswer, ImageDestination, PipelineProjectList, ServiceDetail } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiErrorOf, signInMember } from "../../testing/harness";
import { type Closing, type ImagePanel, openWithImage, openWithNode, REGISTRY } from "../images/testing";
import { Callers, type Send, writeSheet } from "./testing";

/** How a program that only knows a repository, or a ticket, finds where it has work to do. */

const SOLD = `${REGISTRY}/acme/shop`;

let images: ImagePanel;
let person: Callers;

async function find(asked: Record<string, string> = {}, send: Send = person.person) {
  const { status, body } = await send<PipelineProjectList>(
    "GET",
    `/pipeline/projects?${new URLSearchParams(asked)}`,
  );
  expect(status, JSON.stringify(body)).toBe(200);
  return body;
}
const namesOf = ({ items }: PipelineProjectList) => items.map(({ projectName }) => projectName);

describe("the projects a pipeline can work in", () => {
  beforeEach(async () => {
    images = await openWithImage();
    images.servesTo(images.context.docker);
    person = new Callers(images.app, images.admin);
    await person.must("POST", "/projects", { name: "bank" });
  });

  afterEach(() => images.context.close());

  it("are all those in reach, with what somebody said of each and the images it can ask for", async () => {
    await person.serverStages();
    await images.built({ kind: "branch", name: "main" });
    await person.deployed("web", `${SOLD}:main`);
    await person.declare("web", "staging");
    writeSheet(images.deps, "shop", { trackerProjects: ["1234"] });
    const shop = {
      projectName: "shop",
      on: false,
      stop: null,
      staging: ["web"],
      production: [],
      trackers: ["1234"],
      images: [{ name: "app", repository: "acme/shop" }],
    };
    const bank = {
      projectName: "bank",
      on: false,
      stop: null,
      staging: [],
      production: [],
      trackers: [],
      images: [],
    };
    expect(await find()).toEqual({ panelOn: false, items: [bank, shop] });

    await person.turn(true);
    await person.turnProject(true);
    const courier = await person.pipelineKey();
    expect(await find({}, courier)).toEqual({ panelOn: true, items: [{ ...shop, on: true }] });
  });

  it("are found by a repository, however its address is written", async () => {
    const { items: places } = await person.must<{ items: ImageDestination[] }>("GET", "/image-destinations");
    await images.addImage({
      name: "worker",
      targets: [{ destination: places[0]?.id ?? "", repository: "acme/worker" }],
    });
    for (const repository of [
      "acme/shop",
      "ACME/Shop",
      "acme/shop.git",
      "acme/shop/",
      "github.com/acme/shop",
      "github.com:acme/shop.git",
      "https://github.com/acme/shop",
      "https://github.com/acme/shop.git",
      "https://github.com/acme/shop.git/",
      "git@github.com:acme/shop.git",
      "ssh://git@github.com/acme/shop.git",
    ]) {
      const { items } = await find({ repository });
      expect(
        items.map(({ projectName, images: built }) => [projectName, built.map(({ name }) => name)]),
        repository,
      ).toEqual([["shop", ["app", "worker"]]]);
    }
    for (const repository of [
      "acme/other",
      "https://git.example.com/acme/shop.git",
      "git.example.com/shop",
    ]) {
      expect(await find({ repository }), repository).toEqual({ panelOn: false, items: [] });
    }
  });

  it("are not looked for by what names no repository, rather than said not to be there", async () => {
    for (const repository of ["shop", "https://github.com/", "://", "acme shop", "/"]) {
      const refused = await person.person("GET", `/pipeline/projects?${new URLSearchParams({ repository })}`);
      expect([refused.status, apiErrorOf(refused).code], repository).toEqual([400, "not_a_repository"]);
      expect(Object.keys(apiErrorOf(refused).fields ?? {})).toEqual(["repository"]);
    }
  });

  it("are found by a repository on a port of its own only with that port", async () => {
    const { items: places } = await person.must<{ items: ImageDestination[] }>("GET", "/image-destinations");
    const url = "ssh://git@git.example.com:2222/acme/site.git";
    await person.must("POST", "/settings/known-hosts", {
      host: "git.example.com",
      port: 2222,
      publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIF9kZXZpbnRlcm9wdGlvbmFsa2V5Zm9ydGVzdHMx",
    });
    await person.must("POST", "/projects/shop/images", {
      name: "site",
      source: { type: "git", url },
      targets: [{ destination: places[0]?.id ?? "", repository: "acme/site" }],
      rules: [{ on: "branch", pattern: "main", tags: ["main"] }],
    });
    expect(namesOf(await find({ repository: url }))).toEqual(["shop"]);
    expect(namesOf(await find({ repository: "git@git.example.com:acme/site.git" }))).toEqual([]);
  });

  it("only have the images of the repository that was asked for", async () => {
    await images.addImages("front");
    const { items } = await find({ repository: "acme/front" });
    expect(items.map(({ images: built }) => built)).toEqual([[{ name: "front", repository: "acme/front" }]]);
    expect((await find()).items.find(({ projectName }) => projectName === "shop")?.images).toHaveLength(2);
  });

  it("are found by what an issue tracker calls them, and by both at once", async () => {
    writeSheet(images.deps, "shop", { trackerProjects: ["12", "1234"] });
    writeSheet(images.deps, "bank", { trackerProjects: ["1234"] });
    expect(namesOf(await find({ tracker: "1234" }))).toEqual(["bank", "shop"]);
    expect(namesOf(await find({ tracker: "12" }))).toEqual(["shop"]);
    expect(namesOf(await find({ tracker: "123" }))).toEqual([]);
    expect(namesOf(await find({ tracker: "1234", repository: "acme/shop" }))).toEqual(["shop"]);
    expect(namesOf(await find({ tracker: "12", repository: "acme/other" }))).toEqual([]);
  });

  it("tell nothing of a project out of reach, nor to somebody who only looks what one is made of", async () => {
    writeSheet(images.deps, "shop", { trackerProjects: ["1234"] });
    const elsewhere = await person.pipelineKey(["bank"]);
    expect(namesOf(await find({}, elsewhere))).toEqual(["bank"]);
    expect(await find({ repository: "acme/shop" }, elsewhere)).toEqual({ panelOn: false, items: [] });
    expect(await find({ tracker: "1234" }, elsewhere)).toEqual({ panelOn: false, items: [] });

    const looks = person.as(
      await signInMember(images.app, images.admin, "looks@example.com", [
        { project: "shop", role: "viewer" },
      ]),
    );
    const { items } = await find({}, looks);
    expect(items.map(({ trackers, images: built }) => [trackers, built])).toEqual([
      [[], [{ name: "app", repository: null }]],
    ]);
    expect(namesOf(await find({ repository: "acme/shop" }, looks))).toEqual([]);
    expect(namesOf(await find({ tracker: "1234" }, looks))).toEqual([]);
  });

  it("tell whoever acts in one what trackers call it, and leave the rest of its profile to administrators", async () => {
    writeSheet(images.deps, "shop", { trackerProjects: ["1234"] });
    const acts = person.as(
      await signInMember(images.app, images.admin, "acts@example.com", [
        { project: "shop", role: "operator" },
      ]),
    );
    expect((await acts("GET", "/projects/shop/profile")).status).toBe(403);
    expect((await find({}, acts)).items.map(({ trackers }) => trackers)).toEqual([["1234"]]);
    for (const send of [acts, await person.pipelineKey()]) {
      expect(namesOf(await find({ tracker: "1234" }, send))).toEqual(["shop"]);
    }
  });
});

describe("what each service of a project is told with", () => {
  const imagesOf = async () =>
    (await person.pipeline()).services.map(({ serviceName, image }) => [serviceName, image]);

  it("is the image it is set to, when this project builds it, whichever version that is", async () => {
    images = await openWithImage();
    images.servesTo(images.context.docker);
    person = new Callers(images.app, images.admin);
    try {
      const { digest } = await images.built({ kind: "branch", name: "main" });
      await person.deployed("web", `${SOLD}:main`);
      await person.must("POST", "/projects/shop/services", { name: "new" });
      images.context.docker.askRegistry = () => undefined;
      await person.deployed("cache", "nginx:1.26");
      expect(await imagesOf()).toEqual([
        ["cache", null],
        ["new", null],
        ["web", "app"],
      ]);
      await person.must("PUT", "/projects/shop/services/web/source", { image: `${SOLD}:main@${digest}` });
      expect(await imagesOf()).toContainEqual(["web", "app"]);

      // One that another project builds is nothing this one can ask for.
      await person.must("POST", "/projects", { name: "bank" });
      await person.must("POST", "/projects/bank/services", { name: "web" });
      await person.must("PUT", "/projects/bank/services/web/source", { image: `${SOLD}:main` });
      expect((await person.pipeline("bank")).services).toMatchObject([{ serviceName: "web", image: null }]);
    } finally {
      await images.context.close();
    }
  });

  it("is not whether it can be deployed at all, which trying says", async () => {
    images = await openWithImage();
    images.servesTo(images.context.docker);
    person = new Callers(images.app, images.admin);
    try {
      await person.serverStages();
      await images.built({ kind: "branch", name: "main" });
      await person.must("POST", "/projects/shop/services", { name: "new" });
      await person.must("PUT", "/projects/shop/services/new/source", { image: `${SOLD}:main` });
      const { activeAction } = await person.must<ServiceDetail>("POST", "/projects/shop/databases", {
        name: "db",
        engine: "postgres",
        databaseName: "app",
      });
      await person.ended(activeAction?.id ?? "");
      await person.declare("new", "staging");
      await person.declare("db", "staging");
      await person.turnProject(true);
      await person.turn(true);
      const { services } = await person.pipeline();
      expect(services.map(({ serviceName, image, refusals }) => [serviceName, image, refusals])).toEqual([
        ["db", null, []],
        ["new", "app", []],
      ]);

      const courier = await person.pipelineKey();
      const reasonsOf = async (service: string) => {
        const path = `/projects/shop/services/${service}/checked-deploys`;
        const { status, body } = await courier<DryRunAnswer>("POST", path, { dryRun: true });
        expect(status, JSON.stringify(body)).toBe(200);
        return body.reasons.map(({ code }) => code);
      };
      expect(await reasonsOf("new")).toContain("service_not_deployed");
      expect(await reasonsOf("db")).toContain("checked_deploy_not_supported");
    } finally {
      await images.context.close();
    }
  });

  it("is that image on another server too, for as long as it answers", async () => {
    const closing: Closing = [];
    try {
      const { panel, far, cut } = await openWithNode(closing);
      images = panel;
      images.servesTo(far.context.docker);
      person = new Callers(images.app, images.admin);
      await images.built({ kind: "branch", name: "main" });
      await person.deployed("web", `${SOLD}:main`, { node: "far" });
      expect(await imagesOf()).toEqual([["web", "app"]]);
      cut();
      expect((await person.pipeline()).services).toMatchObject([
        {
          serviceName: "web",
          node: "far",
          image: null,
          refusals: expect.arrayContaining(["server_unreachable"]),
        },
      ]);
    } finally {
      for (const close of closing.reverse()) {
        await close();
      }
    }
  });
});
