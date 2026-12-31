import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DockerDriver, LogLine, TaskInfo } from "../../core/docker";
import { call, createTestContext, setupAdmin, TEST_ORIGIN, type TestContext } from "../../testing/harness";
import { containersOf, tellLastWords } from "./last-words";

const TARGET = { projectName: "shop", serviceName: "web" };
const SECRET = "hunter2-hunter2-hunter2";
const KEY = "first-half-of-the-key\\nother-half-of-the-key";

let context: TestContext;

beforeAll(async () => {
  context = await createTestContext();
  const cookie = await setupAdmin(context.app);
  const api = (path: string, method: string, body: unknown) =>
    call(context.app, `/api/v1/projects${path}`, { method, body, cookie, origin: TEST_ORIGIN });
  await api("", "POST", { name: "shop" });
  await api("/shop/services", "POST", { name: "web" });
  const saved = await api("/shop/services/web/environment", "PUT", {
    env: `PASSWORD=${SECRET}\nPRIVATE_KEY="${KEY}"`,
  });
  expect(saved.status).toBe(200);
});

afterAll(() => context.close());

interface Said {
  /** By container. */
  containers?: Record<string, (string | LogLine)[]>;
  tasks?: Partial<TaskInfo>[];
  /** What Docker answers of the service as a whole. */
  service?: (string | LogLine)[];
}

/** What the log says of a version whose containers printed this. */
async function told(
  { containers = {}, tasks = [], service }: Said,
  ids?: readonly string[],
  signal = new AbortController().signal,
): Promise<{ log: string[]; read: string[] }> {
  const log: string[] = [];
  const read: string[] = [];
  let second = 0;
  async function* print(lines: (string | LogLine)[] | undefined): AsyncGenerator<LogLine> {
    if (lines === undefined) {
      throw new Error("no such container");
    }
    for (const line of lines) {
      second += 1;
      const timestamp = new Date(Date.UTC(2030, 0, 1, 0, 0, second)).toISOString();
      yield typeof line === "string" ? { stream: "stdout", line, timestamp } : line;
    }
  }
  const docker = {
    listTasks: async () => tasks,
    serviceLogs: () => print(service),
    containerLogs: (id: string) => {
      read.push(id);
      return print(containers[id]);
    },
  } as unknown as DockerDriver;
  const ctx = { log: (line: string) => log.push(line), signal };
  const its = ids && (await containersOf({ docker }, TARGET, ({ id }) => ids.includes(id)));
  await tellLastWords({ ...context.deps, docker }, TARGET, ctx, its);
  return { log, read };
}

const one = (lines: (string | LogLine)[]) =>
  told(
    {
      tasks: [{ id: "a", containerId: "box", createdAt: "2030-01-01T00:00:00Z" }],
      containers: { box: lines },
    },
    ["a"],
  );

describe("what a version printed last", () => {
  it("is told without the requests it answered, nor who made them", async () => {
    const { log } = await one([
      "Ready",
      '203.0.113.9 - - [01/Jan/2030:00:00:01 +0000] "GET /en HTTP/1.1" 200 5316 "-" "Mozilla/5.0"',
      '127.0.0.1 -  01/Jan/2030:00:00:01 +0000 "GET /index.php" 500',
      "PHP Fatal error:  Uncaught Error: Class not found in /app/web/index.php:12",
      "#0 {main}",
      '[error] 31#31: *1 upstream sent in stderr, request: "GET /en HTTP/1.1", upstream: "fastcgi"',
    ]);

    expect(log).toEqual([
      "What the version taken back printed last, besides requests:",
      "web | Ready",
      "web | PHP Fatal error:  Uncaught Error: Class not found in /app/web/index.php:12",
      "web | #0 {main}",
      'web | [error] 31#31: *1 upstream sent in stderr, request: "GET /en HTTP/1.1", upstream: "fastcgi"',
    ]);
  });

  it("holds in some lines, however much it printed, and in plain text", async () => {
    const { log } = await one([
      ...Array.from({ length: 200 }, (_, index) => `step ${index}`),
      "",
      `\u001b[31mfailed\u001b[0m ${"x".repeat(2_000)}`,
    ]);

    expect(log).toHaveLength(41);
    expect(log[1]).toBe("web | step 161");
    expect(log.at(-1)).toMatch(/^web \| failed x+$/);
    expect(log.at(-1)).toHaveLength("web | ".length + 500);
  });

  it("reads back no more than can be masked at once, in whole lines", async () => {
    const request = `"GET /${"x".repeat(16_000)} HTTP/1.1" 200`;
    const { log } = await one(["long ago", ...Array.from({ length: 40 }, () => request), "failed"]);

    expect(log.slice(1)).toEqual(["web | failed"]);
  });

  it("gives no secret away, not even the half of one that a long line is cut in", async () => {
    const { log } = await one([
      `refused ${SECRET}`,
      // Its first word is all that the cut would leave.
      `${"x".repeat(492)} ${SECRET}`,
      "first-half-of-the-key",
      "other-half-of-the-key",
    ]);

    expect(log).toHaveLength(5);
    expect(log.join("\n")).not.toMatch(/hunter2|half/);
  });

  it("is that of its own tasks, the newest first, put in the order it was printed", async () => {
    const { log, read } = await told(
      {
        tasks: [
          { id: "before", containerId: "old", createdAt: "2030-01-01T00:00:00Z" },
          { id: "first", containerId: "one", createdAt: "2030-01-01T00:01:00Z" },
          { id: "second", containerId: "two", createdAt: "2030-01-01T00:02:00Z" },
          { id: "third", containerId: "three", createdAt: "2030-01-01T00:03:00Z" },
          { id: "fourth", containerId: "four", createdAt: "2030-01-01T00:04:00Z" },
          { id: "never", containerId: null, createdAt: "2030-01-01T00:05:00Z" },
        ],
        containers: {
          four: [{ stream: "stderr", line: "fell again", timestamp: "2030-01-01T00:04:01.5Z" }],
          three: [{ stream: "stderr", line: "fell", timestamp: "2030-01-01T00:03:01.25Z" }],
          two: [],
        },
      },
      ["first", "second", "third", "fourth", "never"],
    );

    expect(read).toEqual(["four", "three", "two"]);
    expect(log.slice(1)).toEqual(["web | fell", "web | fell again"]);
  });

  it("is all that the service printed when no task is named", async () => {
    expect((await told({ service: ["no such command"] })).log.at(-1)).toBe("web | no such command");
  });

  it("is left out when there is none, or when Docker doesn't say", async () => {
    expect((await one([' "GET / HTTP/1.1" 200 '])).log).toEqual([]);
    expect((await told({}, ["a"])).log).toEqual([]);
    expect((await told({ service: undefined })).log).toEqual([]);
  });

  it("is told as far as it could be read", async () => {
    const { log } = await told(
      {
        tasks: [
          { id: "a", containerId: "here", createdAt: "2030-01-01T00:01:00Z" },
          { id: "b", containerId: "gone", createdAt: "2030-01-01T00:00:00Z" },
        ],
        containers: { here: ["out of memory"] },
      },
      ["a", "b"],
    );
    expect(log.at(-1)).toBe("web | out of memory");
  });
});
