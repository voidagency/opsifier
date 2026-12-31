import { type DeliveryEnvironment, isQuiet, type QuietHours } from "@opsifier/contract";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { nodeServices, projects, services } from "../../core/db/schema";
import { type LinkPipeline, linkPipeline } from "../../core/link/protocol";
import { listServiceDomains } from "../service-tabs/domains/repo";
import { getSetting } from "../system/repo";
import {
  countsIn,
  type EnvironmentRow,
  findPipelineProject,
  listEnvironments,
  productionHostsIn,
  readPipeline,
  writeEnvironment,
} from "./repo";

/** On a node: what its panel's last state said of delivery pipelines. */
export const PIPELINE_SETTING = "link_pipeline";

export type KnowingDeps = Pick<AppDeps, "config" | "db">;

/** What is decided of a project, whoever decided it: this panel, or that of a node. */
export interface KnownPipeline {
  /** Whether both the panel and the project let pipelines act. */
  on: boolean;
  /** The panel stopped them there by itself. */
  stopped: boolean;
  quietHours: QuietHours | null;
  /** Where the project answers in production, a wildcard as `*.host`. */
  productionHosts: readonly string[];
  /** Whether one of its services is in production, on whichever server. */
  hasProduction: boolean;
}

/** Nothing readable is nothing allowed: a node whose panel said nothing lets no pipeline do anything. */
function toldByPanel(db: DbHandle): LinkPipeline | null {
  const told = linkPipeline.safeParse(getSetting(db, PIPELINE_SETTING));
  return told.success ? told.data : null;
}

const isNode = ({ config }: KnowingDeps): boolean => config.link !== null;

export function knownOf(deps: KnowingDeps, projectName: string): KnownPipeline {
  if (isNode(deps)) {
    const told = toldByPanel(deps.db);
    const project = told?.projects.find(({ name }) => name === projectName);
    return {
      on: told?.on === true && project?.on === true,
      stopped: project?.stopped === true,
      quietHours: told?.quietHours ?? null,
      productionHosts: project?.productionHosts ?? [],
      hasProduction: project?.hasProduction === true,
    };
  }
  const panel = readPipeline(deps.db);
  const project = findPipelineProject(deps.db, projectName);
  return {
    on: panel.on && project?.isOn === true,
    stopped: project !== undefined && project.stop !== null,
    quietHours: panel.quietHours,
    ...productionOf(deps.db, projectName),
  };
}

type Said = LinkPipeline["environments"][number];

const saidOf = (db: DbHandle, ids: readonly string[]): Said[] =>
  ids.length === 0
    ? []
    : listEnvironments(db, ids).map(({ serviceId, projectName, environment }) => ({
        id: serviceId,
        project: projectName,
        environment,
      }));

/** What these services of a project are for, by id, as somebody said of them. One that nobody has isn't in it. */
function environmentsOf(
  deps: KnowingDeps,
  projectName: string,
  ids: readonly string[],
): Map<string, DeliveryEnvironment> {
  const said = isNode(deps) ? (toldByPanel(deps.db)?.environments ?? []) : saidOf(deps.db, ids);
  return new Map(
    said
      .filter(({ project, environment }) => countsIn({ projectName: project, environment }, projectName))
      .map(({ id, environment }) => [id, environment]),
  );
}

/** What a service is for in the project it is in, as somebody said of it. Null when nobody has. */
export const environmentOf = (
  deps: KnowingDeps,
  projectName: string,
  serviceId: string | null,
): DeliveryEnvironment | null =>
  serviceId === null ? null : (environmentsOf(deps, projectName, [serviceId]).get(serviceId) ?? null);

/** What was said of a service that is gone since stays written, and holds nothing back any more. */
function hasProductionAnywhere(db: DbHandle): boolean {
  const said = listEnvironments(db).flatMap(({ serviceId, environment }) =>
    environment === "production" ? [serviceId] : [],
  );
  return (
    said.length > 0 &&
    (db.select({ id: services.id }).from(services).where(inArray(services.id, said)).limit(1).get() !==
      undefined ||
      db
        .select({ id: nodeServices.serviceId })
        .from(nodeServices)
        // One whose id its node has not told yet may be any of them.
        .where(or(inArray(nodeServices.serviceId, said), isNull(nodeServices.serviceId)))
        .limit(1)
        .get() !== undefined)
  );
}

const isPanelInUse = (db: DbHandle): boolean => readPipeline(db).on || hasProductionAnywhere(db);

/**
 * Whether this panel, or that of a node, has anything to hold programs back from or lets pipelines act anywhere.
 * Until then, nothing changes for anybody.
 */
export const isInUse = (deps: KnowingDeps): boolean =>
  isNode(deps) ? toldByPanel(deps.db)?.inUse === true : isPanelInUse(deps.db);

export const isQuietNow = (deps: Pick<AppDeps, "now">, hours: QuietHours | null): boolean =>
  hours !== null && isQuiet(hours, deps.now());

/**
 * Every service of a project this server has heard of: its own, and on a panel those of its nodes. A node that has
 * not told all of them yet leaves one without its id.
 */
const servicesOf = (db: DbHandle, projectName: string): { name: string; id: string | null }[] => [
  ...db
    .select({ name: services.name, id: services.id })
    .from(services)
    .where(eq(services.projectName, projectName))
    .all(),
  ...db
    .select({ name: nodeServices.name, id: nodeServices.serviceId })
    .from(nodeServices)
    .where(eq(nodeServices.projectName, projectName))
    .all(),
];

/** Those whose id is known, which is what anything said of them goes by. */
export const servicesKnown = (db: DbHandle, projectName: string): { name: string; id: string }[] =>
  servicesOf(db, projectName).flatMap(({ name, id }) => (id === null ? [] : [{ name, id }]));

/** What each service of a project is for, by name. Null for one nobody has spoken for. */
export function environmentsIn(
  deps: KnowingDeps,
  projectName: string,
): ReadonlyMap<string, DeliveryEnvironment | null> {
  const all = servicesOf(deps.db, projectName);
  const said = environmentsOf(
    deps,
    projectName,
    all.flatMap(({ id }) => id ?? []),
  );
  return new Map(all.map(({ name, id }) => [name, said.get(id ?? "") ?? null]));
}

/**
 * The services of a project that no program changes, by name: those in production, and beside them whatever nobody
 * has spoken for, such as the database one of them works in. Null in a project that has nothing in production.
 */
export const keptFromPrograms = (
  deps: KnowingDeps,
  projectName: string,
): ReadonlyMap<string, DeliveryEnvironment | null> | null =>
  knownOf(deps, projectName).hasProduction
    ? new Map([...environmentsIn(deps, projectName)].filter(([, environment]) => environment !== "staging"))
    : null;

/**
 * On a panel: where a project answers in production, by its sheet and by what is served there, and whether any of
 * its services is in production at all.
 */
function productionOf(
  db: DbHandle,
  projectName: string,
): { productionHosts: string[]; hasProduction: boolean } {
  const known = servicesKnown(db, projectName);
  const environments = listEnvironments(
    db,
    known.map(({ id }) => id),
  );
  const inProduction = new Set(
    environments.flatMap(({ serviceId, environment }) => (environment === "production" ? [serviceId] : [])),
  );
  const served = known
    .filter(({ id }) => inProduction.has(id))
    .flatMap(({ name }) => [
      ...listServiceDomains(db, projectName, name),
      ...(db
        .select({ routes: nodeServices.routes })
        .from(nodeServices)
        .where(and(eq(nodeServices.projectName, projectName), eq(nodeServices.name, name)))
        .get()?.routes ?? []),
    ])
    .map(({ host, wildcard }) => (wildcard ? `*.${host}` : host));
  return {
    productionHosts: [...new Set([...productionHostsIn(db, projectName), ...served])].sort(),
    hasProduction: inProduction.size > 0,
  };
}

/** On a panel: wherever any project that has something in production answers in it, a wildcard as `*.host`. */
export const productionHostsEverywhere = (db: DbHandle): string[] =>
  db
    .select({ name: projects.name })
    .from(projects)
    .all()
    .flatMap(({ name }) => {
      const { hasProduction, productionHosts } = productionOf(db, name);
      return hasProduction ? productionHosts : [];
    });

/**
 * On a server that leaves its panel and becomes one of its own: what was said of its services goes on holding, so
 * that nothing that was in production opens up on the way.
 */
export function keepEnvironments(db: DbHandle, now: Date): void {
  const own = new Set(
    db
      .select({ id: services.id })
      .from(services)
      .all()
      .map(({ id }) => id),
  );
  for (const { id, project, environment } of toldByPanel(db)?.environments ?? []) {
    if (own.has(id)) {
      writeEnvironment(db, { serviceId: id, projectName: project }, environment, null, now);
    }
  }
}

/**
 * On a panel: what takes the place of something in production is in production from then on. Returns what was said of
 * it before that, for {@link giveUpProduction}: undefined when nothing changes, null when nobody had spoken of it.
 */
export function keepProduction(
  db: DbHandle,
  original: string,
  taker: { serviceId: string; projectName: string },
  now: Date,
): EnvironmentRow | null | undefined {
  if (!listEnvironments(db, [original]).some(({ environment }) => environment === "production")) {
    return undefined;
  }
  const before = listEnvironments(db, [taker.serviceId])[0] ?? null;
  writeEnvironment(db, taker, "production", null, now);
  return before;
}

/** The place was not taken in the end: it is what it was said to be, unless somebody has spoken of it since. */
export function giveUpProduction(db: DbHandle, serviceId: string, before: EnvironmentRow | null): void {
  const said = listEnvironments(db, [serviceId])[0];
  if (said?.environment !== "production" || said.changedBy !== null) {
    return;
  }
  writeEnvironment(
    db,
    { serviceId, projectName: before?.projectName ?? said.projectName },
    before?.environment ?? null,
    before?.changedBy ?? null,
    before?.changedAt ?? said.changedAt,
  );
}

/** On a panel: what a node that has a part in these projects is told. */
export function pipelineFor(db: DbHandle, projectNames: readonly string[]): LinkPipeline {
  const { on, quietHours } = readPipeline(db);
  const names = [...projectNames];
  const ids =
    names.length === 0
      ? []
      : [
          ...db.select({ id: services.id }).from(services).where(inArray(services.projectName, names)).all(),
          ...db
            .select({ id: nodeServices.serviceId })
            .from(nodeServices)
            .where(inArray(nodeServices.projectName, names))
            .all(),
        ].flatMap(({ id }) => (id === null ? [] : [id]));
  return {
    on,
    inUse: isPanelInUse(db),
    quietHours,
    projects: names.flatMap((name) => {
      const project = findPipelineProject(db, name);
      const production = productionOf(db, name);
      return project === undefined && !production.hasProduction && production.productionHosts.length === 0
        ? []
        : [{ name, on: project?.isOn === true, stopped: project?.stop != null, ...production }];
    }),
    environments: saidOf(db, ids),
  };
}
