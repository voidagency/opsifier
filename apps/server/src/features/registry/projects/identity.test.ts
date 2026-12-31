import type { ActionEntry, CreatedApiKey, DomainEntry } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakeDriver } from "../../../core/docker";
import { apiErrorOf, call } from "../../../testing/harness";
import { Callers, refusalOf } from "../../pipeline/testing";
import { findProject } from "../../projects/repo";
import type { StoredSource } from "../../service-tabs/source/stored";
import { REGISTRY_PASSWORD_CONTEXT } from "../../services/spec";
import { answerAddressesWith } from "../copies/source";
import { PROJECT, REGISTRY, type RegistryTestContext, setupRegistryTests } from "../testing";
import { registryAuthFor } from "./right";
import { fill, type SharingTests, sharing, watchPulls } from "./testing";
import { workingOn } from "./testing-apps";

const HOST = "images.example.com";
const IMAGES = `${PROJECT}/${REGISTRY}`;
const OURS = `${HOST}/team/site:v1`;
const THEIRS = "registry.somebody.example/x/web:1";
const ACCOUNT = "opsifier-services";

let test: RegistryTestContext;
let admin: SharingTests;
let digests: string[];

const { send, makeApp, deploy, running, answerOn, member } = workingOn(() => test);

/** Who goes with each image Swarm is handed, from here on. */
function watchSwarm(docker: FakeDriver): Array<{ image: string; as: string | null }> {
  const handed: Array<{ image: string; as: string | null }> = [];
  const real = docker.updateService.bind(docker);
  docker.updateService = (name, spec, options) => {
    const image = spec.TaskTemplate.ContainerSpec.Image.split("@")[0] ?? "";
    handed.push({ image, as: options?.registryAuth?.username ?? null });
    return real(name, spec, options);
  };
  return handed;
}

const act = async (what: string) => {
  const done = await test.run(`/projects/site/services/web/${what}`);
  expect(done.status, done.log).toBe("succeeded");
};

/** What a program does with a key of the administrator's. */
async function withKey() {
  const key = await send<CreatedApiKey>("POST", "/me/api-keys", { name: "program", level: "write" });
  const headers = { authorization: `Bearer ${key.body.token}` };
  return <T>(method: string, path: string, body?: unknown) =>
    call<T>(test.context.app, `/api/v1${path}`, { method, body, headers });
}

beforeEach(async () => {
  test = await setupRegistryTests();
  admin = sharing(send);
  await test.deployRegistry();
  await answerOn(HOST);
  digests = fill(test.zot(), test.context.deps.now(), "team/site", "v1", "v2");
  await send("POST", "/projects", { name: "site" });
});

afterEach(() => test.close());

describe("who Docker asks a registry for an image as", () => {
  it("goes by the image it is asked for, whatever the service has saved", async () => {
    await admin.open(IMAGES, "site", "team/*");
    const { deps } = test.context;
    const saved = (image: string, username: string | null): StoredSource => ({
      type: "image",
      image,
      username,
      sealedPassword: username === null ? null : deps.secrets.seal("hers", REGISTRY_PASSWORD_CONTEXT),
    });
    const asked = (source: StoredSource | null, reference: string) =>
      registryAuthFor(deps, { projectName: "site" }, source, reference)?.username ?? null;

    expect(asked(saved(THEIRS, "ada"), THEIRS)).toBe("ada");
    expect(asked(saved(THEIRS, "ada"), "Registry.somebody.example:443/x/other:2")).toBe("ada");
    expect(asked(saved(THEIRS, "ada"), OURS)).toBe(ACCOUNT);
    expect(asked(saved(THEIRS, "ada"), "nginx:1.27")).toBeNull();
    expect(asked(saved("acme/site:1", "ada"), "docker.io/acme/site:2")).toBe("ada");
    expect(asked(saved("acme/site:1", "ada"), THEIRS)).toBeNull();
    // An image that was built here, or is known by its ID, is asked of nobody.
    expect(asked(saved("acme/site:1", "ada"), `sha256:${"a".repeat(64)}`)).toBeNull();
    expect(asked(saved(OURS, "ada"), OURS)).toBe("ada");
    expect(asked(saved(OURS, null), THEIRS)).toBeNull();
    expect(asked(null, OURS)).toBe(ACCOUNT);
  });

  it("stays so while what runs is not what is saved", async () => {
    await running("site/web", THEIRS);
    await admin.open(IMAGES, "site", "team/*");
    expect((await admin.setImage("site/web", OURS)).status).toBe(200);
    const handed = watchSwarm(test.context.docker);
    await act("restart");
    await act("stop");
    await act("start");
    expect(handed.map(({ image }) => image)).toContain("registry.somebody.example/x/web");
    expect(handed.filter(({ as }) => as !== null)).toEqual([]);
  });

  it("leaves a password somebody typed to the registry it was typed for", async () => {
    await admin.open(IMAGES, "site", "team/*");
    await running("site/web", OURS);
    const more = { username: "ada", password: "hers" };
    expect((await admin.setImage("site/web", THEIRS, more)).status).toBe(200);
    const handed = watchSwarm(test.context.docker);
    await act("restart");
    expect(handed).toEqual([{ image: `${HOST}/team/site`, as: ACCOUNT }]);
  });

  it("is worked out again for the version a failed deployment puts back", async () => {
    await admin.open(IMAGES, "site", "team/*");
    await running("site/web", OURS);
    expect((await admin.setImage("site/web", THEIRS)).status).toBe(200);
    const { docker } = test.context;
    docker.taskFailure = ({ TaskTemplate }) =>
      TaskTemplate.ContainerSpec.Image.startsWith("registry.somebody.example")
        ? "task: non-zero exit (1)"
        : null;
    const handed = watchSwarm(docker);
    expect((await deploy("site/web")).error).toContain("previous version is running again");
    expect(handed).toEqual([
      { image: "registry.somebody.example/x/web", as: null },
      { image: `${HOST}/team/site`, as: ACCOUNT },
    ]);
  });

  it("is told to count a service however it writes the address", async () => {
    await admin.open(IMAGES, "site", "team/*");
    await running("site/web", `${HOST}:443/team/site:v1`);
    expect(await admin.shares(IMAGES)).toMatchObject({
      shares: [{ project: "site", services: 1, relying: 1 }],
      addresses: [{ host: HOST, services: 1 }],
    });
  });
});

describe("an image that is on the server already, in a registry closed to the project", () => {
  const pinned = () => `${HOST}/team/site@${digests[0]}`;

  it("is not had for a name and a password that registry never took", async () => {
    await admin.open(IMAGES, "site", "team/*");
    await running("site/web", pinned());
    await admin.close(IMAGES, "site");
    const more = { username: "nobody", password: "wrong" };
    expect((await admin.setImage("site/web", pinned(), more)).status).toBe(200);
    const pulls = watchPulls(test.context.docker);
    expect((await deploy("site/web")).status).toBe("failed");
    expect(pulls).toEqual([{ image: pinned(), as: "nobody" }]);
  });

  it("is had while the registry is stopped, for those it did take", async () => {
    const { password } = await test.createAccess("ci", { level: "pull", images: ["team/*"] });
    await running("site/web", pinned(), { username: "ci", password });
    const stopped = await test.run(`/projects/${PROJECT}/services/${REGISTRY}/stop`);
    expect(stopped.status, stopped.log).toBe("succeeded");

    const again = await deploy("site/web");
    expect(again.status, again.log).toBe("succeeded");
    expect(again.log).toContain("is on this server already");
    const more = { username: "ci", password: "another" };
    expect((await admin.setImage("site/web", pinned(), more)).status).toBe(200);
    expect((await deploy("site/web")).status).toBe("failed");
  });
});

describe("the addresses of a registry", () => {
  const url = `/projects/${PROJECT}/services/${REGISTRY}/domains`;
  const fields = { host: "other.example.com", port: 5000 };

  it("are changed by whoever gives out its accesses", async () => {
    const [domain] = (await send<{ domains: DomainEntry[] }>("GET", url)).body.domains;
    const operator = await member([PROJECT, "operator"]);
    const changes: Array<[string, string, object?]> = [
      ["POST", "", fields],
      ["PUT", `/${domain?.id}`, fields],
      ["DELETE", `/${domain?.id}`],
      ["POST", `/${domain?.id}/primary`],
    ];
    for (const [method, path, body] of changes) {
      const refused = await operator(method, `${url}${path}`, body);
      expect(refused.status, `${method} ${path}`).toBe(403);
      expect(apiErrorOf(refused).code).toBe("maintainer_required");
    }
    expect((await send<{ domains: DomainEntry[] }>("GET", url)).body.domains).toEqual([domain]);
    const maintainer = await member([PROJECT, "maintainer"]);
    expect((await maintainer("POST", url, fields)).status).toBe(201);

    // Those of an app are for whoever works on it, as before.
    await makeApp(`${PROJECT}/web`);
    const app = `/projects/${PROJECT}/services/web/domains`;
    expect((await operator("POST", app, { host: "www.example.com", port: 80 })).status).toBe(201);
  });

  it("are never for an API key", async () => {
    const refused = await (await withKey())("POST", url, fields);
    expect(refused.status).toBe(403);
    expect(apiErrorOf(refused).code).toBe("session_required");
  });

  it("are not those of another registry, which is asked without a word of who asks", async () => {
    const asked: Array<{ host: string; user: string }> = [];
    answerAddressesWith(test.context.deps, async ({ host, as }) => {
      asked.push({ host, user: as.user });
      return host === "fine.example.com"
        ? null
        : { status: 401, digest: null, registry: host !== "site.example.com" };
    });
    for (const host of ["registry.example.org", "docker.io"]) {
      const refused = await send("POST", url, { ...fields, host });
      expect(refused.status, host).toBe(409);
      expect(apiErrorOf(refused).code).toBe("registry_address_taken");
    }
    // A site behind a password is no registry, and most names lead nowhere yet.
    for (const host of ["site.example.com", "fine.example.com"]) {
      expect((await send("POST", url, { ...fields, host })).status, host).toBe(201);
    }
    expect(asked).toEqual(
      ["registry.example.org", "site.example.com", "fine.example.com"].map((host) => ({ host, user: "" })),
    );
  });
});

describe("a copy of a project that counts on what a registry opens to it by its name", () => {
  it("takes somebody signed in, and is refused to a key before anything is made", async () => {
    await admin.open(IMAGES, "site", "team/*");
    await running("site/web", OURS);
    const program = await withKey();
    const url = "/projects/site/duplicate";
    const refused = await program("POST", url, { name: "site-copy" });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(apiErrorOf(refused).code).toBe("copy_needs_person");
    expect(findProject(test.context.deps.db, "site-copy")).toBeUndefined();

    // Nothing new is given when it is open to every project.
    await admin.open(IMAGES, null, "team/*");
    const accepted = await program<ActionEntry>("POST", url, { name: "site-copy" });
    expect((await test.waitFor(accepted.body.id)).status).toBe("succeeded");
  });

  it("takes them at a page once the registry is in production, whom the command line opens to nobody", async () => {
    await admin.open(IMAGES, "site", "team/*");
    await running("site/web", OURS);
    const callers = new Callers(test.context.app, test.cookie);
    const terminal = await callers.commandLine();
    const copied = async (by: typeof send, name: string) => {
      const asked = await by<ActionEntry>("POST", "/projects/site/duplicate", { name });
      expect(asked.status, JSON.stringify(asked.body)).toBe(202);
      expect((await test.waitFor(asked.body.id)).status).toBe("succeeded");
      const { shares } = await admin.shares(IMAGES);
      return shares.some(({ project }) => project === name);
    };
    expect(await copied(terminal, "site-one")).toBe(true);

    await callers.declare(REGISTRY, "production", PROJECT);
    const refused = terminal("POST", "/projects/site/duplicate", { name: "site-two" });
    expect(await refusalOf(refused)).toEqual([403, "browser_required"]);
    expect(findProject(test.context.deps.db, "site-two")).toBeUndefined();
    expect(await copied(send, "site-three")).toBe(true);

    // A copy that does as well without is made, and nothing is opened to it.
    expect((await admin.setImage("site/web", THEIRS)).status).toBe(200);
    await deploy("site/web");
    expect(await copied(terminal, "site-four")).toBe(false);
  });
});
