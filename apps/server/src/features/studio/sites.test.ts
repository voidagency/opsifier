import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActionPage, StudioAppDetail, StudioLook, StudioRefresh, StudioSync } from "@opsifier/contract";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SwarmServiceSpec } from "../../core/docker";
import { conflict } from "../../core/errors";
import { apiErrorOf, type TestContext } from "../../testing/harness";
import { requirementFor } from "../access/policy";
import { noteCapacityReading } from "../project-expiry/capacity";
import { surveyProject } from "../project-move/source";
import { STUDIO_LABEL, studioVolumeName } from "../services/compile/studio";
import { sealEnv } from "../services/env-store";
import { findService, saveServiceSpec } from "../services/repo";
import * as repo from "./repo";
import { studioContext } from "./service";
import { readRefresh, refreshScript, releaseSites, removeOldVolumes } from "./site";
import { readSite } from "./site-kept";
import {
  addKey,
  addProject,
  agent,
  api,
  bed,
  elsewhere,
  gitAlone,
  hasTools,
  onDisk,
  PANEL,
  run,
  settle,
  useGitBed,
} from "./testing";

/**
 * A project that works in a copy of a site, made with « Duplicate »: in place of one of its services, or on a site
 * that keeps its own image and reads folders of the repository. A real git and the real scripts, as in the other
 * tests of the relay; Docker is the simulated one.
 */

const COPY = "shop-trial";
const FILES = "/var/www/html/files";
const THEME = { from: "themes/site", to: "/var/www/html/themes/site" };
const SITE = {
  project: COPY,
  service: "site",
  folders: [THEME],
  shows: null,
  host: null,
  refresh: 'echo "Caches of $PWD emptied"',
  php: true,
};
const SERVER = { directory: "", node: "24", install: null, command: "yarn dev", port: 3000, host: null };
const REPOSITORY = {
  "package.json": '{"private":true,"scripts":{"dev":"next dev"},"dependencies":{"next":"16.5.2"}}\n',
  "next.config.js": "module.exports = {};\n",
  "themes/site/page.php": "<h1>One</h1>\n",
  "modules/card/card.php": "<?php\n",
};

let context: TestContext;
/** What ran in the site's container, and what each answers in turn: the real script on this machine when none is left. */
let ran: string[];
let answers: Array<{ output: string; exitCode: number }>;

useGitBed();

const service = (path: string) => `/projects/${path.replace("/", "/services/")}`;
const specOf = async (path: string): Promise<SwarmServiceSpec> => {
  const found = await context.docker.inspectService(path.replace("/", "_"));
  if (found === null) {
    throw new Error(`Docker has no ${path}`);
  }
  return found.spec;
};
const envOf = async (path: string): Promise<string[]> => {
  const { body } = await api<{ env: string }>(`${service(path)}/environment/reveal`, "POST", {});
  return body.env.trim().split("\n");
};
const recordOf = (path: string) => {
  const [project = "", name = ""] = path.split("/");
  const record = findService(context.deps.db, project, name);
  if (record === undefined) {
    throw new Error(`No service ${path}`);
  }
  return record;
};
const servicesOf = async (project: string): Promise<string[]> => {
  const { body } = await api<{ services: Array<{ name: string }> }>(`/projects/${project}`);
  return body.services.map(({ name }) => name).sort();
};
const titles = async (type: string): Promise<string[]> =>
  (await api<ActionPage>("/actions?limit=100")).body.items
    .filter((item) => item.type === type)
    .map(({ title }) => title);

/** A site with a database, files of its own and a front, all running, then a copy of it. */
async function makeCopy(): Promise<void> {
  await api("/projects", "POST", { name: "shop" });
  await api("/projects/shop/databases", "POST", { name: "db", engine: "mariadb" });
  for (const [name, port, env] of [
    ["site", 8080, "DB_HOST=shop_db\nDB_PASS=only-the-site-has-it"],
    [
      "front",
      8080,
      "NODE_ENV=production\n# Where the contents are\nAPI_URL=http://shop_site:8080\nBRAND=Shop",
    ],
  ] as const) {
    const path = service(`shop/${name}`);
    await api("/projects/shop/services", "POST", { name });
    await api(`${path}/source`, "PUT", { type: "image", image: `registry.example.com/team/${name}:1.4` });
    await api(`${path}/environment`, "PUT", { env });
    for (const { id } of (await api<{ domains: Array<{ id: string }> }>(`${path}/domains`)).body.domains) {
      await api(`${path}/domains/${id}`, "DELETE");
    }
    await api(`${path}/domains`, "POST", { host: `${name}.example.com`, path: "/", port, https: false });
    await api(`${path}/storage/mounts`, "POST", { type: "volume", name: "files", mountPath: FILES });
  }
  const front = recordOf("shop/front");
  saveServiceSpec(
    context.deps.db,
    "shop",
    "front",
    {
      ...front.spec,
      deploy: { ...front.spec.deploy, command: "node server.js", replicas: 2 },
      scripts: [
        {
          name: "nightly",
          script: "node sitemap.js",
          maxDurationSeconds: 60,
          overlap: "skip",
          afterDeploy: false,
          schedule: null,
          savedBy: null,
        } as never,
      ],
    },
    new Date(),
  );
  await settle();
  for (const name of ["site", "front"]) {
    await api(`${service(`shop/${name}`)}/deploy`, "POST");
  }
  await settle();
  await api("/projects/shop/duplicate", "POST", { name: COPY, data: "none", deploy: true });
  await settle();
  expect(await servicesOf(COPY)).toEqual(["db", "front", "site"]);
}

/** The site's container: its shell is this machine's. */
function answerInSite(): void {
  const agents = context.docker.execHandler;
  context.docker.execHandler = (options) => {
    if (options.command[0] !== "sh" || options.service !== `${COPY}_site`) {
      return agents?.(options);
    }
    const script = String(options.command[2]);
    ran.push(script);
    const next = answers.shift();
    return async () => {
      if (next !== undefined) {
        return next;
      }
      const { code, out, err } = await run("sh", ["-c", script], {
        ...gitAlone,
        DB_PASS: "only-the-site-has-it",
      });
      return { output: `${out}${err}`, exitCode: code };
    };
  };
}

/** Has this happen once the repository was copied, which can take minutes. */
function onceCopied(work: () => unknown): void {
  const scripts = context.docker.execHandler;
  context.docker.execHandler = (options) => {
    const answer = scripts?.(options);
    return typeof answer === "function" && String(options.command[2]).includes("opsifier-studio-clone ")
      ? async (input: string) => {
          const said = await answer(input);
          await work();
          return said;
        }
      : answer;
  };
}

/** The copy has a date to go, and its server this much of its memory taken: past 80 %, it deploys nothing. */
const press = (memoryPercent: number) =>
  noteCapacityReading(context.deps, { at: context.deps.now(), memoryPercent, cpuPercent: 1, diskPercent: 1 });
const giveDate = () =>
  api(`/projects/${COPY}/expiry`, "PUT", {
    expiresAt: new Date(context.deps.now() + 5 * 86_400_000).toISOString(),
  });

const theme = () => join(onDisk("/projects/site"), "themes/site/page.php");
const inAgent = async (...args: string[]) =>
  run("git", ["-C", onDisk("/projects/site"), ...args], await agent(`${COPY}/agent`));

describe.skipIf(!hasTools)("a project in a copy of a site", () => {
  let before: string;

  beforeEach(async () => {
    ({ context } = bed);
    [ran, answers] = [[], []];
    await addKey();
    elsewhere("The site's files", REPOSITORY);
    await makeCopy();
    answerInSite();
    before = JSON.stringify([recordOf("shop/site"), recordOf("shop/front"), await specOf("shop/site")]);
  }, 30_000);

  const original = async () =>
    JSON.stringify([recordOf("shop/site"), recordOf("shop/front"), await specOf("shop/site")]);

  it("is offered the services of copies, and only those it can work in", async () => {
    const look = async () =>
      (
        await api<StudioLook>("/studio/projects/look", "POST", {
          repository: `https://${bed.host}/team/site`,
        })
      ).body.places;

    expect(await look()).toEqual([
      {
        project: COPY,
        service: "front",
        stopped: false,
        port: 8080,
        address: expect.stringContaining("http"),
      },
      {
        project: COPY,
        service: "site",
        stopped: false,
        port: 8080,
        address: expect.stringContaining("http"),
      },
    ]);
    expect((await addProject({ site: SITE })).status).toBe(201);
    // Neither the site nor what the Studio put there.
    expect((await look()).map(({ service: name }) => name)).toEqual(["front"]);
  }, 30_000);

  it("is refused anywhere else, on the field that names the place, with nothing made", async () => {
    const refusal = async (body: Record<string, unknown>) => {
      const refused = await addProject(body);
      const error = apiErrorOf(refused);
      return [refused.status, error.code, Object.keys(error.fields ?? {})];
    };
    const inPlaceOf = (project: string, name: string) => ({
      setup: SERVER,
      inPlaceOf: { project, service: name },
    });

    expect(await refusal(inPlaceOf("shop", "front"))).toEqual([
      409,
      "studio_place_not_a_copy",
      ["inPlaceOf"],
    ]);
    expect(await refusal({ site: { ...SITE, project: "shop" } })).toEqual([
      409,
      "studio_place_not_a_copy",
      ["site"],
    ]);
    expect(await refusal(inPlaceOf(COPY, "db"))).toEqual([409, "studio_place_not_an_app", ["inPlaceOf"]]);
    expect(await refusal(inPlaceOf(COPY, "nobody"))).toEqual([409, "studio_place_unknown", ["inPlaceOf"]]);

    for (const [change, code, field] of [
      [{ folders: [{ ...THEME, from: "themes/none" }] }, "studio_setup_folder_missing", "site.folders"],
      [{ folders: [{ ...THEME, to: "/var/www/html" }] }, "studio_folder_over_volume", "site.folders"],
      [{ folders: [{ ...THEME, to: FILES }] }, "studio_folder_over_volume", "site.folders"],
      [{ shows: { service: "nobody", port: 80 } }, "studio_shown_unknown", "site.shows"],
    ] as const) {
      expect((await refusal({ site: { ...SITE, ...change } })).slice(1)).toEqual([code, [field]]);
    }
    for (const body of [
      { site: SITE, setup: SERVER },
      { site: SITE, env: "A=1" },
      { site: SITE, inPlaceOf: { project: COPY, service: "front" } },
      { site: { ...SITE, folders: [] } },
      { site: { ...SITE, folders: [THEME, { from: "modules", to: `${THEME.to}/modules` }] } },
      { site: { ...SITE, folders: [{ ...THEME, from: "../other" }] } },
      { site: { ...SITE, folders: [{ ...THEME, from: ".git/objects" }] } },
      { site: { ...SITE, refresh: "one\ntwo" } },
    ]) {
      expect((await addProject(body)).status).toBe(400);
    }
    expect(await servicesOf(COPY)).toEqual(["db", "front", "site"]);
    expect(await original()).toBe(before);
  }, 60_000);

  it("is added to a copy one at a time", async () => {
    const inPlace = { setup: SERVER, inPlaceOf: { project: COPY, service: "front" } };
    const said = await Promise.all([
      addProject({ name: "one", ...inPlace }),
      addProject({ name: "two", ...inPlace }),
      addProject({ name: "three", site: SITE }),
    ]);

    expect(said.map(({ status }) => status).sort()).toEqual([201, 409, 409]);
    for (const refused of said.filter(({ status }) => status === 409)) {
      expect(apiErrorOf(refused).code).toBe("studio_project_adding");
    }
    await settle();
    expect(await servicesOf(COPY)).toEqual(["agent", "db", "front", "site"]);
    expect(repo.listLinkedApps(context.deps.db)).toHaveLength(1);

    expect((await addProject({ name: "three", site: SITE })).status).toBe(201);
    expect(await servicesOf(COPY)).toEqual(["agent", "db", "front", "preview", "site", "studio-agent"]);
  }, 60_000);

  it.each([
    ["in place of a service", { setup: SERVER, inPlaceOf: { project: COPY, service: "front" } }],
    ["on a site", { site: SITE }],
  ])(
    "%s, leaves the copy as it was when it can't be added after all",
    async (_, body) => {
      const routes = () =>
        readFileSync(join(context.deps.config.dataDir, "traefik", "dynamic", `${COPY}__front.yaml`), "utf8");
      const was = [recordOf(`${COPY}/front`).spec, recordOf(`${COPY}/site`).spec, routes()];
      const isAsItWas = async () => {
        expect([recordOf(`${COPY}/front`).spec, recordOf(`${COPY}/site`).spec, routes()]).toEqual(was);
        expect(await servicesOf(COPY)).toEqual(["db", "front", "site"]);
        expect(repo.listLinkedApps(context.deps.db)).toEqual([]);
      };
      const scripts = context.docker.execHandler;

      await giveDate();
      onceCopied(() => press(99));
      expect(apiErrorOf(await addProject(body)).code).toBe("capacity_exceeded");
      await isAsItWas();

      // Everything is made by then, and the first deployment is refused.
      press(10);
      context.docker.execHandler = scripts;
      onceCopied(() =>
        vi.spyOn(context.deps.actions, "enqueue").mockImplementationOnce(() => {
          throw conflict("panel_restarting", "The panel is restarting.");
        }),
      );
      expect(apiErrorOf(await addProject(body)).code).toBe("panel_restarting");
      await isAsItWas();

      context.docker.execHandler = scripts;
      expect((await addProject(body)).status).toBe(201);
    },
    60_000,
  );

  it("works with what was saved in the service while its repository was copied", async () => {
    onceCopied(() =>
      api(`${service(`${COPY}/front`)}/environment`, "PUT", { env: "API_URL=http://shop_site:8080/new" }),
    );
    const added = await addProject({ setup: SERVER, inPlaceOf: { project: COPY, service: "front" } });
    expect(added.status).toBe(201);
    expect(await envOf(`${COPY}/front`)).toEqual(
      expect.arrayContaining(["OPSIFIER_STUDIO_COMMAND=yarn dev", "API_URL=http://shop_site:8080/new"]),
    );
  }, 40_000);

  it("never works in the data of the project that was copied, even once somebody started the service", async () => {
    const env = "DATABASE_URL=mysql://shop:only-shop-has-it@db.example.com:3306/shop";
    for (const name of ["front", "site"]) {
      await api(`${service(`${COPY}/${name}`)}/environment`, "PUT", { env });
    }
    const inPlace = { setup: SERVER, inPlaceOf: { project: COPY, service: "front" } };

    for (const [field, body] of [
      ["env", inPlace],
      ["site", { site: SITE }],
    ] as const) {
      const refused = apiErrorOf(await addProject(body));
      expect(refused.code).toBe("studio_place_works_outside");
      expect(Object.keys(refused.fields ?? {})).toEqual([field]);
      expect(refused.message).toMatch(/^DATABASE_URL has /);
      expect(refused.params).toEqual({ by: "DATABASE_URL" });
      expect(JSON.stringify(refused)).not.toContain("only-shop-has-it");
    }

    const added = await addProject({ ...inPlace, env: env.replace("db.example.com", "shop_db") });
    expect(added.status).toBe(201);
  }, 60_000);

  it("says what leads to other data, and in words of its own when that is no variable", async () => {
    const { spec } = recordOf(`${COPY}/site`);
    const command = "start --db mysql://shop@db.example.com/shop";
    const script = {
      name: "nightly",
      script: "mysqldump -h db.example.com shop",
      maxDurationSeconds: 60,
      runAfterDeploy: true,
      schedule: null,
      savedBy: null,
    };
    const told: Array<[Record<string, string>, Partial<typeof spec>]> = [
      [{ by: "its command", problem: "command" }, { deploy: { ...spec.deploy, command } }],
      [{ by: "nightly", problem: "script" }, { scripts: [script] }],
      [{ by: "DB_HOST" }, { sealedEnv: sealEnv(context.deps, "DB_HOST=db.example.com") }],
    ];
    for (const [params, changed] of told) {
      saveServiceSpec(context.deps.db, COPY, "site", { ...spec, ...changed }, new Date());
      const refused = apiErrorOf(await addProject({ site: SITE }));
      expect(refused).toMatchObject({ code: "studio_place_works_outside" });
      expect(refused.params).toEqual(params);
    }
  }, 40_000);

  it("is given no folder of the server with the site it works on, and leaves that of a service behind", async () => {
    for (const name of ["front", "site"]) {
      const { spec } = recordOf(`${COPY}/${name}`);
      const bind = {
        type: "bind",
        hostPath: "/srv/shop/files",
        mountPath: "/srv/files",
        acknowledgeRisk: true,
      };
      const mounts = [...spec.mounts, bind] as typeof spec.mounts;
      saveServiceSpec(context.deps.db, COPY, name, { ...spec, mounts }, new Date());
    }

    expect(apiErrorOf(await addProject({ site: SITE }))).toMatchObject({
      code: "studio_place_reaches_server",
      fields: { site: expect.any(String) },
    });
    const added = await addProject({ setup: SERVER, inPlaceOf: { project: COPY, service: "front" } });
    expect(added.status).toBe(201);
    const { mounts } = recordOf(`${COPY}/front`).spec;
    expect(mounts).toMatchObject([{ type: "bind", hostPath: "/srv/studio/site", mountPath: "/app" }]);
  }, 40_000);

  it("needs an agent server of its own", async () => {
    const { body: settings } = await api<Record<string, unknown>>("/settings/studio");
    await api("/settings/studio", "PUT", { ...settings, agentPerProject: false });
    for (const body of [{ site: SITE }, { setup: SERVER, inPlaceOf: { project: COPY, service: "front" } }]) {
      const refused = await addProject({ repository: "https://github.com/team/site", ...body });
      expect(apiErrorOf(refused).code).toBe("studio_agent_per_project_off");
    }
  }, 30_000);

  const addressesOf = async (name: string) =>
    (await api<{ domains: Array<{ id: string }> }>(`${service(`${COPY}/${name}`)}/domains`)).body.domains;

  async function takeAddresses(name: string): Promise<void> {
    for (const { id } of await addressesOf(name)) {
      await api(`${service(`${COPY}/${name}`)}/domains/${id}`, "DELETE");
    }
  }

  /** People reach the front through the site, which is told where it is in every way there is. */
  async function behindTheSite(): Promise<void> {
    await takeAddresses("front");
    await api(`/projects/${COPY}/env`, "PUT", { env: "PORT=7000\nFRONT=$(PROJECT_NAME)_front:4000" });
    await api(`${service(`${COPY}/front`)}/environment`, "PUT", { env: "PORT=8000" });
    await api(`${service(`${COPY}/site`)}/environment`, "PUT", { env: "FRONT_URL=http://front:4100/fr" });
    const { spec } = recordOf(`${COPY}/site`);
    const deploy = { ...spec.deploy, command: `serve --front ${COPY}-front:4200` };
    saveServiceSpec(context.deps.db, COPY, "site", { ...spec, deploy }, new Date());
    await api(`${service(`${COPY}/site`)}/storage/mounts`, "POST", {
      type: "file",
      mountPath: "/etc/nginx/nginx.conf",
      content: "upstream front { server shop_front:3000; }\nupstream other { server my-front:9000; }\n",
    });
  }

  describe("in place of one of its services", () => {
    const PLACE = { project: COPY, service: "front" };

    it("runs under its name, at its address and with its variables, and nothing else of what it ran", async () => {
      const domains = (await api(`${service(`${COPY}/front`)}/domains`)).body;

      const added = await addProject({
        setup: SERVER,
        inPlaceOf: PLACE,
        env: "NODE_ENV=development\nMORE=1\n",
      });

      expect(added.status).toBe(201);
      expect(added.body).toMatchObject({ ...PLACE, agentMode: "own", setup: SERVER, site: null });
      expect((await api(`${service(`${COPY}/front`)}/domains`)).body).toEqual(domains);
      expect(await envOf(`${COPY}/front`)).toEqual([
        `OPSIFIER_STUDIO_INSPECTOR_URL=${PANEL}/studio-inspector.js`,
        "OPSIFIER_STUDIO_COMMAND=yarn dev",
        "OPSIFIER_STUDIO_PORT=3000",
        // Where the rest of the copy asks for it.
        "OPSIFIER_STUDIO_LISTEN=80,8080",
        "# Where the contents are",
        "API_URL=http://shop_site:8080",
        "BRAND=Shop",
        "NODE_ENV=development",
        "MORE=1",
      ]);
      const { spec } = recordOf(`${COPY}/front`);
      expect(spec.source).toMatchObject({ type: "dockerfile" });
      expect(spec).toMatchObject({ scripts: [], ports: [], stopped: false });
      expect(spec.copyOf).toEqual(
        recordOf(`${COPY}/site`).spec.copyOf.map((one) => ({ ...one, service: "front" })),
      );
      const { TaskTemplate, Mode, UpdateConfig } = await specOf(`${COPY}/front`);
      expect(TaskTemplate.ContainerSpec.Mounts).toEqual([
        expect.objectContaining({ Type: "bind", Source: "/srv/studio/site", Target: "/app" }),
      ]);
      expect(TaskTemplate.ContainerSpec.Command).toBeUndefined();
      expect(TaskTemplate.ContainerSpec.Args).toBeUndefined();
      expect(TaskTemplate.Resources?.Limits?.MemoryBytes).toBe(4096 * 1024 * 1024);
      expect(Mode).toEqual({ Replicated: { Replicas: 1 } });
      expect(UpdateConfig?.Order).toBe("stop-first");
      expect(await servicesOf(COPY)).toEqual(["agent", "db", "front", "site"]);
      expect(await titles("studio.add-project")).toEqual([
        `Add ${bed.host}/team/site.git to the Studio, in place of ${COPY}/front, on the branch studio/site`,
      ]);
      expect(await original()).toBe(before);
    }, 40_000);

    it("keeps clear of the port the copy asks for it at", async () => {
      const added = await addProject({ setup: { ...SERVER, port: 8080 }, inPlaceOf: PLACE });

      expect(added.body.setup).toEqual({ ...SERVER, port: 8081 });
      expect(await envOf(`${COPY}/front`)).toEqual(
        expect.arrayContaining(["OPSIFIER_STUDIO_PORT=8081", "OPSIFIER_STUDIO_LISTEN=80,8080"]),
      );
    }, 40_000);

    it("answers wherever the rest of the copy asks for it, and gets an address when it had none", async () => {
      await behindTheSite();
      const found = await api<StudioLook>("/studio/projects/look", "POST", {
        repository: `https://${bed.host}/team/site`,
      });
      expect(found.body.places).toContainEqual(
        expect.objectContaining({ ...PLACE, port: 8000, address: null }),
      );

      const added = await addProject({ setup: SERVER, inPlaceOf: PLACE });

      // 3000 is where the site's web server has it, by the name it had in the original.
      expect(await envOf(`${COPY}/front`)).toContain("OPSIFIER_STUDIO_LISTEN=80,8000,4100,4000,4200,3000");
      expect(added.body.setup).toEqual({ ...SERVER, port: 3001 });
      expect(await addressesOf("front")).toEqual([expect.objectContaining({ port: 80, primary: true })]);
      expect(added.body.previewUrl).toContain(`${COPY}-front.`);
      const taken = await api(`${service(`${COPY}/front`)}/studio/setup`, "PUT", {
        setup: { ...SERVER, port: 8000 },
      });
      expect(apiErrorOf(taken)).toMatchObject({
        code: "studio_port_taken",
        fields: { "setup.port": expect.stringContaining("on port 8000 already") },
      });
    }, 40_000);

    it("leaves the folder to whoever linked it to another service while it was being added", async () => {
      await api(`${service("shop/front")}/domains`);
      const link = `${service("shop/front")}/studio`;
      let linked = 0;
      onceCopied(async () => {
        linked = (await api(link, "PUT", { workspaceDir: "/projects/site" })).status;
      });
      const nowhere = { ...SERVER, directory: "apps/none" };

      const refused = await addProject({ setup: nowhere, inPlaceOf: PLACE });

      expect([linked, apiErrorOf(refused).code]).toEqual([200, "studio_setup_folder_missing"]);
      expect(existsSync(theme())).toBe(true);
      expect((await api<StudioAppDetail>(link)).body.workspaceDir).toBe("/projects/site");
    }, 40_000);

    it("leaves no address behind when it is refused", async () => {
      await behindTheSite();
      await settle();
      await giveDate();
      const was = recordOf(`${COPY}/front`).spec;
      const { proxy } = context.deps;
      const write = proxy.writeService.bind(proxy);
      // The server fills up while the project's services are made.
      vi.spyOn(proxy, "writeService").mockImplementation(async (...args) => {
        press(99);
        return write(...args);
      });

      const refused = await addProject({ setup: SERVER, inPlaceOf: PLACE });

      expect(apiErrorOf(refused).code).toBe("capacity_exceeded");
      expect(recordOf(`${COPY}/front`).spec).toEqual(was);
      expect(await addressesOf("front")).toEqual([]);
    }, 40_000);

    it("runs a Vite project as any other there: the service's own variables could keep the Studio's from it", async () => {
      spawnSync("git", ["-C", join(bed.root, "seed"), "rm", "-q", "next.config.js"], { env: gitAlone });
      elsewhere("Vite", {
        "package.json": '{"scripts":{"dev":"vite"},"devDependencies":{"vite":"8.3.7"}}\n',
      });

      const added = await addProject({ inPlaceOf: PLACE });

      expect(added.status).toBe(201);
      expect(added.body.setup).toMatchObject({ directory: "", command: expect.stringContaining("dev") });
      const { source } = recordOf(`${COPY}/front`).spec;
      expect(JSON.stringify(source)).toContain("It runs the project's own development server");
    }, 40_000);

    it("puts the service back as it was when its agent server can't be made", async () => {
      const was = recordOf(`${COPY}/front`).spec;
      const addresses = await addressesOf("front");
      // Docker runs something else under the name it would have.
      await context.docker.createService({
        Name: `${COPY}_agent`,
        TaskTemplate: { ContainerSpec: { Image: "nginx:alpine" } },
      });

      const refused = await addProject({ setup: SERVER, inPlaceOf: PLACE });

      expect(apiErrorOf(refused).code).toBe("service_not_owned");
      expect(recordOf(`${COPY}/front`).spec).toEqual(was);
      expect(addresses).toHaveLength(1);
      expect(await addressesOf("front")).toEqual(addresses);
      expect(await servicesOf(COPY)).toEqual(["db", "front", "site"]);
    }, 40_000);

    it("runs what it did when a full server refuses a change, and says so", async () => {
      await addProject({ setup: SERVER, inPlaceOf: PLACE });
      await settle();
      await giveDate();
      press(99);
      const path = `${service(`${COPY}/front`)}/studio`;
      const was = recordOf(`${COPY}/front`).spec;

      const refused = await api(`${path}/setup`, "PUT", { setup: { ...SERVER, command: "npm run other" } });

      expect(apiErrorOf(refused).code).toBe("capacity_exceeded");
      expect((await api<StudioAppDetail>(path)).body.setup).toEqual(SERVER);
      expect(recordOf(`${COPY}/front`).spec).toEqual(was);
      expect(await titles("studio.setup")).toEqual([]);
    }, 40_000);

    it("goes with its agent server when it is taken out, and the rest of the copy stays", async () => {
      await addProject({ setup: SERVER, inPlaceOf: PLACE });

      const removed = await api(`${service(`${COPY}/front`)}/studio/remove`, "POST", { confirm: "site" });
      expect(removed.status).toBe(202);
      await settle();

      expect(await servicesOf(COPY)).toEqual(["db", "site"]);
      expect(existsSync(theme())).toBe(true);
      expect(await original()).toBe(before);
    }, 40_000);
  });

  describe("on a site that keeps its image", () => {
    const APP = service(`${COPY}/preview`);
    const add = async (more: Record<string, unknown> = {}) => {
      const added = await addProject({ site: { ...SITE, ...more } });
      expect(added.status, JSON.stringify(added.body)).toBe(201);
      return added.body;
    };
    const refresh = () => api<StudioRefresh>(`${APP}/studio/refresh`, "POST");
    const folders = (spec: SwarmServiceSpec) =>
      (spec.TaskTemplate.ContainerSpec.Mounts ?? []).filter(({ Source }) =>
        Source?.startsWith("opsifier-studio_"),
      );

    it("takes these folders neither to another copy nor to another server", async () => {
      await add();
      await settle();
      expect(recordOf(`${COPY}/site`).spec.studio).toMatchObject({ folders: [THEME] });

      const again = await api(`/projects/${COPY}/duplicate`, "POST", {
        name: "shop-second",
        data: "none",
        deploy: false,
      });
      expect(again.status, JSON.stringify(again.body)).toBe(202);
      await settle();
      expect(recordOf("shop-second/site").spec.studio).toBeNull();

      const { blockers } = await surveyProject(
        context.deps,
        { project: COPY },
        { log: () => {}, signal: AbortSignal.timeout(30_000) },
      );
      expect(blockers.filter(({ code }) => code === "studio").map(({ service }) => service)).toEqual([
        "preview",
        "site",
      ]);
    });

    it("reads its folders from the project's, and is seen through a window next to it", async () => {
      const added = await add();

      expect(added).toMatchObject({ project: COPY, service: "preview", setup: null, site: SITE });
      expect(added.siteStatus).not.toBeNull();
      const app = String(recordOf(`${COPY}/preview`).id);
      const site = await specOf(`${COPY}/site`);
      expect(site.TaskTemplate.ContainerSpec.Image).toMatch(/^registry\.example\.com\/team\/site@sha256:/);
      expect(folders(site)).toEqual([
        {
          Type: "volume",
          Source: studioVolumeName(app),
          Target: THEME.to,
          ReadOnly: true,
          VolumeOptions: {
            NoCopy: true,
            Labels: { "opsifier.studio": app },
            DriverConfig: {
              Name: "local",
              Options: { type: "none", o: "bind", device: "/srv/studio/site" },
            },
            Subpath: THEME.from,
          },
        },
      ]);
      expect(site.TaskTemplate.ContainerSpec.Env).toContain("PHP_INI_SCAN_DIR=:/opsifier/php");
      // Its own files, its variables and its address are as they were.
      expect(site.TaskTemplate.ContainerSpec.Mounts?.some(({ Target }) => Target === FILES)).toBe(true);
      expect(await envOf(`${COPY}/site`)).toEqual(await envOf("shop/site"));
      expect((await api(`${service(`${COPY}/site`)}/storage`)).body).toMatchObject({
        mounts: [{ mountPath: FILES }],
      });

      expect(await envOf(`${COPY}/preview`)).toEqual([
        `OPSIFIER_STUDIO_INSPECTOR_URL=${PANEL}/studio-inspector.js`,
        "OPSIFIER_STUDIO_TARGET=site:8080",
      ]);
      const window = recordOf(`${COPY}/preview`).spec;
      expect(window).toMatchObject({ mounts: [], resources: { memoryLimit: 256 } });
      expect(JSON.stringify(window.source)).toContain(
        "It is the Studio's window, on a site that runs next to it.",
      );
      expect(await titles("studio.add-project")).toEqual([
        `Add ${bed.host}/team/site.git to the Studio, on the site ${COPY}/site, on the branch studio/site`,
      ]);
      expect(await original()).toBe(before);
    }, 40_000);

    it("is looked for where its project asks for it, when it has no address", async () => {
      await takeAddresses("site");
      await api(`${service(`${COPY}/site`)}/environment`, "PUT", { env: "PORT=9000" });
      await add();
      expect(await envOf(`${COPY}/preview`)).toContain("OPSIFIER_STUDIO_TARGET=site:9000");
    }, 40_000);

    it("keeps a repository's history to itself when all of it is on the site", async () => {
      await add({ folders: [{ from: "", to: "/srv/source" }], php: false });

      const { Mounts, Env } = (await specOf(`${COPY}/site`)).TaskTemplate.ContainerSpec;
      const volume = Mounts?.find(({ Target }) => Target === "/srv/source");
      expect(volume?.VolumeOptions).not.toHaveProperty("Subpath");
      expect(Mounts).toContainEqual({ Type: "tmpfs", Target: "/srv/source/.git", ReadOnly: true });
      expect(Env?.some((entry) => entry.startsWith("PHP_INI_SCAN_DIR"))).toBe(false);
    }, 40_000);

    it("shows another service of the copy when it is told to, under the name it is given", async () => {
      await add({ shows: { service: "front", port: 3000 }, host: "www.example.com" });
      expect(await envOf(`${COPY}/preview`)).toEqual([
        `OPSIFIER_STUDIO_INSPECTOR_URL=${PANEL}/studio-inspector.js`,
        "OPSIFIER_STUDIO_TARGET=front:3000",
        "OPSIFIER_STUDIO_HOST=www.example.com",
      ]);
    }, 40_000);

    it("runs its line in the site's container, for a person and for its agent, one at a time", async () => {
      await add();

      // Once by itself, when the site was deployed with the project's folders.
      expect(ran).toEqual([refreshScript(SITE.refresh)]);

      const done = { ok: true, code: 0, output: `Caches of ${process.cwd()} emptied` };
      expect((await refresh()).body).toEqual(done);
      ran = [];
      const together = await Promise.all([refresh(), refresh(), refresh()]);
      expect(together.map(({ body }) => body)).toEqual([done, done, done]);
      // The first may have read the files before the others had theirs saved: one more, for both.
      expect(ran).toHaveLength(2);

      const typed = await inAgent("refresh-site");
      expect(typed.out, typed.err).toBe(`Caches of ${process.cwd()} emptied\n\nDone: look at the page.\n`);
      expect(typed.code).toBe(0);
      expect(ran).toHaveLength(3);
      // The agent is never shown the token it goes by.
      const variables = await agent(`${COPY}/agent`);
      expect(typed.out + typed.err).not.toContain(String(variables.OPSIFIER_STUDIO_GIT_TOKEN));
    }, 40_000);

    it("shows a change that was saved while another refresh was under way", async () => {
      await add({ refresh: `cat '${theme()}'` });
      let end = () => {};
      const first = new Promise<void>((resolve) => {
        end = resolve;
      });
      const scripts = context.docker.execHandler;
      let held = 0;
      context.docker.execHandler = (options) => {
        const answer = scripts?.(options);
        if (options.service !== `${COPY}_site` || typeof answer !== "function" || held > 0) {
          return answer;
        }
        held += 1;
        return async (input: string) => {
          const said = await answer(input);
          await first;
          return said;
        };
      };

      const early = refresh();
      await vi.waitFor(() => expect(held).toBe(1));
      writeFileSync(theme(), "<h1>Two</h1>\n");
      const late = inAgent("refresh-site");
      await new Promise((resolve) => setTimeout(resolve, 300));
      end();

      expect((await late).out).toContain("<h1>Two</h1>");
      expect((await early).body.ok).toBe(true);
    }, 40_000);

    it("is shown its changes by an agent server that was given again, unless the Studio is off", async () => {
      await add();
      await api(service(`${COPY}/agent`), "DELETE", { confirm: "agent" });
      await settle();
      expect((await api(`${APP}/studio/isolate`, "POST")).status).toBe(200);
      await settle();
      expect((await inAgent("refresh-site")).out).toContain("Done: look at the page.");

      const { body: settings } = await api<Record<string, unknown>>("/settings/studio");
      await api("/settings/studio", "PUT", { ...settings, enabled: false });
      ran = [];
      expect((await inAgent("refresh-site")).out).toBe("The Studio is turned off.\n");
      expect(ran).toEqual([]);
    }, 40_000);

    it("can be asked again for what a full server refused, and lets go of its site there all the same", async () => {
      await add();
      await settle();
      await giveDate();
      press(99);
      const { project: _project, service: _service, ...asked } = SITE;
      const modules = { from: "modules", to: "/var/www/html/modules" };
      const save = () => api(`${APP}/studio/site`, "PUT", { site: { ...asked, folders: [THEME, modules] } });
      const read = async () => folders(await specOf(`${COPY}/site`)).map(({ Target }) => Target);

      expect(apiErrorOf(await save()).code).toBe("capacity_exceeded");
      expect((await api<StudioAppDetail>(`${APP}/studio`)).body.site?.folders).toEqual([THEME]);
      press(10);
      expect((await save()).status).toBe(200);
      await settle();
      expect(await read()).toEqual([THEME.to, modules.to]);

      press(99);
      expect((await api(`${APP}/studio/remove`, "POST", { confirm: "site" })).status).toBe(202);
      await settle();
      expect(await read()).toEqual([]);
      expect(await servicesOf(COPY)).toEqual(["db", "front", "site"]);
    }, 60_000);

    it("leaves a site that sleeps as it was when it is refused, and can be added again", async () => {
      await api(`${service(`${COPY}/site`)}/stop`, "POST");
      await settle();
      await giveDate();
      const was = recordOf(`${COPY}/site`).spec;
      const { proxy } = context.deps;
      const write = proxy.writeService.bind(proxy);
      // The server fills up while the project's services are made.
      const writing = vi.spyOn(proxy, "writeService").mockImplementation(async (...args) => {
        press(99);
        return write(...args);
      });

      expect(apiErrorOf(await addProject({ site: SITE })).code).toBe("capacity_exceeded");
      expect(recordOf(`${COPY}/site`).spec).toEqual(was);
      expect(await servicesOf(COPY)).toEqual(["db", "front", "site"]);
      writing.mockRestore();
      press(10);
      await add();
    }, 40_000);

    it("leaves no service behind when its agent server can't be made", async () => {
      const { proxy } = context.deps;
      const write = proxy.writeService.bind(proxy);
      const writing = vi.spyOn(proxy, "writeService").mockImplementation(async (...args) => {
        if (args[1] === "agent") {
          throw new Error("No space left on device");
        }
        return write(...args);
      });

      expect((await addProject({ site: SITE })).status).toBe(500);
      expect(await servicesOf(COPY)).toEqual(["db", "front", "site"]);
      writing.mockRestore();
      await add();
    }, 40_000);

    it("lets go of its site at the next look when it can't at once", async () => {
      await add();
      await settle();
      const read = async () => folders(await specOf(`${COPY}/site`)).map(({ Target }) => Target);
      vi.spyOn(context.deps.actions, "enqueue").mockImplementationOnce(() => {
        throw conflict("panel_restarting", "The panel is restarting.");
      });

      const removed = await api<{ id: string }>(`${APP}/studio/remove`, "POST", { confirm: "site" });
      expect(removed.status).toBe(202);
      await settle();
      expect(await servicesOf(COPY)).toEqual(["db", "front", "site"]);
      expect(await read()).toEqual([THEME.to]);
      expect((await api<{ log: string }>(`/actions/${removed.body.id}`)).body.log).toContain(
        `${COPY}/site still reads the project's folders. The panel is restarting. The panel tries again`,
      );

      expect(releaseSites(context.deps)).toHaveLength(1);
      await settle();
      expect(await read()).toEqual([]);
    }, 40_000);

    it("is not taken out while its site is being worked on, and stays whole then", async () => {
      await add();
      await settle();
      let end = () => {};
      context.deps.actions.enqueue({
        type: "service.restart",
        title: "Restart",
        projectName: COPY,
        serviceName: "site",
        actorEmail: undefined,
        run: () =>
          new Promise<void>((resolve) => {
            end = resolve;
          }),
      });
      const remove = () => api(`${APP}/studio/remove`, "POST", { confirm: "site" });

      expect(apiErrorOf(await remove()).code).toBe("studio_project_busy");
      expect(repo.listLinkedApps(context.deps.db)).toHaveLength(1);
      end();
      await settle();
      expect((await remove()).status).toBe(202);
    }, 40_000);

    it("says how its line failed, with the site's secrets hidden", async () => {
      await add({ refresh: "echo no database for $DB_PASS >&2; exit 3" });

      expect((await refresh()).body).toEqual({
        ok: false,
        code: 3,
        output: expect.stringMatching(/^no database for (?!only-the-site)/),
      });
      expect((await inAgent("refresh-site")).out).toMatch(/It failed, with the exit code 3\.\n$/);

      await api(`${service(`${COPY}/site`)}/stop`, "POST");
      await settle();
      const stopped = await refresh();
      expect(apiErrorOf(stopped).code).toBe("studio_site_stopped");
      expect((await inAgent("refresh-site")).out).toContain("does not run: deploy it");
    }, 40_000);

    it("lets nobody ask for it without the project's token", async () => {
      await add();
      const app = String(recordOf(`${COPY}/preview`).id);
      const variables = await agent(`${COPY}/agent`);
      const ask = (authorization: string, id = app, method = "POST") =>
        fetch(`http://127.0.0.1:${bed.panelPort}/api/v1/studio/git/${id}.git/refresh`, {
          method,
          headers: { authorization },
        });
      const basic = (token: unknown) => `Basic ${Buffer.from(`opsifier-studio:${token}`).toString("base64")}`;

      ran = [];
      expect((await ask(basic("wrong"))).status).toBe(401);
      expect((await ask(basic(variables.OPSIFIER_STUDIO_GIT_TOKEN), "another-project")).status).toBe(401);
      expect((await ask(basic(variables.OPSIFIER_STUDIO_GIT_TOKEN), app, "GET")).status).toBe(405);
      expect(ran).toEqual([]);
      expect((await ask(basic(variables.OPSIFIER_STUDIO_GIT_TOKEN))).status).toBe(200);

      // The command says so in one line when the panel cannot be reached.
      const away = { ...variables };
      for (const [name, value] of Object.entries(away)) {
        away[name] = String(value).replaceAll(`127.0.0.1:${bed.panelPort}`, "127.0.0.1:1");
      }
      const lost = await run("git", ["-C", onDisk("/projects/site"), "refresh-site"], away);
      expect(lost.code).toBe(1);
      expect(lost.out).toMatch(/^The Studio did not answer: [^\n]+\n$/);
    }, 40_000);

    it("starts the site again when one of its folders is another one since it started", async () => {
      await add();
      ran = [];
      answers = [{ output: "opsifier-studio-refresh gone\n", exitCode: 0 }];

      expect((await refresh()).body.ok).toBe(true);

      expect(ran).toHaveLength(2);
      expect(await titles("service.restart")).toEqual([`Restart ${COPY}/site`]);
    }, 40_000);

    it("shows others' changes and earlier versions as they come, without starting anything again", async () => {
      await add();
      ran = [];
      elsewhere("Another title", { ...REPOSITORY, "themes/site/page.php": "<h1>Two</h1>\n" }, "studio/site");

      const synced = await api<StudioSync>(`${APP}/studio/sync?force=true`, "POST");

      expect(synced.body).toMatchObject({ state: "updated", previewRestarted: false });
      expect(readFileSync(theme(), "utf8")).toContain("Two");
      expect(ran).toEqual([refreshScript(SITE.refresh)]);
      expect(await titles("service.restart")).toEqual([]);
    }, 40_000);

    it("changes what the site reads, and what shows it, and says no more than changed", async () => {
      const { site: _, ...was } = await add();
      const { project, service: name, ...asked } = SITE;
      const save = (more: Record<string, unknown>) =>
        api<StudioAppDetail>(`${APP}/studio/site`, "PUT", { site: { ...asked, ...more } });
      const deploys = async () => (await titles("service.deploy")).length;
      const start = await deploys();

      const missing = await save({ folders: [{ from: "nowhere", to: "/srv/nowhere" }] });
      expect(apiErrorOf(missing)).toMatchObject({
        code: "studio_setup_folder_missing",
        fields: { "site.folders": "The project has no folder nowhere." },
      });
      const more = { folders: [THEME, { from: "modules", to: "/var/www/html/modules" }] };
      const saved = await save(more);
      await settle();
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(saved.body).toMatchObject({ service: was.service, site: { ...SITE, ...more } });
      expect(folders(await specOf(`${COPY}/site`)).map(({ Target }) => Target)).toEqual([
        THEME.to,
        "/var/www/html/modules",
      ]);
      // The site alone: its window looks at the same place.
      expect(await deploys()).toBe(start + 1);

      await save({ ...more, refresh: null, host: "www.example.com" });
      await settle();
      expect(await deploys()).toBe(start + 2);
      expect(await envOf(`${COPY}/preview`)).toContain("OPSIFIER_STUDIO_HOST=www.example.com");
      expect((await refresh()).body).toEqual({ ok: true, code: 0, output: "" });

      const server = await api(`${APP}/studio/setup`, "PUT", { setup: SERVER });
      expect(apiErrorOf(server).code).toBe("studio_shows_a_site");
      expect([project, name]).toEqual([COPY, "site"]);
    }, 60_000);

    it("gives the site its image's own folders back when it is taken out, and leaves the copy as it was", async () => {
      const was = recordOf(`${COPY}/site`).spec;
      await add();
      const volume = studioVolumeName(String(recordOf(`${COPY}/preview`).id));
      ran = [];

      const removed = await api(`${APP}/studio/remove`, "POST", { confirm: "site" });
      expect(removed.status).toBe(202);
      await settle();

      expect(await servicesOf(COPY)).toEqual(["db", "front", "site"]);
      expect(recordOf(`${COPY}/site`).spec).toEqual(was);
      expect(folders(await specOf(`${COPY}/site`))).toEqual([]);
      // It forgets what it made of the project's files, once it is back on its image's.
      expect(ran).toEqual([refreshScript(SITE.refresh)]);
      // Docker keeps its last containers for a while, which hold the volume: it goes when they do.
      await context.docker.createVolume({
        name: volume,
        labels: { [STUDIO_LABEL]: volume.split("_")[1] ?? "" },
      });
      await context.docker.createVolume({ name: "somebody-else", labels: { [STUDIO_LABEL]: "x" } });
      context.docker.failNext("removeVolume", new Error("volume is in use"));
      await removeOldVolumes(context.deps);
      expect(await context.docker.inspectVolume(volume)).not.toBeNull();
      await removeOldVolumes(context.deps);
      expect(await context.docker.inspectVolume(volume)).toBeNull();
      expect(await context.docker.inspectVolume("somebody-else")).not.toBeNull();
      expect(existsSync(theme())).toBe(true);
      expect(await original()).toBe(before);
    }, 40_000);

    it("does the same when its window was deleted by itself, and leaves a site that sleeps asleep", async () => {
      await add();
      await api(`${service(`${COPY}/site`)}/stop`, "POST");
      await settle();
      expect(releaseSites(context.deps)).toEqual([]);
      const volume = studioVolumeName(String(recordOf(`${COPY}/preview`).id));
      await context.docker.createVolume({
        name: volume,
        labels: { [STUDIO_LABEL]: volume.split("_")[1] ?? "" },
      });
      await removeOldVolumes(context.deps);
      expect(await context.docker.inspectVolume(volume)).not.toBeNull();
      await api(service(`${COPY}/preview`), "DELETE", { confirm: "preview" });
      await settle();

      expect(releaseSites(context.deps)).toMatchObject([
        { site: { projectName: COPY, name: "site" }, deployment: null, refresh: null },
      ]);

      expect(recordOf(`${COPY}/site`).spec).toMatchObject({ studio: null, stopped: true });
      expect(releaseSites(context.deps)).toEqual([]);
    }, 40_000);

    it("does not take with it a folder that was there when the project's agent put a link in its place", async () => {
      await add();
      const folder = join(onDisk("/projects/site"), "themes/site");
      rmSync(folder, { recursive: true });
      mkdirSync(join(bed.root, "secret"));
      writeFileSync(join(bed.root, "secret/key"), "x");
      symlinkSync(join(bed.root, "secret"), folder);
      const { project, service: name, ...asked } = SITE;

      const refused = await api(`${APP}/studio/site`, "PUT", { site: { ...asked, host: "www.example.com" } });

      expect(apiErrorOf(refused).code).toBe("studio_setup_folder_missing");
      expect([project, name]).toEqual([COPY, "site"]);
    }, 40_000);

    it("tells its agent what the site reads, how to show it, and that it works in a copy", async () => {
      await add();
      const target = { projectName: COPY, serviceName: "preview" };
      const app = repo.listLinkedApps(context.deps.db)[0];
      const said = studioContext(
        context.deps,
        { project: COPY, service: "agent" } as never,
        target,
        "/projects/site",
        app as never,
        null,
        readSite(context.deps, app?.site ?? null),
      );

      expect(said).toContain(`${COPY}/preview, a window on the site ${COPY}/site.`);
      expect(said).toContain("- `themes/site`, at `/var/www/html/themes/site`\n");
      expect(said).toContain("run `git refresh-site`");
      expect(said).toContain(`It all runs in ${COPY}, a copy of the project shop, made to work on.`);
      expect(said).toContain("Next to you, by their names: `db`, `front`, `site`.");
      expect(said).not.toContain("development server runs on these same files");
    }, 40_000);
  });

  it("is open to whoever it is shared with for its refresh, and to administrators for the rest", () => {
    const at = `/api/v1/projects/${COPY}/services/preview/studio`;
    expect(requirementFor("POST", `${at}/refresh`)).toEqual(requirementFor("POST", `${at}/sync`));
    expect(requirementFor("PUT", `${at}/site`)).toEqual(requirementFor("PUT", `${at}/setup`));
    expect(requirementFor("PUT", `${at}/site`)).toMatchObject({ kind: "admin" });
  });
});

describe("the line that makes a change show", () => {
  it("is read apart from what it printed, whatever that is", () => {
    expect(readRefresh("one\ntwo\nopsifier-studio-refresh 0\n")).toEqual({
      gone: false,
      code: 0,
      output: "one\ntwo",
    });
    expect(readRefresh("opsifier-studio-refresh 1\nit went on\nopsifier-studio-refresh 7\n")).toMatchObject({
      code: 7,
    });
    expect(readRefresh("cut short")).toEqual({ gone: false, code: null, output: "cut short" });
    expect(readRefresh("opsifier-studio-refresh gone\n")).toEqual({ gone: true, code: null, output: "" });
  });
});
