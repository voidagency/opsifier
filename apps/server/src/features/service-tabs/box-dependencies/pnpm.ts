import { type DependencyAdvisory, type DependencyPackage, isPackageName } from "@opsifier/contract";
import { z } from "zod";
import { updatesWith } from "./javascript-updates";
import { type Manager, OUT_OF_MEMORY } from "./manager";
import { PACKAGE_JSON, readPackageJson } from "./manifest";
import { type ProjectShell, textOf, wasKilled } from "./shell";
import { clip, jsonIn, reasonOf, severityOf, webLink } from "./text";
import { beyondReach, isNewer } from "./versions";

const MAX_VERSION = 100;
const MAX_TEXT = 300;

/** Without it, pnpm does nothing at all for a project it believes is up to date, the project's own scripts included. */
const WHOLE = "--config.optimistic-repeat-install=false";

const text = z.string().optional().catch(undefined);

const outdatedEntry = z.object({
  latest: z.string(),
  wanted: z.string(),
  isDeprecated: z.boolean().optional().catch(undefined),
  dependencyType: z.enum(["dependencies", "devDependencies", "optionalDependencies"]),
});
type OutdatedEntry = z.infer<typeof outdatedEntry>;

const listed = z.record(z.string(), z.object({ version: z.string() }).nullable().catch(null));
const listedProjects = z.array(
  z.object({
    dependencies: listed.optional().catch(undefined),
    devDependencies: listed.optional().catch(undefined),
    optionalDependencies: listed.optional().catch(undefined),
  }),
);

const advisory = z.object({
  id: z.union([z.string(), z.number()]).optional().catch(undefined),
  title: text,
  module_name: z.string(),
  cves: z.array(z.string()).optional().catch(undefined),
  github_advisory_id: text,
  vulnerable_versions: text,
  severity: text,
  url: text,
  findings: z
    .array(z.object({ version: text }))
    .optional()
    .catch(undefined),
});
/** The report pnpm and Yarn both make of npm's older audit, whole for one and in lines for the other. */
const auditReport = z.object({ advisories: z.record(z.string(), z.unknown()) });
const failure = z.object({ error: z.object({ code: text, message: text }) });

const NOISE =
  /^(?:This error happened while|If you need the full list|No authorization header was set|For help, run)/;

const STARTS_ERROR = /^\s*(?:Error:\s+)?(ERR_PNPM_\w+|ERROR)(?:\s|$)/;

/** From version 11 on, pnpm draws what led to an error, and folds each sentence at 80 columns. */
const DRAWN = /^\s*(×|├─▶|╰─▶|help:)\s*(.*)$/;
const DOING = "×";

/** The sentences of a drawn error: its causes, or what pnpm was doing when it gives none. */
function undrawn(lines: readonly string[]): string[] {
  const sentences: Array<{ mark: string; text: string }> = [];
  for (const line of lines) {
    const [, mark, start = ""] = DRAWN.exec(line) ?? [];
    const last = sentences.at(-1);
    if (mark !== undefined) {
      sentences.push({ mark, text: start });
    } else if (last !== undefined) {
      const rest = line.replace(/^[\s│]+/, "");
      if (rest === "") {
        sentences.push({ mark: last.mark, text: "" });
      } else {
        // A path is cut after one of these, where a sentence is cut at a space.
        last.text += last.text === "" || /[-/]$/.test(last.text) ? rest : ` ${rest}`;
      }
    }
  }
  const causes = sentences.filter(({ mark }) => mark !== DOING && mark !== "help:");
  const said = (causes.length > 0 ? sentences.filter(({ mark }) => mark !== DOING) : sentences).filter(
    ({ text }) => text !== "" && !NOISE.test(text),
  );
  return (
    said
      .map(({ mark, text }) => ({ mark, text: text.replace(/\s*Other releases are:.*$/, "").trim() }))
      // A cause that only repeats the end of the one before it.
      .filter(({ text }, index) => !said.slice(0, index).some((before) => before.text.includes(text)))
      .map(({ mark, text }) => (mark === "help:" ? `${mark} ${text}` : text))
  );
}

/** What pnpm says it could not do. It says so on its standard output, after what it was doing. */
export function pnpmReason(tail: readonly string[]): readonly string[] {
  const from = tail.findIndex((line) => STARTS_ERROR.test(line));
  const said = from === -1 ? tail.slice(-4) : tail.slice(from);
  if (said.slice(1).some((line) => DRAWN.test(line))) {
    const [first = "", ...rest] = said;
    return [first.replace(/^\s*Error:\s+/, "").trim(), ...undrawn(rest)];
  }
  return said.map((line) => line.trim()).filter((line) => !NOISE.test(line));
}

export interface KnownAdvisory {
  advisory: DependencyAdvisory;
  /** The versions it was found in here. */
  found: string[];
}

export function readOldAdvisory(value: unknown): KnownAdvisory | null {
  const entry = advisory.safeParse(value);
  if (!entry.success || !isPackageName("npm", entry.data.module_name)) {
    return null;
  }
  const { data } = entry;
  const id = clip(data.cves?.[0], 60) ?? clip(data.github_advisory_id, 60) ?? clip(String(data.id ?? ""), 60);
  return id === null
    ? null
    : {
        advisory: {
          id,
          packageName: data.module_name,
          severity: severityOf(data.severity),
          title: clip(data.title, MAX_TEXT),
          affected: clip(data.vulnerable_versions, MAX_TEXT),
          url: webLink(data.url),
        },
        found: (data.findings ?? []).flatMap(({ version }) => clip(version, MAX_VERSION) ?? []),
      };
}

/** The versions each vulnerable package was found in, for those nothing else says the version of. */
export function versionsFound(known: readonly KnownAdvisory[]): Map<string, string> {
  const versions = new Map<string, Set<string>>();
  for (const { advisory: entry, found } of known) {
    versions.set(entry.packageName, new Set([...(versions.get(entry.packageName) ?? []), ...found]));
  }
  return new Map(
    [...versions].flatMap(([name, found]) => {
      const version = clip([...found].sort((a, b) => (isNewer(a, b) ? 1 : -1)).join(", "), MAX_VERSION);
      return version === null ? [] : [[name, version]];
    }),
  );
}

async function askOutdated(shell: ProjectShell, flags: readonly string[]) {
  // Ends with 1 as soon as anything is outdated, so only its answer says whether it worked.
  const run = await shell.ask(["pnpm", "outdated", ...flags, "--format", "json"]);
  const output = run.stdout.toString("utf8");
  const answer = output.trim() === "" && run.exitCode === 0 ? {} : jsonIn(output);
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) {
    const reason = wasKilled(run)
      ? OUT_OF_MEMORY
      : reasonOf(pnpmReason([...output.split("\n"), ...run.tail]));
    return { outdated: null, reason: reason ?? "" };
  }
  const outdated = new Map<string, OutdatedEntry>();
  for (const [name, item] of Object.entries(answer)) {
    // Newer versions also list runtimes, package managers and workflow actions here.
    const entry = outdatedEntry.safeParse(item);
    if (entry.success && isPackageName("npm", name)) {
      outdated.set(name, entry.data);
    }
  }
  return { outdated, reason: null };
}

async function listVersions(shell: ProjectShell): Promise<Map<string, string>> {
  const run = await shell.ask(["pnpm", "list", "--json", "--depth", "0"]);
  const parsed = listedProjects.safeParse(jsonIn(run.stdout.toString("utf8")));
  const [project] = parsed.success ? parsed.data : [];
  return new Map(
    [project?.dependencies, project?.devDependencies, project?.optionalDependencies].flatMap((list) =>
      Object.entries(list ?? {}).flatMap(([name, entry]) =>
        entry === null ? [] : [[name, entry.version.slice(0, MAX_VERSION)] as const],
      ),
    ),
  );
}

export const pnpm: Manager = {
  id: "pnpm",
  label: "pnpm",
  program: "pnpm",
  manifest: PACKAGE_JSON,
  locks: ["pnpm-lock.yaml"],

  async check(shell) {
    const wanted = readPackageJson(await textOf(shell, PACKAGE_JSON));
    const newest = await askOutdated(shell, []);
    if (newest.outdated === null) {
      return {
        problem: { code: "failed", detail: newest.reason },
        directCount: wanted.size,
        packages: [],
        advisories: [],
        advisoriesProblem: null,
      };
    }
    const allowed = await askOutdated(shell, ["--compatible"]);

    const audit = await shell.ask(["pnpm", "audit", "--json"]);
    const output = audit.stdout.toString("utf8");
    const answer = jsonIn(output);
    const report = auditReport.safeParse(answer);
    const known = report.success
      ? Object.values(report.data.advisories).flatMap((item) => readOldAdvisory(item) ?? [])
      : [];
    const auditFailure = failure.safeParse(answer);
    const auditReason = auditFailure.success
      ? clip(auditFailure.data.error.message ?? auditFailure.data.error.code, MAX_TEXT)
      : reasonOf(pnpmReason([...output.split("\n"), ...audit.tail]));

    const found = versionsFound(known);
    const installed = known.some(({ advisory: { packageName } }) => wanted.has(packageName))
      ? await listVersions(shell)
      : new Map<string, string>();
    const packages: DependencyPackage[] = [];
    for (const name of new Set([...newest.outdated.keys(), ...found.keys()])) {
      const direct = wanted.get(name);
      const entry = newest.outdated.get(name);
      const current = clip(entry?.wanted, MAX_VERSION) ?? installed.get(name) ?? found.get(name);
      if (current === undefined) {
        continue;
      }
      const constraint = direct?.constraint ?? null;
      const within = clip(allowed.outdated?.get(name)?.latest, MAX_VERSION);
      const compatible = within !== null && isNewer(within, current) ? within : null;
      packages.push({
        name,
        direct: direct !== undefined,
        development: direct?.development ?? false,
        constraint,
        current,
        compatible,
        latest: beyondReach(clip(entry?.latest, MAX_VERSION), { constraint, current, compatible }),
        deprecated: entry?.isDeprecated === true ? { message: null, replacement: null } : null,
      });
    }
    return {
      problem: allowed.outdated === null ? { code: "failed", detail: allowed.reason } : null,
      directCount: wanted.size,
      packages,
      advisories: known.map((entry) => entry.advisory),
      advisoriesProblem: report.success ? null : (auditReason ?? ""),
    };
  },

  ...updatesWith({
    id: "pnpm",
    install: ["pnpm", "install", "--no-frozen-lockfile", WHOLE],
    restore: ["pnpm", "install", WHOLE],
    // Saving would rewrite the ranges of the manifest, which already allow what is asked.
    upgrade: (names) => ["pnpm", "update", ...names, "--no-save"],
    reason: pnpmReason,
    undoes: false,
    async locked(shell, names) {
      const installed = await listVersions(shell);
      return new Map(
        names.flatMap((name) => {
          const version = installed.get(name);
          return version === undefined ? [] : [[name, version]];
        }),
      );
    },
  }),
};
