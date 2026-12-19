import { describe, expect, it } from "vitest";
import { conflict } from "../../../core/errors";
import type { Attempt, Manager, UpdateRequest } from "./manager";
import type { ProjectShell } from "./shell";
import { RecordedProject } from "./testing";
import { installationWarning, type PlannedUpdate, updatePackages } from "./update";

type Versions = Record<string, string>;

interface Behaviour {
  /** Decides what an update of these packages does. What it returns as `lock` is written before it ends. */
  update: (names: string[], versions: Versions) => Attempt & { lock?: Versions };
  /** Installs the project before its first update. */
  prepare?: () => Attempt;
  warnings?: { before: string; after: string; restored?: string; grouped?: string };
  reinstall?: () => Attempt;
  explain?: (name: string) => string | null;
  /** Called as each update starts. */
  started?: (names: string[]) => void;
}

/** A manager whose lock file is the list of versions, so each test can say exactly what it does. */
function lab(versions: Versions, behaviour: Behaviour) {
  const shell = new RecordedProject("lock", { manifest: "first", lock: JSON.stringify(versions) }, (cmd) => ({
    stderr: behaviour.warnings?.[cmd as "before" | "after" | "restored" | "grouped"],
  }));
  const locked = (): Versions => JSON.parse(shell.files.get("lock") ?? "{}") as Versions;
  const steps: string[] = [];
  const log: string[] = [];
  const controller = new AbortController();
  const manager: Manager = {
    id: behaviour.warnings?.restored === undefined ? "npm" : "yarn",
    label: "Lab",
    program: "lab",
    manifest: "manifest",
    locks: ["lock"],
    otherFiles: ["workspace"],
    check: async () => {
      throw new Error("Not part of an update.");
    },
    prepare: async (shell) => {
      if (behaviour.warnings) await shell.run(["before"]);
      return behaviour.prepare?.() ?? { ok: true, reason: null };
    },
    update: async (_shell: ProjectShell, requests: readonly UpdateRequest[]) => {
      if (behaviour.warnings)
        await _shell.run([
          requests.length > 1 && behaviour.warnings.grouped !== undefined ? "grouped" : "after",
        ]);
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
    reinstall: async (project) => {
      if (behaviour.warnings?.restored !== undefined) await project.run(["restored"]);
      steps.push("reinstall");
      return behaviour.reinstall?.() ?? { ok: true, reason: null };
    },
    explain: async (_shell, name) => behaviour.explain?.(name) ?? null,
  };
  const run = (plans: readonly PlannedUpdate[], { allowBrokenPatches = false } = {}) =>
    updatePackages(plans, {
      manager,
      shellFor: () => shell,
      signal: controller.signal,
      log: (line) => log.push(line),
      allowBrokenPatches,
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

describe("exact versions and peer requirements", () => {
  it("ignores old warnings but records and restores on new incorrect peers", async () => {
    const before = 'warning "core" has incorrect peer dependency "react@18".';
    const added = 'warning "core" has incorrect peer dependency "axios@1.20.0".';
    for (const after of [before, [before, added].join("\n")]) {
      const { run, locked } = lab(
        { one: "1.0.0" },
        { update: () => moved({ one: "1.2.0" }), warnings: { before, after } },
      );
      const { results } = await run([{ ...plan("one", "1.0.0", "1.2.0"), exact: true }]);
      expect(locked().one).toBe(after === before ? "1.2.0" : "1.0.0");
      expect(results[0]?.review).toEqual(after === before ? undefined : [added]);
    }
  });
  it.each([true, false])(
    "compares a skipped Yarn install with the restored lock before capping warnings (new peer: %s)",
    async (hasNewPeer) => {
      const restored = Array.from(
        { length: 80 },
        (_, i) => `warning "old${i}" has unmet peer dependency "other@1".`,
      ).join("\n");
      const extra = 'warning "core" has incorrect peer dependency "one@1.0.0".';
      const { run, locked, steps } = lab(
        { one: "1.0.0" },
        {
          update: () => moved({ one: "1.2.0" }),
          warnings: {
            before: "success Already up-to-date.",
            after: hasNewPeer ? restored + "\n" + extra : restored,
            restored,
          },
        },
      );
      const { results, stopped } = await run([{ ...plan("one", "1.0.0", "1.2.0"), exact: true }]);
      expect(stopped).toBeNull();
      expect(results[0]?.review).toEqual(hasNewPeer ? [extra] : undefined);
      expect(locked().one).toBe(hasNewPeer ? "1.0.0" : "1.2.0");
      expect(steps).toEqual(
        hasNewPeer ? ["update one", "reinstall"] : ["update one", "reinstall", "update one"],
      );
    },
  );
  it("clears provisional warnings when exact peers move together without conflicts", async () => {
    const { run } = lab(
      { one: "1.0.0", two: "1.0.0" },
      {
        update: (names) => moved(Object.fromEntries(names.map((name) => [name, "1.2.0"]))),
        warnings: {
          before: "",
          after: 'warning "core" has incorrect peer dependency "one@1.0.0".',
          grouped: "",
        },
      },
    );
    const { results } = await run(["one", "two"].map((n) => ({ ...plan(n, "1.0.0", "1.2.0"), exact: true })));
    expect(results.map((r) => [r.outcome, r.review])).toEqual([
      ["updated", undefined],
      ["updated", undefined],
    ]);
  });
  it("restores the last lock when an exact upgrade overshoots", async () => {
    const { run, locked } = lab({ one: "1.0.0" }, { update: () => moved({ one: "1.4.0" }) });
    const { results } = await run([{ ...plan("one", "1.0.0", "1.2.0"), exact: true }]);
    expect(locked()).toEqual({ one: "1.0.0" });
    expect(results[0]).toMatchObject({ outcome: "failed", reason: expect.stringContaining("1.2.0") });
  });
  it("notices changed peers and unapplied patches but not unrelated warnings", () => {
    expect(installationWarning('warning "core" has incorrect peer dependency "axios@1.2.0".')).toContain(
      "axios",
    );
    expect(installationWarning("unmet peer react@18")).toBeTruthy();
    expect(installationWarning("failed to apply patch fix.patch")).toBeTruthy();
    expect(installationWarning("deprecated module")).toBeNull();
  });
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
    const result = { from: "1.0.0", wanted: "1.1.0", to: "1.1.0", reason: null, brokenPatches: [] };
    expect(results).toEqual([
      { ...result, name: "a", outcome: "updated" },
      { ...result, name: "b", to: "1.0.0", outcome: "failed", reason: "b needs more" },
      { ...result, name: "c", outcome: "updated" },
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

  it("puts back what else an update changed, in a project that has such a file", async () => {
    const { run, shell } = lab(
      { a: "1.0.0" },
      {
        update: () => {
          shell.files.set("workspace", "overrides: changed");
          return refused("No such version");
        },
      },
    );
    await run([plan("a", "1.0.0", "2.0.0", "^2.0.0")]);
    // It had none, and one that its manager made is not the panel's to take away.
    expect(shell.files.get("workspace")).toBe("overrides: changed");

    shell.files.set("workspace", "overrides: first");
    await run([plan("a", "1.0.0", "2.0.0", "^2.0.0")]);
    expect(shell.files.get("workspace")).toBe("overrides: first");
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

describe("a project that can't be installed as it is", () => {
  it("is left alone, and no package takes the blame for it", async () => {
    const { run, steps } = lab(
      { a: "1.0.0", b: "1.0.0" },
      { update: () => moved({}), prepare: () => refused("It asks for another Node.js.") },
    );
    const { results, stopped } = await run([plan("a", "1.0.0", "1.1.0"), plan("b", "1.0.0", "1.1.0")]);
    expect(steps).toEqual([]);
    expect((stopped as Error).message).toBe(
      "Nothing was updated: the project can't be installed in this box as it is.\nIt asks for another Node.js.",
    );
    expect(results.map(({ outcome, to, reason }) => [outcome, to, reason])).toEqual([
      ["skipped", "1.0.0", null],
      ["skipped", "1.0.0", null],
    ]);
  });
});

describe("the patches a project keeps for its packages", () => {
  const PATCH = "patches/a+1.0.0.patch";
  /** Whether the patch of `a` applies is a matter of the version it is at. */
  const patched = (versions: Versions, rest: Partial<Behaviour> = {}) =>
    lab(versions, {
      update: ([name = ""], now) => ({
        ...moved({ [name]: "2.0.0" }),
        brokenPatches: name === "a" || now.a === "2.0.0" ? [PATCH] : [],
      }),
      ...rest,
    });

  it("refuse an update that would leave one of them without effect, and no other", async () => {
    const { run, steps, log, locked } = patched({ a: "1.0.0", b: "1.0.0" });
    const { results } = await run([plan("a", "1.0.0", "2.0.0"), plan("b", "1.0.0", "2.0.0")]);
    expect(results).toMatchObject([
      {
        name: "a",
        to: "1.0.0",
        outcome: "failed",
        brokenPatches: [PATCH],
        reason: `${PATCH} no longer applies after this update, so the change it makes to a package would be lost.`,
      },
      { name: "b", to: "2.0.0", outcome: "updated", brokenPatches: [], reason: null },
    ]);
    expect(locked()).toEqual({ a: "1.0.0", b: "2.0.0" });
    // Installed again, which applies the patch again too, and not tried a second time once `b` has moved.
    expect(steps).toEqual(["update a", "reinstall", "update b"]);
    expect(log).toContain("  The project is as it was before");
  });

  it("are said to be made again when the update is kept anyway, and stop no later one", async () => {
    const { run, log } = patched({ a: "1.0.0", b: "1.0.0" });
    const { results } = await run([plan("a", "1.0.0", "2.0.0"), plan("b", "1.0.0", "2.0.0")], {
      allowBrokenPatches: true,
    });
    expect(results).toMatchObject([
      { name: "a", to: "2.0.0", outcome: "updated", brokenPatches: [PATCH], reason: null },
      { name: "b", to: "2.0.0", outcome: "updated", brokenPatches: [], reason: null },
    ]);
    expect(log).toContain(`  To be made again, as they no longer apply: ${PATCH}`);
  });

  it("blame no update when they already did not apply before it", async () => {
    const { run, log } = patched(
      { a: "2.0.0", b: "1.0.0" },
      { prepare: () => ({ ok: true, reason: null, brokenPatches: [PATCH] }) },
    );
    const { results } = await run([plan("b", "1.0.0", "2.0.0")]);
    expect(results).toMatchObject([{ name: "b", to: "2.0.0", outcome: "updated", brokenPatches: [] }]);
    expect(log).toContain(`  These patches already don't apply: ${PATCH}`);
  });

  it("say why when one was not even tried", async () => {
    const { run } = lab(
      { a: "1.0.0" },
      {
        update: () => ({
          ...moved({ a: "2.0.0" }),
          brokenPatches: [PATCH],
          untriedPatches: new Map([[PATCH, "It could not be downloaded."]]),
        }),
      },
    );
    const { results } = await run([plan("a", "1.0.0", "2.0.0")]);
    expect(results[0]?.reason).toMatch(/ no longer applies after .+\nIt could not be downloaded\.$/);
  });

  it("are each named when an update costs several", async () => {
    const { run } = lab(
      { a: "1.0.0" },
      { update: () => ({ ...moved({ a: "2.0.0" }), brokenPatches: [PATCH, "patches/b+1.0.0.patch"] }) },
    );
    const { results } = await run([plan("a", "1.0.0", "2.0.0")]);
    expect(results[0]?.reason).toBe(
      "These patches no longer apply after this update, so the changes they make to packages would be lost: patches/a+1.0.0.patch, patches/b+1.0.0.patch",
    );
  });
});
