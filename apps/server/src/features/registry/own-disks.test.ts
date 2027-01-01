import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readHealth } from "../alerts/health";
import * as disks from "../server/disk";
import * as own from "../services/own-disk";
import { saveServiceSpec } from "../services/repo";
import { readRegistryDisks } from "./own-disks";
import { requireRegistry } from "./record";
import { type StoredRegistry, storedCopyOf } from "./spec";
import { PROJECT, REGISTRY, type RegistryTestContext, setupRegistryTests } from "./testing";

vi.mock("../server/disk", { spy: true });
vi.mock("../services/own-disk", { spy: true });

const GIB = 1024 ** 3;
const TARGET = { projectName: PROJECT, serviceName: REGISTRY };

describe("the disk that a registry has to itself", () => {
  let test: RegistryTestContext;

  beforeEach(async () => {
    test = await setupRegistryTests();
    await test.deployRegistry();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await test.context.close();
  });

  const has = (usedGib: number) => {
    vi.mocked(own.hasDiskOfItsOwn).mockResolvedValue(true);
    vi.mocked(disks.readDisk).mockResolvedValue({
      usedBytes: usedGib * GIB,
      freeBytes: (300 - usedGib) * GIB,
      totalBytes: 300 * GIB,
    });
  };

  const change = (registry: Partial<StoredRegistry>) => {
    const { deps } = test.context;
    const { spec } = requireRegistry(deps, TARGET);
    const next = { ...spec, registry: { ...spec.registry, ...registry } };
    saveServiceSpec(deps.db, PROJECT, REGISTRY, next, new Date(deps.now()));
  };

  it("is among those its server says how full they are, with whose it is", async () => {
    const { deps } = test.context;
    expect((await readHealth(deps)).disks.filter(({ registry }) => registry !== undefined)).toEqual([]);

    has(270);
    const [disk, ...others] = (await readHealth(deps)).disks.filter(({ registry }) => registry !== undefined);
    expect(others).toEqual([]);
    expect(disk).toEqual({
      path: expect.stringContaining(`/${PROJECT}/${REGISTRY}/volumes/`),
      usedBytes: 270 * GIB,
      totalBytes: 300 * GIB,
      registry: { projectName: PROJECT, name: REGISTRY, cleanup: "off" },
    });
  });

  it("says what becomes of its old versions", async () => {
    has(270);
    const { cleanup } = requireRegistry(test.context.deps, TARGET).spec.registry;
    const said = async () => (await readRegistryDisks(test.context.deps))[0]?.registry?.cleanup;
    const rules = { ...cleanup, untaggedDays: 7 };
    change({ cleanup: rules });
    expect(await said()).toBe("waiting");
    const accepted = { at: new Date().toISOString(), by: null };
    change({ cleanup: { ...rules, accepted } });
    expect(await said()).toBe("on");
    change({ cleanup: { ...rules, accepted, stopped: true } });
    expect(await said()).toBe("stopped");
  });

  it("is left to a copy to tell of, which says when it has no room", async () => {
    has(290);
    const original = { id: "original", projectName: PROJECT, serviceName: "original" };
    change({ copyOf: storedCopyOf.parse({ ...original, sealedPassword: "sealed", passwordHash: "hash" }) });
    expect(await readRegistryDisks(test.context.deps)).toEqual([]);
  });

  it("is not asked again while it doesn't answer, and holds up nothing else once it does", async () => {
    has(270);
    let answer = () => {};
    vi.mocked(disks.readDisk).mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = () => resolve(null);
        }),
    );
    const first = readRegistryDisks(test.context.deps);
    const second = readRegistryDisks(test.context.deps);
    await vi.waitFor(() => expect(disks.readDisk).toHaveBeenCalled());
    expect(disks.readDisk).toHaveBeenCalledTimes(1);
    answer();
    expect(await Promise.all([first, second])).toEqual([[], []]);

    has(270);
    expect(await readRegistryDisks(test.context.deps)).toHaveLength(1);
  });

  it("is asked one at a time, since each question can be held for good", async () => {
    const { deps } = test.context;
    await test.deployRegistry("second");
    has(270);
    expect(await readRegistryDisks(deps)).toHaveLength(2);
    vi.mocked(disks.readDisk)
      .mockClear()
      .mockReturnValue(new Promise(() => undefined));
    void readRegistryDisks(deps);
    await vi.waitFor(() => expect(disks.readDisk).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(disks.readDisk).toHaveBeenCalledTimes(1);
  });

  it("doesn't take from its server the time it has to answer the panel, when it is silent with Docker", async () => {
    const { deps, docker } = test.context;
    has(270);
    vi.mocked(disks.readDisk).mockReturnValue(new Promise(() => undefined));
    vi.spyOn(docker, "listServices").mockReturnValue(new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const said = vi.fn();
      void readHealth(deps).then(said);
      for (let second = 0; second < 25 && said.mock.calls.length === 0; second += 1) {
        await vi.advanceTimersByTimeAsync(1_000);
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(said).toHaveBeenCalledWith(expect.objectContaining({ services: null }));
    } finally {
      vi.useRealTimers();
    }
  });
});
