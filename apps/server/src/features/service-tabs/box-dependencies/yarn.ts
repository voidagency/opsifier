import { type DependencyPackage, isPackageName } from "@opsifier/contract";
import { z } from "zod";
import { attemptOf, type Manager, OUT_OF_MEMORY, unsettledBy } from "./manager";
import { readPackageJson } from "./manifest";
import { type KnownAdvisory, readOldAdvisory, versionsFound } from "./pnpm";
import { wasKilled } from "./shell";
import { clip, jsonIn, reasonOf } from "./text";
import { beyondReach, isNewer } from "./versions";

const MAX_VERSION = 100;

const CHANGE = ["--non-interactive", "--no-progress"];

/** Yarn 1 answers one JSON value per line, each saying what it is. */
const message = z.object({ type: z.string(), data: z.unknown() });
const table = z.object({ head: z.array(z.string()), body: z.array(z.array(z.string())) });
const auditLine = z.object({ advisory: z.unknown() });

const messagesIn = (output: string): Array<z.infer<typeof message>> =>
  output.split("\n").flatMap((line) => {
    const parsed = message.safeParse(line.trim() === "" ? null : jsonIn(line));
    return parsed.success ? [parsed.data] : [];
  });

const errorsIn = (lines: readonly string[]): string[] =>
  messagesIn(lines.join("\n")).flatMap(({ type, data }) =>
    type === "error" && typeof data === "string" ? [data.split("\n")[0] ?? ""] : [],
  );

/** What Yarn says it could not do, without the trace of its own code. */
export function yarnReason(tail: readonly string[]): readonly string[] {
  const said = tail.filter((line) => line.startsWith("error ")).map((line) => line.slice("error ".length));
  return said.length > 0 ? said : tail.filter((line) => !/^(?:info |\s+at )/.test(line)).slice(-4);
}

interface Row {
  current: string;
  wanted: string;
  latest: string;
}

export function readOutdatedTable(output: string): Map<string, Row> {
  const rows = new Map<string, Row>();
  for (const { type, data } of messagesIn(output)) {
    const parsed = type === "table" ? table.safeParse(data) : null;
    if (parsed?.success !== true) {
      continue;
    }
    const at = (title: string) => parsed.data.head.indexOf(title);
    for (const row of parsed.data.body) {
      const [name, current, wanted, latest] = ["Package", "Current", "Wanted", "Latest"].map(
        (title) => row[at(title)],
      );
      if (
        name !== undefined &&
        current !== undefined &&
        wanted !== undefined &&
        latest !== undefined &&
        isPackageName("npm", name)
      ) {
        rows.set(name, { current, wanted, latest });
      }
    }
  }
  return rows;
}

/** The version each `name@range` is locked to, from a `yarn.lock` of Yarn 1. */
export function readYarnLock(raw: string): Map<string, string> {
  const versions = new Map<string, string>();
  let patterns: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (/^\S.*:$/.test(line) && !line.startsWith("#")) {
      patterns = line
        .slice(0, -1)
        .split(", ")
        .map((pattern) => pattern.replace(/^"|"$/g, ""));
      continue;
    }
    const version = /^ {2}version "?([^"\s]+)"?$/.exec(line)?.[1];
    if (version !== undefined) {
      for (const pattern of patterns) {
        versions.set(pattern, version.slice(0, MAX_VERSION));
      }
    }
  }
  return versions;
}

export const yarn: Manager = {
  id: "yarn",
  label: "Yarn",
  program: "yarn",
  manifest: "package.json",
  locks: ["yarn.lock"],

  async check(shell) {
    const wanted = readPackageJson((await shell.read("package.json"))?.toString("utf8") ?? "");
    const nothing = {
      directCount: wanted.size,
      packages: [],
      advisories: [],
      advisoriesProblem: null,
    };
    // A project can bring its own Yarn, and from version 2 on it shares little but the name.
    const version = clip((await shell.ask(["yarn", "--version"])).stdout.toString("utf8"), 40);
    if (version !== null && !version.startsWith("1.")) {
      return { ...nothing, problem: { code: "unsupported", detail: `Yarn ${version}` } };
    }

    // Ends with 1 as soon as anything is outdated, so only its answer says whether it worked.
    const outdated = await shell.ask(["yarn", "outdated", "--json"]);
    const output = outdated.stdout.toString("utf8");
    const rows = readOutdatedTable(output);
    const refused = errorsIn([...output.split("\n"), ...outdated.tail]);
    if (wasKilled(outdated) || (rows.size === 0 && refused.length > 0)) {
      const detail = wasKilled(outdated) ? OUT_OF_MEMORY : (reasonOf(refused) ?? "");
      return { ...nothing, problem: { code: "failed", detail } };
    }

    const audit = await shell.ask(["yarn", "audit", "--json"]);
    const lines = messagesIn(audit.stdout.toString("utf8"));
    const known = new Map<string, KnownAdvisory>();
    for (const { type, data } of lines) {
      // The same advisory comes once for each way that leads to the package.
      const line = type === "auditAdvisory" ? auditLine.safeParse(data) : null;
      const entry = line?.success === true ? readOldAdvisory(line.data.advisory) : null;
      if (entry !== null) {
        known.set(`${entry.advisory.id} ${entry.advisory.packageName}`, entry);
      }
    }
    const audited = lines.some(({ type }) => type === "auditSummary");

    const found = versionsFound([...known.values()]);
    const locked = readYarnLock((await shell.read(shell.lock))?.toString("utf8") ?? "");
    const packages: DependencyPackage[] = [];
    for (const name of new Set([...rows.keys(), ...found.keys()])) {
      const direct = wanted.get(name);
      const row = rows.get(name);
      const constraint = direct?.constraint ?? null;
      const current =
        clip(row?.current, MAX_VERSION) ?? locked.get(`${name}@${constraint}`) ?? found.get(name);
      if (current === undefined) {
        continue;
      }
      const compatible = row !== undefined && isNewer(row.wanted, current) ? row.wanted : null;
      packages.push({
        name,
        direct: direct !== undefined,
        development: direct?.development ?? false,
        constraint,
        current,
        compatible: clip(compatible, MAX_VERSION),
        latest: beyondReach(clip(row?.latest, MAX_VERSION), { constraint, current, compatible }),
        deprecated: null,
      });
    }
    return {
      problem: null,
      directCount: wanted.size,
      packages,
      advisories: [...known.values()].map(({ advisory }) => advisory),
      advisoriesProblem: audited
        ? null
        : (reasonOf(errorsIn([...audit.stdout.toString("utf8").split("\n"), ...audit.tail])) ?? ""),
    };
  },

  async update(shell, requests) {
    // With a range it writes that range in the manifest, and without one it stays within the range there is.
    const packages = requests.map(({ name, range }) => (range === null ? name : `${name}@${range}`));
    return unsettledBy(attemptOf(await shell.run(["yarn", "upgrade", ...packages, ...CHANGE]), yarnReason));
  },

  async versions(shell, names) {
    const wanted = readPackageJson((await shell.read("package.json"))?.toString("utf8") ?? "");
    const locked = readYarnLock((await shell.read(shell.lock))?.toString("utf8") ?? "");
    return new Map(
      names.flatMap((name) => {
        const version = locked.get(`${name}@${wanted.get(name)?.constraint}`);
        return version === undefined ? [] : [[name, version]];
      }),
    );
  },

  async reinstall(shell) {
    return attemptOf(await shell.run(["yarn", "install", ...CHANGE]), yarnReason);
  },

  explain: async () => null,
};
