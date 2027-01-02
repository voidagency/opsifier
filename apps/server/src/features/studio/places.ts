import type { StudioPlace, StudioPlaceFound } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { conflict } from "../../core/errors";
import { findNodeService } from "../nodes/directory";
import { environmentOf } from "../pipeline/known";
import { ITS_COMMAND } from "../project-duplicate/outside";
import { leadsOutside } from "../project-duplicate/part";
import { assertCapacityAllows } from "../project-expiry/capacity";
import { hasClosedNetwork } from "../projects/closed-network";
import { primaryUrl } from "../service-tabs/domains/service";
import { reachesServer } from "../services/reach";
import { findService, listServiceRecords, type ServiceRecord } from "../services/repo";
import { indexActiveActions } from "../services/status";
import { portsAskedFor, toldIn } from "./ports";
import * as repo from "./repo";
import { readStudioSettings } from "./settings";
import { readSite } from "./site-kept";

/**
 * Where a project of the Studio can work besides an Opsifier project of its own: in a service of a project that
 * was made with « Duplicate ». A page then shows with the rest of its site, its contents included. Never in the
 * project it was copied from: the Studio changes how that service runs, an agent works next to it and reads what
 * it can reach, and taking the project out of the Studio deletes what took a service's place.
 */

export type PlaceRecord = ServiceRecord & { id: string };

const withoutId = (record: ServiceRecord): record is ServiceRecord & { id: null } => record.id === null;

/** The services the Studio runs, or that one of its projects works in already. */
function takenByStudio(deps: Pick<AppDeps, "db">): (record: ServiceRecord) => boolean {
  const { agent } = readStudioSettings(deps);
  const taken = new Set(
    repo
      .listLinkedApps(deps.db)
      .flatMap((app) => [app.serviceId, app.agentServiceId, readSite(deps, app.site)?.serviceId]),
  );
  return (record) =>
    record.projectName === agent?.project || record.spec.studio !== null || taken.has(record.id ?? undefined);
}

/** Why a service of this server can't be worked in, as a code and a sentence. Null when it can. */
function whyNot(
  deps: Pick<AppDeps, "db" | "config">,
  record: ServiceRecord,
  isTaken: (record: ServiceRecord) => boolean,
): [code: string, message: string] | null {
  const { projectName, name, spec } = record;
  const label = `${projectName}/${name}`;
  const kinds = [spec.database, spec.compose, spec.box, spec.registry, spec.mailbox];
  if (kinds.some((kind) => kind !== null) || spec.source === null || withoutId(record)) {
    return ["studio_place_not_an_app", `${label} is no app with an image or a source of its own.`];
  }
  if (isTaken(record)) {
    return ["studio_place_taken", `The Studio works in ${label} already.`];
  }
  if (spec.copyOf.length === 0) {
    return [
      "studio_place_not_a_copy",
      `${projectName} was not made with « Duplicate »: the Studio changes how ${name} runs, so it only works in a copy. Duplicate the project, then choose ${name} there.`,
    ];
  }
  if (hasClosedNetwork(deps.db, projectName)) {
    return [
      "studio_place_closed",
      `The network of ${projectName} is closed: from there, the agent could not reach its model, nor a preview its packages. Duplicate the project again without a closed network.`,
    ];
  }
  if (environmentOf(deps, projectName, record.id) === "production") {
    return [
      "studio_place_in_production",
      `${label} was said to be in production: the Studio leaves it alone.`,
    ];
  }
  return null;
}

/** The service named in a request, once it can be worked in. A refusal goes on the field that named it. */
export function requirePlace(
  deps: AppDeps,
  { project, service }: StudioPlace,
  field: "inPlaceOf" | "site",
): PlaceRecord {
  const refuse = (code: string, message: string) => conflict(code, message, { [field]: message });
  if (findNodeService(deps.db, project, service) !== undefined) {
    throw refuse(
      "studio_place_elsewhere",
      `${project}/${service} is on another server, and the Studio works on the panel's own: move that copy to the panel's server first.`,
    );
  }
  const record = findService(deps.db, project, service);
  if (record === undefined) {
    throw refuse("studio_place_unknown", `There is no service ${project}/${service}.`);
  }
  const why = whyNot(deps, record, takenByStudio(deps));
  if (why !== null) {
    throw refuse(...why);
  }
  // Said now rather than halfway: a project with a date to go deploys nothing while the server is nearly full.
  assertCapacityAllows(deps, project);
  if (indexActiveActions(deps).has(`${project}/${service}`)) {
    throw refuse(
      "studio_place_busy",
      `Work is still running on ${project}/${service}: wait for it to finish, then add the project.`,
    );
  }
  if (field === "site" && reachesServer(record)) {
    throw refuse(
      "studio_place_reaches_server",
      `${project}/${service} was given a folder of the server, or rights over it, and it would run what the agent writes with them. Take them away from the copy first.`,
    );
  }
  return record as PlaceRecord;
}

/** What leads out of the copy, for a sentence in any language: what is no variable is a reason apart. */
function toldBy(by: string): { by: string; problem?: string } {
  const script = /^its script (.+)$/s.exec(by)?.[1];
  if (script !== undefined) {
    return { by: script, problem: "script" };
  }
  return by === ITS_COMMAND ? { by, problem: "command" } : { by };
}

/**
 * « Duplicate » leaves a service stopped when it would work in the data of the project it was copied from, and
 * says so. An agent is not to work there either, even once somebody started that service: the copy gets data of
 * its own first. `record` is the service as the Studio would run it.
 */
export async function requireOwnData(
  deps: AppDeps,
  record: ServiceRecord,
  field: "env" | "site",
): Promise<void> {
  for (const { project } of record.spec.copyOf) {
    const by = await leadsOutside(deps, record, project);
    if (by !== null) {
      const said = `${by} has ${record.projectName}/${record.name} work in data that is not the copy's, and an agent would work there too: give the copy its own first.`;
      throw conflict("studio_place_works_outside", said, { [field]: said }, toldBy(by));
    }
  }
}

/** Every service of this server that a project can work in, by project and then name. */
export async function listPlaces(
  deps: Pick<AppDeps, "db" | "config" | "secrets">,
): Promise<StudioPlaceFound[]> {
  const isTaken = takenByStudio(deps);
  const found = listServiceRecords(deps.db).filter(
    (record) => record.spec.copyOf.length > 0 && whyNot(deps, record, isTaken) === null,
  );
  const projects = [...new Set(found.map(({ projectName }) => projectName))];
  const told = new Map(
    await Promise.all(projects.map(async (project) => [project, await toldIn(deps, project)] as const)),
  );
  return found
    .map((record) => ({
      project: record.projectName,
      service: record.name,
      stopped: record.spec.stopped || record.deployed === null,
      port: portsAskedFor(deps, record, told.get(record.projectName) ?? [])[0] ?? null,
      address: primaryUrl(deps.db, { projectName: record.projectName, serviceName: record.name }),
    }))
    .sort((a, b) => a.project.localeCompare(b.project) || a.service.localeCompare(b.service));
}
