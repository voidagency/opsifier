import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REQUEST_TIMEOUT_MS } from "../core/config";
import { FakeDriver, type NetworkInfo, type SwarmServiceSpec } from "../core/docker";
import { FakeTools } from "../core/tools";
import { readJournal, writeJournal } from "../features/panel-update/journal";
import type { AddressForProxy, SetupAddress } from "./address";
import { parseArgs } from "./cli";
import { PROXY_CONTAINER } from "./proxy-container";
import { runRollback } from "./rollback";
import { runSetup, type SetupDeps, SetupError, type SetupOptions } from "./setup";
import {
  MANAGED_LABEL,
  PANEL_SWARM_SERVICE,
  PROXY_SWARM_SERVICE,
  panelServiceSpec,
  proxyContainerSpec,
  proxyServiceSpec,
} from "./specs";

const IMAGE = "ghcr.io/example/opsifier:1.0.0";

let dataDir: string;
let log: string[];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "opsifier-setup-"));
  log = [];
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

/** The fake never advances tasks by itself quickly enough for a test, so this does. */
function pump(docker: FakeDriver): () => void {
  const timer = setInterval(() => docker.advance(8), 1);
  return () => clearInterval(timer);
}

async function setup(
  docker: FakeDriver,
  options: Partial<SetupOptions> = {},
  extra: Partial<Pick<SetupDeps, "address" | "timing" | "tools">> = {},
) {
  const stop = pump(docker);
  try {
    return await runSetup(
      { force: false, image: IMAGE, ...options },
      {
        docker,
        tools: extra.tools ?? new FakeTools(),
        dockerEnv: {},
        dataDir,
        setupTokenFile: join(dataDir, "setup-token"),
        log: (line) => log.push(line),
        timing: {
          pollMs: 1,
          startupMs: 2000,
          tokenWaitMs: 20,
          lockStaleMs: 60_000,
          proxySettleMs: 0,
          ...extra.timing,
        },
        isPortTaken: async () => false,
        address: extra.address,
      },
    );
  } finally {
    stop();
  }
}

function writeToken(token = "a".repeat(43)): string {
  writeFileSync(join(dataDir, "setup-token"), `${token}\n`, { mode: 0o600 });
  return token;
}

const envOf = (spec: SwarmServiceSpec | undefined) => spec?.TaskTemplate.ContainerSpec.Env ?? [];
const proxyEnv = async (docker: FakeDriver) =>
  (await docker.inspectPlainContainer(PROXY_CONTAINER))?.env ?? [];

describe("setup on a fresh server", () => {
  it("initializes Swarm, creates the network and starts both services", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    const token = writeToken();

    const result = await setup(docker, { advertiseAddr: "203.0.113.7" });

    expect((await docker.swarmInfo()).state).toBe("active");
    const network = await docker.inspectNetwork("opsifier");
    expect(network).toMatchObject({ driver: "overlay", attachable: true });

    // The proxy is a plain container, which joins project networks without restarting.
    expect(await docker.inspectService(PROXY_SWARM_SERVICE)).toBeNull();
    const proxy = await docker.inspectPlainContainer(PROXY_CONTAINER);
    expect(proxy).toMatchObject({ image: "traefik:3", state: "running", ports: [80, 443] });
    expect(proxy?.binds).toEqual([{ source: `${dataDir}/traefik`, target: `${dataDir}/traefik` }]);
    expect(proxy?.networks.map((on) => on.name)).toEqual(["opsifier"]);

    const panel = await docker.inspectService(PANEL_SWARM_SERVICE);
    expect(panel?.spec.TaskTemplate.ContainerSpec.Image).toBe(IMAGE);
    expect(panel?.spec.EndpointSpec?.Ports).toEqual([
      expect.objectContaining({ PublishedPort: 3000, PublishMode: "host" }),
    ]);
    expect(panel?.spec.TaskTemplate.ContainerSpec.Mounts?.map((mount) => mount.Source)).toEqual([
      "/var/run/docker.sock",
      dataDir,
    ]);
    expect(panel?.spec.UpdateConfig).toMatchObject({ FailureAction: "rollback", Order: "stop-first" });

    expect(result.urls).toContain(`http://${(await docker.swarmInfo()).nodeAddr}:3000/setup?token=${token}`);
    expect(result.firstRun).toBe(true);
    expect(result.changed).toEqual([`created ${PROXY_CONTAINER}`, `created ${PANEL_SWARM_SERVICE}`]);
  });

  it("trusts forwarded headers from the overlay network's subnet", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();

    await setup(docker);

    const network = await docker.inspectNetwork("opsifier");
    expect(network?.subnets?.length).toBeGreaterThan(0);
    const panel = await docker.inspectService(PANEL_SWARM_SERVICE);
    expect(envOf(panel?.spec)).toContain(`OPSIFIER_TRUSTED_PROXIES=${network?.subnets?.join(",")}`);
  });

  it("labels what it creates, so a later run can recognize it", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();

    await setup(docker);

    expect((await docker.inspectService(PANEL_SWARM_SERVICE))?.spec.Labels?.[MANAGED_LABEL]).toBe("true");
    expect((await docker.inspectPlainContainer(PROXY_CONTAINER))?.labels[MANAGED_LABEL]).toBe("true");
  });

  it("uses the address the people reach the server on, when told one", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();

    const result = await setup(docker, { serverIp: "198.51.100.4" });

    expect(result.urls[0]).toMatch(/^http:\/\/198\.51\.100\.4:3000\/setup\?token=/);
    expect(result.urls[1]).toMatch(/^https:\/\/panel\.198\.51\.100\.4\.sslip\.io\/setup\?token=/);
    expect(envOf((await docker.inspectService(PANEL_SWARM_SERVICE))?.spec)).toContain(
      "OPSIFIER_SERVER_IP=198.51.100.4",
    );
  });

  it("creates the data directories Traefik's bind mount needs", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();

    await setup(docker);

    expect(statSync(join(dataDir, "traefik", "dynamic")).isDirectory()).toBe(true);
  });
});

describe("setup on a server that already has something", () => {
  it("keeps an existing Swarm and whatever runs on it", async () => {
    const docker = new FakeDriver({ tickMs: 1 });
    await docker.createService({
      Name: "someone_else",
      TaskTemplate: { ContainerSpec: { Image: "nginx:alpine" } },
      Mode: { Replicated: { Replicas: 1 } },
    });
    writeToken();

    await setup(docker);

    expect((await docker.swarmInfo()).state).toBe("active");
    expect(await docker.inspectService("someone_else")).not.toBeNull();
  });

  it("is idempotent: a second run changes nothing and restarts nothing", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    const token = writeToken();
    await setup(docker);
    const [panelBefore, proxyBefore] = await Promise.all([
      docker.inspectService(PANEL_SWARM_SERVICE),
      docker.inspectPlainContainer(PROXY_CONTAINER),
    ]);

    const second = await setup(docker);

    expect(second.changed).toEqual([]);
    expect(second.urls[0]).toContain(token);
    const [panelAfter, proxyAfter] = await Promise.all([
      docker.inspectService(PANEL_SWARM_SERVICE),
      docker.inspectPlainContainer(PROXY_CONTAINER),
    ]);
    expect(panelAfter?.version).toBe(panelBefore?.version);
    expect(proxyAfter?.id).toBe(proxyBefore?.id);
    expect(proxyAfter?.startedAt).toBe(proxyBefore?.startedAt);
  });

  it("repairs a service of ours that lost what it needs, and keeps its image", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();
    await setup(docker);
    const panel = await docker.inspectService(PANEL_SWARM_SERVICE);
    await docker.updateService(PANEL_SWARM_SERVICE, {
      ...(panel?.spec as SwarmServiceSpec),
      TaskTemplate: {
        ...(panel?.spec.TaskTemplate as SwarmServiceSpec["TaskTemplate"]),
        ContainerSpec: {
          ...(panel?.spec.TaskTemplate.ContainerSpec as object),
          Image: "ghcr.io/example/opsifier:2.0.0",
          Env: [],
        } as never,
      },
    });

    const again = await setup(docker, { image: "ghcr.io/example/opsifier:9.9.9" });

    const repaired = await docker.inspectService(PANEL_SWARM_SERVICE);
    expect(again.changed).toEqual([`updated ${PANEL_SWARM_SERVICE}`]);
    expect(envOf(repaired?.spec)).toContainEqual(expect.stringMatching(/^OPSIFIER_TRUSTED_PROXIES=/));
    expect(repaired?.spec.TaskTemplate.ContainerSpec.Image).toBe("ghcr.io/example/opsifier:2.0.0");
  });

  it("starts again a panel that was scaled to none, as putting a backup back asks for", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();
    await setup(docker);
    const replicas = async () =>
      (await docker.inspectService(PANEL_SWARM_SERVICE))?.spec.Mode?.Replicated?.Replicas;
    const panel = await docker.inspectService(PANEL_SWARM_SERVICE);
    await docker.updateService(PANEL_SWARM_SERVICE, {
      ...(panel?.spec as SwarmServiceSpec),
      Mode: { Replicated: { Replicas: 0 } },
    });
    expect(await replicas()).toBe(0);

    expect((await setup(docker)).changed).toEqual([`updated ${PANEL_SWARM_SERVICE}`]);

    expect(await replicas()).toBe(1);
  });

  it("says when the panel has an administrator already", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();
    await setup(docker);
    rmSync(join(dataDir, "setup-token"));

    const again = await setup(docker);

    expect(again.firstRun).toBe(false);
    expect(again.urls[0]).not.toContain("token=");
  });

  it("never touches a service it did not create", async () => {
    const docker = new FakeDriver({ tickMs: 1 });
    await docker.createService({
      Name: PANEL_SWARM_SERVICE,
      TaskTemplate: { ContainerSpec: { Image: "someone/elses:panel" } },
      Mode: { Replicated: { Replicas: 1 } },
    });

    await expect(setup(docker)).rejects.toThrow(/--force/);

    expect((await docker.inspectService(PANEL_SWARM_SERVICE))?.spec.TaskTemplate.ContainerSpec.Image).toBe(
      "someone/elses:panel",
    );
    expect(await docker.inspectService(PROXY_SWARM_SERVICE)).toBeNull();
    expect(await docker.inspectPlainContainer(PROXY_CONTAINER)).toBeNull();
  });

  it("replaces such a service only with --force", async () => {
    const docker = new FakeDriver({ tickMs: 1 });
    await docker.createService({
      Name: PANEL_SWARM_SERVICE,
      TaskTemplate: { ContainerSpec: { Image: "someone/elses:panel" } },
      Mode: { Replicated: { Replicas: 1 } },
    });
    writeToken();

    await setup(docker, { force: true });

    expect((await docker.inspectService(PANEL_SWARM_SERVICE))?.spec.TaskTemplate.ContainerSpec.Image).toBe(
      IMAGE,
    );
  });

  it("refuses a worker node, and only leaves its Swarm with --force", async () => {
    const worker = new FakeDriver({ swarmWorker: true, tickMs: 1 });

    await expect(setup(worker)).rejects.toThrow(/--force/);
    expect((await worker.swarmInfo()).state).toBe("active");

    writeToken();
    const forced = new FakeDriver({ swarmWorker: true, tickMs: 1 });
    await setup(forced, { force: true });

    expect((await forced.swarmInfo()).isManager).toBe(true);
    expect(await forced.inspectService(PANEL_SWARM_SERVICE)).not.toBeNull();
  });

  it("does not leave a healthy Swarm even with --force", async () => {
    const docker = new FakeDriver({ tickMs: 1 });
    const before = await docker.swarmInfo();
    await docker.createService({
      Name: "someone_else",
      TaskTemplate: { ContainerSpec: { Image: "nginx:alpine" } },
      Mode: { Replicated: { Replicas: 1 } },
    });
    writeToken();

    await setup(docker, { force: true });

    expect((await docker.swarmInfo()).nodeId).toBe(before.nodeId);
    expect(await docker.inspectService("someone_else")).not.toBeNull();
  });

  it("refuses a port that another service publishes, with or without --force", async () => {
    for (const force of [false, true]) {
      const docker = new FakeDriver({ tickMs: 1 });
      await docker.createService({
        Name: "reverse_proxy",
        TaskTemplate: { ContainerSpec: { Image: "nginx:alpine" } },
        Mode: { Replicated: { Replicas: 1 } },
        EndpointSpec: { Ports: [{ TargetPort: 80, PublishedPort: 80, PublishMode: "host" }] },
      });

      await expect(setup(docker, { force })).rejects.toThrow(
        /Port 80 is already published by the service "reverse_proxy"/,
      );
      expect(await docker.inspectService("reverse_proxy")).not.toBeNull();
    }
  });

  it("refuses a Docker that is too old before changing anything", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    docker.engine = { ...docker.engine, version: "19.03.0" };

    await expect(setup(docker)).rejects.toThrow(/19\.03\.0.*nothing has been changed/i);
    expect((await docker.swarmInfo()).state).toBe("inactive");
  });

  describe("an engine that says it can't do what the panel needs", () => {
    const refuses = async (arrange: (docker: FakeDriver) => void, reason: RegExp) => {
      const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
      arrange(docker);

      await expect(setup(docker)).rejects.toThrow(reason);

      expect((await docker.swarmInfo()).state, "Swarm was left alone").toBe("inactive");
      expect(existsSync(join(dataDir, "setup-state.json")), "no change was recorded").toBe(false);
    };

    it("is refused for a current version number with an old API, before anything changes", () =>
      refuses((docker) => {
        docker.engine = { ...docker.engine, version: "29.0.0", apiVersion: "1.41" };
      }, /Engine API 1\.41.*nothing has been changed/i));

    it("is refused when it has no overlay driver", () =>
      refuses((docker) => {
        docker.engine = { ...docker.engine, networkDrivers: ["bridge", "host"] };
      }, /no overlay network driver/));

    it("is refused when it has no local volume driver", () =>
      refuses((docker) => {
        docker.engine = { ...docker.engine, volumeDrivers: [] };
      }, /no local volume driver/));

    it("is refused when it has no Swarm mode at all", () =>
      refuses((docker) => {
        docker.engine = { ...docker.engine, swarmAvailable: false };
      }, /no Swarm mode/));

    it("is refused while its live-restore option is on, which Swarm does not start with", () =>
      refuses((docker) => {
        docker.engine = { ...docker.engine, liveRestore: true };
      }, /live-restore.*daemon\.json.*nothing has been changed/i));

    it("is refused when its CLI has no buildx or Compose, before anything changes", async () => {
      const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
      const tools = new FakeTools();
      tools.missingPlugins.add("buildx");
      tools.missingPlugins.add("compose");

      await expect(setup(docker, {}, { tools })).rejects.toThrow(/buildx.*Compose/s);

      expect((await docker.swarmInfo()).state).toBe("inactive");
    });

    it("doesn't count a Swarm that isn't started yet, since that is what setup does next", async () => {
      const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
      docker.engine = { ...docker.engine, swarm: "inactive", swarmManager: false };
      writeToken();

      await expect(setup(docker)).resolves.toBeDefined();
    });
  });

  describe("a Docker that confines its containers with SELinux", () => {
    const privilegesOf = async (docker: FakeDriver) =>
      (await docker.inspectService(PANEL_SWARM_SERVICE))?.spec.TaskTemplate.ContainerSpec.Privileges;

    it("lets the panel out, which drives Docker and writes every service's files, once and for all", async () => {
      const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
      docker.engine = { ...docker.engine, selinux: true };
      writeToken();
      await setup(docker);

      expect(await privilegesOf(docker)).toEqual({ SELinuxContext: { Disable: true } });
      expect((await setup(docker)).changed).toEqual([]);
    });

    it("lets out a panel installed before the option was on, and keeps its other privileges", async () => {
      const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
      writeToken();
      await setup(docker);
      expect(await privilegesOf(docker)).toBeUndefined();
      const spec = (await docker.inspectService(PANEL_SWARM_SERVICE))?.spec as SwarmServiceSpec;
      spec.TaskTemplate.ContainerSpec.Privileges = { NoNewPrivileges: false, SELinuxContext: null };
      await docker.updateService(PANEL_SWARM_SERVICE, spec);

      docker.engine = { ...docker.engine, selinux: true };
      expect((await setup(docker)).changed).toEqual([`updated ${PANEL_SWARM_SERVICE}`]);

      expect(await privilegesOf(docker)).toEqual({
        NoNewPrivileges: false,
        SELinuxContext: { Disable: true },
      });
    });
  });

  it("refuses to run twice at once", async () => {
    writeFileSync(join(dataDir, "setup.lock"), "");

    await expect(setup(new FakeDriver({ swarmActive: false, tickMs: 1 }))).rejects.toThrow(SetupError);
  });

  it("clears a lock left behind by a run that died", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();
    const stale = join(dataDir, "setup.lock");
    writeFileSync(stale, "");
    const longAgo = new Date(Date.now() - 3_600_000);
    (await import("node:fs")).utimesSync(stale, longAgo, longAgo);

    await expect(setup(docker)).resolves.toBeDefined();
  });

  it("says when it picks up after an interrupted run", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();
    writeFileSync(join(dataDir, "setup-state.json"), JSON.stringify({ phase: "network" }));

    await setup(docker);

    expect(log.join("\n")).toContain('during the "network" step');
    expect(JSON.parse(readFileSync(join(dataDir, "setup-state.json"), "utf8")).phase).toBe("complete");
  });

  it("does not call a run it refused interrupted", async () => {
    const docker = new FakeDriver({ tickMs: 1 });
    await docker.createService({
      Name: PANEL_SWARM_SERVICE,
      TaskTemplate: { ContainerSpec: { Image: "someone/elses:panel" } },
      Mode: { Replicated: { Replicas: 1 } },
    });

    await expect(setup(docker)).rejects.toThrow(/--force/);

    expect(existsSync(join(dataDir, "setup-state.json"))).toBe(false);
  });

  it("explains a failure to initialize Swarm", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    docker.failNext("swarmInit");

    await expect(setup(docker)).rejects.toThrow(/--advertise-addr/);
  });
});

describe("setup on a server whose proxy is still a Swarm service", () => {
  it("moves it to a container with its settings and networks, and runs nothing twice", async () => {
    const docker = new FakeDriver({ tickMs: 1 });
    writeToken();
    const shared = (await docker.inspectNetwork("opsifier")) as NetworkInfo;
    const project = await docker.createNetwork({
      name: "opsifier-shop_proxy",
      driver: "overlay",
      attachable: true,
    });
    const legacy = proxyServiceSpec({ dataDir, image: "traefik:3", networkId: shared.id });
    await docker.createService({
      ...legacy,
      TaskTemplate: {
        ...legacy.TaskTemplate,
        ContainerSpec: {
          ...legacy.TaskTemplate.ContainerSpec,
          Env: [...(legacy.TaskTemplate.ContainerSpec.Env ?? []), "OWNERS_OWN=kept"],
        },
        Networks: [{ Target: shared.id }, { Target: project.id }],
      },
    });
    docker.advance(8);

    const result = await setup(docker);

    expect(result.changed).toContain(`moved ${PROXY_CONTAINER} out of Swarm`);
    expect(await docker.inspectService(PROXY_SWARM_SERVICE)).toBeNull();
    const proxy = await docker.inspectPlainContainer(PROXY_CONTAINER);
    expect(proxy).toMatchObject({ state: "running", ports: [80, 443] });
    expect(proxy?.networks.map((on) => on.name).sort()).toEqual(["opsifier", "opsifier-shop_proxy"]);
    expect(proxy?.env).toContain("OWNERS_OWN=kept");
    expect(log).toContain("Moving the proxy from its Swarm service to a container");
  });
});

describe("the server's address", () => {
  const ADDRESS: AddressForProxy = {
    domain: "bcdfghjk.opsifier.dev",
    challenge: {
      namesUrl: "https://names.opsifier.dev",
      id: "bcdfghjk",
      secretFile: "/var/lib/opsifier/traefik/opsifier-address.secret",
    },
  };
  const having = (address: AddressForProxy | null): SetupAddress => ({ ensure: async () => address });

  it("gives the proxy its resolver, and shows the address, when there is one", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();

    const result = await setup(docker, {}, { address: having(ADDRESS) });

    const env = await proxyEnv(docker);
    expect(env).toEqual(
      expect.arrayContaining([
        "TRAEFIK_CERTIFICATESRESOLVERS_OPSIFIER_ACME_DNSCHALLENGE_PROVIDER=httpreq",
        "HTTPREQ_ENDPOINT=https://names.opsifier.dev/v1/acme",
        "HTTPREQ_USERNAME=bcdfghjk",
        "HTTPREQ_PASSWORD_FILE=/var/lib/opsifier/traefik/opsifier-address.secret",
      ]),
    );
    expect(result.urls[1]).toMatch(/^https:\/\/panel\.bcdfghjk\.opsifier\.dev\/setup\?token=/);
  });

  it("keeps the HTTP challenge beside it, for domains the owner brings", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();

    await setup(docker, {}, { address: having(ADDRESS) });

    expect(await proxyEnv(docker)).toContain(
      "TRAEFIK_CERTIFICATESRESOLVERS_LETSENCRYPT_ACME_HTTPCHALLENGE_ENTRYPOINT=web",
    );
  });

  it("falls back to sslip.io when there is no address, and the install still completes", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();

    const result = await setup(docker, { advertiseAddr: "203.0.113.7" }, { address: having(null) });

    expect(result.urls[1]).toContain(".sslip.io");
    expect((await proxyEnv(docker)).some((line) => line.startsWith("HTTPREQ_"))).toBe(false);
    expect(result.changed).toContain(`created ${PANEL_SWARM_SERVICE}`);
  });

  it("is not stopped by a failure in the address step", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();
    const address: SetupAddress = {
      ensure: async () => {
        throw new Error("Unexpected");
      },
    };

    const result = await setup(docker, {}, { address });

    expect(result.urls[0]).toContain(":3000/setup");
    expect(log.join("\n")).toContain("sslip.io");
    expect(await docker.inspectService(PANEL_SWARM_SERVICE)).not.toBeNull();
  });

  it("is not held up by a step that never answers", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();
    const address: SetupAddress = { ensure: () => new Promise(() => {}) };

    const result = await setup(docker, {}, { address, timing: { addressMs: 10 } });

    expect(result.changed).toContain(`created ${PANEL_SWARM_SERVICE}`);
    expect(log.join("\n")).toContain("took too long");
  });

  it("does not ask for an address until the checks have passed", async () => {
    const docker = new FakeDriver({ tickMs: 1 });
    await docker.createService({
      Name: PANEL_SWARM_SERVICE,
      TaskTemplate: { ContainerSpec: { Image: "someone/elses:panel" } },
      Mode: { Replicated: { Replicas: 1 } },
    });
    let asked = false;
    const address: SetupAddress = {
      ensure: async () => {
        asked = true;
        return null;
      },
    };

    await expect(setup(docker, {}, { address })).rejects.toThrow(/--force/);

    expect(asked).toBe(false);
  });

  it("changes nothing on a second run with the same address", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();
    await setup(docker, {}, { address: having(ADDRESS) });
    const before = await docker.inspectPlainContainer(PROXY_CONTAINER);

    const second = await setup(docker, {}, { address: having(ADDRESS) });

    expect(second.changed).toEqual([]);
    expect((await docker.inspectPlainContainer(PROXY_CONTAINER))?.id).toBe(before?.id);
  });

  it("adds the resolver to a proxy from before there was an address", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();
    await setup(docker, {}, { address: having(null) });

    const second = await setup(docker, {}, { address: having(ADDRESS) });

    expect(second.changed).toEqual([`updated ${PROXY_CONTAINER}`]);
    expect(await proxyEnv(docker)).toContain("HTTPREQ_USERNAME=bcdfghjk");
  });

  it("passes on a moved service, so the panel asks the same one", async () => {
    const docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
    writeToken();

    await setup(docker, { namesUrl: "https://names.example" }, { address: having(null) });

    expect(envOf((await docker.inspectService(PANEL_SWARM_SERVICE))?.spec)).toContain(
      "OPSIFIER_NAMES_URL=https://names.example",
    );
  });
});

describe("the installer", () => {
  const script = readFileSync(
    join(import.meta.dirname, "..", "..", "..", "..", "scripts", "install.sh"),
    "utf8",
  );

  it("keeps its help inside the lines --help prints", () => {
    const range = /sed -n '2,(\d+)p'/.exec(script);
    const help = script.split("\n").slice(1, Number(range?.[1]));

    expect(help.join("\n")).toContain("Running it again");
    expect(help.join("\n")).not.toContain("set -euo pipefail");
  });

  it("can undo an install that stopped partway, and only with --yes", () => {
    const range = /sed -n '2,(\d+)p'/.exec(script);
    const help = script.split("\n").slice(1, Number(range?.[1])).join("\n");

    expect(help).toContain("--clean-up");
    expect(help).toContain("--yes");
    expect(script).toContain("local args=(clean-setup)");
    expect(script).toMatch(/\[ "\$yes" = false \] \|\| args\+=\(--yes\)/);
    expect(script).toContain("--clean-up removes what it made");
  });

  it("puts a server backup back before setup, and hands its keys over by name only", () => {
    const range = /sed -n '2,(\d+)p'/.exec(script);
    const help = script.split("\n").slice(1, Number(range?.[1])).join("\n");

    expect(help).toContain("--restore");
    expect(help).toContain("--snapshot <id>");
    expect(script).toContain("local args=(restore-backup)");
    expect(script).toMatch(/\[ "\$restore" = false \] \|\| run_restore\n\s*run_setup/);
    // `-e NAME` takes the value from the environment, so a key never shows on a command line.
    expect(script).toContain('env_args+=(-e "$name")');
    expect(script).not.toMatch(/-e "?RESTIC_PASSWORD=/);
  });
});

describe("the service specs", () => {
  const inputs = { dataDir: "/var/lib/opsifier", image: IMAGE, networkId: "abc" };

  it("runs the panel on a manager node, restarting whatever happens", () => {
    const spec = panelServiceSpec({ ...inputs, trustedProxies: ["10.0.1.0/24"] });

    expect(spec.TaskTemplate.Placement?.Constraints).toEqual(["node.role==manager"]);
    expect(spec.TaskTemplate.RestartPolicy?.Condition).toBe("any");
    expect(spec.UpdateConfig).toMatchObject({ Order: "stop-first" });
  });

  it("runs the proxy as a plain container on its ports, with its folder, starting on the shared network", () => {
    const spec = proxyContainerSpec(inputs);

    expect(spec).toMatchObject({
      name: PROXY_CONTAINER,
      image: IMAGE,
      ports: [80, 443],
      networks: ["abc"],
      binds: [{ source: "/var/lib/opsifier/traefik", target: "/var/lib/opsifier/traefik" }],
    });
    expect(spec.labels[MANAGED_LABEL]).toBe("true");
  });

  it("puts a limit to what the panel's log may take on the server", () => {
    const spec = panelServiceSpec({ ...inputs, trustedProxies: [] });

    expect(spec.TaskTemplate.LogDriver).toEqual({
      Name: "json-file",
      Options: { "max-file": "3", "max-size": "10m" },
    });
  });

  it("lets the panel fall back to the version it replaced", () => {
    const spec = panelServiceSpec({ ...inputs, trustedProxies: ["10.0.1.0/24"] });

    expect(spec.UpdateConfig).toMatchObject({ FailureAction: "rollback" });
    expect(spec.RollbackConfig).toMatchObject({ FailureAction: "pause" });
  });

  it("gives Traefik its entry points and the panel's files as its only provider", () => {
    const env = proxyContainerSpec(inputs).env;

    expect(env).toContain("TRAEFIK_ENTRYPOINTS_WEB_ADDRESS=:80");
    expect(env).toContain("TRAEFIK_ENTRYPOINTS_WEBSECURE_ADDRESS=:443");
    expect(env).toContain("TRAEFIK_PROVIDERS_FILE_DIRECTORY=/var/lib/opsifier/traefik/dynamic");
  });

  it("gives a large file as long to reach the panel as the panel itself does", () => {
    const { env } = proxyContainerSpec(inputs);

    for (const entryPoint of ["WEB", "WEBSECURE"]) {
      expect(env).toContain(
        `TRAEFIK_ENTRYPOINTS_${entryPoint}_TRANSPORT_RESPONDINGTIMEOUTS_READTIMEOUT=${REQUEST_TIMEOUT_MS / 1000}s`,
      );
    }
  });
});

describe("the command line", () => {
  it("reads flags in both spellings", () => {
    expect(
      parseArgs(["--image", "a:b", "--force", "--advertise-addr=10.1.2.3", "--server-ip", "1.2.3.4"]),
    ).toEqual({ force: true, help: false, image: "a:b", advertiseAddr: "10.1.2.3", serverIp: "1.2.3.4" });
  });

  it("reads the confirmation that clean-setup needs", () => {
    expect(parseArgs(["--yes"]).yes).toBe(true);
    expect(parseArgs([]).yes).toBeUndefined();
  });

  it("refuses anything it doesn't know", () => {
    expect(() => parseArgs(["--destroy-everything"])).toThrow(/Unknown option/);
    expect(() => parseArgs(["--image"])).toThrow(/needs a value/);
  });
});

describe("going back from outside the panel", () => {
  async function installedAfterUpdate(docker: FakeDriver) {
    await docker.createService(
      panelServiceSpec({
        dataDir,
        image: "ghcr.io/example/opsifier:2.0.0",
        networkId: "n",
        trustedProxies: ["10.0.0.0/24"],
      }),
    );
    docker.advance(8);
    mkdirSync(join(dataDir, "panel-update", "snapshots", "snap"), { recursive: true });
    writeFileSync(
      join(dataDir, "panel-update", "snapshots", "snap", "opsifier.db"),
      "state before the update",
    );
    writeFileSync(join(dataDir, "opsifier.db"), "state after the update");
    writeJournal(
      { dataDir },
      {
        id: "j",
        actionId: null,
        kind: "update",
        state: "succeeded",
        fromVersion: "1.0.0",
        fromImage: "ghcr.io/example/opsifier:1.0.0",
        toVersion: "2.0.0",
        toImage: "ghcr.io/example/opsifier:2.0.0",
        digest: null,
        sizeBytes: null,
        snapshotId: "snap",
        migrationsAtSnapshot: 3,
        restoreData: false,
        startedAt: "2026-11-08T00:00:00.000Z",
        finishedAt: "2026-11-08T00:01:00.000Z",
        error: null,
        concluded: true,
      },
    );
  }

  it("stops the panel, restores the state and starts the old image", async () => {
    const docker = new FakeDriver({ tickMs: 1 });
    await installedAfterUpdate(docker);
    docker.addLocalImage("ghcr.io/example/opsifier:1.0.0");
    const stop = pump(docker);
    try {
      await runRollback({ docker, dataDir, log: (line) => log.push(line), pollMs: 1, timeoutMs: 2000 });
    } finally {
      stop();
    }

    expect((await docker.inspectService(PANEL_SWARM_SERVICE))?.spec.TaskTemplate.ContainerSpec.Image).toBe(
      "ghcr.io/example/opsifier:1.0.0",
    );
    expect((await docker.inspectService(PANEL_SWARM_SERVICE))?.spec.Mode?.Replicated?.Replicas).toBe(1);
    expect(readFileSync(join(dataDir, "opsifier.db"), "utf8")).toBe("state before the update");
    expect(readJournal({ dataDir })?.state).toBe("rolled-back");
  });

  it("refuses before stopping anything when the old image is not on this server", async () => {
    const docker = new FakeDriver({ tickMs: 1 });
    await installedAfterUpdate(docker);

    await expect(runRollback({ docker, dataDir, log: () => {}, pollMs: 1 })).rejects.toThrow(
      /no longer on this server/,
    );

    expect((await docker.inspectService(PANEL_SWARM_SERVICE))?.spec.Mode?.Replicated?.Replicas).toBe(1);
  });

  it("refuses when no update has been applied", async () => {
    const docker = new FakeDriver({ tickMs: 1 });

    await expect(runRollback({ docker, dataDir, log: () => {}, pollMs: 1 })).rejects.toThrow(
      /no update to go back/,
    );
  });
});
