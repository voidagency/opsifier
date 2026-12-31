import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppError } from "../../core/errors";
import { type FakeTools, type ToolRequest, ToolTimeoutError } from "../../core/tools";
import { createTestContext, type TestContext } from "../../testing/harness";
import { explainFailure, performBuild } from "./build";
import { withCode } from "./code";
import {
  installImageSimulation,
  type SimulatedImages,
  simulatedCommit,
  simulatedImagesOf,
} from "./simulated";
import type { BuildOrder } from "./wire";

const COMMIT = simulatedCommit("somewhere");
const REPOSITORY = {
  url: "https://git.example.com/acme/site.git",
  sealedKey: null,
  token: null,
  knownHosts: "",
};
const HUB = { address: "docker.io", username: "acme", password: "hub-password-1" };
const OWN = { address: "registry.example.com:5443", username: "robot", password: "own-password-2" };

let context: TestContext;
let tools: FakeTools;
let simulated: SimulatedImages;
let lines: string[];

const orderOf = (changes: Partial<BuildOrder> = {}): BuildOrder => ({
  project: "shop",
  ref: { kind: "tag", name: "v1.2.3" },
  commit: COMMIT,
  dockerfile: "Dockerfile",
  context: "/",
  stage: "",
  arguments: [],
  secrets: [],
  platform: "linux/amd64",
  fresh: false,
  targets: [
    { address: "docker.io", repository: "acme/site" },
    { address: OWN.address, repository: "acme/web/site" },
  ],
  accounts: [HUB, OWN],
  builder: { cpus: 2, memoryMb: 2048, cacheGb: 20, mirror: null },
  ...changes,
});

const build = (changes: Partial<BuildOrder> = {}) => {
  const order = orderOf(changes);
  const ctx = { signal: new AbortController().signal, log: (line: string) => void lines.push(line) };
  const code = { name: order.ref.name, commit: order.commit };
  return withCode(context.deps, REPOSITORY, code, ctx, (tree) =>
    performBuild(context.deps, order, tree, ctx),
  );
};
const codeOf = (work: Promise<unknown>) =>
  work.then(
    () => "nothing",
    (error: AppError) => error.code ?? error.message,
  );
const isBuild = ({ args }: ToolRequest) => args[1] === "build" && !args.includes("--output=type=cacheonly");
const theBuild = () => tools.callsTo("docker").find(isBuild);

beforeEach(async () => {
  context = await createTestContext();
  installImageSimulation(context.deps);
  tools = context.deps.tools as FakeTools;
  simulated = simulatedImagesOf(context.deps);
  lines = [];
});

afterEach(() => context.close());

describe("building an image", () => {
  it("sends it to each registry by its digest alone, and gives it no name", async () => {
    const { digest } = await build({ stage: "runtime", fresh: true });
    const args = theBuild()?.args ?? [];
    expect(args.find((arg) => arg.startsWith("--output="))).toBe(
      `--output=type=image,"name=docker.io/acme/site,${OWN.address}/acme/web/site",push-by-digest=true,name-canonical=true,push=true,oci-mediatypes=true`,
    );
    expect(args).toEqual(
      expect.arrayContaining([
        "--platform=linux/amd64",
        "--target=runtime",
        "--no-cache",
        "--pull",
        `--label=org.opencontainers.image.revision=${COMMIT}`,
      ]),
    );
    for (const [address, repository] of [
      ["docker.io", "acme/site"],
      [OWN.address, "acme/web/site"],
    ] as const) {
      const registry = simulated.registries.at(address);
      expect(registry.tags(repository)).toEqual({});
      expect(digest).toBe(registry.push(repository, { layers: simulated.layers, content: contentOf() }));
    }
  });

  const contentOf = () => `1 linux/amd64 ${join(context.dataDir, "image-builder", "buildx")}`;

  it("fetches exactly the commit asked for", async () => {
    await build();
    const fetch = tools.callsTo("git").find(({ args }) => args.includes("fetch"));
    expect(fetch?.args.at(-1)).toBe(COMMIT);
    tools.handler = ({ command, args }) =>
      command === "git" && args.includes("rev-parse")
        ? { exitCode: 0, tail: [simulatedCommit("another")] }
        : undefined;
    expect(await codeOf(build())).toBe("ref_missing");
  });

  it("builds a version with neither the caches nor the steps a branch could have left something in", async () => {
    const setApart = async (ref: BuildOrder["ref"]) => {
      tools.calls.length = 0;
      await build({ ref });
      const args = theBuild()?.args ?? [];
      return ["BUILDKIT_CACHE_MOUNT_NS=", "--add-host="].map((start) =>
        args.find((arg) => arg.startsWith(start))?.slice(start.length),
      );
    };
    const others = ["shop", "shop.steps.invalid:127.0.0.1"];
    expect(await setApart({ kind: "branch", name: "main" })).toEqual(others);
    expect(await setApart({ kind: "commit", name: COMMIT })).toEqual(others);
    expect(await setApart({ kind: "tag", name: "v1.2.3" })).toEqual([
      "shop:tag",
      "shop.tag.steps.invalid:127.0.0.1",
    ]);
  });

  it("shows no value in a command, hides them in the log, and leaves nothing behind", async () => {
    let config = "";
    let mode = 0;
    let given: Record<string, string> = {};
    tools.handler = (request) => {
      if (isBuild(request)) {
        const file = join(request.env.DOCKER_CONFIG ?? "", "config.json");
        config = readFileSync(file, "utf8");
        mode = statSync(file).mode & 0o777;
        given = request.env;
        request.onLine?.("#7 the token is secret-value-3");
      }
      return undefined;
    };
    await build({
      arguments: [
        { key: "VERSION", value: "8.3" },
        { key: "DOCKER_HOST", value: "tcp://elsewhere" },
      ],
      secrets: [{ key: "NPM_TOKEN", value: "secret-value-3" }],
    });
    const { auths } = JSON.parse(config) as { auths: Record<string, { auth: string }> };
    expect(Object.keys(auths)).toEqual(["https://index.docker.io/v1/", OWN.address]);
    expect(Buffer.from(auths[OWN.address]?.auth ?? "", "base64").toString()).toBe(`robot:${OWN.password}`);
    expect(mode).toBe(0o600);
    expect(given).toMatchObject({ VERSION: "8.3", NPM_TOKEN: "secret-value-3" });
    expect(given.DOCKER_HOST).not.toBe("tcp://elsewhere");

    const request = theBuild();
    expect(request?.args).toEqual(
      expect.arrayContaining(["--build-arg", "VERSION", "--secret", "id=NPM_TOKEN,env=NPM_TOKEN"]),
    );
    expect(request?.args.join(" ")).not.toMatch(/secret-value-3|hub-password|own-password|elsewhere/);
    expect(request?.redact?.apply("secret-value-3 hub-password-1 own-password-2")).not.toMatch(
      /secret-value|password-/,
    );
    expect(lines.join("\n")).toContain("these names steer the build tools: DOCKER_HOST");
    expect(readdirSync(join(context.dataDir, "tmp"))).toEqual([]);
  });

  it("leaves nothing behind when it fails either, and says which step did", async () => {
    simulated.onBuild = () => ({
      exitCode: 1,
      tail: [
        "#9 [build 4/7] RUN npm run build",
        '#9 ERROR: process "/bin/sh -c npm run build" did not complete successfully: exit code: 2',
        "------",
        " > [build 4/7] RUN npm run build:",
        "------",
        'ERROR: failed to build: failed to solve: process "/bin/sh -c npm run build" did not complete successfully: exit code: 2',
      ],
    });
    const error = await build().then(
      () => null,
      (failed: AppError) => failed,
    );
    expect(error).toMatchObject({ code: "build_failed", params: { step: "RUN npm run build", exitCode: 2 } });
    expect(readdirSync(join(context.dataDir, "tmp"))).toEqual([]);
  });

  /** A step that ended with an error, after `said`. Another one, still running, had its own words. */
  const stepFailed = (...said: string[]) => ({
    exitCode: 1,
    tail: [
      "#8 [test 2/2] RUN npm test",
      "#8 1.2 ok 4 - gives up after ETIMEDOUT",
      "#9 [build 4/7] RUN npm ci",
      ...said.map((line) => `#9 31.4 ${line}`),
      '#9 ERROR: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1',
      "------",
      " > [build 4/7] RUN npm ci:",
      ...said.map((line) => `31.4 ${line}`),
      "------",
      'ERROR: failed to build: failed to solve: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1',
    ],
  });
  const builds = () => tools.callsTo("docker").filter(isBuild).length;

  it.each([
    "npm error code ETIMEDOUT",
    "curl error 28 while downloading https://repo.example.com/p2/acme.json: Timeout was reached",
    "Temporary failure resolving 'deb.example.com'",
    "WARNING: fetching https://dl.example.com/main: temporary error (try again later)",
    "fatal: unable to access 'https://git.example.com/a.git/': Could not resolve host: git.example.com",
  ])("goes on, once, when the network failed a step: %s", async (said) => {
    let answers = [stepFailed(said)];
    simulated.onBuild = () => answers.shift();
    const { digest } = await build();
    expect(digest).toMatch(/^sha256:/);
    expect(builds()).toBe(2);
    expect(lines).toContain("The network failed this build: trying again, once");

    tools.calls.length = 0;
    answers = [stepFailed(said), stepFailed(said), stepFailed(said)];
    expect(await codeOf(build())).toBe("build_failed");
    expect(builds()).toBe(2);
  });

  it("goes on, once, when a registry that answers did not at first", async () => {
    const answers = [
      {
        exitCode: 1,
        tail: [
          "ERROR: failed to solve: node:24: failed to resolve source metadata for docker.io/library/node:24: failed to do request: Head: net/http: TLS handshake timeout",
        ],
      },
    ];
    simulated.onBuild = () => answers.shift();
    await build();
    expect(builds()).toBe(2);
  });

  it("does not try again a step that failed for another reason, whatever another step says", async () => {
    simulated.onBuild = () => stepFailed("npm error code E404");
    expect(await codeOf(build())).toBe("build_failed");
    expect(builds()).toBe(1);
    expect(lines.join("\n")).not.toContain("trying again");
  });

  it("does not take a command for what it printed", async () => {
    const command = "npm ci || (echo 'connection timed out' && exit 1)";
    const ended = `process "/bin/sh -c ${command}" did not complete successfully: exit code: 1`;
    simulated.onBuild = () => ({
      exitCode: 1,
      tail: [
        `#9 [build 4/7] RUN ${command}`,
        "#9 31.4 npm error code E404",
        `#9 ERROR: ${ended}`,
        "------",
        ` > [build 4/7] RUN ${command}:`,
        "31.4 npm error code E404",
        "------",
        "Dockerfile:12",
        "--------------------",
        `  12 | >>> RUN ${command}`,
        "--------------------",
        `ERROR: failed to build: failed to solve: ${ended}`,
      ],
    });
    expect(await codeOf(build())).toBe("build_failed");
    expect(builds()).toBe(1);
  });

  it("does not start over what it would have no time to end", async () => {
    let tookMs = context.deps.config.buildTimeoutMs * 0.6;
    simulated.onBuild = () => {
      context.advance(tookMs);
      return stepFailed("npm error code ETIMEDOUT");
    };
    expect(await codeOf(build())).toBe("build_failed");
    expect(builds()).toBe(1);
    tookMs = context.deps.config.buildTimeoutMs * 0.4;
    expect(await codeOf(build())).toBe("build_failed");
    expect(builds()).toBe(3);
  });

  it("stops one that takes too long", async () => {
    simulated.onBuild = () => {
      throw new ToolTimeoutError("docker", 1);
    };
    expect(await codeOf(build())).toBe("build_timeout");
  });
});

describe("what a build may use", () => {
  it("stays inside the repository", async () => {
    expect(await codeOf(build({ dockerfile: "docker/Dockerfile" }))).toBe("dockerfile_missing");
    expect(await codeOf(build({ context: "/web" }))).toBe("context_missing");
    tools.checkoutLinks = { web: "/etc" };
    expect(await codeOf(build({ context: "/web" }))).toBe("context_missing");
    expect(theBuild()).toBeUndefined();
  });

  it("refuses the images of this server, and a frontend other than Docker's", async () => {
    tools.checkoutFiles = { Dockerfile: "FROM opsifier/another/web:1\n" };
    expect(await codeOf(build())).toBe("image_not_allowed");
    tools.checkoutFiles = { Dockerfile: "# syntax=example.com/frontend\nFROM scratch\n" };
    expect(await codeOf(build())).toBe("image_not_allowed");
    expect(theBuild()).toBeUndefined();
  });

  it("asks a registry before using a private base image by its digest, with the build's own account", async () => {
    const hub = simulated.registries.at("docker.io");
    hub.accounts = new Map([["acme", HUB.password]]);
    const digest = hub.push("acme/base", { layers: [10] });
    tools.checkoutFiles = { Dockerfile: `FROM acme/base:1@${digest}\n` };
    await build();
    expect(hub.calls).toContain(`HEAD acme/base/manifests/${digest}`);
    // The server may hold it from an earlier build: without the account, it stays out of reach.
    expect(await codeOf(build({ accounts: [OWN] }))).toBe("base_image_refused");
    expect(await codeOf(build({ accounts: [{ ...HUB, password: "wrong" }, OWN] }))).toBe(
      "base_image_refused",
    );
    const other = `sha256:${"0".repeat(64)}`;
    tools.checkoutFiles = { Dockerfile: `FROM acme/base@${other}\n` };
    expect(await codeOf(build())).toBe("base_image_missing");
  });

  it("asks the mirror first, and Docker Hub for what it doesn't have", async () => {
    const mirror = simulated.registries.at("mirror.example.com");
    const hub = simulated.registries.at("docker.io");
    const kept = mirror.push("acme/base", { layers: [10] });
    mirror.open.add("acme/base");
    const builder = { ...orderOf().builder, mirror: "mirror.example.com" };
    tools.checkoutFiles = { Dockerfile: `FROM acme/base@${kept}\n` };
    await build({ builder });
    expect(hub.calls.some((call) => call.includes("acme/base"))).toBe(false);
    const elsewhere = hub.push("acme/other", { layers: [20] });
    hub.open.add("acme/other");
    tools.checkoutFiles = { Dockerfile: `FROM acme/other@${elsewhere}\n` };
    await build({ builder });
    expect(hub.calls).toContain(`HEAD acme/other/manifests/${elsewhere}`);
  });
});

describe("explaining a failure", () => {
  it.each([
    ["ERROR: failed to solve: write /x: no space left on device", "build_disk_full"],
    [
      'ERROR: process "/bin/sh -c npm ci" did not complete successfully: exit code: 137',
      "build_out_of_memory",
    ],
    [
      "ERROR: failed to push docker.io/acme/site: unexpected status from POST request to https://registry-1.docker.io/v2/acme/site/blobs/uploads/: 401 Unauthorized",
      "image_not_sent",
    ],
    [
      "ERROR: failed to solve: acme/base:1: failed to resolve source metadata for docker.io/acme/base:1: pull access denied, repository does not exist or may require authorization",
      "base_image_refused",
    ],
    [
      "ERROR: failed to solve: php:99: failed to resolve source metadata for docker.io/library/php:99: docker.io/library/php:99: not found",
      "base_image_missing",
    ],
    [
      "ERROR: failed to solve: acme/base:1: no match for platform in manifest: not found",
      "base_image_platform",
    ],
    [
      "ERROR: failed to solve: dockerfile parse error on line 3: unknown instruction: RUM",
      "dockerfile_invalid",
    ],
    ['ERROR: failed to solve: target stage "prod" could not be found', "dockerfile_invalid"],
    [
      "ERROR: failed to solve: node:22: failed to resolve source metadata for docker.io/library/node:22: 429 Too Many Requests: toomanyrequests: You have reached your pull rate limit",
      "registry_limited",
    ],
    // BuildKit itself was ended, or told to stop.
    [
      "ERROR: failed to receive status: rpc error: code = Unavailable desc = error reading from server: EOF",
      "builder_stopped",
    ],
    ["ERROR: failed to build: failed to solve: Canceled: context canceled", "builder_stopped"],
    [
      'ERROR: failed to build: failed to solve: ResourceExhausted: process "/bin/sh -c node build.js" did not complete successfully: cannot allocate memory',
      "build_out_of_memory",
    ],
    ["ERROR: something nobody has seen yet", "build_failed"],
    ["", "build_failed"],
    // What it quotes is the Dockerfile's.
    ['ERROR: failed to solve: target stage "429 Too Many Requests" could not be found', "dockerfile_invalid"],
  ])("%s", (line, code) => {
    expect(explainFailure([line]).code).toBe(code);
  });

  /** A step of BuildKit's own that failed, and the line that ends the build. */
  const ownStep = (step: string, answer: string, last = answer) => [
    `#2 ${step}`,
    `#2 ERROR: ${answer}`,
    "------",
    ` > ${step}:`,
    "------",
    "Dockerfile:1",
    "--------------------",
    "   1 | >>> FROM something",
    "--------------------",
    `ERROR: failed to build: failed to solve: ${last}`,
  ];
  const HUB =
    "failed to copy: httpReadSeeker: failed open: unexpected status code https://registry-1.docker.io/v2/library/node/manifests/sha256:1c1e: 429 Too Many Requests - Server message: toomanyrequests: You have reached your unauthenticated pull rate limit. https://www.docker.com/increase-rate-limit";
  const HEAD =
    "unexpected status from HEAD request to https://limited.example.net/v2/tools/base/manifests/1: 429 Too Many Requests";

  it.each([
    [
      "a base image of Docker Hub",
      "docker.io",
      ownStep(
        "[internal] load metadata for docker.io/library/node:22-alpine",
        HUB,
        `node:22-alpine: failed to resolve source metadata for docker.io/library/node:22-alpine: ${HUB}`,
      ),
    ],
    [
      "one of somebody else's registry",
      "limited.example.net",
      ownStep(
        "[internal] load metadata for limited.example.net/tools/base:1",
        HEAD,
        `limited.example.net/tools/base:1: failed to resolve source metadata for limited.example.net/tools/base:1: ${HEAD}`,
      ),
    ],
    [
      "its layers",
      "limited.example.net:5000",
      ownStep(
        "[runtime 1/4] FROM limited.example.net:5000/tools/base:1@sha256:1c1e",
        "failed to copy: httpReadSeeker: failed open: unexpected status code https://cdn.example.org/blobs/1c1e: 429 Too Many Requests",
      ),
    ],
    [
      "the program that reads the Dockerfile",
      "docker.io",
      ownStep(
        "resolve image config for docker-image://docker.io/docker/dockerfile:1.27@sha256:4edf",
        "failed to authorize: failed to fetch anonymous token: unexpected status from GET request to https://auth.docker.io/token?scope=repository: 429 Too Many Requests",
      ),
    ],
    [
      "the image itself, being sent",
      "registry.example.com",
      ownStep(
        "exporting to image",
        "failed to push registry.example.com/acme/site:1.2.3: unexpected status from POST request to https://registry.example.com/v2/acme/site/blobs/uploads/: 429 Too Many Requests",
      ),
    ],
  ])("names the registry that takes no more requests: %s", (_what, registry, tail) => {
    expect(explainFailure(tail)).toMatchObject({ code: "registry_limited", params: { registry } });
  });

  it.each([
    [
      "FROM busybox:toomanyrequests",
      "base_image_missing",
      ownStep(
        "[internal] load metadata for docker.io/library/busybox:toomanyrequests",
        "docker.io/library/busybox:toomanyrequests: not found",
      ),
    ],
    [
      "FROM toomanyrequests",
      "base_image_refused",
      ownStep(
        "[internal] load metadata for docker.io/library/toomanyrequests:latest",
        "pull access denied, repository does not exist or may require authorization: server message: insufficient_scope: authorization failed",
      ),
    ],
    [
      "FROM toomanyrequests",
      "base_image_missing",
      ownStep(
        "[internal] load metadata for docker.io/library/toomanyrequests:latest",
        "docker.io/library/toomanyrequests:latest: not found",
        "toomanyrequests: failed to resolve source metadata for docker.io/library/toomanyrequests:latest: docker.io/library/toomanyrequests:latest: not found",
      ),
    ],
    [
      "FROM 429-too-many-requests.example.test/quelque/chose:1",
      "build_failed",
      ownStep(
        "[internal] load metadata for 429-too-many-requests.example.test/quelque/chose:1",
        'failed to do request: Head "https://429-too-many-requests.example.test/v2/quelque/chose/manifests/1": dial tcp: lookup 429-too-many-requests.example.test on 8.8.8.8:53: no such host',
      ),
    ],
    [
      "FROM toomanyrequests AS build",
      "dockerfile_invalid",
      [
        "ERROR: failed to build: failed to solve: dockerfile parse error on line 2: unknown instruction: toomanyrequests: (did you mean RUN?)",
      ],
    ],
    ["COPY . toomanyrequests", "build_failed", ["ERROR: failed to build: toomanyrequests: no such thing"]],
  ])("does not take a name of the Dockerfile for a registry's answer: %s", (from, code, tail) => {
    expect(explainFailure(tail, [from.split(" ")[1] ?? ""]).code).toBe(code);
  });

  /** What BuildKit prints last of a step that failed, whatever the step itself printed. */
  const failedStep = (printed: readonly string[], ended: string) => [
    ...printed.map((line) => `#12 1.204 ${line}`),
    `#12 ERROR: process "/bin/sh -c npm test" did not complete successfully: ${ended}`,
    "------",
    " > [build 5/6] RUN npm test:",
    ...printed.map((line) => `1.204 ${line}`),
    "------",
    "Dockerfile:9",
    "--------------------",
    "   9 | >>> RUN npm test",
    "--------------------",
    `ERROR: failed to build: failed to solve: process "/bin/sh -c npm test" did not complete successfully: ${ended}`,
  ];

  it.each([
    "answers 429 Too Many Requests after 60 calls",
    "toomanyrequests: You have reached your pull rate limit",
    "tells no space left on device apart",
    "FATAL ERROR: JavaScript heap out of memory",
    "manifest unknown",
    "unauthorized: authentication required",
    "ERROR: failed to push some refs",
  ])("does not take what a step prints for a word of the builder's: %s", (printed) => {
    expect(explainFailure(failedStep([printed], "exit code: 1"))).toMatchObject({
      code: "build_failed",
      params: { step: "RUN npm test", exitCode: 1 },
    });
  });

  it("does not take the builder's own start for a step", () => {
    const reason =
      "Error response from daemon: failed to mount local volume: mount /mnt/builds/buildkit: no such file or directory";
    const failed = explainFailure([
      "#1 [internal] booting buildkit",
      "#1 starting container buildx_buildkit_builder0",
      `#1 ERROR: ${reason}`,
      "------",
      " > [internal] booting buildkit:",
      "------",
      `ERROR: ${reason}`,
    ]);
    expect(failed).toMatchObject({ code: "builder_failed", params: { reason } });
    expect(failed.params).not.toHaveProperty("step");
  });

  it("goes by how a step ended", () => {
    for (const ended of ["exit code: 137", "cannot allocate memory", "signal: killed"]) {
      expect(explainFailure(failedStep([], ended)).code).toBe("build_out_of_memory");
    }
    expect(explainFailure(failedStep(["exec /bin/sh: exec format error"], "exit code: 255")).code).toBe(
      "build_wrong_processor",
    );
    // Words of the command, which BuildKit repeats before how it ended.
    expect(
      explainFailure([
        'ERROR: failed to solve: process "/bin/sh -c echo did not complete successfully: exit code: 137; false" did not complete successfully: exit code: 1',
      ]),
    ).toMatchObject({ code: "build_failed", params: { exitCode: 1 } });
  });
});
