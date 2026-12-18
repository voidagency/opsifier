import { existsSync, mkdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type ActionEntry,
  type ImageScanWithFindings,
  KEPT_IMAGE_SCANS,
  type ServiceVulnerabilities,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeTools, ToolRequest, ToolResult } from "../../../core/tools";
import {
  apiErrorOf,
  call,
  createTestContext,
  setupAdmin,
  TEST_ORIGIN,
  type TestContext,
} from "../../../testing/harness";
import { TRIVY_VERSION } from "./scanner";

const GIB = 1024 ** 3;

const disk = vi.hoisted(() => ({ freeBytes: null as number | null }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    statfs: async (path: string) => {
      const fs = await actual.statfs(path);
      return disk.freeBytes === null ? fs : { ...fs, bsize: 1, bavail: disk.freeBytes };
    },
  };
});

const HELPER = `registry.example/opsifier@sha256:${"a".repeat(64)}`;
const IMAGE = "traefik/whoami:v1.10";
const SERVICE = "/projects/shop/services/web";
const DAY_MS = 24 * 60 * 60 * 1000;

let context: TestContext;
let cookie: string;

beforeEach(async () => {
  context = await createTestContext({ env: { OPSIFIER_HELPER_IMAGE: HELPER } });
  cookie = await setupAdmin(context.app);
  await api("/projects", "POST", { name: "shop" });
  await api("/projects/shop/services", "POST", { name: "web" });
});

afterEach(async () => {
  disk.freeBytes = null;
  await context.close();
});

function api<T = unknown>(path: string, method = "GET", body?: unknown) {
  return call<T>(context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });
}

async function waitForAction(id: string): Promise<ActionEntry & { log: string }> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const { body } = await api<ActionEntry & { log: string }>(`/actions/${id}`);
    if (body.status !== "queued" && body.status !== "running") {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("The action did not finish");
}

async function run(path: string, method = "POST", body?: unknown) {
  const accepted = await api<ActionEntry>(path, method, body);
  if (accepted.status !== 202) {
    throw new Error(`${method} ${path} answered ${accepted.status}: ${JSON.stringify(accepted.body)}`);
  }
  return waitForAction(accepted.body.id);
}

async function deploy(): Promise<void> {
  await api(`${SERVICE}/source`, "PUT", { image: IMAGE });
  expect((await run(`${SERVICE}/deploy`)).status).toBe("succeeded");
}

const state = async (path = SERVICE) => (await api<ServiceVulnerabilities>(`${path}/vulnerabilities`)).body;
const scan = () => run(`${SERVICE}/vulnerabilities`);

const tools = () => context.deps.tools as FakeTools;
const isTrivy = (request: ToolRequest) =>
  request.command === "docker" && request.args.includes("--entrypoint=trivy");
const trivyRuns = () => tools().calls.filter(isTrivy);
const downloads = () => trivyRuns().filter((request) => request.args.includes("--download-db-only"));
const scans = () => trivyRuns().filter((request) => request.args.includes("--input"));
const valueAfter = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1] ?? "";

/** Answers the scanner's calls the way a real Trivy would, or not, as each test needs. */
function answerScans(answer: (request: ToolRequest) => ToolResult | Promise<ToolResult> | undefined): void {
  tools().handler = (request) =>
    isTrivy(request) && request.args.includes("--input") ? answer(request) : undefined;
}

function writeReport(request: ToolRequest, report: unknown): ToolResult {
  const output = valueAfter(request.args, "--output");
  writeFileSync(output, JSON.stringify(report));
  return { exitCode: 0, tail: [] };
}

describe("the vulnerabilities tab", () => {
  it("has nothing to scan before the service is deployed", async () => {
    expect(await state()).toEqual({
      unavailable: "not_deployed",
      runningImageId: null,
      latest: null,
      scans: [],
      database: {
        repository: "mirror.gcr.io/aquasec/trivy-db:2, ghcr.io/aquasecurity/trivy-db:2",
        downloadedAt: null,
      },
    });

    const refused = await api(`${SERVICE}/vulnerabilities`, "POST");
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("service_not_deployed");
  });

  it("scans the image the service runs and keeps what it found", async () => {
    await deploy();

    const action = await scan();

    expect(action.status).toBe("succeeded");
    expect(action.type).toBe("service.scan");
    const after = await state();
    expect(after.unavailable).toBeNull();
    expect(after.scans).toHaveLength(1);
    expect(after.latest).toMatchObject({
      id: action.id,
      actionId: action.id,
      image: IMAGE,
      imageId: after.runningImageId,
      scannerVersion: TRIVY_VERSION,
      simulated: true,
      javaSkipped: false,
    });
    expect(after.latest?.summary.total).toBeGreaterThan(0);
    expect(after.latest?.findings[0]?.severity).toBe("critical");
    expect(action.log).toContain("the findings are made up");
  });

  it("exports the image by its ID and reads it in a locked-down container without network", async () => {
    await deploy();
    await scan();
    const imageId = (await state()).runningImageId ?? "";

    const save = tools()
      .callsTo("docker")
      .find((request) => request.args[0] === "save");
    expect(save?.args.at(-1)).toBe(imageId);
    const archive = save?.args.find((arg) => arg.startsWith("--output="))?.slice("--output=".length) ?? "";
    expect(archive).toMatch(/\/tmp\/scan-[^/]+\/image\.tar$/);

    const [reading] = scans();
    expect(reading?.args).toEqual(
      expect.arrayContaining([
        "run",
        "--rm",
        "--network=none",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--read-only",
        "--label=opsifier.helper=true",
        HELPER,
      ]),
    );
    const args = reading?.args ?? [];
    expect(valueAfter(args, "--input")).toBe(archive);
    expect(args).toEqual(
      expect.arrayContaining(["--offline-scan", "--skip-db-update", "--skip-java-db-update"]),
    );
    expect(valueAfter(args, "--scanners")).toBe("vuln");
    // The database is given read-only, the scan's own folder read-write, and nothing else of the server.
    const mounts = args.filter((arg) => arg.startsWith("--mount="));
    expect(mounts).toHaveLength(2);
    expect(mounts.filter((mount) => mount.includes('"readonly"'))).toHaveLength(1);
    expect(args.some((arg) => arg.includes("docker.sock"))).toBe(false);

    // Fetching the database is the one step with network.
    const [fetching] = downloads();
    expect(fetching?.args).not.toContain("--network=none");
    expect(fetching?.args).toEqual(expect.arrayContaining(["--cap-drop=ALL", "--read-only"]));

    // Nothing is left behind.
    expect(existsSync(dirname(archive))).toBe(false);
  });

  it("reads the scanner's report", async () => {
    await deploy();
    answerScans((request) =>
      writeReport(request, {
        SchemaVersion: 2,
        Trivy: { Version: "0.77.0" },
        Metadata: { OS: { Family: "alpine", Name: "3.15.0", EOSL: true } },
        Results: [
          {
            Target: "whoami (alpine 3.15.0)",
            Class: "os-pkgs",
            Type: "alpine",
            Vulnerabilities: [
              {
                VulnerabilityID: "CVE-2024-1111",
                PkgName: "busybox",
                InstalledVersion: "1.34.1-r3",
                FixedVersion: "1.34.1-r5",
                Severity: "HIGH",
              },
            ],
          },
        ],
      }),
    );

    const action = await scan();

    const { latest } = await state();
    expect(latest?.os).toEqual({ family: "alpine", name: "3.15.0", endOfLife: true });
    expect(latest?.findings.map((finding) => finding.id)).toEqual(["CVE-2024-1111"]);
    expect(latest?.summary).toEqual({
      total: 1,
      bySeverity: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
      fixable: 1,
    });
    expect(action.log).toContain("end of life");
  });

  it("fetches the database once a day", async () => {
    await deploy();
    tools().handler = (request) => {
      if (isTrivy(request) && request.args.includes("--download-db-only")) {
        const file = join(valueAfter(request.args, "--cache-dir"), "db", "metadata.json");
        mkdirSync(dirname(file), { recursive: true });
        const now = new Date(context.deps.now()).toISOString();
        writeFileSync(file, JSON.stringify({ Version: 2, UpdatedAt: now, DownloadedAt: now }));
        return { exitCode: 0, tail: [] };
      }
      return undefined;
    };

    await scan();
    await scan();
    expect(downloads()).toHaveLength(1);
    expect((await state()).database.downloadedAt).not.toBeNull();
    expect(existsSync(join(context.dataDir, "scanner", "CACHEDIR.TAG"))).toBe(true);

    // A day later, as far as the database knows.
    const file = join(context.dataDir, "scanner", "trivy", "db", "metadata.json");
    const yesterday = new Date(context.deps.now() - DAY_MS - 1).toISOString();
    writeFileSync(file, JSON.stringify({ Version: 2, UpdatedAt: yesterday, DownloadedAt: yesterday }));
    await scan();
    expect(downloads()).toHaveLength(2);
  });

  it("tries the next source of the database whatever stopped the one before", async () => {
    await deploy();
    tools().handler = (request) => {
      if (!(isTrivy(request) && request.args.includes("--download-db-only"))) {
        return undefined;
      }
      if (valueAfter(request.args, "--db-repository") === "mirror.gcr.io/aquasec/trivy-db:2") {
        return {
          exitCode: 1,
          tail: [
            "2026-12-18T19:03:11Z\tFATAL\tFatal error\trun error: init error: DB error: failed to download vulnerability DB: OCI repository error: 1 error occurred:",
            '\t* Get "https://mirror.gcr.io/v2/": dial tcp [2a00:1450:4001:c21::52]:443: connect: network is unreachable',
          ],
        };
      }
      const file = join(valueAfter(request.args, "--cache-dir"), "db", "metadata.json");
      mkdirSync(dirname(file), { recursive: true });
      const now = new Date(context.deps.now()).toISOString();
      writeFileSync(file, JSON.stringify({ Version: 2, UpdatedAt: now, DownloadedAt: now }));
      return { exitCode: 0, tail: [] };
    };

    const action = await scan();

    expect(action.status).toBe("succeeded");
    expect(downloads().map((request) => valueAfter(request.args, "--db-repository"))).toEqual([
      "mirror.gcr.io/aquasec/trivy-db:2",
      "ghcr.io/aquasecurity/trivy-db:2",
    ]);
    // One source per run: Trivy given both stops at the first that can't be reached.
    for (const request of downloads()) {
      expect(request.args.filter((arg) => arg === "--db-repository")).toHaveLength(1);
    }
    expect(action.log).toContain("network is unreachable). Trying ghcr.io/aquasecurity/trivy-db:2.");
    expect((await state()).database.downloadedAt).not.toBeNull();
  });

  it("fetches the database on a network of the scanner's own, IPv4 only, made when it is missing", async () => {
    await deploy();
    let networks = 0;
    tools().handler = (request) => {
      if (request.command !== "docker" || request.args[0] !== "network") {
        return undefined;
      }
      if (request.args[1] === "inspect") {
        return { exitCode: networks > 0 ? 0 : 1, tail: [] };
      }
      networks += 1;
      return { exitCode: 0, tail: [] };
    };

    await scan();

    const created = tools()
      .callsTo("docker")
      .filter((request) => request.args[0] === "network" && request.args[1] === "create");
    expect(created).toHaveLength(1);
    expect(created[0]?.args).toEqual(
      expect.arrayContaining([
        "--driver=bridge",
        "--ipv6=false",
        "--label=opsifier.helper=true",
        "opsifier-scanner",
      ]),
    );
    const [fetching] = downloads();
    expect(fetching?.args).toContain("--network=opsifier-scanner");

    // The next refresh finds it there.
    rmSync(join(context.dataDir, "scanner", "trivy", "db"), { recursive: true, force: true });
    await scan();
    expect(networks).toBe(1);
  });

  it("goes on with the database it has when it can't fetch a newer one", async () => {
    await deploy();
    const file = join(context.dataDir, "scanner", "trivy", "db", "metadata.json");
    mkdirSync(dirname(file), { recursive: true });
    const old = new Date(context.deps.now() - 3 * DAY_MS).toISOString();
    writeFileSync(file, JSON.stringify({ Version: 2, UpdatedAt: old, DownloadedAt: old }));
    tools().handler = (request) =>
      isTrivy(request) && request.args.includes("--download-db-only")
        ? {
            exitCode: 1,
            tail: [
              '2026-12-15T19:07:34Z\tINFO\t[vulndb] Downloading artifact...\trepo="db.example/trivy-db:2"',
              "2026-12-15T19:07:34Z\tFATAL\tFatal error\trun error: OCI repository error: 1 error occurred:",
              "\t* Get https://db.example/v2/: connection refused",
              "",
              "",
            ],
          }
        : undefined;

    const action = await scan();

    expect(action.status).toBe("succeeded");
    expect(action.log).toContain(
      "The database could not be refreshed (mirror.gcr.io/aquasec/trivy-db:2: run error: OCI repository error: 1 error occurred: * Get https://db.example/v2/: connection refused; ghcr.io/aquasecurity/trivy-db:2: run error: OCI repository error: 1 error occurred: * Get https://db.example/v2/: connection refused). This scan uses the one built on",
    );
    expect((await state()).latest?.databaseUpdatedAt).toBe(old);
  });

  describe("on a server short of space", () => {
    /** Runs what the fake programs otherwise leave out: the checks of what a scan is about to write. */
    function checkTheDisk(freeBytes: number): void {
      Object.defineProperty(tools(), "kind", { value: "real" });
      disk.freeBytes = freeBytes;
      answerScans((request) => writeReport(request, { SchemaVersion: 2, Results: [] }));
    }

    function holdDatabase(bytes: number): void {
      const folder = join(context.dataDir, "scanner", "trivy", "db");
      mkdirSync(folder, { recursive: true });
      const old = new Date(context.deps.now() - 3 * DAY_MS).toISOString();
      writeFileSync(join(folder, "metadata.json"), JSON.stringify({ UpdatedAt: old, DownloadedAt: old }));
      writeFileSync(join(folder, "trivy.db"), "");
      truncateSync(join(folder, "trivy.db"), bytes);
    }

    it("doesn't start a download that wouldn't fit", async () => {
      await deploy();
      checkTheDisk(2 * GIB);

      const action = await scan();

      expect(action.error).toBe(
        "The vulnerability database could not be downloaded. There is not enough free space to hold it: it needs 3.2 GB, and 2.1 GB are free.",
      );
      expect(downloads()).toHaveLength(0);
    });

    it("counts the place of the older database, which a newer one is written over", async () => {
      await deploy();
      checkTheDisk(1.5 * GIB);
      holdDatabase(2 * GIB);

      expect((await scan()).status).toBe("succeeded");
      expect(downloads()).toHaveLength(1);
    });

    it("goes on with the older database when there is no room for a newer one", async () => {
      await deploy();
      checkTheDisk(0.5 * GIB);
      holdDatabase(2 * GIB);

      const action = await scan();

      expect(action.status).toBe("succeeded");
      expect(action.log).toContain("could not be refreshed (There is not enough free space to hold it");
      expect(downloads()).toHaveLength(0);
    });
  });

  it("fails without a database at all, and says why", async () => {
    await deploy();
    tools().handler = (request) =>
      isTrivy(request) && request.args.includes("--download-db-only")
        ? { exitCode: 1, tail: ["FATAL failed to download vulnerability DB: connection refused"] }
        : undefined;

    const action = await scan();

    expect(action.status).toBe("failed");
    expect(action.error).toContain("connection refused");
    expect(scans()).toHaveLength(0);
    expect((await state()).latest).toBeNull();
  });

  describe("when a download is cut short while it unpacks", () => {
    const folder = () => join(context.dataDir, "scanner", "trivy", "db");

    function unpackHalf(): void {
      mkdirSync(folder(), { recursive: true });
      rmSync(join(folder(), "metadata.json"), { force: true });
      writeFileSync(join(folder(), "trivy.db"), "half a database");
    }

    it("leaves nothing of it on the server when the scan is cancelled", async () => {
      await deploy();
      tools().handler = (request) =>
        isTrivy(request) && request.args.includes("--download-db-only")
          ? new Promise<ToolResult>((_resolve, reject) => {
              unpackHalf();
              request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true });
            })
          : undefined;
      const accepted = await api<ActionEntry>(`${SERVICE}/vulnerabilities`, "POST");
      for (let attempt = 0; attempt < 200 && !existsSync(folder()); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(existsSync(folder())).toBe(true);

      expect((await api(`/actions/${accepted.body.id}/cancel`, "POST")).status).toBe(200);

      expect((await waitForAction(accepted.body.id)).status).toBe("cancelled");
      expect(existsSync(folder())).toBe(false);
    });

    it("doesn't take it for the older one it was written over", async () => {
      await deploy();
      mkdirSync(folder(), { recursive: true });
      const old = new Date(context.deps.now() - 3 * DAY_MS).toISOString();
      writeFileSync(join(folder(), "metadata.json"), JSON.stringify({ UpdatedAt: old, DownloadedAt: old }));
      tools().handler = (request) => {
        if (isTrivy(request) && request.args.includes("--download-db-only")) {
          unpackHalf();
          return { exitCode: 1, tail: ["FATAL\tFatal error\tunexpected end of the archive"] };
        }
        return undefined;
      };

      const action = await scan();

      expect(action.status).toBe("failed");
      expect(action.error).toBe(
        "The vulnerability database could not be downloaded. mirror.gcr.io/aquasec/trivy-db:2: unexpected end of the archive. ghcr.io/aquasecurity/trivy-db:2: unexpected end of the archive.",
      );
      expect(scans()).toHaveLength(0);
      expect(existsSync(folder())).toBe(false);
    });
  });

  it("scans again without Java archives when the image holds some", async () => {
    await deploy();
    let attempts = 0;
    answerScans(() => {
      attempts += 1;
      return attempts === 1
        ? {
            exitCode: 1,
            tail: [
              "FATAL Fatal error: run error: image scan error: Unable to initialize the Java DB: Java DB update failed: '--skip-java-db-update' cannot be specified on the first run",
            ],
          }
        : undefined;
    });

    const action = await scan();

    expect(action.status).toBe("succeeded");
    expect((await state()).latest?.javaSkipped).toBe(true);
    const [first, second] = scans();
    expect(first?.args).not.toContain("--skip-files");
    expect(second?.args).toEqual(expect.arrayContaining(["--skip-files", "**/*.jar", "**/*.war"]));
  });

  it("fails with the scanner's words, and keeps nothing", async () => {
    await deploy();
    answerScans(() => ({ exitCode: 1, tail: ["FATAL Fatal error: unable to open the archive"] }));

    const action = await scan();

    expect(action.status).toBe("failed");
    expect(action.error).toContain("unable to open the archive");
    expect((await state()).scans).toEqual([]);
  });

  it("says the panel's image has no scanner when it hasn't", async () => {
    await deploy();
    tools().handler = (request) =>
      isTrivy(request)
        ? { exitCode: 127, tail: ['exec: "trivy": executable file not found in $PATH'] }
        : undefined;

    const action = await scan();

    expect(action.status).toBe("failed");
    expect(action.error).toContain("no vulnerability scanner");
  });

  it("removes the scanner's container when the scan is cancelled", async () => {
    await deploy();
    answerScans(
      (request) =>
        new Promise<ToolResult>((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true });
        }),
    );
    const accepted = await api<ActionEntry>(`${SERVICE}/vulnerabilities`, "POST");
    for (let attempt = 0; attempt < 200 && scans().length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const name = scans()[0]
      ?.args.find((arg) => arg.startsWith("--name="))
      ?.slice("--name=".length);

    expect((await api(`/actions/${accepted.body.id}/cancel`, "POST")).status).toBe(200);
    const action = await waitForAction(accepted.body.id);

    expect(action.status).toBe("cancelled");
    expect(
      tools()
        .callsTo("docker")
        .some((request) => request.args.join(" ") === `rm --force ${name}`),
    ).toBe(true);
    expect((await state()).scans).toEqual([]);
  });

  it(`keeps the newest ${KEPT_IMAGE_SCANS} scans, and each one on its own`, async () => {
    await deploy();
    const ids: string[] = [];
    for (let index = 0; index <= KEPT_IMAGE_SCANS; index += 1) {
      ids.push((await scan()).id);
      context.advance(1000);
    }

    const { scans: kept, latest } = await state();
    expect(kept.map((each) => each.id)).toEqual(ids.slice(1).reverse());
    expect(latest?.id).toBe(ids.at(-1));
    expect(kept[0]).not.toHaveProperty("findings");

    const one = await api<ImageScanWithFindings>(`${SERVICE}/vulnerabilities/${ids[1]}`);
    expect(one.status).toBe(200);
    expect(one.body.findings.length).toBeGreaterThan(0);
    expect((await api(`${SERVICE}/vulnerabilities/${ids[0]}`)).status).toBe(404);
  });

  it("follows the service through a rename", async () => {
    await deploy();
    await scan();
    await run(`${SERVICE}/stop`);

    expect((await api(`${SERVICE}/rename`, "POST", { projectName: "shop", name: "site" })).status).toBe(200);

    const moved = await state("/projects/shop/services/site");
    expect(moved.scans).toHaveLength(1);
    // What ran under the old name is gone, so there is nothing to scan until the next deployment.
    expect(moved.unavailable).toBe("not_deployed");
  });

  it("goes with the service", async () => {
    await deploy();
    await scan();

    expect((await run(SERVICE, "DELETE", { confirm: "web" })).status).toBe("succeeded");

    const rows = context.deps.db.$client.prepare("SELECT count(*) AS count FROM image_scans").get() as {
      count: number;
    };
    expect(rows.count).toBe(0);
  });

  it("matches the scanner version the panel's image installs", () => {
    const dockerfile = readFileSync(join(__dirname, "../../../../../../Dockerfile"), "utf8");
    expect(dockerfile).toContain(`ARG TRIVY_VERSION=${TRIVY_VERSION}\n`);
  });
});
