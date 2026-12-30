import type { Certificate } from "@opsifier/contract";
import { defaultNotificationEvents } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROXY_CONTAINER } from "../../bootstrap/proxy-container";
import { PROXY_IMAGE, proxyContainerSpec } from "../../bootstrap/specs";
import { backupConfigs } from "../../core/db/schema";
import type { ComposeContainerInfo, TaskInfo } from "../../core/docker";
import type { LinkHealth } from "../../core/link/protocol";
import { call, setupAdmin, type TestContext } from "../../testing/harness";
import {
  as,
  type Impostor,
  impersonate,
  joinNode,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  waitForNode,
} from "../../testing/nodes";
import * as certificates from "../certificates/service";
import { type DatabaseTestContext, setupDatabaseTests } from "../databases/testing";
import { insertChannel } from "../notifications/repo";
import type { PanelEvent } from "../notifications/service";
import * as disks from "../server/disk";
import { writeServerBackup } from "../server-backup/service";
import { markRestore } from "../server-backup/testing";
import { AlertBook } from "./book";
import * as repo from "./repo";
import { watch } from "./service";
import { duration } from "./telling";

vi.mock("../certificates/service", { spy: true });
vi.mock("../server/disk", { spy: true });
vi.mock("./repo", { spy: true });

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** What every server that was set up has. */
async function startProxy({ docker, dataDir }: TestContext): Promise<void> {
  await docker.createPlainContainer(
    proxyContainerSpec({ dataDir, image: PROXY_IMAGE, networkId: "opsifier" }),
  );
  await docker.startContainer(PROXY_CONTAINER);
}

/** Looks once a minute, as the panel does, and gathers what people would have been told. */
class Watcher {
  told: Array<PanelEvent & { channelId?: string }> = [];
  book: AlertBook;

  constructor(readonly context: TestContext) {
    this.book = new AlertBook(context.deps);
  }

  async look(times = 1): Promise<string[]> {
    const before = this.told.length;
    for (let time = 0; time < times; time += 1) {
      this.context.advance(MINUTE);
      await watch(this.context.deps, this.book, (event, to) => this.told.push({ ...event, ...to }));
    }
    return this.told.slice(before).map(({ title }) => title);
  }

  get last(): PanelEvent | undefined {
    return this.told.at(-1);
  }
}

const filled = (percent: number) => ({
  usedBytes: percent * 1024 ** 3,
  freeBytes: (100 - percent) * 1024 ** 3,
  totalBytes: 100 * 1024 ** 3,
});
/** The last backup of the whole server, once it is over. */
const ran = {
  actionId: "a1",
  status: "succeeded" as const,
  finishedAt: null,
  snapshotId: null,
  addedBytes: null,
  processedBytes: null,
  error: null,
};
const diskIs = (percent: number) =>
  vi.mocked(disks.readPanelDisk).mockImplementation(async () => filled(percent));
const dockerDiskIs = (percent: number | null) =>
  vi
    .mocked(disks.readDockerDisk)
    .mockImplementation(async () =>
      percent === null ? null : { path: "/var/lib/docker", ...filled(percent) },
    );

beforeEach(() => {
  diskIs(40);
  vi.mocked(disks.readDockerDisk).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the services of the panel's own server", () => {
  let suite: DatabaseTestContext;
  let watcher: Watcher;

  beforeEach(async () => {
    suite = await setupDatabaseTests();
    await startProxy(suite.context);
    await suite.deployed({ engine: "redis", name: "db" });
    watcher = new Watcher(suite.context);
  });

  afterEach(() => suite.close());

  const task = (changes: Partial<TaskInfo> = {}): TaskInfo => ({
    id: `task-${Math.random()}`,
    serviceId: "s",
    serviceName: "shop_db",
    slot: 1,
    nodeId: "n",
    containerId: null,
    image: "redis:8",
    desiredState: "shutdown",
    state: "failed",
    message: "started",
    error: "task: non-zero exit (1)",
    createdAt: new Date(suite.context.deps.now()).toISOString(),
    updatedAt: new Date(suite.context.deps.now()).toISOString(),
    ...changes,
  });
  const running = () => task({ desiredState: "running", state: "running", error: null });
  const tasksAre = (read: () => TaskInfo[]) =>
    vi.spyOn(suite.context.docker, "listTasks").mockImplementation(async () => read());

  it("tells of one that has been down for three minutes, once, and of its return", async () => {
    expect(await watcher.look(5)).toEqual([]);
    tasksAre(() => [task()]);
    expect(await watcher.look(3)).toEqual([]);
    expect(await watcher.look()).toEqual(["shop/db is down"]);
    expect(watcher.last).toMatchObject({
      name: "serviceDown",
      body: "None of its containers runs.\ntask: non-zero exit (1)",
    });
    expect(await watcher.look(30)).toEqual([]);

    tasksAre(() => [running()]);
    expect(await watcher.look(2)).toEqual([]);
    expect(await watcher.look()).toEqual(["shop/db runs again"]);
    expect(watcher.last?.body).toBe("This lasted 34 minutes.");
    expect(repo.listAlerts(suite.context.deps.db)).toEqual([]);
    expect(await watcher.look(5)).toEqual([]);
  });

  it("gives the reason of the last container that failed, whatever dates Docker gives old ones", async () => {
    const at = (minutes: number) => new Date(suite.context.deps.now() - minutes * MINUTE).toISOString();
    const tasks = [
      task({ createdAt: at(1), updatedAt: at(1), error: "No such image: shop/db:9" }),
      // Docker restarted a moment ago, and says that this one has just ended.
      task({ createdAt: at(90), updatedAt: at(0), error: "No such container: shop_db.1.old" }),
    ];
    tasksAre(() => tasks);
    await watcher.look(4);
    expect(watcher.last?.body).toBe("None of its containers runs.\nNo such image: shop/db:9");
  });

  it("says nothing of one that was away for a moment", async () => {
    tasksAre(() => [task()]);
    await watcher.look(2);
    tasksAre(() => [running()]);
    expect(await watcher.look(4)).toEqual([]);
    tasksAre(() => [task()]);
    expect(await watcher.look(3)).toEqual([]);
  });

  it("says nothing twice when the panel restarts, and still tells of the return", async () => {
    tasksAre(() => [task()]);
    await watcher.look(4);
    const after = new Watcher(suite.context);
    expect(await after.look(10)).toEqual([]);
    tasksAre(() => [running()]);
    expect(await after.look(3)).toEqual(["shop/db runs again"]);
  });

  it("says it once even when nothing can be written, as on a full disk", async () => {
    vi.mocked(repo.saveAlert).mockImplementation(() => {
      throw new Error("database or disk is full");
    });
    tasksAre(() => [task()]);
    expect(await watcher.look(20)).toEqual(["shop/db is down"]);
  });

  it("leaves alone one an action has in hand, but not one that is only being scanned", async () => {
    tasksAre(() => [task()]);
    const work = (type: string) => {
      let end = () => {};
      const { id } = suite.context.deps.actions.enqueue({
        type,
        title: type,
        projectName: "shop",
        serviceName: "db",
        run: () =>
          new Promise<void>((resolve) => {
            end = resolve;
          }),
      });
      return async () => {
        end();
        await suite.waitFor(id);
      };
    };
    const deployed = work("service.deploy");
    expect(await watcher.look(20)).toEqual([]);
    await deployed();
    expect(await watcher.look(3)).toEqual([]);
    const scanned = work("service.scan");
    expect(await watcher.look()).toEqual(["shop/db is down"]);
    await scanned();
  });

  it("leaves alone those of a project in hand as a whole, but not of one that is only looked at", async () => {
    tasksAre(() => [task()]);
    const work = (type: string) => {
      let end = () => {};
      const { id } = suite.context.deps.actions.enqueue({
        type,
        title: type,
        projectName: "shop",
        run: () =>
          new Promise<void>((resolve) => {
            end = resolve;
          }),
      });
      return async () => {
        end();
        await suite.waitFor(id);
      };
    };
    const moved = work("project.move");
    expect(await watcher.look(20)).toEqual([]);
    await moved();
    const surveyed = work("security.survey");
    expect(await watcher.look(4)).toEqual(["shop/db is down"]);
    await surveyed();
  });

  it("tells of one that Docker no longer knows of, though nobody stopped it", async () => {
    await suite.context.docker.removeService("shop_db");
    expect(await watcher.look(4)).toEqual(["shop/db is down"]);
  });

  it("waits for a server to be brought back from its backup before it says what is missing", async () => {
    const { deps, docker } = suite.context;
    await docker.removeService("shop_db");
    const longAgo = new Date(deps.now() - 24 * 60 * MINUTE);
    deps.db
      .insert(backupConfigs)
      .values({
        id: "nightly",
        projectName: "shop",
        serviceName: "db",
        kind: "database",
        schedule: "0 2 * * *",
        enabled: true,
        nextRunAt: longAgo,
        path: "shop/db",
        createdAt: longAgo,
        updatedAt: longAgo,
      } as typeof backupConfigs.$inferInsert)
      .run();
    markRestore(deps, "running");
    expect(await watcher.look(60)).toEqual([]);
    markRestore(deps, "succeeded");
    expect(await watcher.look(4)).toEqual(["shop/db is down"]);
  });

  it("says nothing of one that was stopped on purpose, even after it was told down", async () => {
    tasksAre(() => [task()]);
    await watcher.look(4);
    vi.restoreAllMocks();
    expect((await suite.run(`${suite.service("db")}/stop`)).status).toBe("succeeded");
    expect(await watcher.look(20)).toEqual([]);
    expect(repo.listAlerts(suite.context.deps.db)).toEqual([]);
  });

  it("tells of one that is up each time it is looked at, and keeps stopping in between", async () => {
    tasksAre(() => [task(), task(), task({ state: "complete", error: null }), running()]);
    expect(await watcher.look(4)).toEqual(["shop/db keeps restarting"]);
    expect(watcher.last?.body).toBe("It starts, stops and starts again.\ntask: non-zero exit (1)");
  });

  it("hears that it holds once it has for a few minutes, however many times it stopped before", async () => {
    tasksAre(() => [task(), task(), task(), running()]);
    expect(await watcher.look(4)).toEqual(["shop/db keeps restarting"]);
    const stopped = [task(), task(), task()];
    tasksAre(() => [...stopped, running()]);
    expect(await watcher.look(6)).toEqual([]);
    expect(await watcher.look()).toEqual(["shop/db runs again"]);
    expect(watcher.last?.body).toBe("This lasted 8 minutes.");
  });

  it("says nothing of one that only failed until what it needs was there, as after a reboot", async () => {
    await watcher.look();
    const stopped = [task(), task(), task(), task()];
    tasksAre(() => [...stopped, running()]);
    expect(await watcher.look(20)).toEqual([]);
    expect(repo.listAlerts(suite.context.deps.db)).toEqual([]);
  });

  it("tells of one that stops every few minutes only, and doesn't say in between that it holds", async () => {
    const stops: TaskInfo[] = [];
    tasksAre(() => [...stops, running()]);
    const heard: string[] = [];
    for (let minute = 0; minute < 30; minute += 1) {
      if (minute % 4 === 0) {
        stops.push(task());
      }
      heard.push(...(await watcher.look()));
    }
    expect(heard).toEqual(["shop/db keeps restarting"]);
  });

  it("tells less and less of one that comes and goes, and says when it will speak again", async () => {
    const heard: string[] = [];
    /** Down for ten minutes, then up for as long as given. */
    const falls = async (upFor: number) => {
      tasksAre(() => [task()]);
      heard.push(...(await watcher.look(10)));
      tasksAre(() => [running()]);
      heard.push(...(await watcher.look(upFor)));
    };
    await falls(20);
    expect(heard).toEqual(["shop/db is down", "shop/db runs again"]);

    // All night long: once more, and no word of its return until it has held.
    heard.length = 0;
    for (let time = 0; time < 12; time += 1) {
      await falls(20);
    }
    expect(heard).toEqual(["shop/db is down"]);
    expect(watcher.last?.body).toMatch(
      /\nIt comes and goes: the next message is for when it has held for 60 minutes\.$/,
    );
    expect(await watcher.look(40)).toEqual([]);
    expect(await watcher.look(2)).toEqual(["shop/db runs again"]);

    // Again soon after: it has to hold for longer. A day later, it is a new trouble like any other.
    heard.length = 0;
    await falls(110);
    expect(heard).toEqual(["shop/db is down"]);
    expect(watcher.last?.body).toContain("held for 2 hours.");
    expect(await watcher.look(12)).toEqual(["shop/db runs again"]);
    suite.context.advance(DAY);
    heard.length = 0;
    await falls(3);
    expect(heard).toEqual(["shop/db is down", "shop/db runs again"]);
  });

  it("does not take one restart of several containers, or old ones, for that", async () => {
    const old = new Date(suite.context.deps.now() - 16 * MINUTE).toISOString();
    tasksAre(() => [
      ...[1, 2, 3].flatMap((slot) => [task({ slot }), { ...running(), slot }]),
      ...[1, 2, 3].map(() => task({ updatedAt: old })),
    ]);
    expect(await watcher.look(8)).toEqual([]);
  });

  it("says which container of a stack is wrong, and sees one that never lasts a minute", async () => {
    await suite.api("/projects/shop/compose", "POST", { name: "stack" });
    const container = (changes: Partial<ComposeContainerInfo>): ComposeContainerInfo => ({
      id: "c1",
      name: "shop_stack-web-1",
      image: "nginx",
      project: "shop_stack",
      child: "web",
      number: 1,
      state: "running",
      status: "Up 3 hours",
      exitCode: null,
      health: null,
      ports: [],
      ...changes,
    });
    const { composeContainers } = suite.context.docker;
    composeContainers.push(container({}));
    expect(await watcher.look(5)).toEqual([]);

    composeContainers.splice(
      0,
      1,
      container({ state: "exited", status: "Exited (1) 2 hours ago", exitCode: 1 }),
    );
    expect(await watcher.look(4)).toEqual(["shop/stack is down"]);
    expect(watcher.last?.body).toBe("None of its containers runs.\nweb: Exited (1) 2 hours ago");

    composeContainers.splice(0, 1, container({}));
    expect(await watcher.look(3)).toEqual(["shop/stack runs again"]);
    composeContainers.splice(0, 1, container({ status: "Up 12 seconds" }));
    expect(await watcher.look(4)).toEqual(["shop/stack keeps restarting"]);
  });

  it("puts what goes wrong together in one message", async () => {
    await suite.deployed({ engine: "redis", name: "cache" });
    tasksAre(() => [task(), task({ serviceName: "shop_cache", error: null })]);
    expect(await watcher.look(4)).toEqual(["2 services are down"]);
    expect(watcher.last?.body).toBe("shop/cache is down\nshop/db is down: task: non-zero exit (1)");
    tasksAre(() => [running(), { ...running(), serviceName: "shop_cache" }]);
    expect(await watcher.look(3)).toEqual(["2 services run again"]);
  });

  it("tells of a Docker that does not answer, not of every service it can't see", async () => {
    tasksAre(() => [task()]);
    await watcher.look(4);
    tasksAre(() => {
      throw new Error("connect ENOENT /var/run/docker.sock");
    });
    expect(await watcher.look(10)).toEqual(["Docker does not answer on the panel's server"]);
    tasksAre(() => [task()]);
    expect(await watcher.look(5)).toEqual(["Docker answers again on the panel's server"]);
  });

  it("tells of a Docker that takes a question and never answers, and does not ask it every minute", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let answer = (_: TaskInfo[]) => {};
    const asked = vi.spyOn(suite.context.docker, "listTasks").mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const lookInVain = async () => {
      const looking = watcher.look();
      await vi.advanceTimersByTimeAsync(20_000);
      return looking;
    };
    for (let minute = 0; minute < 3; minute += 1) {
      expect(await lookInVain()).toEqual([]);
    }
    expect(await lookInVain()).toEqual(["Docker does not answer on the panel's server"]);
    expect(asked).toHaveBeenCalledTimes(1);
    for (let minute = 0; minute < 10; minute += 1) {
      await lookInVain();
    }
    expect(asked).toHaveBeenCalledTimes(2);

    asked.mockImplementation(async () => [running()]);
    answer([running()]);
    await vi.advanceTimersByTimeAsync(0);
    expect(await watcher.look(3)).toEqual(["Docker answers again on the panel's server"]);
  });

  it("tells of a proxy that is down", async () => {
    suite.context.docker.crashPlainContainer(PROXY_CONTAINER);
    expect(await watcher.look(3)).toEqual(["The proxy of the panel's server is down"]);
    expect(watcher.last?.name).toBe("serviceDown");
  });

  it("tells of a scheduled backup that something has kept from running", async () => {
    const at = new Date(suite.context.deps.now());
    suite.context.deps.db
      .insert(backupConfigs)
      .values({
        id: "nightly",
        projectName: "shop",
        serviceName: "db",
        kind: "database",
        schedule: "0 2 * * *",
        enabled: true,
        nextRunAt: at,
        path: "shop/db",
        createdAt: at,
        updatedAt: at,
      } as typeof backupConfigs.$inferInsert)
      .run();
    expect(await watcher.look(6 * 60)).toEqual([]);
    expect(await watcher.look(12)).toEqual(["The scheduled backup of shop/db has not run"]);
    expect(watcher.last).toMatchObject({
      name: "backup",
      body: expect.stringMatching(/^It was due 6 hours ago/),
    });
  });

  it("tells of the server's own backup when it should have started long ago", async () => {
    const { deps } = suite.context;
    writeServerBackup(deps, {
      enabled: true,
      sealedKey: "sealed",
      time: new Date(deps.now() + MINUTE).toISOString().slice(11, 16),
      // It ran a moment ago, so none is waited for until the time comes round.
      lastRun: { ...ran, startedAt: new Date(deps.now()).toISOString() },
    });
    expect(await watcher.look(6 * 60)).toEqual([]);
    expect(await watcher.look(14)).toEqual(["The daily backup of the panel's server has not run"]);
    expect(watcher.last).toMatchObject({
      name: "backup",
      body: expect.stringMatching(/^It was due 6 hours ago/),
    });

    writeServerBackup(deps, { lastRun: { ...ran, startedAt: new Date(deps.now()).toISOString() } });
    expect(await watcher.look(30)).toEqual([]);
  });

  describe("certificates", () => {
    const holds = (...list: Array<Partial<Certificate> & { days: number }>) =>
      vi.mocked(certificates.listCertificates).mockImplementation(async () =>
        list.map(({ days, ...certificate }) => ({
          id: "aaaaaaaaaaaaaaaa",
          domain: "shop.example.com",
          sans: [],
          resolver: "letsencrypt",
          imported: false,
          handed: false,
          issuer: "Test",
          notBefore: new Date(start + (days - 90) * DAY).toISOString(),
          notAfter: new Date(start + days * DAY).toISOString(),
          state: "valid",
          ...certificate,
        })),
      );
    let start = 0;

    beforeEach(async () => {
      start = suite.context.deps.now();
      const added = await suite.api("/domains/custom", "POST", {
        host: "shop.example.com",
        servers: [{ url: "http://10.0.0.9" }],
      });
      expect(added.status).toBe(201);
    });

    it("are told of when one should have renewed itself, in its last days, and once it has ended", async () => {
      holds({ days: 15 });
      expect(await watcher.look(3)).toEqual([]);
      suite.context.advance(DAY);
      expect(await watcher.look(20)).toEqual(["The certificate of shop.example.com ends in 14 days"]);
      expect(watcher.last?.body).toMatch(/^It should have renewed itself by now\./);
      suite.context.advance(11 * DAY);
      expect(await watcher.look(20)).toEqual(["The certificate of shop.example.com ends in 3 days"]);
      suite.context.advance(3 * DAY);
      expect(await watcher.look(20)).toEqual(["The certificate of shop.example.com has ended"]);
      suite.context.advance(3 * DAY);
      expect(await watcher.look(20)).toEqual([]);
    });

    it("are told of a month ahead when somebody has to bring the next one", async () => {
      holds({ days: 29, resolver: "imported", imported: true });
      expect(await watcher.look(20)).toEqual(["The certificate of shop.example.com ends in 29 days"]);
      expect(watcher.last?.body).toMatch(/does not renew itself: import the next one/);
      suite.context.advance(22 * DAY);
      expect(await watcher.look(20)).toEqual(["The certificate of shop.example.com ends in 7 days"]);
    });

    it("are left alone when nothing uses them, or a better one covers the name", async () => {
      holds({ days: 2, domain: "gone.example.com" }, { days: 2 }, { days: 80, domain: "*.example.com" });
      expect(await watcher.look(20)).toEqual([]);
    });

    it("are told of all the same when the next one was imported ahead of its first day", async () => {
      const next = { id: "bbbbbbbbbbbbbbbb", resolver: "imported", imported: true, days: 370 };
      const from = (days: number) => new Date(start + days * DAY).toISOString();
      holds({ days: 10 }, { ...next, notBefore: from(5) });
      expect(await watcher.look(20)).toEqual(["The certificate of shop.example.com ends in 10 days"]);
      suite.context.advance(8 * DAY);
      expect(await watcher.look(20)).toEqual([]);
    });

    it("that live a few days only are given until the last quarter of their life", async () => {
      holds({ days: 6, notBefore: new Date(start).toISOString() });
      suite.context.advance(4 * DAY);
      expect(await watcher.look(3)).toEqual([]);
      suite.context.advance(DAY);
      expect(await watcher.look(20)).toEqual(["The certificate of shop.example.com ends in 24 hours"]);
    });
  });

  describe("disks", () => {
    const channel = (id: string, minPercent: number, cron = "0 2 * * *") =>
      insertChannel(suite.context.deps.db, {
        id,
        name: id,
        type: "webhook",
        config: { type: "webhook" },
        events: { ...defaultNotificationEvents, diskUsage: { enabled: true, minPercent, cron } },
        createdAt: new Date(suite.context.deps.now()),
        updatedAt: new Date(suite.context.deps.now()),
      } as Parameters<typeof insertChannel>[1]);

    it("are told of at once past 90 and 95 %, and again only after some room was made", async () => {
      channel("ops", 80, "0 0 1 1 *");
      diskIs(89);
      expect(await watcher.look(3)).toEqual([]);
      diskIs(91);
      expect(await watcher.look(3)).toEqual(["A disk of the panel's server is 91% full"]);
      expect(watcher.last).toMatchObject({ name: "diskUsage", channelId: "ops" });
      expect(watcher.last?.body).toMatch(/^91\.0 GB of 100\.0 GB used on /);
      diskIs(96);
      expect(await watcher.look(3)).toEqual(["A disk of the panel's server is 96% full"]);
      diskIs(88);
      await watcher.look(3);
      diskIs(92);
      expect(await watcher.look(3)).toEqual([]);
      diskIs(80);
      await watcher.look(3);
      diskIs(96);
      expect(await watcher.look(3)).toEqual(["A disk of the panel's server is 96% full"]);
    });

    it("are told of each, though Docker's is of the same size as the panel's", async () => {
      channel("ops", 80, "0 0 1 1 *");
      dockerDiskIs(96);
      expect(await watcher.look(3)).toEqual(["A disk of the panel's server is 96% full"]);
      expect(watcher.last?.body).toMatch(/ used on \/var\/lib\/docker\./);
    });

    it("are one when Docker's is the panel's, which goes on filling up between two readings", async () => {
      channel("ops", 80, "0 0 1 1 *");
      diskIs(91);
      dockerDiskIs(91);
      expect(await watcher.look(3)).toEqual(["A disk of the panel's server is 91% full"]);
      diskIs(94);
      dockerDiskIs(94);
      expect(await watcher.look(20)).toEqual([]);
    });

    it("are not told of again because one could not be measured for a while", async () => {
      channel("ops", 80, "0 0 1 1 *");
      dockerDiskIs(96);
      expect(await watcher.look(3)).toEqual(["A disk of the panel's server is 96% full"]);
      dockerDiskIs(null);
      await watcher.look(30);
      dockerDiskIs(96);
      expect(await watcher.look(30)).toEqual([]);
    });

    it("are told of from the level a channel asked for, when that is higher", async () => {
      channel("quiet", 98, "0 0 1 1 *");
      diskIs(96);
      expect(await watcher.look(3)).toEqual([]);
    });

    it("are looked at each day from the level a channel asked for", async () => {
      channel("ops", 80);
      diskIs(85);
      expect(await watcher.look(3)).toEqual([]);
      suite.context.advance(DAY);
      expect(await watcher.look(3)).toEqual(["Disk usage at 85% on the panel's server"]);
      suite.context.advance(DAY);
      diskIs(60);
      expect(await watcher.look(3)).toEqual([]);
    });

    it("are not told of each day when nothing changed, but when they fill up, and after a week", async () => {
      channel("ops", 80);
      const eachDay = async (...percents: number[]) => {
        const heard: string[] = [];
        for (const percent of percents) {
          diskIs(percent);
          suite.context.advance(DAY - MINUTE);
          heard.push(...(await watcher.look()));
        }
        return heard.map((title) => /\d+/.exec(title)?.[0]);
      };
      expect(await eachDay(82, 84, 84, 82, 84)).toEqual(["82"]);
      expect(watcher.last?.body).toMatch(
        /^82\.0 GB of 100\.0 GB used on .+\nThe next message is for 3 points more, or in a week\.$/,
      );
      expect(await eachDay(85, 86, 87)).toEqual(["85"]);
      // One that goes a little under the level and back is the same trouble.
      expect(await eachDay(79, 82, 79)).toEqual([]);
      // A week after the last word.
      expect(await eachDay(84, 84)).toEqual(["84"]);
      // Some room was made, and it fills up again.
      expect(await eachDay(60, 81)).toEqual(["81"]);
    });

    it("are told of each on its own: one that is new to a channel, or on a server that was away", async () => {
      channel("ops", 80);
      const nextDay = async () => {
        suite.context.advance(DAY - MINUTE);
        return watcher.look();
      };
      diskIs(82);
      expect(await nextDay()).toEqual(["Disk usage at 82% on the panel's server"]);
      dockerDiskIs(85);
      expect(await nextDay()).toEqual(["2 disks are over 80%"]);
      dockerDiskIs(null);
      expect(await nextDay()).toEqual([]);
      dockerDiskIs(86);
      expect(await nextDay()).toEqual([]);
    });
  });
});

describe("the other servers", () => {
  let panel: { context: TestContext; ssh: SimulatedSsh };
  let cookie: string;
  let engine: TestEngine;
  let watcher: Watcher;

  beforeEach(async () => {
    panel = await startPanel();
    cookie = await setupAdmin(panel.context.app);
    engine = await joinNode(panel, cookie, "front");
    await Promise.all([startProxy(panel.context), startProxy(engine.context)]);
    await call(panel.context.app, "/api/v1/projects", { ...as(cookie), body: { name: "shop" } });
    const made = await call(panel.context.app, "/api/v1/projects/shop/services", {
      ...as(cookie),
      body: { name: "web", node: "front" },
    });
    expect(made.status).toBe(201);
    watcher = new Watcher(panel.context);
  });

  afterEach(async () => {
    await engine.close();
    await panel.context.close();
  });

  const fine: LinkHealth = {
    services: [],
    proxy: true,
    certificates: [],
    disks: [],
    lateBackups: [],
    lateServerBackup: null,
    stalledCleanups: [],
    registryCopies: [],
  };
  const down = (projectName: string, name: string) => ({
    projectName,
    name,
    state: "down" as const,
    running: 0,
    desired: 1,
    said: null,
  });
  const says = (health: unknown, status = 200): Impostor => {
    const answer: Impostor = (path) =>
      path.endsWith("/link/health") ? Response.json(health, { status }) : undefined;
    impersonate(engine, answer);
    return answer;
  };

  it("say how they are by themselves", async () => {
    expect(await watcher.look(5)).toEqual([]);
    engine.context.docker.crashPlainContainer(PROXY_CONTAINER);
    expect(await watcher.look(3)).toEqual(["The proxy of front is down"]);
  });

  it("are believed about the services this panel knows there, and no other", async () => {
    says({ ...fine, services: [down("shop", "web"), down("shop", "made-up"), down("bank", "vault")] });
    expect(await watcher.look(6)).toEqual(["shop/web is down"]);
  });

  it("say once that a registry is no longer cleaned up, and why", async () => {
    const stalled = { projectName: "shop", name: "images" };
    says({ ...fine, stalledCleanups: [{ ...stalled, reason: "skipped", count: 3 }] });
    expect(await watcher.look()).toEqual(["shop/images has not been cleaned up for 3 days"]);
    says({ ...fine, stalledCleanups: [{ ...stalled, reason: "skipped", count: 4 }] });
    expect(await watcher.look(3 * 60)).toEqual([]);

    says({ ...fine, stalledCleanups: [{ ...stalled, reason: "unusual", count: 812 }] });
    expect(await watcher.look()).toEqual(["The clean-up of shop/images has stopped"]);
    expect(watcher.last?.body).toContain("812 versions");
    says(fine);
    expect(await watcher.look(5)).toEqual([]);
  });

  it("say once that a copy of a registry is late, or needs somebody, and that it is well again", async () => {
    const copy = { projectName: "shop", name: "spare", trouble: null, problem: null, count: 0 };
    const currentAt = new Date(panel.context.deps.now()).toISOString();
    const copies = (change: object) => says({ ...fine, registryCopies: [{ ...copy, currentAt, ...change }] });
    copies({});
    expect(await watcher.look(3)).toEqual([]);

    panel.context.advance(26 * 60 * 60_000);
    copies({ trouble: "late", problem: "unreachable", count: 12 });
    expect(await watcher.look()).toEqual(["shop/spare has not been up to date for 26 hours"]);
    expect(watcher.last?.body).toContain("does not reach the address");
    expect(watcher.last?.body).toContain("12 versions");
    // For as long as it lasts, that is one thing to look at, whatever is in the way.
    copies({ trouble: "full", problem: "full", count: 13 });
    expect(await watcher.look(3 * 60)).toEqual([]);
    copies({});
    expect(await watcher.look(3)).toEqual(["shop/spare is an up-to-date copy again"]);
    expect(await watcher.look(3 * 60)).toEqual([]);

    copies({ trouble: "full", problem: "full", count: 1 });
    expect(await watcher.look()).toEqual(["The disk of shop/spare is almost full"]);
    copies({});
    expect(await watcher.look(3)).toEqual(["shop/spare is an up-to-date copy again"]);
    expect(await watcher.look(3 * 60)).toEqual([]);

    copies({ trouble: "unusual", count: 812 });
    expect(await watcher.look()).toEqual(["shop/spare keeps 812 versions its original no longer has"]);
    // One that was deleted is not well again: there is nothing to say of it.
    says(fine);
    expect(await watcher.look(5)).toEqual([]);
    copies({ trouble: "late", currentAt: null, count: 9000 });
    expect(await watcher.look()).toEqual(["shop/spare is not a full copy yet"]);
  });

  it("are left alone when their version has nothing to say of it yet", async () => {
    says({ error: { code: "not_found", message: "No such route." } }, 404);
    expect(await watcher.look(6)).toEqual([]);
    says({ services: "everything" });
    expect(await watcher.look(6)).toEqual([]);
  });

  it("are told of once they can't be reached for five minutes, not what runs on them", async () => {
    says({ ...fine, services: [down("shop", "web")] });
    expect(await watcher.look(4)).toEqual(["shop/web is down"]);
    await engine.stop();
    await waitForNode(panel.context, cookie, "front", "unreachable");
    expect(await watcher.look(5)).toEqual([]);
    expect(await watcher.look(20)).toEqual(["The server front can't be reached"]);
    expect(watcher.last?.name).toBe("serverUnreachable");

    says(fine);
    await engine.restart();
    await waitForNode(panel.context, cookie, "front", "connected");
    expect(await watcher.look(3)).toEqual(["The server front answers again", "shop/web runs again"]);
  });
});

it("says how long something lasted in the words people use", () => {
  expect([20_000, MINUTE, 89 * MINUTE, 90 * MINUTE, 47 * 60 * MINUTE, 3 * DAY].map(duration)).toEqual([
    "1 minute",
    "1 minute",
    "89 minutes",
    "2 hours",
    "47 hours",
    "3 days",
  ]);
});
