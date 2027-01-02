import { mkdir } from "node:fs/promises";
import {
  type CreateMailboxFields,
  type FoundMailHost,
  MAILBOX_PORTS,
  MAILBOX_TYPE,
  MAX_MAILBOX_HOSTS,
  type MailboxState,
  type MailNotHeld,
  type ServiceDetail,
  type UpdateMailboxRequest,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { conflict } from "../../core/errors";
import { namesElsewhere } from "../nodes/directory";
import { assertCapacityAllows } from "../project-expiry/capacity";
import { mentionsOf } from "../projects/isolation";
import { pickVolume } from "../registry/service";
import { enqueueDeploy } from "../services/lifecycle";
import { assertNameFreeInDocker } from "../services/ownership";
import {
  findService,
  insertService,
  listServiceIdentities,
  listServiceRecords,
  saveServiceSpec,
} from "../services/repo";
import {
  assertAddressFree,
  assertNameFits,
  assertRoomForServices,
  getServiceDetail,
  namesOf,
  requireProject,
  requireService,
  type ServiceTarget,
  serviceDir,
  writeProxyConfig,
} from "../services/service";
import { type AppServiceSpec, appServiceSpec } from "../services/spec";
import { mailAddressesIn, mailHostsIn } from "./hosts";
import { asMailbox, isMailboxRecord, type MailboxRecord } from "./limits";
import { countMessages } from "./messages";
import { MAILBOX_DATA_PATH, MAILBOX_VOLUME } from "./spec";
import { readStanding } from "./standing";

/** What the program of a mailbox takes with a message of the largest size in its hands, and room to spare. */
const MEMORY_MB = 192;

export async function mailboxSpec(
  deps: AppDeps,
  target: ServiceTarget,
  hosts: readonly string[],
): Promise<AppServiceSpec> {
  return appServiceSpec.parse({
    mailbox: { hosts },
    // Nothing is built: a deployment gives the image of the panel the name of one that was.
    source: { type: "dockerfile", dockerfile: "# A mailbox runs in the image of the panel.\n" },
    mounts: [
      {
        type: "volume",
        name: await pickVolume(deps, target, MAILBOX_VOLUME),
        mountPath: MAILBOX_DATA_PATH,
      },
    ],
    resources: { memoryLimit: MEMORY_MB },
    // The next one takes mail before this one goes. Two of them in one folder do each other no harm.
    deploy: { replicas: 1, zeroDowntime: true, tiniInit: true },
  });
}

/** What each other service of a project answers to, by its name. Those on other servers keep theirs as well. */
function namesTaken(deps: Pick<AppDeps, "db">, { projectName, serviceName }: ServiceTarget): Set<string> {
  const here = listServiceIdentities(deps.db).filter(
    (other) => other.projectName === projectName && other.name !== serviceName,
  );
  const there = namesElsewhere(deps.db, projectName).map((name) => ({
    projectName,
    name,
    copyOf: [],
    mailHosts: [],
  }));
  return new Set([...here, ...there].flatMap(namesOf));
}

/** Two that answer to one name would each get some of the messages, or the connections of something else. */
function assertHostsFree(deps: Pick<AppDeps, "db">, target: ServiceTarget, hosts: readonly string[]): void {
  const taken = namesTaken(deps, target);
  const held = hosts.find((host) => taken.has(host));
  if (held !== undefined) {
    throw conflict("address_taken", `Another service of ${target.projectName} already answers to ${held}.`, {
      hosts: `Another service already answers to ${held}`,
    });
  }
}

interface NamedMailServer extends Pick<FoundMailHost, "host" | "service" | "variable"> {
  /** Given by its address in numbers, where a name was hoped for. */
  isAddress: boolean;
}

/** The mail servers that the variables of a project's services here name, each with who names it. */
export async function findMailHosts(
  deps: Pick<AppDeps, "db" | "config" | "secrets">,
  projectName: string,
): Promise<NamedMailServer[]> {
  const found = await Promise.all(
    listServiceRecords(deps.db, projectName)
      .filter((record) => !isMailboxRecord(record))
      .map(async (record) => {
        const mentions = await mentionsOf(deps, { projectName, serviceName: record.name }, record);
        const named = { service: record.name };
        return [
          ...mailHostsIn(mentions).map((one) => ({ ...one, ...named, isAddress: false })),
          ...mailAddressesIn(mentions).map((one) => ({ ...one, ...named, isAddress: true })),
        ];
      }),
  );
  return found.flat();
}

/** Those of them that no other service of the project answers to, each once. */
export async function hostsToHold(deps: AppDeps, target: ServiceTarget): Promise<string[]> {
  const taken = namesTaken(deps, target);
  const found = await findMailHosts(deps, target.projectName);
  const names = found.flatMap(({ host, isAddress }) => (isAddress ? [] : [host]));
  return [...new Set(names)].filter((host) => !taken.has(host));
}

export async function createMailbox(
  deps: AppDeps,
  projectName: string,
  { name: serviceName, hosts: asked }: Pick<CreateMailboxFields, "name" | "hosts">,
  actorEmail: string | undefined,
): Promise<ServiceDetail> {
  const target = { projectName, serviceName };
  requireProject(deps, projectName);
  assertNameFits(projectName, serviceName);
  assertRoomForServices(deps, projectName);
  if (findService(deps.db, projectName, serviceName) !== undefined) {
    throw conflict("service_exists", "A service with this name already exists.", {
      name: "This name is taken in this project",
    });
  }
  assertAddressFree(deps, target);
  assertCapacityAllows(deps, projectName);
  await assertNameFreeInDocker(deps, target);
  const hosts = asked ?? (await hostsToHold(deps, target)).slice(0, MAX_MAILBOX_HOSTS);
  assertHostsFree(deps, target, hosts);

  const spec = await mailboxSpec(deps, target, hosts);
  insertService(deps.db, projectName, serviceName, MAILBOX_TYPE, spec, new Date(deps.now()));
  await mkdir(serviceDir(deps, projectName, serviceName), { recursive: true, mode: 0o700 });
  await writeProxyConfig(deps, target, spec);
  deps.actions.record({
    type: "service.create",
    title: `Create ${projectName}/${serviceName}`,
    ...target,
    actorEmail,
  });
  enqueueDeploy(deps, target, actorEmail);
  return getServiceDetail(deps, target);
}

const requireMailbox = (deps: AppDeps, target: ServiceTarget): MailboxRecord =>
  asMailbox(requireService(deps, target));

export async function readMailbox(deps: AppDeps, target: ServiceTarget): Promise<MailboxState> {
  const record = requireMailbox(deps, target);
  const { hosts } = record.spec.mailbox;
  const others = listServiceRecords(deps.db, target.projectName).filter((other) => !isMailboxRecord(other));
  const [found, standing, total] = await Promise.all([
    findMailHosts(deps, target.projectName),
    readStanding(deps, target, record, others),
    countMessages(deps, record),
  ]);
  const ranBefore = (service: string, host: string): boolean => {
    const start = standing.startOf(service);
    const since = standing.names.get(host);
    return start !== null && since !== undefined && start <= since;
  };
  const reasonOf = ({ host, service, isAddress }: NamedMailServer): MailNotHeld | null => {
    if (isAddress) {
      return "address";
    }
    if (!hosts.includes(host)) {
      return "not_answered";
    }
    if (!standing.names.has(host)) {
      return "not_in_force";
    }
    return ranBefore(service, host) ? "started_before" : null;
  };
  // One that no variable names was given by hand, for a place where the panel doesn't look.
  const byHand = hosts.filter((name) => !found.some(({ host }) => host === name));
  const sentTo = (service: string): Set<string> =>
    new Set([...found.filter((one) => one.service === service).map(({ host }) => host), ...byHand]);
  return {
    address: target.serviceName,
    ports: [...MAILBOX_PORTS],
    hosts,
    inForce: hosts.filter((name) => standing.names.has(name)),
    found: found.map((one) => {
      const { host, service, variable } = one;
      const reason = reasonOf(one);
      return { host, service, variable, held: reason === null, reason };
    }),
    toRestart: others.flatMap(({ name }) => {
      const late = [...sentTo(name)].filter((host) => hosts.includes(host) && ranBefore(name, host));
      return late.length === 0 ? [] : [{ service: name, hosts: late }];
    }),
    total,
  };
}

/** Saved, and in force from its next deployment, as any other setting is. */
export async function updateMailbox(
  deps: AppDeps,
  target: ServiceTarget,
  { hosts }: UpdateMailboxRequest,
  actorEmail: string | undefined,
): Promise<MailboxState> {
  const { spec } = requireMailbox(deps, target);
  assertHostsFree(deps, target, hosts);
  const { projectName, serviceName } = target;
  saveServiceSpec(
    deps.db,
    projectName,
    serviceName,
    { ...spec, mailbox: { ...spec.mailbox, hosts } },
    new Date(deps.now()),
  );
  deps.actions.record({
    type: "service.mailbox",
    title: `Change the mail servers that ${projectName}/${serviceName} answers for`,
    ...target,
    actorEmail,
  });
  return readMailbox(deps, target);
}
