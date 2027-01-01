import type { LastEnd, ServiceDetail } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContainerEnd, DockerDriver, TaskInfo } from "../../core/docker";
import { call, createTestContext, setupAdmin, TEST_ORIGIN, type TestContext } from "../../testing/harness";
import { describeEnding, endingOf, endingTiming } from "./endings";

const task = (changes: Partial<TaskInfo> = {}): TaskInfo => ({
  id: "t",
  serviceId: "s",
  serviceName: "shop_web",
  slot: 1,
  nodeId: "n",
  containerId: "c",
  image: "web:1",
  desiredState: "shutdown",
  state: "failed",
  message: "started",
  error: "task: non-zero exit (1)",
  createdAt: "2030-01-01T00:00:00.000Z",
  updatedAt: "2030-01-01T00:05:00.000Z",
  ...changes,
});

const container = (changes: Partial<ContainerEnd> = {}): ContainerEnd => ({
  endedAt: "2030-01-01T00:04:00.000Z",
  exitCode: 1,
  unhealthy: false,
  outOfMemory: false,
  memoryLimitBytes: null,
  ...changes,
});

const ending = (one: Partial<TaskInfo>, end: Partial<ContainerEnd> | null = {}) => {
  const containerEnd = async () => (end === null ? null : container(end));
  return endingOf({ docker: { containerEnd } as unknown as DockerDriver }, task(one));
};

const LAYERS =
  "starting container failed: failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: ";
const NOT_FOUND = `${LAYERS}exec: "serve": executable file not found in $PATH: unknown`;
const DENIED = `${LAYERS}exec: "/app/run.sh": permission denied: unknown`;
const MB = 1024 * 1024;

describe("why a program ended", () => {
  it.each<[string, Partial<TaskInfo>, Partial<ContainerEnd> | null, Partial<LastEnd>, string | null]>([
    [
      "ran out of the memory it may use",
      { error: "task: non-zero exit (137)" },
      { exitCode: 137, outOfMemory: true, memoryLimitBytes: 64 * MB },
      { reason: "memory_limit", exitCode: 137, memoryLimitBytes: 64 * MB, shortOfMemory: false },
      "It was stopped for lack of memory: it may use 64 MB.",
    ],
    [
      "ended by an error of its own, days after Linux stopped one of its workers",
      {},
      { exitCode: 1, outOfMemory: true, memoryLimitBytes: 64 * MB },
      { reason: "error", exitCode: 1, memoryLimitBytes: null, shortOfMemory: true },
      "Linux had stopped one of its programs for lack of memory since it started.",
    ],
    [
      "came to its end once Linux had stopped what it ran",
      { state: "complete", message: "finished", error: null },
      { exitCode: 0, outOfMemory: true },
      { reason: "finished", shortOfMemory: true },
      "Its program came to its end, without an error. Linux had stopped one of its programs for lack of memory since it started.",
    ],
    [
      "had no limit, on a server that ran out",
      { error: "task: non-zero exit (137)" },
      { exitCode: 137, outOfMemory: true },
      { reason: "server_memory", memoryLimitBytes: null },
      "The server ran out of memory, and Linux stopped it to make room.",
    ],
    [
      "was killed, by nobody Docker names",
      { error: "task: non-zero exit (137)" },
      { exitCode: 137, memoryLimitBytes: 64 * MB },
      { reason: "error", exitCode: 137, memoryLimitBytes: null, shortOfMemory: false },
      null,
    ],
    [
      "failed its health check",
      { error: "task: non-zero exit (137): dockerexec: unhealthy container" },
      { exitCode: 137 },
      { reason: "unhealthy", exitCode: 137 },
      "Its health check failed too many times in a row, so Docker stopped it.",
    ],
    [
      "failed its health check, and stopped properly when Docker asked it to",
      { state: "complete", message: "finished", error: null },
      { exitCode: 0, unhealthy: true },
      { reason: "unhealthy", exitCode: 0 },
      "Its health check failed too many times in a row, so Docker stopped it.",
    ],
    [
      "failed its health check, and had lost a worker for lack of memory",
      { error: "task: non-zero exit (137): dockerexec: unhealthy container" },
      { exitCode: 137, outOfMemory: true, memoryLimitBytes: 64 * MB },
      { reason: "unhealthy", shortOfMemory: true },
      "Its health check failed too many times in a row, so Docker stopped it. Linux had stopped one of its programs for lack of memory since it started.",
    ],
    [
      "has a start command that isn't in its image",
      { error: NOT_FOUND },
      { exitCode: 127, endedAt: null },
      { reason: "no_command", command: "serve", exitCode: null, at: "2030-01-01T00:05:00.000Z", said: null },
      "serve isn't in its image.",
    ],
    [
      "calls a command its shell doesn't find",
      { error: "task: non-zero exit (127)" },
      { exitCode: 127 },
      { reason: "no_command", command: null, exitCode: 127 },
      "A command it runs, or a library that one needs, isn't in its image.",
    ],
    [
      "may not run its start command",
      { error: DENIED },
      { exitCode: 126, endedAt: null },
      { reason: "not_executable", command: "/app/run.sh" },
      "/app/run.sh can't be run.",
    ],
    [
      "asks for more than its processor does",
      { error: "task: non-zero exit (132)" },
      { exitCode: 132 },
      { reason: "processor", exitCode: 132 },
      "It stopped on an instruction the processor refused.",
    ],
    [
      "came to its end",
      { state: "complete", message: "finished", error: null },
      { exitCode: 0 },
      { reason: "finished", exitCode: 0, said: null },
      "Its program came to its end, without an error.",
    ],
    [
      "could not be started",
      {
        state: "rejected",
        containerId: null,
        error: 'invalid mount config for type "bind": bind source path does not exist: /data/site',
      },
      null,
      {
        reason: "refused",
        exitCode: null,
        said: 'invalid mount config for type "bind": bind source path does not exist: /data/site',
      },
      null,
    ],
    [
      "failed for a reason of its own",
      {},
      { exitCode: 1 },
      { reason: "error", exitCode: 1, said: null, at: "2030-01-01T00:04:00.000Z" },
      null,
    ],
    [
      "failed, in a container that Docker removed since",
      {},
      null,
      { reason: "error", exitCode: 1, at: "2030-01-01T00:05:00.000Z" },
      null,
    ],
  ])("is told of one that %s", async (_, one, end, expected, why) => {
    const found = await ending(one, end);
    expect(found).toMatchObject(expected);
    expect(describeEnding(found)?.why ?? null).toBe(why);
  });

  // Docker gives a container it could not start the codes of a shell, whatever was in its way.
  it.each([
    [127, 'error mounting "/data/x" to rootfs at "/etc/x": not a directory: unknown'],
    [126, 'chdir to cwd ("/srv/app") set in config.json failed: permission denied: unknown'],
  ])(
    "keeps Docker's words, less the names of its layers, for one it gives the code %i",
    async (code, words) => {
      const found = await ending({ error: `${LAYERS}${words}` }, { exitCode: code, endedAt: null });
      expect(found).toMatchObject({ reason: "refused", said: words, exitCode: null });
      expect(describeEnding(found)).toBeNull();
    },
  );
});

describe("a container that Docker says nothing of", () => {
  const { answerMs } = endingTiming;
  afterEach(() => {
    endingTiming.answerMs = answerMs;
  });

  it("is waited for a moment, and asked about once until it does", async () => {
    endingTiming.answerMs = 10;
    let answer: (end: ContainerEnd) => void = () => undefined;
    const containerEnd = vi.fn(() => new Promise<ContainerEnd>((resolve) => (answer = resolve)));
    const deps = { docker: { containerEnd } as unknown as DockerDriver };
    const killed = task({ error: "task: non-zero exit (137)" });

    const first = await Promise.all([endingOf(deps, killed), endingOf(deps, killed)]);
    expect(first.map(({ reason, exitCode }) => [reason, exitCode])).toEqual([
      ["error", 137],
      ["error", 137],
    ]);
    await endingOf(deps, killed);
    expect(containerEnd).toHaveBeenCalledTimes(1);

    const another = endingOf(deps, { ...killed, containerId: "other" });
    expect(containerEnd).toHaveBeenLastCalledWith("other");
    answer(container({ outOfMemory: true }));
    expect((await another).reason).toBe("server_memory");
    containerEnd.mockResolvedValue(container({ outOfMemory: true }));
    expect((await endingOf(deps, { ...killed, containerId: "other" })).reason).toBe("server_memory");
    expect(containerEnd).toHaveBeenCalledTimes(3);
  });

  it("holds up nobody after whoever asked first", async () => {
    const docker = { containerEnd: () => new Promise<ContainerEnd>(() => undefined) };
    const deps = { docker: docker as unknown as DockerDriver };
    endingTiming.answerMs = 30;
    await endingOf(deps, task());
    // The question is still there, and what it could be waited for is over.
    endingTiming.answerMs = 60_000;
    expect(await endingOf(deps, task())).toMatchObject({ reason: "error", exitCode: 1 });
  });
});

describe("a service whose program ends", () => {
  let context: TestContext;
  let cookie: string;
  const SERVICE = "/projects/shop/services/web";
  const MINUTE_MS = 60_000;

  const api = <T = unknown>(path: string, method = "GET", body?: unknown) =>
    call<T>(context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });
  const lastEnd = async () => (await api<ServiceDetail>(SERVICE)).body.lastEnd;

  type Work = "deploy" | "start" | "stop" | "restart";
  const ask = async (what: Work) => (await api<{ id: string }>(`${SERVICE}/${what}`, "POST")).body.id;
  const run = async (what: Work) => ended(await ask(what));
  const deploy = () => run("deploy");
  async function ended(id: string) {
    for (;;) {
      const action = (await api<{ status: string; error: string | null; log: string }>(`/actions/${id}`))
        .body;
      if (action.status !== "queued" && action.status !== "running") {
        return action;
      }
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
  }

  /** What Docker says its tasks are from now on, the oldest first, each with how long ago it came to that. */
  function tasksAre(...tasks: Array<Partial<TaskInfo> & { minutesAgo?: number }>) {
    vi.spyOn(context.docker, "listTasks").mockImplementation(async () =>
      tasks.map(({ minutesAgo = 0, ...changes }, index) => {
        const at = new Date(context.deps.now() - minutesAgo * MINUTE_MS).toISOString();
        return task({ id: `t${index}`, containerId: `c${index}`, createdAt: at, updatedAt: at, ...changes });
      }),
    );
  }
  const RUNS = { state: "running", desiredState: "running", error: null } as const;
  /** Each container that ended did so for this. */
  const endsAre = (end: Partial<ContainerEnd>, minutesAgo = 0) =>
    vi
      .spyOn(context.docker, "containerEnd")
      .mockImplementation(async () =>
        container({ endedAt: new Date(context.deps.now() - minutesAgo * MINUTE_MS).toISOString(), ...end }),
      );
  const STARVED = { exitCode: 137, outOfMemory: true, memoryLimitBytes: 64 * 1024 * 1024 };

  beforeEach(async () => {
    context = await createTestContext();
    cookie = await setupAdmin(context.app);
    await api("/projects", "POST", { name: "shop" });
    await api("/projects/shop/services", "POST", { name: "web" });
    await api(`${SERVICE}/source`, "PUT", { image: "web:1" });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await context.close();
  });

  /** Deployed long enough ago for what comes next to have come since. */
  async function deployedLongAgo(replicas = 1) {
    expect((await deploy()).status).toBe("succeeded");
    const service = await context.docker.inspectService("shop_web");
    if (service === null) {
      throw new Error("The service is not there");
    }
    const updatedAt = new Date(context.deps.now() - 48 * 60 * MINUTE_MS).toISOString();
    const spec = { ...service.spec, Mode: { Replicated: { Replicas: replicas } } };
    vi.spyOn(context.docker, "listServices").mockResolvedValue([{ ...service, updatedAt, spec }]);
  }

  it("has its deployment say what it lacked, and the version before put back", async () => {
    await api(`${SERVICE}/resources`, "PUT", { memoryLimit: 64 });
    expect((await deploy()).status).toBe("succeeded");
    expect(await lastEnd()).toBeNull();

    await api(`${SERVICE}/source`, "PUT", { image: "hungry:2" });
    context.docker.taskFailure = ({ TaskTemplate }) =>
      TaskTemplate.ContainerSpec.Image.startsWith("hungry@") ? "task: non-zero exit (137)" : null;
    context.docker.starves = () => true;
    const { status, error, log } = await deploy();

    expect(status).toBe("failed");
    expect(error).toContain("non-zero exit (137). It was stopped for lack of memory: it may use 64 MB. ");
    expect(log).toContain("64 MB. Give it more under Configuration, Resources, or find out what takes it.");
  });

  it.each(["restart", "start"] as const)("has a %s that fails say as much", async (what) => {
    await api(`${SERVICE}/resources`, "PUT", { memoryLimit: 64 });
    expect((await deploy()).status).toBe("succeeded");
    if (what === "start") {
      expect((await run("stop")).status).toBe("succeeded");
    }
    vi.spyOn(context.docker, "containerLogs").mockImplementation(async function* () {
      yield { stream: "stderr" as const, line: "loading everything" };
    });
    context.docker.taskFailure = () => "task: non-zero exit (137)";
    context.docker.starves = () => true;

    const { status, error, log } = await run(what);
    expect(status).toBe("failed");
    expect(error).toContain("non-zero exit (137). It was stopped for lack of memory: it may use 64 MB.");
    expect(log).toContain("64 MB. Give it more under Configuration, Resources, or find out what takes it.");
    expect(log).toContain("What it printed last, besides requests:");
    expect(log).toContain("web | loading everything");
  });

  it("only tells what the containers of a restart printed, and nothing once it is cancelled", async () => {
    expect((await deploy()).status).toBe("succeeded");
    const list = context.docker.listTasks.bind(context.docker);
    const before = await list({ service: "shop_web" });
    vi.spyOn(context.docker, "listTasks").mockImplementation(async (filter) => [
      ...(await list(filter)).filter(({ id }) => before.every((one) => one.id !== id)),
      ...before.map((one) => ({ ...one, state: "shutdown", desiredState: "shutdown" }) as const),
    ]);
    const read = vi.spyOn(context.docker, "containerLogs").mockImplementation(async function* (id) {
      yield { stream: "stderr" as const, line: `from ${id}` };
    });
    // One container of it, so that there would be room for what the one before printed.
    context.deps.rollout.maxTaskFailures = 1;
    context.docker.taskFailure = () => "task: non-zero exit (1)";
    expect((await run("restart")).log).toContain("What it printed last");
    expect(read).toHaveBeenCalled();
    expect(read.mock.calls.map(([id]) => id)).not.toContain(before[0]?.containerId);

    context.docker.taskFailure = null;
    context.deps.rollout.stableMs = 60_000;
    const id = await ask("restart");
    await vi.waitFor(async () => {
      const tasks = await context.docker.listTasks({ service: "shop_web" });
      expect(tasks.some(({ state }) => state === "running")).toBe(true);
    });
    await api(`/actions/${id}/cancel`, "POST");
    const { status, log } = await ended(id);
    expect(status).toBe("cancelled");
    expect(log).not.toContain("printed last");
  });

  it("doesn't give a deployment the reason of a version before it", async () => {
    expect((await deploy()).status).toBe("succeeded");
    // Nothing new ever comes of the next one.
    context.deps.rollout.timeoutMs = 30;
    tasksAre({ minutesAgo: 5, error: "task: non-zero exit (137)" }, RUNS);
    endsAre(STARVED, 5);
    const { status, error } = await deploy();
    expect(status).toBe("failed");
    expect(error).toContain("did not settle");
    expect(error).not.toContain("memory");
  });

  it("says nothing more of a deployment when Docker's words say it all", async () => {
    context.docker.taskFailure = () => "task: non-zero exit (1)";
    const { error } = await deploy();
    expect(error).toBe("The new tasks did not stay up: task: non-zero exit (1).");
  });

  it("says why it is down for as long as it is", async () => {
    await deployedLongAgo();
    tasksAre({ minutesAgo: 90 });
    endsAre({ exitCode: 1 }, 90);
    expect(await lastEnd()).toMatchObject({ reason: "error", exitCode: 1, again: false });
  });

  it("speaks of the last one", async () => {
    await deployedLongAgo();
    tasksAre({ minutesAgo: 5, error: "task: non-zero exit (127)" }, { minutesAgo: 9 });
    vi.spyOn(context.docker, "containerEnd").mockResolvedValue(null);
    expect(await lastEnd()).toMatchObject({ reason: "no_command", exitCode: 127 });
  });

  it("speaks of the places it has, and not of what ended in one it gave up", async () => {
    await deployedLongAgo();
    const givenUp = { slot: 2, minutesAgo: 20 * 60, error: "task: non-zero exit (127)" };
    tasksAre(givenUp, { minutesAgo: 4 }, { minutesAgo: 3 }, { minutesAgo: 1 }, RUNS);
    vi.spyOn(context.docker, "containerEnd").mockResolvedValue(null);
    expect(await lastEnd()).toMatchObject({ reason: "error", exitCode: 1, again: true });
  });

  it("has nothing to say of one it gave up either, while what is left fetches its image", async () => {
    await deployedLongAgo();
    const fetched = { state: "preparing", desiredState: "running", containerId: null, error: null } as const;
    tasksAre({ slot: 2, minutesAgo: 20 * 60 }, { ...fetched, minutesAgo: 1 });
    endsAre({ exitCode: 1 }, 20 * 60);
    expect(await lastEnd()).toBeNull();
  });

  it("speaks of a place that is left empty, though nothing is wanted there any more", async () => {
    await deployedLongAgo(2);
    tasksAre(
      { slot: 2, minutesAgo: 20 * 60 },
      { ...RUNS, slot: 2, minutesAgo: 20 * 60 },
      { slot: 1, minutesAgo: 5, state: "complete", message: "finished", error: null },
    );
    endsAre({ exitCode: 0 }, 5);
    expect(await lastEnd()).toMatchObject({ reason: "finished" });
  });

  it("goes on for a day about the memory it lacked, once it runs again", async () => {
    await deployedLongAgo();
    tasksAre({ minutesAgo: 23 * 60, error: "task: non-zero exit (137)" }, RUNS);
    endsAre(STARVED, 23 * 60);
    expect(await lastEnd()).toMatchObject({ reason: "memory_limit", again: false });

    endsAre(STARVED, 25 * 60);
    expect(await lastEnd()).toBeNull();
  });

  it("forgets an error once it runs again, unless it keeps ending", async () => {
    await deployedLongAgo();
    endsAre({ exitCode: 1 }, 1);
    tasksAre({ minutesAgo: 3 }, { minutesAgo: 1 }, RUNS);
    expect(await lastEnd()).toBeNull();

    tasksAre({ minutesAgo: 4 }, { minutesAgo: 3 }, { minutesAgo: 1 }, RUNS);
    expect(await lastEnd()).toMatchObject({ reason: "error", again: true });
  });

  it("goes on as long about a worker it lost for lack of memory", async () => {
    await deployedLongAgo();
    tasksAre({ minutesAgo: 23 * 60 }, RUNS);
    endsAre({ ...STARVED, exitCode: 1 }, 23 * 60);
    expect(await lastEnd()).toMatchObject({ reason: "error", shortOfMemory: true, memoryLimitBytes: null });
  });

  it("isn't said to keep ending because Docker restarted, and dated its old ends of that moment", async () => {
    await deployedLongAgo();
    const made = (hoursAgo: number) => new Date(context.deps.now() - hoursAgo * 60 * MINUTE_MS).toISOString();
    const ENDED = { state: "complete", message: "finished", error: null } as const;
    tasksAre(
      { ...ENDED, createdAt: made(40), minutesAgo: 1 },
      { ...ENDED, createdAt: made(30), minutesAgo: 1 },
      { ...ENDED, createdAt: made(20), minutesAgo: 1 },
      { ...RUNS, minutesAgo: 1 },
    );
    endsAre({ exitCode: 0 }, 1);
    expect(await lastEnd()).toBeNull();
  });

  it("says what keeps it from starting now, and not how it ended days ago", async () => {
    await deployedLongAgo();
    const held = {
      state: "pending",
      desiredState: "running",
      containerId: null,
      message: "pending task scheduling",
      error: "no suitable node (insufficient resources on 1 node)",
      minutesAgo: 5,
    } as const;
    tasksAre({ minutesAgo: 20 * 60 }, held);
    endsAre({ exitCode: 1 }, 20 * 60);
    expect(await lastEnd()).toMatchObject({ reason: "refused", exitCode: null, said: held.error });

    // One that was replaced since, before it ever started, has no more to say.
    tasksAre({ minutesAgo: 20 * 60 }, { ...held, desiredState: "shutdown" });
    expect(await lastEnd()).toMatchObject({ reason: "error", exitCode: 1 });
  });

  it("says why one of three isn't there, whatever another did since", async () => {
    await deployedLongAgo(3);
    const held = {
      state: "pending",
      desiredState: "running",
      containerId: null,
      message: "pending task scheduling",
      error: "no suitable node (insufficient resources on 1 node)",
    } as const;
    // The second ended ten minutes ago, and has run since.
    const others = [
      { slot: 2, minutesAgo: 10 },
      { ...RUNS, slot: 2, minutesAgo: 9 },
      { ...RUNS, slot: 3, minutesAgo: 600 },
    ];
    tasksAre({ ...held, slot: 1, minutesAgo: 60 }, ...others);
    endsAre({ exitCode: 1 }, 10);
    expect(await lastEnd()).toMatchObject({ reason: "refused", said: held.error });

    // It ended half an hour ago, and what is to take its place is still being fetched.
    const fetched = { ...held, state: "preparing", error: null, message: "preparing" } as const;
    tasksAre(
      { slot: 1, minutesAgo: 30, error: "task: non-zero exit (132)" },
      { ...fetched, slot: 1, minutesAgo: 30 },
      ...others,
    );
    expect(await lastEnd()).toMatchObject({ reason: "processor" });
  });

  it("doesn't show the secrets that its logs hide", async () => {
    const secret = "Zq8-vault-value-41";
    await api(`${SERVICE}/environment`, "PUT", { env: `API_TOKEN=${secret}\n` });
    await deployedLongAgo();
    // A line written between quotes is the name of one program, for Docker.
    tasksAre({ minutesAgo: 5, error: `${LAYERS}exec: "serve --token ${secret}": executable file not found` });
    endsAre({ exitCode: 127, endedAt: null });
    expect(await lastEnd()).toMatchObject({ reason: "no_command", command: "serve --token [redacted]" });

    tasksAre({ minutesAgo: 5, state: "rejected", containerId: null, error: `no such mount: ${secret}` });
    expect(await lastEnd()).toMatchObject({ reason: "refused", said: "no such mount: [redacted]" });
  });

  it("doesn't show the first half of one either, nor one that Docker writes in its own way", async () => {
    const secret = 'Zq8-"vault"-value-41';
    await api(`${SERVICE}/environment`, "PUT", { env: `API_TOKEN='${secret}'\n` });
    await deployedLongAgo();
    const written = secret.replaceAll('"', '\\"');
    const padding = "x".repeat(284);
    tasksAre({ minutesAgo: 5, state: "rejected", containerId: null, error: `${padding} ${written} is gone` });
    expect((await lastEnd())?.said).toBe(`${padding} [redacted] is g`);

    tasksAre({
      minutesAgo: 5,
      error: `${LAYERS}exec: "serve \\"now\\" ${written}": executable file not found`,
    });
    endsAre({ exitCode: 127, endedAt: null });
    expect(await lastEnd()).toMatchObject({ reason: "no_command", command: 'serve "now" [redacted]' });
  });

  it.each([
    ["two backslashes", String.raw`Kq7\\Zp4x`],
    ["a quote after a backslash", String.raw`Kq7Tz\"Zp4xW`],
  ])("doesn't show one with %s, where Docker writes it as it is", async (_, secret) => {
    await api(`${SERVICE}/environment`, "PUT", { env: `API_TOKEN=${secret}\n` });
    await deployedLongAgo();
    tasksAre({
      minutesAgo: 5,
      state: "rejected",
      containerId: null,
      error: `no such mount: /data/${secret}`,
    });
    expect((await lastEnd())?.said).toBe("no such mount: /data/[redacted]");
  });

  it("says nothing of what a version before the last change ended for", async () => {
    expect((await deploy()).status).toBe("succeeded");
    tasksAre({ minutesAgo: 60, error: "task: non-zero exit (137)" }, RUNS);
    endsAre(STARVED, 60);
    expect(await lastEnd()).toBeNull();
  });

  it("goes by when the container ended, whatever date Docker gives its task since", async () => {
    expect((await deploy()).status).toBe("succeeded");
    // Dated again when Docker restarted, after the last change.
    tasksAre({ minutesAgo: -1, error: "task: non-zero exit (137)" }, RUNS);
    endsAre(STARVED, 60);
    expect(await lastEnd()).toBeNull();
  });

  it("says nothing of a service that somebody stopped", async () => {
    await deployedLongAgo();
    const [service] = await context.docker.listServices();
    if (service === undefined) {
      throw new Error("The service is not there");
    }
    const spec = { ...service.spec, Mode: { Replicated: { Replicas: 0 } } };
    vi.spyOn(context.docker, "listServices").mockResolvedValue([{ ...service, spec }]);
    tasksAre({ minutesAgo: 60, error: "task: non-zero exit (137)" });
    endsAre(STARVED, 60);
    expect(await lastEnd()).toBeNull();
  });
});
