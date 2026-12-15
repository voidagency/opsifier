import { type DependencyAdvisory, type DependencyPackage, isPackageName } from "@opsifier/contract";
import { z } from "zod";
import { attemptOf, type Manager, OUT_OF_MEMORY } from "./manager";
import { readPackageJson } from "./manifest";
import { type ProjectShell, wasKilled } from "./shell";
import { clip, jsonIn, reasonOf, severityOf, webLink } from "./text";
import { beyondReach, isNewer } from "./versions";

const MAX_VERSION = 100;
const MAX_TEXT = 300;
/** Packages asked about by name, for those brought in by others that have a known vulnerability. */
const MAX_ASKED_BY_NAME = 100;

const CHANGE = ["--no-audit", "--no-fund", "--no-progress"];

const text = z.string().optional().catch(undefined);

const failure = z.object({
  message: text,
  error: z.object({ summary: text, detail: text }).optional().catch(undefined),
});

const outdatedEntry = z.object({ current: text, wanted: z.string(), latest: z.string() });
type OutdatedEntry = z.infer<typeof outdatedEntry>;

const lockedPackage = z.object({
  version: text,
  dev: z.boolean().optional().catch(undefined),
  deprecated: text,
});
type LockedPackage = z.infer<typeof lockedPackage>;
interface OldLockedPackage {
  version?: string | undefined;
  dev?: boolean | undefined;
  dependencies?: Record<string, OldLockedPackage> | undefined;
}
const oldLockedPackage: z.ZodType<OldLockedPackage> = z.lazy(() =>
  z.object({
    version: text,
    dev: z.boolean().optional().catch(undefined),
    dependencies: z.record(z.string(), oldLockedPackage).optional().catch(undefined),
  }),
);
const lockFile = z.object({
  packages: z.record(z.string(), z.unknown()).optional().catch(undefined),
  dependencies: z.record(z.string(), oldLockedPackage).optional().catch(undefined),
});

const advisory = z.object({
  source: z.union([z.string(), z.number()]).optional().catch(undefined),
  name: text,
  title: text,
  url: text,
  severity: text,
  range: text,
});
const auditReport = z.object({
  vulnerabilities: z.record(z.string(), z.object({ via: z.array(z.unknown()).catch([]) })),
});

/** Every copy of a package in the tree, by where it is, the project's own first. */
export interface NpmLock {
  copies: Map<string, Array<{ path: string } & LockedPackage>>;
}

const INSTALLED = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/;

export function readNpmLock(raw: string): NpmLock {
  const copies: NpmLock["copies"] = new Map();
  const add = (path: string, entry: LockedPackage) => {
    const name = INSTALLED.exec(path)?.[1];
    if (name !== undefined && entry.version !== undefined && isPackageName("npm", name)) {
      copies.set(name, [...(copies.get(name) ?? []), { path, ...entry }]);
    }
  };
  const parsed = lockFile.safeParse(jsonIn(raw));
  if (parsed.success && parsed.data.packages !== undefined) {
    for (const [path, value] of Object.entries(parsed.data.packages)) {
      const entry = lockedPackage.safeParse(value);
      if (entry.success) {
        add(path, entry.data);
      }
    }
  } else if (parsed.success) {
    // The format of npm 6 and before, which has a tree instead of paths.
    const walk = (list: Record<string, OldLockedPackage> | undefined, under: string) => {
      for (const [name, { version, dev, dependencies }] of Object.entries(list ?? {})) {
        const path = `${under}node_modules/${name}`;
        add(path, { version, dev, deprecated: undefined });
        walk(dependencies, `${path}/`);
      }
    };
    walk(parsed.data.dependencies, "");
  }
  for (const list of copies.values()) {
    list.sort((a, b) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path));
  }
  return { copies };
}

/**
 * The version of a package in a project. One the project asks for is the one at the top of the tree.
 * One brought in by others can be there several times, and is at all of those versions.
 */
export function npmVersion(lock: NpmLock, name: string, direct: boolean): string | null {
  const copies = lock.copies.get(name) ?? [];
  const top = copies.find(({ path }) => path === `node_modules/${name}`);
  if (direct || copies.length === 0) {
    return top?.version?.slice(0, MAX_VERSION) ?? null;
  }
  const versions = [...new Set(copies.map(({ version }) => version ?? ""))].sort((a, b) =>
    isNewer(a, b) ? 1 : -1,
  );
  return clip(versions.join(", "), MAX_VERSION);
}

/** What npm says it could not do, without where it wrote its log or the trace of its own code. */
const NPM_LINE = /^npm (?:error|ERR!) ?/;
const NPM_NOISE =
  /^(?:code |errno |syscall |A complete log of this run|For a full report see|\s*at |404\s*$|\d+ Note that you can|\d+ tarball, folder)/;

export function npmReason(tail: readonly string[]): readonly string[] {
  const said = tail.filter((line) => NPM_LINE.test(line)).map((line) => line.replace(NPM_LINE, ""));
  return (said.length > 0 ? said : tail.slice(-4)).filter((line) => !NPM_NOISE.test(line));
}

/** The error npm puts in place of the JSON it was asked for. */
function failureIn(value: unknown): string | null {
  const parsed = failure.safeParse(value);
  if (!parsed.success) {
    return null;
  }
  const { message, error } = parsed.data;
  return reasonOf([message, error?.summary, error?.detail].flatMap((part) => part?.split("\n") ?? []));
}

function outdatedOf(value: unknown): Map<string, OutdatedEntry[]> | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const found = new Map<string, OutdatedEntry[]>();
  let unread = 0;
  for (const [name, entries] of Object.entries(value)) {
    // A package in several places, or in several of a project's workspaces, comes as a list.
    for (const item of Array.isArray(entries) ? entries : [entries]) {
      const entry = outdatedEntry.safeParse(item);
      if (entry.success && isPackageName("npm", name)) {
        found.set(name, [...(found.get(name) ?? []), entry.data]);
      } else {
        unread += 1;
      }
    }
  }
  return found.size === 0 && unread > 0 ? null : found;
}

async function askOutdated(shell: ProjectShell, names: readonly string[]) {
  // Ends with 1 as soon as anything is outdated, so only its answer says whether it worked.
  const run = await shell.ask(["npm", "outdated", "--json", ...names]);
  const answer = jsonIn(run.stdout.toString("utf8") || "{}");
  const outdated = wasKilled(run) ? null : outdatedOf(answer);
  return {
    outdated,
    reason: outdated !== null ? null : wasKilled(run) ? OUT_OF_MEMORY : (failureIn(answer) ?? ""),
  };
}

export function readNpmAdvisories(value: unknown): DependencyAdvisory[] | null {
  const parsed = auditReport.safeParse(value);
  if (!parsed.success) {
    return null;
  }
  const found = new Map<string, DependencyAdvisory>();
  for (const [name, { via }] of Object.entries(parsed.data.vulnerabilities)) {
    for (const item of via) {
      // A name instead of an advisory is a package it depends on, which has its own entry.
      const entry = advisory.safeParse(item);
      if (!entry.success || typeof item !== "object") {
        continue;
      }
      const url = webLink(entry.data.url);
      const id = clip(/GHSA-[\w-]+/i.exec(url ?? "")?.[0] ?? String(entry.data.source ?? ""), 60);
      const packageName = entry.data.name ?? name;
      if (id !== null && isPackageName("npm", packageName)) {
        found.set(`${id} ${packageName}`, {
          id,
          packageName,
          severity: severityOf(entry.data.severity),
          title: clip(entry.data.title, MAX_TEXT),
          affected: clip(entry.data.range, MAX_TEXT),
          url,
        });
      }
    }
  }
  return [...found.values()];
}

const fileOf = async (shell: ProjectShell, file: string): Promise<string> =>
  (await shell.read(file))?.toString("utf8") ?? "";

export const npm: Manager = {
  id: "npm",
  label: "npm",
  program: "npm",
  manifest: "package.json",
  locks: ["package-lock.json", "npm-shrinkwrap.json"],

  async check(shell) {
    const wanted = readPackageJson(await fileOf(shell, "package.json"));
    const lock = readNpmLock(await fileOf(shell, shell.lock));
    const { outdated, reason } = await askOutdated(shell, []);
    if (outdated === null) {
      return {
        problem: { code: "failed", detail: reason ?? "" },
        directCount: wanted.size,
        packages: [],
        advisories: [],
        advisoriesProblem: null,
      };
    }

    const audit = await shell.ask(["npm", "audit", "--json"]);
    const auditAnswer = jsonIn(audit.stdout.toString("utf8"));
    const advisories = readNpmAdvisories(auditAnswer);

    // Asked without names, npm only compares what the project asks for itself.
    const broughtIn = [...new Set((advisories ?? []).map(({ packageName }) => packageName))].filter(
      (name) => !wanted.has(name) && lock.copies.has(name),
    );
    const indirect =
      broughtIn.length === 0
        ? null
        : (await askOutdated(shell, broughtIn.slice(0, MAX_ASKED_BY_NAME))).outdated;

    const packages: DependencyPackage[] = [];
    for (const [name, copies] of lock.copies) {
      const direct = wanted.get(name);
      const current = npmVersion(lock, name, direct !== undefined);
      if (current === null) {
        continue;
      }
      const entries = (direct === undefined ? indirect : outdated)?.get(name) ?? [];
      // Compared with the lock file's versions, which are there before anything is installed.
      const locked = new Set(copies.map(({ version }) => version));
      const move = entries.find((entry) =>
        direct === undefined
          ? locked.has(entry.current ?? "") && isNewer(entry.wanted, entry.current ?? "")
          : isNewer(entry.wanted, current),
      );
      const compatible = clip(move?.wanted, MAX_VERSION);
      const constraint = direct?.constraint ?? null;
      const message = copies
        .map(({ deprecated }) => clip(deprecated, MAX_TEXT))
        .find((said) => said !== null);
      packages.push({
        name,
        direct: direct !== undefined,
        development: direct?.development ?? copies.every(({ dev }) => dev === true),
        constraint,
        current,
        compatible,
        latest: beyondReach(clip(entries[0]?.latest, MAX_VERSION), { constraint, current, compatible }),
        deprecated: message === undefined || message === null ? null : { message, replacement: null },
      });
    }
    return {
      problem: wanted.size > 0 && !(await isInstalled(shell)) ? { code: "not_installed", detail: "" } : null,
      directCount: wanted.size,
      packages,
      advisories: advisories ?? [],
      advisoriesProblem: advisories === null ? (failureIn(auditAnswer) ?? "") : null,
    };
  },

  async update(shell, requests) {
    const ranged = requests.flatMap(({ name, range }) => (range === null ? [] : [`${name}@${range}`]));
    if (ranged.length > 0) {
      // Without being told which, npm leaves each package in the list it is in.
      const installed = attemptOf(await shell.run(["npm", "install", ...ranged, ...CHANGE]), npmReason);
      if (!installed.ok) {
        return installed;
      }
    }
    const names = requests.filter(({ range }) => range === null).map(({ name }) => name);
    return names.length === 0
      ? { ok: true, reason: null }
      : attemptOf(await shell.run(["npm", "update", ...names, ...CHANGE]), npmReason);
  },

  async versions(shell, names) {
    const wanted = readPackageJson(await fileOf(shell, "package.json"));
    const lock = readNpmLock(await fileOf(shell, shell.lock));
    return new Map(
      names.flatMap((name) => {
        const version = npmVersion(lock, name, wanted.has(name));
        return version === null ? [] : [[name, version]];
      }),
    );
  },

  async reinstall(shell) {
    return attemptOf(await shell.run(["npm", "install", ...CHANGE]), npmReason);
  },

  explain: async () => null,
};

/** Whether the project's packages are there at all. */
export async function isInstalled(shell: ProjectShell): Promise<boolean> {
  return (await shell.ask(["sh", "-c", "[ -d node_modules ]"])).exitCode === 0;
}
