import { ClientError, type ServiceRef } from "@opsifier/client";
import {
  type BoxDependencies,
  type DependencyPackage,
  type DependencyProject,
  type DependencyUpdateResult,
  dependencyManagers,
  MAX_DEPENDENCY_UPDATES,
  VULNERABILITY_SEVERITIES,
} from "@opsifier/contract";
import { formatTime, renderTable } from "./format";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  detachOption,
  type Form,
  followed,
  label,
  namesFlag,
  onlyService,
  runForm,
  textFlag,
  usage,
} from "./shared";
import { workspaceFolderFrom, workspacePath } from "./workspace";

/** The packages of the projects in a box's workspace: what the last check found, and updating them. */

const placeOf = ({ folder, manager }: Pick<DependencyProject, "folder" | "manager">): string =>
  `${workspacePath(folder)} (${manager})`;

/** The packages of a project with a known vulnerability, at the version it has. */
const vulnerableIn = ({ packages, advisories }: DependencyProject): DependencyPackage[] =>
  packages.filter(({ name, direct, copies }) =>
    advisories.some(
      (issue) =>
        issue.packageName === name &&
        (!direct ||
          !copies?.some((c) => c.advisories.includes(issue.id)) ||
          copies.some((c) => c.direct && c.advisories.includes(issue.id))),
    ),
  );

/** What there is to know about a package besides its versions: advisories first, then who stands behind it. */
function noteOf({ t }: CommandContext, project: DependencyProject, found: DependencyPackage): string {
  const advisories = project.advisories.filter(
    (issue) =>
      issue.packageName === found.name &&
      (!found.direct ||
        !found.copies?.some((c) => c.advisories.includes(issue.id)) ||
        found.copies.some((c) => c.direct && c.advisories.includes(issue.id))),
  );
  const worst = VULNERABILITY_SEVERITIES.find((level) =>
    advisories.some(({ severity }) => severity === level),
  );
  return [
    ...(worst === undefined
      ? []
      : [t("deps.advisories", { severity: t(`severity.${worst}`), count: advisories.length })]),
    ...(found.deprecated === null
      ? []
      : [
          found.deprecated.replacement === null
            ? t("deps.deprecated")
            : t("deps.replacedBy", { name: found.deprecated.replacement }),
        ]),
    ...(found.direct ? [] : [t("deps.indirect")]),
    ...(found.copies ?? [])
      .filter((c) => !c.direct)
      .map((c) => `${c.path} ${c.version} ${c.advisories.join(" ")}`.trim()),
    ...(found.development ? [t("deps.development")] : []),
  ].join(", ");
}

const lineOf = (version: string): string => version.split(".", 1)[0] ?? version;

/** A project made for another Node.js than the box's, whose manager can refuse to update it. */
function nodeProblem(
  { t }: CommandContext,
  target: ServiceRef,
  { nodeMismatch }: DependencyProject,
): readonly string[] {
  // A panel older than this command line says nothing of it.
  if (nodeMismatch == null) {
    return [];
  }
  const { wanted, current, available } = nodeMismatch;
  const remedy =
    available === null
      ? t("deps.node.none")
      : lineOf(available) === lineOf(current)
        ? t("deps.node.deploy", { available, target: label(target) })
        : t("deps.node.choose", { line: lineOf(available), target: label(target) });
  return [`${t("deps.node", { wanted, current })} ${remedy}`];
}

/** What kept the last check from being about the whole project, and what can keep it from being updated. */
const problemsOf = (
  context: CommandContext,
  target: ServiceRef,
  project: DependencyProject,
): readonly string[] => {
  const { t } = context;
  const { problem, advisoriesProblem } = project;
  return [
    ...(problem === null ? [] : [t(`deps.problem.${problem.code}`, { detail: problem.detail }).trim()]),
    ...nodeProblem(context, target, project),
    ...(advisoriesProblem === null ? [] : [t("deps.noAdvisories", { reason: advisoriesProblem })]),
  ];
};

function projectText(context: CommandContext, target: ServiceRef, project: DependencyProject): string {
  const { t } = context;
  const { problem, packages, omitted } = project;
  return [
    t("deps.project", { place: placeOf(project), count: project.directCount }),
    ...problemsOf(context, target, project),
    packages.length === 0
      ? problem === null
        ? t("deps.upToDate")
        : ""
      : renderTable(
          [t("col.package"), t("col.current"), t("col.allowed"), t("col.latest"), t("col.note")],
          packages.map((found) => [
            found.name,
            found.current,
            found.compatible ?? "-",
            found.latest ?? "-",
            noteOf(context, project, found),
          ]),
        ),
    ...(omitted === 0 ? [] : [t("deps.omitted", { count: omitted })]),
  ]
    .filter((line) => line !== "")
    .join("\n");
}

function dependenciesText(context: CommandContext, target: ServiceRef, document: BoxDependencies): string {
  const { t, styles } = context;
  const { report, unavailable } = document;
  if (report === null) {
    return t(unavailable === null ? "deps.notChecked" : `box.${unavailable}`, { target: label(target) });
  }
  return [
    t("deps.checkedAt", { target: label(target), date: formatTime(report.checkedAt) }),
    ...(report.simulated ? [styles.dim(t("simulated"))] : []),
    ...(report.projects.length === 0 ? [t("deps.noProject")] : []),
    ...report.projects.flatMap((project) => ["", projectText(context, target, project)]),
    ...(report.projectsOmitted === 0
      ? []
      : ["", t("deps.projectsOmitted", { count: report.projectsOmitted })]),
  ].join("\n");
}

async function show(context: CommandContext, target: ServiceRef): Promise<CommandResult> {
  const document = await context.api.box.dependencies(target);
  return { data: document, text: () => dependenciesText(context, target, document) };
}

/** Which packages of a project an update is for. */
type Choice = (project: DependencyProject) => DependencyPackage[];

function choiceFrom(context: CommandContext, names: readonly string[], latest: boolean): Choice {
  const { flags, t } = context;
  const ways = [names.length > 0, flags.vulnerable === true, flags.all === true].filter(Boolean);
  if (ways.length !== 1) {
    throw usage(t("usage.depsChoice"));
  }
  if (names.length > 0) {
    return ({ packages }) => packages.filter(({ name }) => names.includes(name));
  }
  const canMove = (found: DependencyPackage) => (latest ? found.latest : found.compatible) !== null;
  return (project) => (flags.all === true ? project.packages : vulnerableIn(project)).filter(canMove);
}

const unknownPackages = ({ t }: CommandContext, names: readonly string[]): ClientError =>
  new ClientError("no_such_update", t("deps.unknownPackage", { names: names.join(", ") }), 409);

/** The projects --folder and --manager leave, or all of them. */
function projectsNamed(
  context: CommandContext,
  projects: readonly DependencyProject[],
): readonly DependencyProject[] {
  const { t } = context;
  const place = textFlag(context, "folder");
  const folder = place === undefined ? undefined : workspaceFolderFrom(place);
  const manager = textFlag(context, "manager");
  if (manager !== undefined && !(dependencyManagers as readonly string[]).includes(manager)) {
    throw usage(t("usage.manager", { value: manager, managers: dependencyManagers.join(", ") }));
  }
  const named = projects.filter(
    (project) =>
      (folder === undefined || project.folder === folder) &&
      (manager === undefined || project.manager === manager),
  );
  if (named.length === 0) {
    throw new ClientError(
      "unknown_project",
      t("deps.unknownProject", { places: projects.map(placeOf).join(", ") || "-" }),
      404,
    );
  }
  return named;
}

interface Chosen {
  project: DependencyProject;
  packages: DependencyPackage[];
}

/** An update is for one project: with something to update in several, one has to be named. */
function onlyProject(
  context: CommandContext,
  projects: readonly DependencyProject[],
  choose: Choice,
): Chosen | undefined {
  const candidates = projects
    .map((project) => ({ project, packages: choose(project) }))
    .filter(({ packages }) => packages.length > 0);
  if (candidates.length > 1) {
    throw usage(
      context.t("usage.depsProject", {
        places: candidates.map(({ project }) => placeOf(project)).join(", "),
      }),
    );
  }
  return candidates[0];
}

/**
 * The vulnerable packages no update the project allows would move, by name: those --latest would, then
 * those that have nowhere to go. An update of everything would otherwise end as if all was well.
 */
function leftVulnerable({ t }: CommandContext, projects: readonly DependencyProject[]): string[] {
  const held = projects.flatMap(vulnerableIn).filter(({ compatible }) => compatible === null);
  const named = (packages: readonly DependencyPackage[]) =>
    [...new Set(packages.map(({ name, current }) => `${name} ${current}`))].join(", ");
  const further = named(held.filter(({ latest }) => latest !== null));
  const stuck = named(held.filter(({ latest }) => latest === null));
  return [
    ...(further === "" ? [] : [t("deps.leftHeld", { names: further })]),
    ...(stuck === "" ? [] : [t("deps.leftStuck", { names: stuck })]),
  ];
}

/** Says why a package named here can't be updated, before any other is. */
function assertAllCanMove(
  context: CommandContext,
  names: readonly string[],
  packages: readonly DependencyPackage[],
  latest: boolean,
): void {
  const { t } = context;
  const unknown = names.filter((name) => !packages.some((found) => found.name === name));
  if (unknown.length > 0) {
    throw unknownPackages(context, unknown);
  }
  const held = packages.find((found) => (latest ? found.latest : found.compatible) === null);
  if (held === undefined) {
    return;
  }
  const params = { name: held.name, current: held.current };
  if (latest) {
    throw new ClientError("no_such_update", t("deps.noLatest", params), 409);
  }
  throw new ClientError(
    "no_such_update",
    held.latest === null
      ? t("deps.noUpdate", params)
      : t("deps.notAllowed", { ...params, latest: held.latest }),
    409,
  );
}

/** The project's patches an update left behind, or was refused for. An older panel doesn't say. */
const brokenPatchesOf = ({ brokenPatches }: DependencyUpdateResult): readonly string[] => brokenPatches ?? [];

/** Refused over the project's own patches, which can be set aside. */
const refusedOverPatches = (result: DependencyUpdateResult): boolean =>
  result.outcome === "failed" && brokenPatchesOf(result).length > 0;

/** The manager's own words, but for what the panel says of the patches, which is said here in the person's. */
function whyStayed({ t }: CommandContext, result: DependencyUpdateResult): string | null {
  if (result.reason === null) {
    return null;
  }
  const [said, ...more] = result.reason.split("\n");
  const lost = t("deps.lostPatches", { patches: brokenPatchesOf(result).join(", ") });
  return [refusedOverPatches(result) ? lost : said, ...more].join("\n  ");
}

/** What became of the packages. The whole story of each is in the output printed before this. */
function updateText(
  context: CommandContext,
  target: ServiceRef,
  { report, lastUpdate }: BoxDependencies,
  everything: boolean,
): string {
  const { t, styles } = context;
  const results = lastUpdate?.results ?? [];
  const stayed = results.filter(({ outcome }) => outcome !== "updated");
  const moved = results.length - stayed.length;
  const project = report?.projects.find(
    ({ folder, manager }) => folder === lastUpdate?.folder && manager === lastUpdate.manager,
  );
  return [
    t("deps.updated", { count: moved, total: results.length }),
    ...stayed.map((result) => {
      const { name, to: version } = result;
      const reason = whyStayed(context, result);
      return `  ${reason === null ? t("deps.stayed", { name, version }) : t("deps.stayedWhy", { name, version, reason })}`;
    }),
    ...(stayed.some(refusedOverPatches) ? [t("deps.refusedPatches")] : []),
    ...results
      .filter((result) => result.outcome === "updated" && brokenPatchesOf(result).length > 0)
      .map((result) =>
        t("deps.withoutPatches", {
          name: result.name,
          version: result.to,
          patches: brokenPatchesOf(result).join(", "),
        }),
      ),
    ...(everything && project !== undefined ? leftVulnerable(context, [project]) : []),
    ...(moved === 0 ? [] : [styles.dim(t("deps.nextCommit", { target: label(target) }))]),
  ].join("\n");
}

/** An update that failed over the project's own patches also says how to go on without them. */
async function withPatchesRemedy(
  { api, t }: CommandContext,
  target: ServiceRef,
  action: string,
  failure: unknown,
): Promise<unknown> {
  if (!(failure instanceof ClientError) || failure.code !== "action_failed") {
    return failure;
  }
  const { lastUpdate } = await api.box.dependencies(target);
  return lastUpdate?.actionId === action && lastUpdate.results.some(refusedOverPatches)
    ? new ClientError(failure.code, `${failure.message}\n${t("deps.refusedPatches")}`)
    : failure;
}

async function update(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, api } = context;
  const exact = new Map<string, string>();
  const latest = context.flags.latest === true;
  const names = [...new Set(namesFlag(context, "package"))].map((input) => {
    const at = input.lastIndexOf("@");
    if (at <= 0) return input;
    const version = input.slice(at + 1);
    if (latest || !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(version)) throw usage(t("deps.exactUsage"));
    exact.set(input.slice(0, at), version);
    return input.slice(0, at);
  });
  if (new Set(names).size !== names.length) throw usage(t("deps.exactUsage"));
  const choose = choiceFrom(context, names, latest);
  const target = await onlyService(context, next);
  const before = await api.box.dependencies(target);
  if (before.report === null) {
    throw new ClientError("dependencies_not_checked", t("deps.notChecked", { target: label(target) }), 409);
  }
  const projects = projectsNamed(context, before.report.projects);
  const chosen = onlyProject(context, projects, choose);
  if (chosen === undefined) {
    if (names.length > 0) {
      throw unknownPackages(context, names);
    }
    return {
      data: before,
      text: () =>
        [
          t("deps.nothingToUpdate"),
          ...projects.flatMap((project) =>
            problemsOf(context, target, project).map((problem) => `${placeOf(project)}: ${problem}`),
          ),
          ...leftVulnerable(context, projects),
        ].join("\n"),
    };
  }
  const { project, packages } = chosen;
  if (names.length > 0) {
    assertAllCanMove(
      context,
      names.filter((n) => !exact.has(n)),
      packages.filter((p) => !exact.has(p.name)),
      latest,
    );
    if (names.some((n) => !packages.some((p) => p.name === n)))
      throw unknownPackages(
        context,
        names.filter((n) => !packages.some((p) => p.name === n)),
      );
  }
  const now = packages.slice(0, MAX_DEPENDENCY_UPDATES);
  if (now.length < packages.length) {
    context.warn(t("deps.tooMany", { count: now.length, rest: packages.length - now.length }));
  }
  const action = await api.box.updateDependencies(target, {
    folder: project.folder,
    manager: project.manager,
    packages: now.map(({ name }) =>
      exact.has(name)
        ? { name, to: "exact", version: exact.get(name) }
        : { name, to: latest ? "latest" : "compatible" },
    ),
    // Said only when it is meant: an older panel refuses a request with something it doesn't know in it.
    ...(context.flags["allow-broken-patches"] === true ? { allowBrokenPatches: true } : {}),
  });
  try {
    return await followed(context, action, target, async () => {
      const after = await api.box.dependencies(target);
      return { data: after, text: () => updateText(context, target, after, names.length === 0) };
    });
  } catch (error) {
    throw await withPatchesRemedy(context, target, action.id, error);
  }
}

const FORMS: Readonly<Record<string, Form>> = {
  "": { run: async (context, next) => show(context, await onlyService(context, next)) },
  check: {
    flags: ["detach"],
    async run(context, next) {
      const target = await onlyService(context, next);
      const action = await context.api.box.checkDependencies(target);
      return followed(context, action, target, () => show(context, target));
    },
  },
  update: {
    flags: ["package", "vulnerable", "all", "latest", "allow-broken-patches", "folder", "manager", "detach"],
    run: update,
  },
};

export const DEPS_COMMAND: Command = {
  name: "deps",
  group: "everyday",
  verbs: ["check", "update"],
  args: "[<project>/<service>]",
  more: [
    "deps check [<project>/<service>] [--detach]",
    "deps update [<project>/<service>] (--package <name>[@version],… | --vulnerable | --all) [--latest] [--allow-broken-patches] [--folder <path>] [--manager composer] [--detach]",
  ],
  options: {
    package: { type: "string", multiple: true, description: "flag.package" },
    vulnerable: { type: "boolean", description: "flag.vulnerable" },
    all: { type: "boolean", short: "a", description: "flag.allUpdates" },
    latest: { type: "boolean", description: "flag.latest" },
    "allow-broken-patches": { type: "boolean", description: "flag.allowBrokenPatches" },
    folder: { type: "string", description: "flag.depsFolder" },
    manager: { type: "string", description: "flag.manager" },
    ...detachOption,
  },
  run: (context) => runForm(context, "deps", FORMS),
};
