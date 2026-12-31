import {
  type ProjectVulnerabilities,
  type ProjectWatch,
  projectVulnerabilities,
  projectWatch,
  type SecurityOverview,
  type SilentServers,
  securityOverview,
  type WatchExceptionList,
  type WatchedService,
  type WatchOpen,
  watchExceptionList,
} from "@opsifier/contract";
import type { Context } from "hono";
import type { AppDeps, AppEnv } from "../../core/context";
import { listNodeServices } from "../nodes/directory";
import { type Answered, askNodes, nodesKnowing, nodesWith } from "../nodes/gather";
import { listNodeRows, type NodeRow } from "../nodes/repo";
import { worstFirst } from "./keys";
import { awayBecause, isOf, notWatched } from "./link";
import { readWatchedNodes } from "./repo";

/**
 * What the watch knows on every server of the panel. Each keeps what was found in its own services, and is
 * asked for it when somebody looks. One that does not answer is said to be missing, never taken for clean.
 */

const PATH = "/api/v1";

function both(one: WatchOpen, other: WatchOpen): WatchOpen {
  const { critical, high, medium, low, unknown } = other.counts;
  const since = [one.oldestSince, other.oldestSince].filter((at) => at !== null).sort();
  return {
    counts: {
      critical: one.counts.critical + critical,
      high: one.counts.high + high,
      medium: one.counts.medium + medium,
      low: one.counts.low + low,
      unknown: one.counts.unknown + unknown,
    },
    total: one.total + other.total,
    newThisWeek: one.newThisWeek + other.newThisWeek,
    oldestSince: since[0] ?? null,
    excepted: one.excepted + other.excepted,
  };
}

const silentOf = (answers: Answered<unknown>): SilentServers => {
  const names = answers.filter(({ value }) => value === null).map(({ node }) => node.name);
  return { count: names.length, names };
};

/**
 * The services of a project on one node, as this panel's list has them: what the node says of them, and
 * nothing of any other. All that is known of one it does not speak of is that it is there.
 */
function servicesOn(
  deps: AppDeps,
  node: NodeRow,
  project: string,
  value: { services?: readonly WatchedService[] } | null,
): WatchedService[] {
  const known = new Map((value?.services ?? []).map((service) => [service.serviceName, service]));
  // One of an earlier version answers without speaking of its services at all.
  const why = awayBecause(deps, node) ?? (value === null ? `${node.name} did not answer.` : null);
  const nobodyLooks = node.id in readWatchedNodes(deps.db) ? null : notWatched(node);
  return listNodeServices(deps.db, { project, nodeId: node.id }).map(({ name, summary }) => {
    const said = known.get(name);
    return {
      source: summary.type === "box" ? "dependencies" : "image",
      state: "unknown",
      readAt: null,
      ...said,
      reason: said === undefined ? why : said.state === "never" ? nobodyLooks : said.reason,
      serviceName: name,
      node: node.name,
    };
  });
}

/** What a project has on one server. */
type Part = Pick<ProjectWatch, "open" | "services">;

/** Of a project that a node answered without a word about. */
const NOTHING_SAID: Part = {
  open: {
    counts: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
    total: 0,
    newThisWeek: 0,
    oldestSince: null,
    excepted: 0,
  },
};

const byName = (one: WatchedService, other: WatchedService) =>
  one.serviceName.localeCompare(other.serviceName, "en");

function withAnswers(deps: AppDeps, own: ProjectWatch, answers: Answered<Part>): ProjectWatch {
  return {
    ...own,
    open: answers.reduce((open, { value }) => (value === null ? open : both(open, value.open)), own.open),
    services: [
      ...(own.services ?? []),
      ...answers.flatMap(({ node, value }) => servicesOn(deps, node, own.projectName, value)),
    ].sort(byName),
  };
}

/** One project, with what its nodes know of the services they run. */
export async function projectEverywhere(
  deps: AppDeps,
  c: Context<AppEnv>,
  own: ProjectWatch,
): Promise<ProjectWatch> {
  const path = `${PATH}/projects/${own.projectName}/security`;
  const nodes = nodesWith(deps, own.projectName);
  return withAnswers(deps, own, await askNodes(deps, c, nodes, projectWatch, { path }));
}

/** Every project, with what each node knows of those it has a part in. */
export async function overviewEverywhere(
  deps: AppDeps,
  c: Context<AppEnv>,
  own: SecurityOverview,
): Promise<SecurityOverview> {
  const answers = await askNodes(deps, c, nodesKnowing(deps, c), securityOverview, {
    path: `${PATH}/security`,
  });
  const projects = own.projects.map((project) => {
    const there = new Set(nodesWith(deps, project.projectName).map(({ id }) => id));
    return withAnswers(
      deps,
      project,
      answers
        .filter(({ node }) => there.has(node.id))
        .map(({ node, value }) => ({
          node,
          value:
            value === null
              ? null
              : (value.projects.find(({ projectName }) => projectName === project.projectName) ??
                NOTHING_SAID),
        })),
    );
  });
  const [first, ...rest] = projects;
  const watched = readWatchedNodes(deps.db);
  return {
    ...own,
    projects,
    open:
      first === undefined ? own.open : rest.reduce((open, project) => both(open, project.open), first.open),
    silent: silentOf(answers),
    nodes: listNodeRows(deps.db).map(({ id, name }) => ({ name, watched: id in watched })),
  };
}

/** Every exception there is, whatever server its service runs on. */
export async function exceptionsEverywhere(
  deps: AppDeps,
  c: Context<AppEnv>,
  own: WatchExceptionList,
): Promise<WatchExceptionList> {
  const answers = await askNodes(deps, c, nodesKnowing(deps, c), watchExceptionList);
  const elsewhere = answers.flatMap(({ node, value }) =>
    (value?.items ?? []).filter(({ projectName, serviceName }) => isOf(deps, node, projectName, serviceName)),
  );
  return {
    items: [...own.items, ...elsewhere].sort(
      (one, other) => other.createdAt.localeCompare(one.createdAt) || other.id.localeCompare(one.id),
    ),
    silent: silentOf(answers),
  };
}

/** What every service of a project has now, whatever server it runs on. */
export async function vulnerabilitiesEverywhere(
  deps: AppDeps,
  c: Context<AppEnv>,
  own: ProjectVulnerabilities,
): Promise<ProjectVulnerabilities> {
  const { projectName } = own;
  const answers = await askNodes(deps, c, nodesWith(deps, projectName), projectVulnerabilities);
  return {
    projectName,
    services: [
      ...own.services,
      ...answers.flatMap(({ node, value }) => servicesOn(deps, node, projectName, value)),
    ].sort(byName),
    findings: [
      ...own.findings,
      ...answers.flatMap(({ node, value }) =>
        (value?.findings ?? [])
          .filter(({ serviceName }) => isOf(deps, node, projectName, serviceName))
          .map((finding) => ({ ...finding, node: node.name })),
      ),
    ].sort(worstFirst),
    omitted: answers.reduce((omitted, { value }) => omitted + (value?.omitted ?? 0), own.omitted),
  };
}
