import { describe, expect, it } from "vitest";
import { conflict } from "../../../core/errors";
import type { Attempt, Manager, UpdateRequest } from "./manager";
import type { ProjectShell } from "./shell";
import { RecordedProject } from "./testing";
import { type PlannedUpdate, updatePackages } from "./update";

type Versions = Record<string, string>;

interface Behaviour {
  /** Decides what an update of these packages does. What it returns as `lock` is written before it ends. */
  update: (names: string[], versions: Versions) => Attempt & { lock?: Versions };
  reinstall?: () => Attempt;
  explain?: (name: string) => string | null;
  /** Called as each update starts. */
  started?: (names: string[]) => void;
}

/** A manager whose lock file is the list of versions, so each test can say exactly what it does. */
function lab(versions: Versions, behaviour: Behaviour) {
  const shell = new RecordedProject(
    "lock",
    { manifest: "first", lock: JSON.stringify(versions) },
    () => ({}),
  );
  const locked = (): Versions => JSON.parse(shell.files.get("lock") ?? "{}") as Versions;
  const steps: string[] = [];
  const log: string[] = [];
  const controller = new AbortController();
  const manager: Manager = {
    id: "npm",
    label: "Lab",
    program: "lab",
    manifest: "manifest",
    locks: ["lock"],
    check: async () => {
      throw new Error("Not part of an update.");
    },
    update: async (_shell: ProjectShell, requests: readonly UpdateRequest[]) => {
      const names = requests.map(({ name }) => name);
      steps.push(`update ${names.join(" ")}`);
      behaviour.started?.(names);
      if (requests.some(({ range }) => range !== null)) {
        shell.files.set("manifest", "widened");
      }
      const { lock, ...attempt } = behaviour.update(names, locked());
      if (lock !== undefined) {
        shell.files.set("lock", JSON.stringify({ ...locked(), ...lock }));
      }
      controller.signal.throwIfAborted();
      return attempt;
    },
    versions: async (_shell, names) =>
      new Map(Object.entries(locked()).filter(([name]) => names.includes(name))),
    reinstall: async () => {
      steps.push("reinstall");
      return behaviour.reinstall?.() ?? { ok: true, reason: null };
    },
    explain: async (_shell, name) => behaviour.explain?.(name) ?? null,
  };
  const run = (plans: readonly PlannedUpdate[]) =>
    updatePackages(plans, {
      manager,
      shellFor: () => shell,
      signal: controller.signal,
      log: (line) => log.push(line),
    });
  return { run, steps, log, shell, locked, controller };
}

const plan = (name: string, current: string, wanted: string, range: string | null = null): PlannedUpdate => ({
  name,
  current,
  wanted,
  range,
  development: false,
});

const moved = (lock: Versions) => ({ ok: true, reason: null, lock });
const refused = (reason: string, rest: Partial<Attempt & { lock: Versions }> = {}) => ({
  ok: false,
  reason,
  said: reason,
  ...rest,
});

describe("updating packages one by one", () => {
  it("does not let one that fails stop the others, and says why it did", async () => {
    const { run, steps, locked } = lab(
      { a: "1.0.0", b: "1.0.0", c: "1.0.0" },
      { update: ([name = ""]) => (name === "b" ? refused("b needs more") : moved({ [name]: "1.1.0" })) },
    );
    const { results, stopped } = await run([
      plan("a", "1.0.0", "1.1.0"),
      plan("b", "1.0.0", "1.1.0"),
      plan("c", "1.0.0", "1.1.0"),
    ]);
    expect(stopped).toBeNull();
    expect(results).toEqual([
      { name: "a", from: "1.0.0", wanted: "1.1.0", to: "1.1.0", outcome: "updated", reason: null },
      { name: "b", from: "1.0.0", wanted: "1.1.0", to: "1.0.0", outcome: "failed", reason: "b needs more" },
      { name: "c", from: "1.0.0", wanted: "1.1.0", to: "1.1.0", outcome: "updated", reason: null },
    ]);
    // Tried again once, since the project moved after it.
    expect(steps).toEqual(["update a", "update b", "update c", "update b"]);
    expect(locked()).toEqual({ a: "1.1.0", b: "1.0.0", c: "1.1.0" });
  });

  it("puts the files back after a failure that had written them, and installs from them again", async () => {
    const { run, steps, shell, locked } = lab(
      { a: "1.0.0" },
      { update: () => refused("The archive is gone", { lock: { a: "2.0.0" } }) },
    );
    const { results } = await run([plan("a", "1.0.0", "2.0.0", "^2.0.0")]);
    expect(steps).toEqual(["update a", "reinstall"]);
    expect(locked()).toEqual({ a: "1.0.0" });
    expect(shell.files.get("manifest")).toBe("first");
    expect(results[0]).toMatchObject({ outcome: "failed", to: "1.0.0", reason: "The archive is gone" });
  });

  it("installs nothing again when only the manifest had been written", async () => {
    const { run, steps, shell } = lab({ a: "1.0.0" }, { update: () => refused("No such version") });
    await run([plan("a", "1.0.0", "2.0.0", "^2.0.0")]);
    expect(steps).toEqual(["update a"]);
    expect(shell.files.get("manifest")).toBe("first");
  });

  it("installs again after a failure that may have left other packages in place", async () => {
    const { run, steps } = lab({ a: "1.0.0" }, { update: () => refused("Stopped", { unsettled: true }) });
    await run([plan("a", "1.0.0", "2.0.0")]);
    expect(steps).toEqual(["update a", "reinstall"]);
  });

  it("does not touch a package that another one already brought along", async () => {
    const { run, steps } = lab(
      { a: "1.0.0", b: "1.0.0" },
      { update: () => moved({ a: "1.1.0", b: "1.2.0" }) },
    );
    const { results } = await run([plan("a", "1.0.0", "1.1.0"), plan("b", "1.0.0", "1.1.0")]);
    expect(steps).toEqual(["update a"]);
    expect(results.map(({ outcome, to }) => [outcome, to])).toEqual([
      ["updated", "1.1.0"],
      ["updated", "1.2.0"],
    ]);
  });

  it("tries one again once what held it back has moved", async () => {
    const { run, steps } = lab(
      { a: "1.0.0", b: "1.0.0" },
      {
        update: ([name = ""], versions) =>
          name === "a" && versions.b === "1.0.0" ? refused("a needs b") : moved({ [name]: "2.0.0" }),
      },
    );
    const { results } = await run([plan("a", "1.0.0", "2.0.0"), plan("b", "1.0.0", "2.0.0")]);
    expect(steps).toEqual(["update a", "update b", "update a"]);
    expect(results.every(({ outcome, reason }) => outcome === "updated" && reason === null)).toBe(true);
  });

  it("moves two that need each other in one step, and leaves out one that fails for a reason of its own", async () => {
    const { run, steps } = lab(
      { react: "18.0.0", "react-dom": "18.0.0", gone: "1.0.0" },
      {
        update: (names) =>
          names.includes("gone")
            ? refused("gone-1.1.0.tgz could not be downloaded")
            : names.length === 2
              ? moved({ react: "19.0.0", "react-dom": "19.0.0" })
              : refused(
                  names[0] === "react" ? "peer react@^18 from react-dom@18.0.0" : "peer react@^19 needed",
                ),
      },
    );
    const { results } = await run([
      plan("react", "18.0.0", "19.0.0", "^19.0.0"),
      plan("gone", "1.0.0", "1.1.0"),
      plan("react-dom", "18.0.0", "19.0.0", "^19.0.0"),
    ]);
    expect(steps).toEqual(["update react", "update gone", "update react-dom", "update react react-dom"]);
    expect(results.map(({ name, outcome }) => [name, outcome])).toEqual([
      ["react", "updated"],
      ["gone", "failed"],
      ["react-dom", "updated"],
    ]);
  });

  it("keeps the reason each was refused for when the step together is refused too", async () => {
    const { run } = lab(
      { a: "1.0.0", b: "1.0.0" },
      {
        update: (names) => refused(names.length === 2 ? "neither" : names[0] === "a" ? "needs b" : "needs a"),
      },
    );
    const { results } = await run([plan("a", "1.0.0", "2.0.0"), plan("b", "1.0.0", "2.0.0")]);
    expect(results.map(({ reason }) => reason)).toEqual(["needs b", "needs a"]);
  });

  it("tells a manager that kept the version it had from one that refused", async () => {
    const { run, steps } = lab(
      { a: "1.0.0" },
      { update: () => moved({}), explain: () => "site requires a (<1.1)" },
    );
    const { results } = await run([plan("a", "1.0.0", "1.1.0")]);
    expect(steps).toEqual(["update a"]);
    expect(results[0]).toMatchObject({ outcome: "unchanged", to: "1.0.0", reason: "site requires a (<1.1)" });
  });

  it("says why when one moved, though not as far as it was asked", async () => {
    const { run } = lab(
      { a: "1.0.0" },
      { update: () => moved({ a: "1.1.0" }), explain: () => "site requires a (<1.2)" },
    );
    const { results } = await run([plan("a", "1.0.0", "1.2.0")]);
    expect(results[0]).toMatchObject({ outcome: "updated", to: "1.1.0", reason: "site requires a (<1.2)" });
  });

  it("puts the project back when it is cancelled in the middle of one, and keeps what was done before", async () => {
    const started = lab(
      { a: "1.0.0", b: "1.0.0", c: "1.0.0" },
      {
        update: ([name = ""]) => moved({ [name]: "1.1.0" }),
        started: ([name]) => {
          if (name === "b") {
            started.controller.abort(new DOMException("The action was cancelled.", "AbortError"));
          }
        },
      },
    );
    const { results, stopped } = await started.run([
      plan("a", "1.0.0", "1.1.0"),
      plan("b", "1.0.0", "1.1.0"),
      plan("c", "1.0.0", "1.1.0"),
    ]);
    expect(stopped).toMatchObject({ name: "AbortError" });
    expect(started.steps).toEqual(["update a", "update b", "reinstall"]);
    expect(started.locked()).toEqual({ a: "1.1.0", b: "1.0.0", c: "1.0.0" });
    expect(results.map(({ outcome, reason }) => [outcome, reason])).toEqual([
      ["updated", null],
      ["skipped", null],
      ["skipped", null],
    ]);
  });

  it("stops when the packages can't be installed again, and says so", async () => {
    const { run, steps } = lab(
      { a: "1.0.0", b: "1.0.0" },
      {
        update: () => refused("The disk is full", { lock: { a: "2.0.0" } }),
        reinstall: () => refused("The disk is still full"),
      },
    );
    const { results, stopped } = await run([plan("a", "1.0.0", "2.0.0"), plan("b", "1.0.0", "2.0.0")]);
    expect(steps).toEqual(["update a", "reinstall"]);
    expect((stopped as Error).message).toBe(
      "manifest and lock are back as they were, but the packages they name could not be installed again: The disk is still full",
    );
    expect(results.map(({ outcome, reason }) => [outcome, reason])).toEqual([
      ["failed", "The disk is full"],
      ["skipped", null],
    ]);
  });

  it("stops at once when the box is gone, with nothing to put back", async () => {
    const { run, steps } = lab(
      { a: "1.0.0", b: "1.0.0" },
      {
        update: () => {
          throw conflict("box_not_running", "This box is not running.");
        },
      },
    );
    const { results, stopped } = await run([plan("a", "1.0.0", "2.0.0"), plan("b", "1.0.0", "2.0.0")]);
    expect(steps).toEqual(["update a"]);
    expect(stopped).toMatchObject({ code: "box_not_running" });
    expect(results.map(({ outcome }) => outcome)).toEqual(["skipped", "skipped"]);
  });

  it("takes a command that ran out of time for a failure of that package only", async () => {
    const { run, steps } = lab(
      { a: "1.0.0", b: "1.0.0" },
      {
        update: ([name = ""]) => {
          if (name === "a") {
            throw new Error("The command was stopped after running for 1800 seconds.");
          }
          return moved({ [name]: "2.0.0" });
        },
      },
    );
    const { results } = await run([plan("a", "1.0.0", "2.0.0"), plan("b", "1.0.0", "2.0.0")]);
    expect(steps).toEqual(["update a", "reinstall", "update b", "update a", "reinstall"]);
    expect(results.map(({ outcome, reason }) => [outcome, reason])).toEqual([
      ["failed", "The command was stopped after running for 1800 seconds."],
      ["updated", null],
    ]);
  });
});
